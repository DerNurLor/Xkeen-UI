use crate::types::{AppState, TelegramBotSettings};
use crate::{controller, xray_routing, xray_subscriptions};
use axum::body::to_bytes;
use axum::extract::State;
use axum::response::{IntoResponse, Json};
use reqwest::{Client, Proxy};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpStream;
use tokio::process::Command;

const API_ROOT: &str = "https://api.telegram.org";
const POLL_TIMEOUT_SECONDS: u64 = 20;
const MAX_MESSAGE_CHARS: usize = 3900;
const MAX_PENDING_REPLIES: usize = 32;
const TELEGRAM_INBOUND_TAG: &str = "xkeen-ui-telegram";
const TELEGRAM_BALANCER_TAG: &str = "xkeen-ui:telegram-bot";
const TELEGRAM_RULE_TAG: &str = "xkeen-ui:telegram-bot";
const TELEGRAM_SOCKS_PORT: u16 = 12080;

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeStatus {
    running: bool,
    bot_username: String,
    transport: String,
    last_update_at: Option<u64>,
    last_error: Option<String>,
    rejected_messages: u64,
}

static RUNTIME: OnceLock<RwLock<RuntimeStatus>> = OnceLock::new();

#[derive(Default)]
struct UpdateCursor {
    token: String,
    offset: i64,
}

#[derive(Clone)]
struct PendingReply {
    chat_id: i64,
    command: String,
    text: String,
}

static UPDATE_CURSOR: OnceLock<Mutex<UpdateCursor>> = OnceLock::new();
static PENDING_REPLIES: OnceLock<Mutex<VecDeque<PendingReply>>> = OnceLock::new();

fn runtime() -> &'static RwLock<RuntimeStatus> {
    RUNTIME.get_or_init(|| RwLock::new(RuntimeStatus::default()))
}

fn update_cursor() -> &'static Mutex<UpdateCursor> {
    UPDATE_CURSOR.get_or_init(|| Mutex::new(UpdateCursor::default()))
}

fn load_update_offset(token: &str) -> i64 {
    let Ok(mut cursor) = update_cursor().lock() else {
        return 0;
    };
    if cursor.token != token {
        cursor.token = token.to_string();
        cursor.offset = 0;
    }
    cursor.offset
}

fn store_update_offset(token: &str, offset: i64) {
    if let Ok(mut cursor) = update_cursor().lock()
        && cursor.token == token
    {
        cursor.offset = offset;
    }
}

fn pending_replies() -> &'static Mutex<VecDeque<PendingReply>> {
    PENDING_REPLIES.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn queue_reply(reply: PendingReply) {
    if let Ok(mut replies) = pending_replies().lock() {
        if replies.len() >= MAX_PENDING_REPLIES {
            replies.pop_front();
        }
        replies.push_back(reply);
    }
}

fn pop_reply() -> Option<PendingReply> {
    pending_replies().lock().ok()?.pop_front()
}

fn requeue_reply(reply: PendingReply) {
    if let Ok(mut replies) = pending_replies().lock() {
        replies.push_front(reply);
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn set_runtime(change: impl FnOnce(&mut RuntimeStatus)) {
    if let Ok(mut status) = runtime().write() {
        change(&mut status);
    }
}

fn fingerprint(settings: &TelegramBotSettings) -> String {
    format!(
        "{}\0{}\0{:?}\0{}\0{}\0{}",
        settings.enabled,
        settings.token,
        settings.allowed_chat_ids,
        settings.route_mode,
        settings.subscription_id,
        settings.server_tag
    )
}

struct BotTransport {
    client: Client,
    label: String,
}

fn select_vpn_tags(settings: &TelegramBotSettings) -> Result<Vec<String>, String> {
    let available = xray_subscriptions::routing_outbounds()?;
    let mut selected = available
        .into_iter()
        .filter(|item| match settings.route_mode.as_str() {
            "subscription" => item.destination.subscription_id == settings.subscription_id,
            "server" => item.destination.server_tag == settings.server_tag,
            _ => false,
        })
        .map(|item| item.destination.server_tag)
        .collect::<Vec<_>>();
    if selected.is_empty() {
        return Err(if settings.route_mode == "subscription" {
            "В выбранной подписке нет активных серверов".into()
        } else {
            "Выбранный VPN-сервер не найден".into()
        });
    }
    if settings.route_mode == "server" {
        selected.truncate(1);
    }
    Ok(selected)
}

fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("Некорректный путь конфигурации")?;
    let temporary = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id()
    ));
    std::fs::write(&temporary, data).map_err(|error| error.to_string())?;
    std::fs::rename(&temporary, path).map_err(|error| error.to_string())
}

fn patch_shared_transport_configs(
    inbound_bytes: &[u8], routing_bytes: &[u8], server_tags: &[String], route_mode: &str,
) -> Result<(Vec<u8>, Vec<u8>, String), String> {
    if server_tags.is_empty() {
        return Err("Для Telegram-бота не выбран ни один VPN-сервер".into());
    }

    let mut inbound: Value =
        serde_json::from_slice(inbound_bytes).map_err(|error| format!("Ошибка 03_inbounds.json: {error}"))?;
    let inbounds = inbound
        .as_object_mut()
        .ok_or("03_inbounds.json должен содержать объект")?
        .entry("inbounds")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or("Поле inbounds должно быть массивом")?;
    inbounds.retain(|item| item.get("tag").and_then(Value::as_str) != Some(TELEGRAM_INBOUND_TAG));
    inbounds.push(json!({
        "tag": TELEGRAM_INBOUND_TAG,
        "listen": "127.0.0.1",
        "port": TELEGRAM_SOCKS_PORT,
        "protocol": "socks",
        "settings": { "udp": true }
    }));

    let mut routing: Value =
        serde_json::from_slice(routing_bytes).map_err(|error| format!("Ошибка 05_routing.json: {error}"))?;
    let root = routing
        .as_object_mut()
        .ok_or("05_routing.json должен содержать объект")?;
    let routing_section = root
        .entry("routing")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("Поле routing должно быть объектом")?;

    let (label, route_rule) = if route_mode == "subscription" {
        let balancers = routing_section
            .entry("balancers")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("Поле routing.balancers должно быть массивом")?;
        balancers.retain(|item| item.get("tag").and_then(Value::as_str) != Some(TELEGRAM_BALANCER_TAG));
        balancers.push(json!({
            "tag": TELEGRAM_BALANCER_TAG,
            "selector": server_tags,
            "fallbackTag": "block",
            "strategy": { "type": "random" }
        }));
        (
            format!("VPN · общий Xray · подписка · {} серверов", server_tags.len()),
            json!({
                "type": "field",
                "ruleTag": TELEGRAM_RULE_TAG,
                "inboundTag": [TELEGRAM_INBOUND_TAG],
                "balancerTag": TELEGRAM_BALANCER_TAG
            }),
        )
    } else {
        if let Some(balancers) = routing_section.get_mut("balancers").and_then(Value::as_array_mut) {
            balancers.retain(|item| item.get("tag").and_then(Value::as_str) != Some(TELEGRAM_BALANCER_TAG));
        }
        (
            "VPN · общий Xray · выбранный сервер".into(),
            json!({
                "type": "field",
                "ruleTag": TELEGRAM_RULE_TAG,
                "inboundTag": [TELEGRAM_INBOUND_TAG],
                "outboundTag": server_tags[0]
            }),
        )
    };
    let rules = routing_section
        .entry("rules")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or("Поле routing.rules должно быть массивом")?;
    rules.retain(|item| item.get("ruleTag").and_then(Value::as_str) != Some(TELEGRAM_RULE_TAG));
    rules.insert(0, route_rule);

    if route_mode == "subscription" {
        let observatory = root
            .entry("observatory")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or("Поле observatory должно быть объектом")?;
        observatory
            .entry("probeUrl")
            .or_insert_with(|| json!("https://api.telegram.org"));
        observatory.entry("probeInterval").or_insert_with(|| json!("30s"));
        observatory.entry("enableConcurrency").or_insert_with(|| json!(true));
        let selectors = observatory
            .entry("subjectSelector")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("Поле observatory.subjectSelector должно быть массивом")?;
        for tag in server_tags {
            if !selectors.iter().any(|item| item.as_str() == Some(tag)) {
                selectors.push(Value::String(tag.clone()));
            }
        }
    }

    Ok((
        serde_json::to_vec_pretty(&inbound).map_err(|error| error.to_string())?,
        serde_json::to_vec_pretty(&routing).map_err(|error| error.to_string())?,
        label,
    ))
}

fn strip_shared_transport_configs(
    inbound_bytes: &[u8], routing_bytes: &[u8], available_tags: &[String],
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut inbound: Value =
        serde_json::from_slice(inbound_bytes).map_err(|error| format!("Ошибка 03_inbounds.json: {error}"))?;
    if let Some(inbounds) = inbound.get_mut("inbounds").and_then(Value::as_array_mut) {
        inbounds.retain(|item| item.get("tag").and_then(Value::as_str) != Some(TELEGRAM_INBOUND_TAG));
    }

    let mut routing: Value =
        serde_json::from_slice(routing_bytes).map_err(|error| format!("Ошибка 05_routing.json: {error}"))?;
    if let Some(section) = routing.get_mut("routing").and_then(Value::as_object_mut) {
        if let Some(rules) = section.get_mut("rules").and_then(Value::as_array_mut) {
            rules.retain(|item| item.get("ruleTag").and_then(Value::as_str) != Some(TELEGRAM_RULE_TAG));
        }
        if let Some(balancers) = section.get_mut("balancers").and_then(Value::as_array_mut) {
            balancers.retain(|item| item.get("tag").and_then(Value::as_str) != Some(TELEGRAM_BALANCER_TAG));
            for balancer in balancers {
                if let Some(selectors) = balancer.get_mut("selector").and_then(Value::as_array_mut) {
                    selectors.retain(|selector| {
                        selector
                            .as_str()
                            .is_some_and(|selector| available_tags.iter().any(|tag| tag.starts_with(selector)))
                    });
                }
            }
        }
    }
    if let Some(selectors) = routing
        .get_mut("observatory")
        .and_then(Value::as_object_mut)
        .and_then(|observatory| observatory.get_mut("subjectSelector"))
        .and_then(Value::as_array_mut)
    {
        selectors.retain(|selector| {
            selector
                .as_str()
                .is_some_and(|selector| available_tags.iter().any(|tag| tag.starts_with(selector)))
        });
    }
    Ok((
        serde_json::to_vec_pretty(&inbound).map_err(|error| error.to_string())?,
        serde_json::to_vec_pretty(&routing).map_err(|error| error.to_string())?,
    ))
}

async fn cleanup_shared_transport(state: &AppState) -> Result<(), String> {
    let core = state.core.read().map_err(|error| error.to_string())?.clone();
    if core.name != "xray" {
        return Ok(());
    }
    let inbound_path = PathBuf::from(&core.conf_dir).join("03_inbounds.json");
    let routing_path = PathBuf::from(&core.conf_dir).join("05_routing.json");
    let available_tags = xray_subscriptions::routing_outbounds()?
        .into_iter()
        .map(|item| item.destination.server_tag)
        .collect::<Vec<_>>();
    let _guard = state.app_config_lock.lock().await;
    let old_inbound = std::fs::read(&inbound_path).map_err(|error| error.to_string())?;
    let old_routing = std::fs::read(&routing_path).map_err(|error| error.to_string())?;
    let (new_inbound, new_routing) = strip_shared_transport_configs(&old_inbound, &old_routing, &available_tags)?;
    if new_inbound == old_inbound && new_routing == old_routing {
        return Ok(());
    }
    if let Err(error) =
        atomic_write(&inbound_path, &new_inbound).and_then(|_| atomic_write(&routing_path, &new_routing))
    {
        let _ = atomic_write(&inbound_path, &old_inbound);
        let _ = atomic_write(&routing_path, &old_routing);
        return Err(error);
    }
    if let Err(error) = controller::run_init_command(state, &["restart"]).await {
        let _ = atomic_write(&inbound_path, &old_inbound);
        let _ = atomic_write(&routing_path, &old_routing);
        let _ = controller::run_init_command(state, &["restart"]).await;
        return Err(format!("Не удалось убрать транспорт Telegram: {error}"));
    }
    Ok(())
}

async fn configure_shared_transport(state: &AppState, settings: &TelegramBotSettings) -> Result<String, String> {
    let core = state.core.read().map_err(|error| error.to_string())?.clone();
    if core.name != "xray" {
        return Err("VPN для Telegram-бота требует активное ядро Xray".into());
    }
    let inbound_path = PathBuf::from(&core.conf_dir).join("03_inbounds.json");
    let routing_path = PathBuf::from(&core.conf_dir).join("05_routing.json");
    let server_tags = select_vpn_tags(settings)?;
    let _guard = state.app_config_lock.lock().await;
    let old_inbound = std::fs::read(&inbound_path).map_err(|error| error.to_string())?;
    let old_routing = std::fs::read(&routing_path).map_err(|error| error.to_string())?;
    let (new_inbound, new_routing, label) =
        patch_shared_transport_configs(&old_inbound, &old_routing, &server_tags, &settings.route_mode)?;

    if new_inbound != old_inbound || new_routing != old_routing {
        let written = atomic_write(&inbound_path, &new_inbound).and_then(|_| atomic_write(&routing_path, &new_routing));
        if let Err(error) = written {
            let _ = atomic_write(&inbound_path, &old_inbound);
            let _ = atomic_write(&routing_path, &old_routing);
            return Err(error);
        }
        if let Err(error) = controller::run_init_command(state, &["restart"]).await {
            let _ = atomic_write(&inbound_path, &old_inbound);
            let _ = atomic_write(&routing_path, &old_routing);
            let _ = controller::run_init_command(state, &["restart"]).await;
            return Err(format!("Xray не принял транспорт Telegram: {error}"));
        }
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    while TcpStream::connect(("127.0.0.1", TELEGRAM_SOCKS_PORT)).await.is_err() {
        if tokio::time::Instant::now() >= deadline {
            return Err("SOCKS-транспорт Telegram не запустился за 12 секунд".into());
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    Ok(label)
}

async fn create_transport(state: &AppState, settings: &TelegramBotSettings) -> Result<BotTransport, String> {
    if settings.route_mode == "direct" {
        let client = Client::builder()
            .user_agent("XKeen-UI Telegram Bot")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(POLL_TIMEOUT_SECONDS + 15))
            .build()
            .map_err(|error| error.to_string())?;
        return Ok(BotTransport {
            client,
            label: "Прямое подключение".into(),
        });
    }

    let label = configure_shared_transport(state, settings).await?;

    let client = Client::builder()
        .user_agent("XKeen-UI Telegram Bot")
        .proxy(Proxy::all(format!("socks5h://127.0.0.1:{TELEGRAM_SOCKS_PORT}")).map_err(|error| error.to_string())?)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(POLL_TIMEOUT_SECONDS + 15))
        .build()
        .map_err(|error| error.to_string())?;
    Ok(BotTransport { client, label })
}

async fn telegram_call(client: &Client, token: &str, method: &str, payload: Value) -> Result<Value, String> {
    let response = client
        .post(format!("{API_ROOT}/bot{token}/{method}"))
        .json(&payload)
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = response.status();
    let body: Value = response.json().await.map_err(|error| error.to_string())?;
    if !status.is_success() || body.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(body
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("Telegram API вернул ошибку")
            .to_string());
    }
    Ok(body.get("result").cloned().unwrap_or(Value::Null))
}

async fn send_text(client: &Client, token: &str, chat_id: i64, text: &str) -> Result<(), String> {
    let text = truncate_utf8(text, MAX_MESSAGE_CHARS);
    telegram_call(
        client,
        token,
        "sendMessage",
        json!({ "chat_id": chat_id, "text": text, "disable_web_page_preview": true }),
    )
    .await
    .map(|_| ())
}

fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", text[..end].trim_end())
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn escape_html_limited(text: &str, max_bytes: usize) -> String {
    let mut output = String::new();
    for character in text.chars() {
        let escaped = match character {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            character => character.to_string(),
        };
        if output.len() + escaped.len() > max_bytes {
            break;
        }
        output.push_str(&escaped);
    }
    output
}

fn command_name(text: &str) -> &str {
    text.split_whitespace()
        .next()
        .unwrap_or("/help")
        .split('@')
        .next()
        .unwrap_or("/help")
}

fn command_icon(command: &str) -> &'static str {
    match command {
        "/status" => "🟢",
        "/system" => "📊",
        "/connections" => "🌐",
        "/devices" | "/device" => "📱",
        "/subscriptions" => "📦",
        "/servers" => "🚀",
        "/routes" => "🧭",
        "/firewall" => "🛡",
        "/plugins" => "🧩",
        "/configs" => "⚙️",
        "/backups" => "💾",
        "/schedule" => "🕒",
        "/core" => "⚡",
        "/logs" => "📋",
        "/service" | "/refresh" => "🔄",
        "/panel" => "🖥",
        "/whoami" => "👤",
        "/reboot" => "🔌",
        _ => "✨",
    }
}

fn response_icon(command: &str, raw: &str) -> &'static str {
    let normalized = raw.to_lowercase();
    if normalized.starts_with("ошибка")
        || normalized.starts_with("не удалось")
        || normalized.contains("не выполнена")
        || normalized.contains("не изменён")
    {
        "❌"
    } else if normalized.starts_with("команда выполнена")
        || normalized.contains("успешно")
        || normalized.contains("обновлены")
        || normalized.contains("обновлён")
    {
        "✅"
    } else {
        command_icon(command)
    }
}

fn rich_text(command: &str, raw: &str) -> String {
    let mut lines = raw.lines();
    let title = lines.next().unwrap_or("XKeen");
    let icon = response_icon(command, raw);
    let mut output = format!("{} <b>{}</b>", icon, escape_html(title));

    if matches!(command, "/logs" | "/connections") {
        let body = lines.collect::<Vec<_>>().join("\n");
        if !body.trim().is_empty() {
            output.push_str("\n\n<pre>");
            output.push_str(&escape_html(&body));
            output.push_str("</pre>");
        }
    } else {
        for line in lines {
            output.push('\n');
            if line.trim().is_empty() {
                continue;
            }
            if let Some((command, description)) = line.split_once(" — ")
                && command.trim_start().starts_with('/')
            {
                output.push_str(&format!(
                    "<code>{}</code> — {}",
                    escape_html(command.trim()),
                    escape_html(description)
                ));
            } else if let Some((label, value)) = line.split_once(": ")
                && label.chars().count() <= 40
            {
                output.push_str(&format!("<b>{}:</b> {}", escape_html(label), escape_html(value)));
            } else {
                output.push_str(&escape_html(line));
            }
        }
    }

    if output.len() <= MAX_MESSAGE_CHARS {
        return output;
    }

    let header = format!("{} <b>{}</b>\n\n<pre>", icon, escape_html(&truncate_utf8(title, 120)));
    let footer = "\n…</pre>";
    let budget = MAX_MESSAGE_CHARS.saturating_sub(header.len() + footer.len());
    format!("{header}{}{footer}", escape_html_limited(raw, budget))
}

fn callback_button(text: &str, command: &str) -> Value {
    json!({ "text": text, "callback_data": command })
}

fn url_button(text: &str, url: &str) -> Value {
    json!({ "text": text, "url": url })
}

fn reply_keyboard(command: &str, settings: &TelegramBotSettings) -> Value {
    let key = command_name(command);
    let refresh_command = if key == "/logs" {
        let mut parts = command.split_whitespace().skip(1);
        let kind = match parts.next() {
            Some("access") => "access",
            _ => "error",
        };
        let count = parts
            .next()
            .and_then(|value| value.parse::<usize>().ok())
            .unwrap_or(20)
            .clamp(1, 80);
        format!("/logs {kind} {count}")
    } else {
        key.to_string()
    };
    let mut rows = match key {
        "/start" | "/help" | "/commands" => vec![
            vec![
                callback_button("🟢 Статус", "/status"),
                callback_button("📊 Система", "/system"),
            ],
            vec![
                callback_button("🌐 Соединения", "/connections"),
                callback_button("📱 Устройства", "/devices"),
            ],
            vec![
                callback_button("📦 Подписки", "/subscriptions"),
                callback_button("🧭 Маршруты", "/routes"),
            ],
            vec![
                callback_button("🛡 Фаервол", "/firewall"),
                callback_button("📋 Журнал", "/logs error 20"),
            ],
            vec![callback_button("🔄 Сервис", "/service"), callback_button("⚡ Ядро", "/core")],
        ],
        "/status" => vec![
            vec![
                callback_button("🔄 Обновить", "/status"),
                callback_button("📊 Ресурсы", "/system"),
            ],
            vec![
                callback_button("⚙️ Управление", "/service"),
                callback_button("⚡ Ядро", "/core"),
            ],
        ],
        "/system" => vec![vec![
            callback_button("🔄 Обновить", "/system"),
            callback_button("🌐 Соединения", "/connections"),
        ]],
        "/connections" => vec![vec![
            callback_button("🔄 Обновить", "/connections"),
            callback_button("📱 Устройства", "/devices"),
        ]],
        "/devices" | "/device" => vec![vec![
            callback_button("🔄 Обновить", "/devices"),
            callback_button("🧭 Маршруты", "/routes"),
        ]],
        "/subscriptions" => vec![
            vec![callback_button("🔄 Обновить все", "/refresh all")],
            vec![
                callback_button("🚀 Серверы", "/servers"),
                callback_button("🧭 Маршруты", "/routes"),
            ],
        ],
        "/servers" => vec![vec![
            callback_button("📦 Подписки", "/subscriptions"),
            callback_button("🧭 Маршруты", "/routes"),
        ]],
        "/routes" => vec![vec![
            callback_button("🔄 Обновить", "/routes"),
            callback_button("🚀 Серверы", "/servers"),
        ]],
        "/firewall" => vec![vec![
            callback_button("🔄 Обновить", "/firewall"),
            callback_button("🌐 Соединения", "/connections"),
        ]],
        "/logs" => vec![
            vec![
                callback_button("⚠️ Ошибки", "/logs error 20"),
                callback_button("🌐 Доступ", "/logs access 20"),
            ],
            vec![callback_button("🔄 Обновить", &refresh_command)],
        ],
        "/service" => vec![
            vec![
                callback_button("▶️ Запустить", "/service start"),
                callback_button("🔄 Перезапустить", "/service restart"),
            ],
            vec![
                callback_button("⏹ Остановить", "/service stop"),
                callback_button("🟢 Статус", "/status"),
            ],
        ],
        "/core" => vec![
            vec![
                callback_button("⚡ Xray", "/core xray"),
                callback_button("🌊 Mihomo", "/core mihomo"),
            ],
            vec![callback_button("🟢 Статус", "/status")],
        ],
        "/configs" | "/backups" | "/plugins" | "/schedule" => {
            vec![vec![callback_button("🔄 Обновить", key)]]
        }
        _ => Vec::new(),
    };

    if settings.panel_url.starts_with("http://") || settings.panel_url.starts_with("https://") {
        rows.push(vec![url_button("🖥 Открыть панель", &settings.panel_url)]);
    }
    if !matches!(key, "/start" | "/help" | "/commands") {
        rows.push(vec![callback_button("⌂ Главное меню", "/help")]);
    }
    json!({ "inline_keyboard": rows })
}

fn reply_payload(chat_id: i64, command: &str, raw: &str, settings: &TelegramBotSettings) -> Value {
    let key = command_name(command);
    json!({
        "chat_id": chat_id,
        "text": rich_text(key, raw),
        "parse_mode": "HTML",
        "disable_web_page_preview": true,
        "reply_markup": reply_keyboard(command, settings),
    })
}

async fn send_reply(
    client: &Client, token: &str, chat_id: i64, command: &str, raw: &str, settings: &TelegramBotSettings,
) -> Result<(), String> {
    telegram_call(
        client,
        token,
        "sendMessage",
        reply_payload(chat_id, command, raw, settings),
    )
    .await
    .map(|_| ())
}

async fn edit_reply(
    client: &Client, token: &str, chat_id: i64, message_id: i64, command: &str, raw: &str,
    settings: &TelegramBotSettings,
) -> Result<(), String> {
    let mut payload = reply_payload(chat_id, command, raw, settings);
    payload["message_id"] = json!(message_id);
    telegram_call(client, token, "editMessageText", payload)
        .await
        .map(|_| ())
}

async fn answer_callback(client: &Client, token: &str, callback_id: &str, text: &str) -> Result<(), String> {
    telegram_call(
        client,
        token,
        "answerCallbackQuery",
        json!({ "callback_query_id": callback_id, "text": text, "cache_time": 0 }),
    )
    .await
    .map(|_| ())
}

fn command_list() -> Value {
    json!([
        {"command":"status","description":"Состояние XKeen и ядра"},
        {"command":"system","description":"CPU, RAM, сеть и uptime"},
        {"command":"connections","description":"Активные соединения и последние запросы"},
        {"command":"devices","description":"Устройства из журнала трафика"},
        {"command":"subscriptions","description":"Подписки и серверы"},
        {"command":"servers","description":"Доступные VPN-серверы"},
        {"command":"routes","description":"Текущие правила маршрутизации"},
        {"command":"device","description":"Маршрут устройства: VPN, напрямую или блок"},
        {"command":"firewall","description":"Статус и правила фаервола"},
        {"command":"plugins","description":"Установленные плагины"},
        {"command":"configs","description":"Файлы конфигурации Xray/XKeen"},
        {"command":"backups","description":"Резервные копии конфигураций"},
        {"command":"schedule","description":"Расписание перезагрузки"},
        {"command":"core","description":"Просмотр или переключение ядра"},
        {"command":"logs","description":"Последние строки журнала"},
        {"command":"service","description":"Запуск, остановка или перезапуск"},
        {"command":"refresh","description":"Обновить подписки"},
        {"command":"panel","description":"Открыть веб-панель"},
        {"command":"whoami","description":"Показать Chat ID"},
        {"command":"help","description":"Все команды"}
    ])
}

fn help_text() -> &'static str {
    "Управление XKeen\n\n/status — сервис и активное ядро\n/system — CPU, RAM, сеть, uptime\n/connections [число] — соединения и запросы\n/devices — устройства из access.log\n/subscriptions — подписки\n/servers — VPN-серверы\n/routes — маршруты\n/device IP — маршрут устройства\n/device IP vpn|direct|block|clear — изменить маршрут\n/device IP subscription ID — выбрать подписку\n/device IP server TAG — выбрать сервер\n/firewall — провайдер и правила\n/plugins — плагины\n/configs — конфигурационные файлы\n/backups — резервные копии\n/schedule — расписание перезагрузки\n/logs [error|access] [строк] — журнал\n/core [xray|mihomo] — ядро\n/service start|stop|restart — управление XKeen\n/refresh all|ID — обновить подписки\n/panel — ссылка на веб-панель\n/whoami — текущий Chat ID\n/reboot CONFIRM — перезагрузить роутер\n/help — эта справка"
}

fn format_bytes(value: u64) -> String {
    const UNITS: [&str; 5] = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
    let mut value = value as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{} {}", value as u64, UNITS[unit])
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

fn read_system_summary() -> String {
    let uptime = std::fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|text| text.split_whitespace().next()?.parse::<f64>().ok())
        .unwrap_or_default() as u64;
    let mem = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let field = |name: &str| {
        mem.lines()
            .find(|line| line.starts_with(name))
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0)
            * 1024
    };
    let total = field("MemTotal:");
    let available = field("MemAvailable:");
    let load = std::fs::read_to_string("/proc/loadavg").unwrap_or_default();
    let network = std::fs::read_to_string("/proc/net/dev")
        .unwrap_or_default()
        .lines()
        .skip(2)
        .filter_map(|line| {
            let (_, values) = line.split_once(':')?;
            let values = values.split_whitespace().collect::<Vec<_>>();
            Some((
                values.first()?.parse::<u64>().ok()?,
                values.get(8)?.parse::<u64>().ok()?,
            ))
        })
        .fold((0_u64, 0_u64), |sum, row| (sum.0 + row.0, sum.1 + row.1));
    format!(
        "Система\nUptime: {} дн. {:02}:{:02}\nLoad: {}\nRAM: {} / {}\nСеть с запуска: ↓ {} · ↑ {}",
        uptime / 86_400,
        (uptime % 86_400) / 3600,
        (uptime % 3600) / 60,
        load.split_whitespace().take(3).collect::<Vec<_>>().join(" / "),
        format_bytes(total.saturating_sub(available)),
        format_bytes(total),
        format_bytes(network.0),
        format_bytes(network.1)
    )
}

fn tail_file(path: &str, count: usize) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .rev()
        .take(count.min(80))
        .map(str::to_string)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect()
}

fn subscriptions_summary() -> String {
    match xray_subscriptions::telegram_catalog() {
        Ok(catalog) => {
            let rows = catalog["subscriptions"].as_array().cloned().unwrap_or_default();
            let mut text = format!("Подписки: {}\n", rows.len());
            for row in rows.iter().take(30) {
                let mark = if row["enabled"].as_bool() == Some(true) {
                    "●"
                } else {
                    "○"
                };
                text.push_str(&format!(
                    "{mark} {} · {} серверов{}\n",
                    row["name"].as_str().unwrap_or("Без имени"),
                    row["nodeCount"].as_u64().unwrap_or(0),
                    row["lastError"].as_str().map(|_| " · ошибка").unwrap_or("")
                ));
            }
            text
        }
        Err(error) => format!("Не удалось прочитать подписки: {error}"),
    }
}

fn servers_summary() -> String {
    match xray_subscriptions::telegram_catalog() {
        Ok(catalog) => {
            let rows = catalog["servers"].as_array().cloned().unwrap_or_default();
            let mut text = format!("VPN-серверы: {}\n", rows.len());
            for row in rows.iter().take(50) {
                text.push_str(&format!(
                    "• {} / {}\n",
                    row["subscriptionName"].as_str().unwrap_or("Подписка"),
                    row["serverName"].as_str().unwrap_or("Сервер")
                ));
            }
            text
        }
        Err(error) => format!("Не удалось прочитать серверы: {error}"),
    }
}

fn routes_summary() -> String {
    let value = std::fs::read_to_string("/opt/etc/xkeen-ui/xray-routes.json")
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({"routes": []}));
    let routes = value["routes"].as_array().cloned().unwrap_or_default();
    let mut text = format!("Маршруты: {}\n", routes.len());
    for route in routes.iter().take(40) {
        text.push_str(&format!(
            "{} {} → {}\n",
            if route["enabled"].as_bool() == Some(true) {
                "●"
            } else {
                "○"
            },
            route["name"].as_str().unwrap_or("Без имени"),
            route["serverTag"]
                .as_str()
                .filter(|value| !value.is_empty())
                .or_else(|| route["subscriptionId"].as_str())
                .unwrap_or("DIRECT")
        ));
    }
    text
}

async fn firewall_summary() -> String {
    let provider = if Command::new("nft").arg("list").arg("ruleset").output().await.is_ok() {
        "nftables"
    } else if Command::new("ufw").arg("status").output().await.is_ok() {
        "ufw"
    } else {
        "iptables"
    };
    let output = Command::new("iptables-save").output().await.ok();
    let rules = output
        .as_ref()
        .map(|output| {
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter(|line| line.starts_with("-A "))
                .count()
        })
        .unwrap_or(0);
    format!("Фаервол\nПровайдер: {provider}\nПравил IPv4: {rules}\nПодробное редактирование доступно в веб-панели.")
}

fn plugins_summary() -> String {
    let root = PathBuf::from("/opt/etc/xkeen/plugins");
    let mut rows = Vec::new();
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let manifest = std::fs::read_to_string(entry.path().join("manifest.json"))
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok());
            if let Some(manifest) = manifest {
                rows.push(format!(
                    "{} {} · {}",
                    if manifest["enabled"].as_bool() == Some(true) {
                        "●"
                    } else {
                        "○"
                    },
                    manifest["name"].as_str().unwrap_or("Плагин"),
                    manifest["version"].as_str().unwrap_or("—")
                ));
            }
        }
    }
    format!("Плагины: {}\n{}", rows.len(), rows.join("\n"))
}

fn directory_summary(title: &str, directories: &[&str], extensions: &[&str]) -> String {
    let mut rows = Vec::new();
    for directory in directories {
        if let Ok(entries) = std::fs::read_dir(directory) {
            for entry in entries.flatten() {
                let path = entry.path();
                let extension = path.extension().and_then(|value| value.to_str()).unwrap_or_default();
                if path.is_file() && (extensions.is_empty() || extensions.contains(&extension)) {
                    let size = entry.metadata().map(|value| value.len()).unwrap_or(0);
                    rows.push(format!(
                        "• {} · {}",
                        path.file_name().unwrap_or_default().to_string_lossy(),
                        format_bytes(size)
                    ));
                }
            }
        }
    }
    rows.sort();
    format!(
        "{title}: {}\n{}",
        rows.len(),
        if rows.is_empty() {
            "Нет файлов".into()
        } else {
            rows.into_iter().take(60).collect::<Vec<_>>().join("\n")
        }
    )
}

fn schedule_summary(settings: &TelegramBotSettings, state: &AppState) -> String {
    let app = state.settings.read().ok();
    let schedule = app.as_ref().map(|value| &value.reboot_schedule);
    let timezone = app.as_ref().map(|value| value.log.timezone).unwrap_or_default();
    let days = schedule
        .map(|value| {
            value
                .weekdays
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    format!(
        "Расписание роутера\nСостояние: {}\nВремя: {} (UTC{:+})\nДни ISO: {}\nУведомления бота: {}",
        if schedule.is_some_and(|value| value.enabled) {
            "включено"
        } else {
            "выключено"
        },
        schedule.map(|value| value.time.as_str()).unwrap_or("—"),
        timezone,
        if days.is_empty() { "—" } else { &days },
        if settings.notify_service_events {
            "включены"
        } else {
            "выключены"
        }
    )
}

fn connection_summary(limit: usize) -> String {
    let count = ["/proc/net/nf_conntrack", "/proc/net/ip_conntrack"]
        .into_iter()
        .find_map(|path| std::fs::read_to_string(path).ok())
        .map(|text| text.lines().count())
        .unwrap_or(0);
    let lines = tail_file(&crate::types::access_log_path(), limit.clamp(1, 30));
    format!(
        "Активные соединения: {count}\n\nПоследние запросы:\n{}",
        if lines.is_empty() {
            "Нет данных".into()
        } else {
            lines.join("\n")
        }
    )
}

fn device_summary() -> String {
    let mut devices = std::collections::BTreeSet::new();
    for line in tail_file(&crate::types::access_log_path(), 80) {
        for word in line.split_whitespace() {
            let candidate = word.trim_matches(|character: char| !character.is_ascii_digit() && character != '.');
            if candidate.starts_with("192.168.") {
                devices.insert(candidate.to_string());
            }
        }
    }
    format!(
        "Устройства в последних запросах: {}\n{}",
        devices.len(),
        devices
            .into_iter()
            .map(|value| format!("• {value}"))
            .collect::<Vec<_>>()
            .join("\n")
    )
}

async fn control_action(state: &AppState, action: &str, core: &str) -> String {
    let response = controller::post_control(
        State(state.clone()),
        Json(controller::ControlReq {
            action: action.into(),
            core: core.into(),
        }),
    )
    .await
    .into_response();
    let body = match to_bytes(response.into_body(), 128 * 1024).await {
        Ok(body) => body,
        Err(error) => return format!("Ошибка ответа: {error}"),
    };
    let value = serde_json::from_slice::<Value>(&body).unwrap_or_default();
    if value["success"].as_bool() == Some(true) {
        "Команда выполнена".into()
    } else {
        format!("Ошибка: {}", value["error"].as_str().unwrap_or("операция не выполнена"))
    }
}

async fn service_action(state: &AppState, action: &str) -> String {
    let action = match action {
        "start" => "start",
        "stop" => "stop",
        "restart" => "hardRestart",
        _ => return "Использование: /service start|stop|restart".into(),
    };
    control_action(state, action, "").await
}

async fn device_action(state: &AppState, settings: &TelegramBotSettings, arguments: Vec<&str>) -> String {
    let Some(query) = arguments.first().copied() else {
        return "Использование: /device IP [vpn|direct|block|clear|subscription ID|server TAG]".into();
    };
    let action = arguments.get(1).copied().unwrap_or("status");
    if action == "status" {
        return match xray_routing::device_route_for_source(query) {
            Ok(Some(route)) => format!(
                "Устройство {query}\nМаршрут: {}\nИсточники: {}\nНазначение: {}",
                route.name,
                route.source.join(", "),
                if route.destination_type == "server" {
                    route.server_tag
                } else if route.destination_type == "subscription" {
                    format!("подписка {}", route.subscription_id)
                } else {
                    route.destination_type
                }
            ),
            Ok(None) => xray_routing::default_route_description()
                .map(|summary| format!("Устройство {query}: отдельный маршрут не задан\n{summary}"))
                .unwrap_or_else(|error| format!("Не удалось определить маршрут: {error}")),
            Err(error) => format!("Не удалось определить маршрут: {error}"),
        };
    }
    let (destination_type, target) = match action {
        "vpn" if settings.route_mode == "subscription" && !settings.subscription_id.is_empty() => {
            ("subscription", settings.subscription_id.as_str())
        }
        "vpn" => {
            return "Для команды vpn сначала выберите подписку для Telegram-бота или укажите: /device IP subscription ID".into();
        }
        "subscription" | "server" => {
            let target = arguments.get(2..).unwrap_or_default().join(" ");
            if target.trim().is_empty() {
                return format!(
                    "Укажите {} после команды",
                    if action == "server" {
                        "тег сервера"
                    } else {
                        "ID подписки"
                    }
                );
            }
            return match xray_routing::configure_device_route(state, query, action, &target).await {
                Ok(Some(route)) => format!("Маршрут устройства обновлён: {} → {}", route.name, target),
                Ok(None) => "Маршрут устройства удалён".into(),
                Err(error) => format!("Маршрут не изменён: {error}"),
            };
        }
        "direct" | "block" | "clear" => (action, ""),
        _ => return "Использование: /device IP [vpn|direct|block|clear|subscription ID|server TAG]".into(),
    };
    match xray_routing::configure_device_route(state, query, destination_type, target).await {
        Ok(Some(route)) => format!(
            "Маршрут устройства обновлён: {} → {}",
            route.name, route.destination_type
        ),
        Ok(None) => "Отдельный маршрут устройства удалён".into(),
        Err(error) => format!("Маршрут не изменён: {error}"),
    }
}

fn command_ack(text: &str) -> Option<&'static str> {
    let parts = text.split_whitespace().collect::<Vec<_>>();
    let command = parts.first()?.split('@').next()?;
    let argument = parts.get(1).copied().unwrap_or_default();
    match command {
        "/refresh" => Some("⏳ Обновляю подписки и маршруты…"),
        "/service" if matches!(argument, "start" | "stop" | "restart") => {
            Some("⏳ Выполняю команду управления сервисом…")
        }
        "/core" if matches!(argument, "xray" | "mihomo") => Some("⏳ Переключаю ядро…"),
        "/reboot" if argument == "CONFIRM" => Some("⏳ Отправляю команду перезагрузки…"),
        "/device" if parts.len() >= 3 => Some("⏳ Применяю маршрут устройства…"),
        _ => None,
    }
}

async fn execute_command(state: &AppState, settings: &TelegramBotSettings, text: &str, chat_id: i64) -> String {
    let mut parts = text.split_whitespace();
    let command = parts.next().unwrap_or("/help").split('@').next().unwrap_or("/help");
    match command {
        "/start" | "/help" | "/commands" => help_text().into(),
        "/whoami" => format!("Ваш Chat ID: {chat_id}"),
        "/status" => {
            let core = state
                .core
                .read()
                .map(|core| core.name.clone())
                .unwrap_or_else(|_| "unknown".into());
            let pids = controller::get_pid(&core);
            format!(
                "XKeen\nЯдро: {core}\nСостояние: {}\nPID: {}\nТранспорт бота: {}",
                if pids.is_empty() {
                    "остановлен"
                } else {
                    "работает"
                },
                pids.iter().map(ToString::to_string).collect::<Vec<_>>().join(", "),
                runtime()
                    .read()
                    .map(|value| value.transport.clone())
                    .unwrap_or_default()
            )
        }
        "/system" => read_system_summary(),
        "/connections" => connection_summary(parts.next().and_then(|value| value.parse().ok()).unwrap_or(10)),
        "/devices" => device_summary(),
        "/subscriptions" => subscriptions_summary(),
        "/servers" => servers_summary(),
        "/routes" => routes_summary(),
        "/device" => device_action(state, settings, parts.collect()).await,
        "/firewall" => firewall_summary().await,
        "/plugins" => plugins_summary(),
        "/configs" => directory_summary(
            "Конфигурации",
            &[crate::types::XRAY_CONF_DIR, crate::types::XKEEN_CONF_DIR],
            &["json", "yaml", "yml", "lst"],
        ),
        "/backups" => directory_summary(
            "Резервные копии",
            &["/opt/etc/xkeen/backups", "/opt/etc/xkeen-ui/backups", "/opt/var/backups/xkeen"],
            &[],
        ),
        "/schedule" => schedule_summary(settings, state),
        "/core" => {
            let requested = parts.next().unwrap_or_default();
            if matches!(requested, "xray" | "mihomo") {
                let current = state.core.read().map(|core| core.name.clone()).unwrap_or_default();
                if current == requested {
                    format!("Ядро {requested} уже выбрано")
                } else {
                    control_action(state, "switchCore", requested).await
                }
            } else {
                let current = state.core.read().map(|core| core.name.clone()).unwrap_or_default();
                format!("Активное ядро: {current}\nПереключение: /core xray или /core mihomo")
            }
        }
        "/logs" => {
            let kind = parts.next().unwrap_or("error");
            let count = parts
                .next()
                .and_then(|value| value.parse::<usize>().ok())
                .unwrap_or(30)
                .clamp(1, 80);
            let path = if kind == "access" {
                crate::types::access_log_path()
            } else {
                crate::types::error_log_path()
            };
            let lines = tail_file(&path, count);
            format!(
                "{} · последние {count} строк\n{}",
                if kind == "access" { "access.log" } else { "error.log" },
                if lines.is_empty() {
                    "Журнал пуст".into()
                } else {
                    lines.join("\n")
                }
            )
        }
        "/service" => service_action(state, parts.next().unwrap_or("")).await,
        "/refresh" => {
            let id = parts.next().filter(|value| *value != "all");
            match xray_subscriptions::refresh_selected(state, id).await {
                Ok(updated) => format!("Подписки обновлены: {updated}"),
                Err(error) => format!("Ошибка обновления: {error}"),
            }
        }
        "/panel" => {
            if settings.panel_url.is_empty() {
                "Укажите публичный или локальный адрес панели в настройках Telegram-бота.".into()
            } else {
                format!("Веб-панель XKeen:\n{}", settings.panel_url)
            }
        }
        "/reboot" if parts.next() == Some("CONFIRM") => match crate::scheduled_reboot::reboot_router().await {
            Ok(()) => "Команда перезагрузки отправлена роутеру".into(),
            Err(error) => format!("Перезагрузка не выполнена: {error}"),
        },
        "/reboot" => "Для подтверждения отправьте: /reboot CONFIRM".into(),
        _ => "Неизвестная команда. Используйте /help".into(),
    }
}

async fn run_session(state: AppState, settings: TelegramBotSettings) -> Result<(), String> {
    let expected = fingerprint(&settings);
    let transport = create_transport(&state, &settings).await?;
    let me = telegram_call(&transport.client, &settings.token, "getMe", json!({})).await?;
    let username = me["username"].as_str().unwrap_or("bot").to_string();
    telegram_call(
        &transport.client,
        &settings.token,
        "setMyCommands",
        json!({ "commands": command_list(), "language_code": "ru" }),
    )
    .await?;
    set_runtime(|runtime| {
        runtime.running = true;
        runtime.bot_username = username;
        runtime.transport = transport.label.clone();
        runtime.last_error = None;
    });

    while let Some(reply) = pop_reply() {
        if let Err(error) = send_reply(
            &transport.client,
            &settings.token,
            reply.chat_id,
            &reply.command,
            &reply.text,
            &settings,
        )
        .await
        {
            requeue_reply(reply);
            return Err(format!("Не удалось доставить сохранённый ответ: {error}"));
        }
    }

    let mut offset = load_update_offset(&settings.token);
    let initial_core = state.core.read().map(|core| core.name.clone()).unwrap_or_default();
    let mut service_running = !controller::get_pid(&initial_core).is_empty();
    loop {
        let current = state
            .settings
            .read()
            .map(|value| value.telegram_bot.clone())
            .unwrap_or_default();
        if fingerprint(&current) != expected {
            return Ok(());
        }
        let updates = telegram_call(
            &transport.client,
            &settings.token,
            "getUpdates",
            json!({
                "offset": offset,
                "timeout": POLL_TIMEOUT_SECONDS,
                "allowed_updates": ["message", "callback_query"]
            }),
        )
        .await?;
        for update in updates.as_array().cloned().unwrap_or_default() {
            offset = update["update_id"].as_i64().unwrap_or(offset) + 1;
            store_update_offset(&settings.token, offset);

            if let Some(callback) = update.get("callback_query") {
                let callback_id = callback["id"].as_str().unwrap_or_default();
                let chat_id = callback["message"]["chat"]["id"].as_i64();
                let message_id = callback["message"]["message_id"].as_i64();
                let command = callback["data"].as_str().unwrap_or_default().trim();
                let (Some(chat_id), Some(message_id)) = (chat_id, message_id) else {
                    let _ = answer_callback(
                        &transport.client,
                        &settings.token,
                        callback_id,
                        "Сообщение уже недоступно",
                    )
                    .await;
                    continue;
                };
                set_runtime(|runtime| runtime.last_update_at = Some(now()));
                if !settings.allowed_chat_ids.contains(&chat_id) {
                    let _ = answer_callback(&transport.client, &settings.token, callback_id, "Нет доступа").await;
                    set_runtime(|runtime| runtime.rejected_messages = runtime.rejected_messages.saturating_add(1));
                    continue;
                }
                if !command.starts_with('/') {
                    let _ =
                        answer_callback(&transport.client, &settings.token, callback_id, "Неизвестное действие").await;
                    continue;
                }

                let _ = answer_callback(
                    &transport.client,
                    &settings.token,
                    callback_id,
                    if command_ack(command).is_some() {
                        "Выполняю…"
                    } else {
                        "Обновляю…"
                    },
                )
                .await;
                let response = execute_command(&state, &settings, command, chat_id).await;
                if let Err(edit_error) = edit_reply(
                    &transport.client,
                    &settings.token,
                    chat_id,
                    message_id,
                    command,
                    &response,
                    &settings,
                )
                .await
                    && !edit_error.contains("message is not modified")
                {
                    send_reply(
                        &transport.client,
                        &settings.token,
                        chat_id,
                        command,
                        &response,
                        &settings,
                    )
                    .await?;
                }
                continue;
            }

            let message = &update["message"];
            let Some(chat_id) = message["chat"]["id"].as_i64() else {
                continue;
            };
            let Some(text) = message["text"].as_str() else { continue };
            set_runtime(|runtime| runtime.last_update_at = Some(now()));
            if !settings.allowed_chat_ids.contains(&chat_id) {
                if text
                    .split_whitespace()
                    .next()
                    .is_some_and(|command| command.split('@').next() == Some("/whoami"))
                {
                    let _ = send_text(
                        &transport.client,
                        &settings.token,
                        chat_id,
                        &format!("Ваш Chat ID: {chat_id}\nДобавьте его в настройках XKeen."),
                    )
                    .await;
                }
                set_runtime(|runtime| runtime.rejected_messages = runtime.rejected_messages.saturating_add(1));
                continue;
            }
            if let Some(ack) = command_ack(text.trim()) {
                send_text(&transport.client, &settings.token, chat_id, ack).await?;
            }
            let command = text.trim();
            let response = execute_command(&state, &settings, command, chat_id).await;
            if let Err(error) = send_reply(
                &transport.client,
                &settings.token,
                chat_id,
                command,
                &response,
                &settings,
            )
            .await
            {
                queue_reply(PendingReply {
                    chat_id,
                    command: command.to_string(),
                    text: response,
                });
                return Err(format!("Ответ сохранён до переподключения Telegram: {error}"));
            }
        }
        if settings.notify_service_events {
            let core = state.core.read().map(|core| core.name.clone()).unwrap_or_default();
            let current_running = !controller::get_pid(&core).is_empty();
            if current_running != service_running {
                service_running = current_running;
                let message = if current_running {
                    format!("XKeen: ядро {core} запущено")
                } else {
                    format!("XKeen: ядро {core} остановлено")
                };
                for chat_id in &settings.allowed_chat_ids {
                    let _ = send_reply(
                        &transport.client,
                        &settings.token,
                        *chat_id,
                        "/status",
                        &message,
                        &settings,
                    )
                    .await;
                }
            }
        }
    }
}

async fn supervisor(state: AppState) {
    let mut unused_transport_cleaned = false;
    loop {
        let settings = state
            .settings
            .read()
            .map(|value| value.telegram_bot.clone())
            .unwrap_or_default();
        let shared_transport_required =
            settings.enabled && !settings.token.is_empty() && settings.route_mode != "direct";
        if !shared_transport_required && !unused_transport_cleaned {
            match cleanup_shared_transport(&state).await {
                Ok(()) => unused_transport_cleaned = true,
                Err(error) => set_runtime(|runtime| runtime.last_error = Some(error)),
            }
        } else if shared_transport_required {
            unused_transport_cleaned = false;
        }
        if !settings.enabled || settings.token.is_empty() {
            set_runtime(|runtime| {
                runtime.running = false;
                runtime.transport.clear();
                if unused_transport_cleaned {
                    runtime.last_error = None;
                }
            });
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        if let Err(error) = run_session(state.clone(), settings).await {
            set_runtime(|runtime| {
                runtime.running = false;
                runtime.last_error = Some(error);
            });
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    }
}

pub fn spawn(state: AppState) {
    tokio::spawn(supervisor(state));
}

pub async fn get_status(State(state): State<AppState>) -> Json<Value> {
    let settings = state
        .settings
        .read()
        .map(|value| value.telegram_bot.clone())
        .unwrap_or_default();
    let catalog = xray_subscriptions::telegram_catalog()
        .unwrap_or_else(|error| json!({ "error": error, "subscriptions": [], "servers": [] }));
    let runtime = runtime().read().map(|value| value.clone()).unwrap_or_default();
    Json(json!({
        "success": true,
        "enabled": settings.enabled,
        "tokenConfigured": !settings.token.is_empty(),
        "runtime": runtime,
        "catalog": catalog,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestRequest {
    #[serde(default)]
    token: String,
    #[serde(default)]
    route_mode: String,
    #[serde(default)]
    subscription_id: String,
    #[serde(default)]
    server_tag: String,
    #[serde(default)]
    chat_id: Option<i64>,
}

pub async fn post_test(State(state): State<AppState>, Json(request): Json<TestRequest>) -> Json<Value> {
    let mut settings = state
        .settings
        .read()
        .map(|value| value.telegram_bot.clone())
        .unwrap_or_default();
    if !request.token.trim().is_empty() {
        settings.token = request.token.trim().to_string();
    }
    if !request.route_mode.is_empty() {
        settings.route_mode = request.route_mode;
        settings.subscription_id = request.subscription_id;
        settings.server_tag = request.server_tag;
    }
    if settings.token.is_empty() {
        return Json(json!({ "success": false, "error": "Сначала укажите токен" }));
    }
    let transport = match create_transport(&state, &settings).await {
        Ok(transport) => transport,
        Err(error) => return Json(json!({ "success": false, "error": error })),
    };
    match telegram_call(&transport.client, &settings.token, "getMe", json!({})).await {
        Ok(me) => {
            if let Some(chat_id) = request.chat_id
                && let Err(error) = send_reply(
                    &transport.client,
                    &settings.token,
                    chat_id,
                    "/help",
                    "XKeen подключён\nТест Telegram-бота выполнен успешно. Команды и быстрые действия доступны ниже.",
                    &settings,
                )
                .await
            {
                return Json(json!({ "success": false, "error": error }));
            }
            Json(json!({ "success": true, "username": me["username"], "transport": transport.label }))
        }
        Err(error) => Json(json!({ "success": false, "error": error })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_menu_covers_operational_sections() {
        let commands = command_list();
        let names = commands
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["command"].as_str())
            .collect::<Vec<_>>();
        for expected in [
            "status",
            "system",
            "connections",
            "subscriptions",
            "routes",
            "device",
            "firewall",
            "plugins",
            "service",
            "panel",
        ] {
            assert!(names.contains(&expected), "missing /{expected}");
        }
    }

    #[test]
    fn message_is_capped_without_breaking_unicode() {
        let text = "Я".repeat(MAX_MESSAGE_CHARS + 50);
        let shortened = truncate_utf8(&text, MAX_MESSAGE_CHARS);
        assert!(shortened.len() <= MAX_MESSAGE_CHARS + '…'.len_utf8());
        assert!(shortened.ends_with('…'));
    }

    #[test]
    fn rich_reply_escapes_user_visible_values_and_formats_labels() {
        let reply = rich_text("/status", "XKeen <router>\nСостояние: работает & отвечает");
        assert!(reply.starts_with("🟢 <b>XKeen &lt;router&gt;</b>"));
        assert!(reply.contains("<b>Состояние:</b> работает &amp; отвечает"));
        assert!(!reply.contains("<router>"));
    }

    #[test]
    fn help_keyboard_exposes_navigation_and_panel_link() {
        let settings = TelegramBotSettings {
            panel_url: "https://router.example/panel".into(),
            ..Default::default()
        };
        let keyboard = reply_keyboard("/help", &settings);
        let encoded = keyboard.to_string();
        assert!(encoded.contains("/status"));
        assert!(encoded.contains("/connections"));
        assert!(encoded.contains("/subscriptions"));
        assert!(encoded.contains("https://router.example/panel"));
    }

    #[test]
    fn command_arguments_keep_their_contextual_keyboard() {
        let settings = TelegramBotSettings::default();
        let keyboard = reply_keyboard("/logs access 20", &settings).to_string();
        assert!(keyboard.contains("/logs access 20"));
        assert!(keyboard.contains("/logs error 20"));
        assert_eq!(command_name("/status@xkeen_bot now"), "/status");
    }

    #[test]
    fn rich_payload_uses_html_and_inline_keyboard() {
        let payload = reply_payload(
            42,
            "/system",
            "Система\nRAM: 12 < 24 МБ",
            &TelegramBotSettings::default(),
        );
        assert_eq!(payload["parse_mode"], "HTML");
        assert_eq!(payload["disable_web_page_preview"], true);
        assert!(payload["text"].as_str().unwrap().contains("&lt;"));
        assert!(payload["reply_markup"]["inline_keyboard"].is_array());
    }

    #[test]
    fn fingerprint_changes_with_vpn_target() {
        let mut settings = TelegramBotSettings {
            enabled: true,
            token: "1:abcdefghijklmnopqrstuvwxyz".into(),
            ..Default::default()
        };
        let direct = fingerprint(&settings);
        settings.route_mode = "server".into();
        settings.server_tag = "server-a".into();
        assert_ne!(direct, fingerprint(&settings));
    }

    #[test]
    fn disruptive_commands_receive_immediate_acknowledgement() {
        assert!(command_ack("/refresh").is_some());
        assert!(command_ack("/refresh all").is_some());
        assert!(command_ack("/service restart").is_some());
        assert!(command_ack("/core mihomo").is_some());
        assert!(command_ack("/reboot CONFIRM").is_some());
        assert!(command_ack("/device 192.168.1.55 block").is_some());
        assert!(command_ack("/service").is_none());
        assert!(command_ack("/status").is_none());
    }

    #[test]
    fn shared_transport_uses_existing_xray_and_exact_servers() {
        let inbound = br#"{"inbounds":[{"tag":"redirect","port":1181}]}"#;
        let routing = br#"{
            "observatory":{"subjectSelector":["existing"]},
            "routing":{
                "rules":[{"type":"field","outboundTag":"direct"}],
                "balancers":[{"tag":"existing","selector":["old"]}]
            }
        }"#;
        let tags = vec!["subscription · Latvia".to_string(), "subscription · Germany".to_string()];
        let (inbound, routing, label) =
            patch_shared_transport_configs(inbound, routing, &tags, "subscription").unwrap();
        let inbound: Value = serde_json::from_slice(&inbound).unwrap();
        let routing: Value = serde_json::from_slice(&routing).unwrap();

        assert!(
            inbound["inbounds"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| { item["tag"] == TELEGRAM_INBOUND_TAG && item["port"] == TELEGRAM_SOCKS_PORT })
        );
        assert_eq!(routing["routing"]["rules"][0]["ruleTag"], TELEGRAM_RULE_TAG);
        assert_eq!(routing["routing"]["balancers"][1]["selector"], json!(tags));
        assert_eq!(routing["routing"]["rules"][1]["outboundTag"], "direct");
        assert_eq!(label, "VPN · общий Xray · подписка · 2 серверов");
    }

    #[test]
    fn disabled_bot_removes_transport_and_stale_observatory_selectors() {
        let inbound = br#"{"inbounds":[{"tag":"redirect"},{"tag":"xkeen-ui-telegram"}]}"#;
        let routing = r#"{"observatory":{"subjectSelector":["VPN · NL","removed"]},"routing":{"rules":[{"ruleTag":"xkeen-ui:telegram-bot"},{"outboundTag":"direct"}],"balancers":[{"tag":"xkeen-ui:telegram-bot"},{"tag":"auto","selector":["VPN ·","removed"]}]}}"#;
        let (inbound, routing) =
            strip_shared_transport_configs(inbound, routing.as_bytes(), &["VPN · NL".into()]).unwrap();
        let inbound: Value = serde_json::from_slice(&inbound).unwrap();
        let routing: Value = serde_json::from_slice(&routing).unwrap();
        assert_eq!(inbound["inbounds"].as_array().unwrap().len(), 1);
        assert_eq!(routing["routing"]["rules"].as_array().unwrap().len(), 1);
        assert_eq!(routing["routing"]["balancers"].as_array().unwrap().len(), 1);
        assert_eq!(routing["routing"]["balancers"][0]["selector"], json!(["VPN ·"]));
        assert_eq!(routing["observatory"]["subjectSelector"], json!(["VPN · NL"]));
    }
}
