use crate::logger::log;
use crate::types::{ApiResponse, AppState};
use axum::Json;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::process::Command;
use url::Url;
use uuid::Uuid;

const STORE_PATH: &str = "/opt/etc/xkeen-ui/xray-subscriptions.json";
const CACHE_DIR: &str = "/opt/etc/xkeen-ui/xray-subscriptions";
const GENERATED_PATH: &str = "/opt/etc/xray/configs/04_subscriptions.json";
const XRAY_CONFIG_DIR: &str = "/opt/etc/xray/configs";
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MIN_INTERVAL_MINUTES: u32 = 5;
const MAX_INTERVAL_MINUTES: u32 = 43_200;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct XraySubscription {
    pub id: String,
    pub name: String,
    pub url: String,
    pub enabled: bool,
    /// Locally managed collection. Its cache is never replaced by refreshes.
    pub manual: bool,
    pub interval_minutes: u32,
    pub update_on_startup: bool,
    pub user_agent: String,
    pub headers: HashMap<String, String>,
    pub include: String,
    pub exclude: String,
    pub tag_prefix: String,
    /// Prefixes used by Xray selectors/balancers. When several targets are
    /// selected, the outbound is cloned for every target.
    pub targets: Vec<String>,
    /// Stable node tags which must not be emitted into the generated config.
    pub disabled_nodes: HashSet<String>,
    /// Per-node target override. Missing entry means "inherit targets".
    pub node_targets: HashMap<String, Vec<String>>,
    pub source_file: Option<String>,
    pub last_updated: Option<u64>,
    pub last_error: Option<String>,
    pub node_count: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingDestination {
    pub subscription_id: String,
    pub subscription_name: String,
    pub server_tag: String,
    pub server_name: String,
    pub health_tag: String,
}

#[derive(Clone, Debug)]
pub(crate) struct RoutingOutbound {
    pub destination: RoutingDestination,
    pub outbound: Value,
}

impl Default for XraySubscription {
    fn default() -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: "subscription".into(),
            url: String::new(),
            enabled: true,
            manual: false,
            interval_minutes: 720,
            update_on_startup: true,
            user_agent: "Xray/26.11.9".into(),
            headers: HashMap::new(),
            include: String::new(),
            exclude: String::new(),
            tag_prefix: String::new(),
            targets: Vec::new(),
            disabled_nodes: HashSet::new(),
            node_targets: HashMap::new(),
            source_file: None,
            last_updated: None,
            last_error: None,
            node_count: 0,
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct SubscriptionStore {
    subscriptions: Vec<XraySubscription>,
    ignored_legacy_files: HashSet<String>,
}

#[derive(Deserialize)]
pub struct SubscriptionQuery {
    id: Option<String>,
}

#[derive(Deserialize)]
pub struct RefreshRequest {
    #[serde(default)]
    id: Option<String>,
}

#[derive(Deserialize)]
pub struct ManualNodesRequest {
    #[serde(default)]
    subscription_id: Option<String>,
    #[serde(default = "default_manual_name")]
    name: String,
    links: String,
    #[serde(default)]
    targets: Vec<String>,
}

#[derive(Deserialize)]
pub struct DeleteNodeQuery {
    id: Option<String>,
    tag: Option<String>,
}

fn default_manual_name() -> String {
    "Ручные серверы".into()
}

fn response<T: Serialize>(success: bool, error: Option<String>, data: Option<T>) -> Response {
    Json(ApiResponse { success, error, data }).into_response()
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn load_store() -> Result<SubscriptionStore, String> {
    let mut store = match std::fs::read_to_string(STORE_PATH) {
        Ok(text) => serde_json::from_str(&text).map_err(|e| format!("Ошибка чтения подписок: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SubscriptionStore::default()),
        Err(e) => Err(format!("Ошибка чтения подписок: {e}")),
    }?;
    for imported in discover_legacy_subscriptions() {
        let Some(path) = imported.source_file.as_ref() else {
            continue;
        };
        if !store.ignored_legacy_files.contains(path)
            && !store
                .subscriptions
                .iter()
                .any(|item| item.source_file.as_ref() == Some(path))
        {
            store.subscriptions.push(imported);
        }
    }
    Ok(store)
}

fn discover_legacy_subscriptions() -> Vec<XraySubscription> {
    let Ok(entries) = std::fs::read_dir(XRAY_CONFIG_DIR) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if !entry.file_type().ok()?.is_file()
                || !name.ends_with(".json")
                || !name.to_ascii_lowercase().contains("subscription")
                || path == Path::new(GENERATED_PATH)
            {
                return None;
            }
            legacy_subscription_from_path(&path)
        })
        .collect()
}

fn legacy_subscription_from_path(path: &Path) -> Option<XraySubscription> {
    let bytes = std::fs::read(path).ok()?;
    let nodes = parse_cached_outbounds(&bytes).ok()?;
    let path_text = path.to_string_lossy().into_owned();
    let modified = std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_secs();
    Some(XraySubscription {
        id: format!("legacy-{:x}", md5::compute(path_text.as_bytes())),
        name: path.file_stem()?.to_string_lossy().replace('_', " "),
        url: String::new(),
        enabled: true,
        manual: false,
        interval_minutes: 720,
        update_on_startup: false,
        user_agent: "Xray/26.11.9".into(),
        headers: HashMap::new(),
        include: String::new(),
        exclude: String::new(),
        tag_prefix: String::new(),
        targets: Vec::new(),
        disabled_nodes: HashSet::new(),
        node_targets: HashMap::new(),
        source_file: Some(path_text),
        last_updated: Some(modified),
        last_error: None,
        node_count: nodes.len(),
    })
}

fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("Некорректный путь")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id()
    ));
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn save_store(store: &SubscriptionStore) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    atomic_write(Path::new(STORE_PATH), &bytes)
}

fn validate_subscription(sub: &mut XraySubscription) -> Result<(), String> {
    sub.name = sub.name.trim().to_string();
    sub.url = sub.url.trim().to_string();
    sub.tag_prefix = sub.tag_prefix.trim().to_string();
    sub.targets = normalize_targets(std::mem::take(&mut sub.targets))?;
    let mut node_targets = HashMap::new();
    for (tag, targets) in std::mem::take(&mut sub.node_targets) {
        let tag = tag.trim().to_string();
        if tag.is_empty() || tag.len() > 256 || tag.contains(['\r', '\n']) {
            return Err("Некорректное имя сервера в назначениях".into());
        }
        node_targets.insert(tag, normalize_targets(targets)?);
    }
    sub.node_targets = node_targets;
    sub.disabled_nodes = std::mem::take(&mut sub.disabled_nodes)
        .into_iter()
        .map(|tag| tag.trim().to_string())
        .filter(|tag| !tag.is_empty())
        .collect();
    if sub.id.trim().is_empty() {
        sub.id = Uuid::new_v4().to_string();
    }
    if sub.name.is_empty() {
        return Err("Название подписки не задано".into());
    }
    if sub.url.is_empty() && sub.source_file.is_none() && !sub.manual {
        return Err("URL подписки не задан".into());
    }
    if !sub.url.is_empty() {
        let url = Url::parse(&sub.url).map_err(|_| "Некорректный URL подписки")?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err("Поддерживаются только HTTP/HTTPS подписки".into());
        }
    }
    if !(MIN_INTERVAL_MINUTES..=MAX_INTERVAL_MINUTES).contains(&sub.interval_minutes) {
        return Err(format!(
            "Интервал должен быть {MIN_INTERVAL_MINUTES}–{MAX_INTERVAL_MINUTES} минут"
        ));
    }
    for key in sub.headers.keys() {
        if key.trim().is_empty() || key.contains(['\r', '\n']) {
            return Err("Некорректное имя HTTP-заголовка".into());
        }
    }
    Ok(())
}

fn normalize_targets(targets: Vec<String>) -> Result<Vec<String>, String> {
    let mut result = Vec::new();
    for target in targets {
        let target = target.trim().to_string();
        if target.is_empty() {
            continue;
        }
        if target.len() > 96 || target.contains(['\r', '\n']) {
            return Err("Некорректная группа маршрутизации".into());
        }
        if !result.contains(&target) {
            result.push(target);
        }
    }
    if result.len() > 32 {
        return Err("Для одной подписки можно выбрать не более 32 групп".into());
    }
    Ok(result)
}

fn collect_selector_targets(value: &Value, output: &mut HashSet<String>) {
    match value {
        Value::Object(map) => {
            for (key, value) in map {
                if matches!(key.as_str(), "selector" | "subjectSelector")
                    && let Some(items) = value.as_array()
                {
                    for item in items.iter().filter_map(Value::as_str) {
                        let item = item.trim();
                        if !item.is_empty() {
                            output.insert(item.to_string());
                        }
                    }
                }
                collect_selector_targets(value, output);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_selector_targets(item, output);
            }
        }
        _ => {}
    }
}

fn discover_routing_targets(store: &SubscriptionStore) -> Vec<String> {
    let mut targets = HashSet::new();
    if let Ok(entries) = std::fs::read_dir(XRAY_CONFIG_DIR) {
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if !entry.file_type().is_ok_and(|kind| kind.is_file())
                || path.extension().and_then(|v| v.to_str()) != Some("json")
            {
                continue;
            }
            if let Ok(bytes) = std::fs::read(path)
                && let Ok(value) = serde_json::from_slice::<Value>(&bytes)
            {
                collect_selector_targets(&value, &mut targets);
            }
        }
    }
    for subscription in &store.subscriptions {
        targets.extend(subscription.targets.iter().cloned());
        for node_targets in subscription.node_targets.values() {
            targets.extend(node_targets.iter().cloned());
        }
    }
    let mut targets: Vec<_> = targets.into_iter().collect();
    targets.sort_by_key(|target| target.to_lowercase());
    targets
}

pub async fn get_subscriptions() -> Response {
    match load_store() {
        Ok(store) => {
            let targets = discover_routing_targets(&store);
            response(
                true,
                None,
                Some(json!({ "subscriptions": store.subscriptions, "targets": targets })),
            )
        }
        Err(e) => response::<Value>(false, Some(e), None),
    }
}

fn parse_cached_outbounds(bytes: &[u8]) -> Result<Vec<Value>, String> {
    let value: Value = serde_json::from_slice(bytes).map_err(|e| format!("Ошибка чтения кэша подписки: {e}"))?;
    value
        .get("outbounds")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "В кэше подписки отсутствует массив outbounds".into())
}

/// Возвращает реальные outbound-объекты одной подписки для проверки через
/// существующий `/api/healthcheck`. Полный список не включается в основной GET,
/// чтобы не передавать конфигурации всех узлов при каждом открытии менеджера.
pub async fn get_subscription_nodes(Query(query): Query<SubscriptionQuery>) -> Response {
    let Some(id) = query.id.filter(|id| !id.trim().is_empty()) else {
        return response::<Value>(false, Some("Не указан id".into()), None);
    };
    let store = match load_store() {
        Ok(store) => store,
        Err(e) => return response::<Value>(false, Some(e), None),
    };
    let Some(subscription) = store.subscriptions.iter().find(|sub| sub.id == id) else {
        return response::<Value>(false, Some("Подписка не найдена".into()), None);
    };
    let source = subscription
        .source_file
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| cache_path(&id));
    let bytes = match std::fs::read(&source) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return response::<Value>(
                false,
                Some("Кэш подписки отсутствует — сначала обновите её".into()),
                None,
            );
        }
        Err(e) => return response::<Value>(false, Some(format!("Ошибка чтения кэша подписки: {e}")), None),
    };
    match parse_cached_outbounds(&bytes) {
        Ok(nodes) => response(true, None, Some(json!({ "id": id, "nodes": nodes }))),
        Err(e) => response::<Value>(false, Some(e), None),
    }
}

fn append_nodes_with_unique_tags(existing: &mut Vec<Value>, added: Vec<Value>) -> Vec<String> {
    let mut used: HashSet<String> = existing
        .iter()
        .filter_map(|node| node.get("tag").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mut added_tags = Vec::new();
    for mut node in added {
        let requested = node
            .get("tag")
            .and_then(Value::as_str)
            .unwrap_or("Ручной сервер")
            .to_string();
        let mut tag = requested.clone();
        let mut suffix = 2;
        while !used.insert(tag.clone()) {
            tag = format!("{requested} ({suffix})");
            suffix += 1;
        }
        if let Some(object) = node.as_object_mut() {
            object.insert("tag".into(), Value::String(tag.clone()));
        }
        added_tags.push(tag);
        existing.push(node);
    }
    added_tags
}

pub async fn post_subscription_nodes(
    State(state): State<AppState>, Json(request): Json<ManualNodesRequest>,
) -> Response {
    if request.links.trim().is_empty() {
        return response::<Value>(false, Some("Вставьте хотя бы одну ссылку сервера".into()), None);
    }
    if request.links.len() > MAX_BODY_BYTES {
        return response::<Value>(false, Some("Список серверов слишком большой".into()), None);
    }
    let name = request.name.trim();
    if name.is_empty() || name.len() > 96 || name.contains(['\r', '\n']) {
        return response::<Value>(false, Some("Некорректное название группы".into()), None);
    }
    let targets = match normalize_targets(request.targets) {
        Ok(targets) => targets,
        Err(error) => return response::<Value>(false, Some(error), None),
    };

    let _guard = state.app_config_lock.lock().await;
    let mut store = match load_store() {
        Ok(store) => store,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    let selected_index = request
        .subscription_id
        .as_deref()
        .and_then(|id| store.subscriptions.iter().position(|item| item.id == id));
    let existing_index = store
        .subscriptions
        .iter()
        .position(|item| item.manual && item.name.eq_ignore_ascii_case(name));
    if selected_index.is_none()
        && existing_index.is_none()
        && store
            .subscriptions
            .iter()
            .any(|item| item.name.eq_ignore_ascii_case(name))
    {
        return response::<Value>(
            false,
            Some("Это название уже используется подпиской — выберите другое".into()),
            None,
        );
    }
    let index = if let Some(index) = selected_index.or(existing_index) {
        if !store.subscriptions[index].manual {
            return response::<Value>(
                false,
                Some("Ручные серверы можно добавлять только в локальную группу".into()),
                None,
            );
        }
        index
    } else {
        let subscription = XraySubscription {
            name: name.to_string(),
            manual: true,
            update_on_startup: false,
            ..Default::default()
        };
        store.subscriptions.push(subscription);
        store.subscriptions.len() - 1
    };

    let parsed = match parse_subscription(request.links.as_bytes(), &store.subscriptions[index]) {
        Ok(nodes) => nodes,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    let id = store.subscriptions[index].id.clone();
    let mut nodes = std::fs::read(cache_path(&id))
        .ok()
        .and_then(|bytes| parse_cached_outbounds(&bytes).ok())
        .unwrap_or_default();
    let added_tags = append_nodes_with_unique_tags(&mut nodes, parsed);
    for tag in &added_tags {
        if !targets.is_empty() {
            store.subscriptions[index]
                .node_targets
                .insert(tag.clone(), targets.clone());
        }
    }
    let bytes = match serde_json::to_vec_pretty(&json!({ "outbounds": nodes })) {
        Ok(bytes) => bytes,
        Err(error) => return response::<Value>(false, Some(error.to_string()), None),
    };
    if let Err(error) = atomic_write(&cache_path(&id), &bytes) {
        return response::<Value>(false, Some(error), None);
    }
    store.subscriptions[index].node_count = nodes.len();
    store.subscriptions[index].last_updated = Some(now());
    store.subscriptions[index].last_error = None;
    if let Err(error) = save_store(&store).and_then(|_| rebuild_generated(&store)) {
        return response::<Value>(false, Some(error), None);
    }
    if let Err(error) = restart_xray(&state).await {
        return response::<Value>(false, Some(error), None);
    }
    let routing_targets = discover_routing_targets(&store);
    response(
        true,
        None,
        Some(json!({
            "subscriptions": store.subscriptions,
            "targets": routing_targets,
            "subscription_id": id,
            "added": added_tags.len(),
        })),
    )
}

pub async fn delete_subscription_node(State(state): State<AppState>, Query(query): Query<DeleteNodeQuery>) -> Response {
    let Some(id) = query.id.filter(|value| !value.trim().is_empty()) else {
        return response::<Value>(false, Some("Не указана группа".into()), None);
    };
    let Some(tag) = query.tag.filter(|value| !value.trim().is_empty()) else {
        return response::<Value>(false, Some("Не указан сервер".into()), None);
    };
    let _guard = state.app_config_lock.lock().await;
    let mut store = match load_store() {
        Ok(store) => store,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    let Some(index) = store.subscriptions.iter().position(|item| item.id == id && item.manual) else {
        return response::<Value>(false, Some("Локальная группа не найдена".into()), None);
    };
    let mut nodes = match std::fs::read(cache_path(&id))
        .and_then(|bytes| parse_cached_outbounds(&bytes).map_err(std::io::Error::other))
    {
        Ok(nodes) => nodes,
        Err(error) => return response::<Value>(false, Some(format!("Ошибка чтения серверов: {error}")), None),
    };
    let previous_len = nodes.len();
    nodes.retain(|node| node.get("tag").and_then(Value::as_str) != Some(tag.as_str()));
    if nodes.len() == previous_len {
        return response::<Value>(false, Some("Сервер не найден".into()), None);
    }
    let bytes = match serde_json::to_vec_pretty(&json!({ "outbounds": nodes })) {
        Ok(bytes) => bytes,
        Err(error) => return response::<Value>(false, Some(error.to_string()), None),
    };
    if let Err(error) = atomic_write(&cache_path(&id), &bytes) {
        return response::<Value>(false, Some(error), None);
    }
    store.subscriptions[index].node_count = nodes.len();
    store.subscriptions[index].disabled_nodes.remove(&tag);
    store.subscriptions[index].node_targets.remove(&tag);
    if let Err(error) = save_store(&store).and_then(|_| rebuild_generated(&store)) {
        return response::<Value>(false, Some(error), None);
    }
    if let Err(error) = restart_xray(&state).await {
        return response::<Value>(false, Some(error), None);
    }
    let routing_targets = discover_routing_targets(&store);
    response(
        true,
        None,
        Some(json!({ "subscriptions": store.subscriptions, "targets": routing_targets })),
    )
}

pub async fn post_subscription(State(state): State<AppState>, Json(mut sub): Json<XraySubscription>) -> Response {
    sub.source_file = None;
    if let Err(e) = validate_subscription(&mut sub) {
        return response::<Value>(false, Some(e), None);
    }
    let _guard = state.app_config_lock.lock().await;
    let mut store = match load_store() {
        Ok(v) => v,
        Err(e) => return response::<Value>(false, Some(e), None),
    };
    if store.subscriptions.iter().any(|item| item.name == sub.name) {
        return response::<Value>(false, Some("Подписка с таким названием уже существует".into()), None);
    }
    sub.id = Uuid::new_v4().to_string();
    sub.last_updated = None;
    sub.last_error = None;
    sub.node_count = 0;
    store.subscriptions.push(sub.clone());
    if let Err(e) = save_store(&store) {
        return response::<Value>(false, Some(e), None);
    }
    drop(_guard);
    match refresh_selected(&state, Some(&sub.id)).await {
        Ok(_) => get_subscriptions().await,
        Err(e) => response::<Value>(false, Some(e), None),
    }
}

pub async fn patch_subscription(State(state): State<AppState>, Json(mut sub): Json<XraySubscription>) -> Response {
    let _guard = state.app_config_lock.lock().await;
    let mut store = match load_store() {
        Ok(v) => v,
        Err(e) => return response::<Value>(false, Some(e), None),
    };
    if store
        .subscriptions
        .iter()
        .any(|item| item.id != sub.id && item.name == sub.name)
    {
        return response::<Value>(false, Some("Подписка с таким названием уже существует".into()), None);
    }
    let Some(index) = store.subscriptions.iter().position(|item| item.id == sub.id) else {
        return response::<Value>(false, Some("Подписка не найдена".into()), None);
    };
    sub.source_file = store.subscriptions[index].source_file.clone();
    if !sub.url.trim().is_empty() {
        sub.source_file = None;
    }
    if let Err(e) = validate_subscription(&mut sub) {
        return response::<Value>(false, Some(e), None);
    }
    sub.last_updated = store.subscriptions[index].last_updated;
    sub.last_error = store.subscriptions[index].last_error.clone();
    sub.node_count = store.subscriptions[index].node_count;
    store.subscriptions[index] = sub;
    if let Err(e) = save_store(&store).and_then(|_| rebuild_generated(&store)) {
        return response::<Value>(false, Some(e), None);
    }
    if let Err(e) = restart_xray(&state).await {
        return response::<Value>(false, Some(e), None);
    }
    get_subscriptions().await
}

pub async fn delete_subscription(State(state): State<AppState>, Query(query): Query<SubscriptionQuery>) -> Response {
    let Some(id) = query.id else {
        return response::<Value>(false, Some("Не указан id".into()), None);
    };
    let _guard = state.app_config_lock.lock().await;
    let mut store = match load_store() {
        Ok(v) => v,
        Err(e) => return response::<Value>(false, Some(e), None),
    };
    if let Some(path) = store
        .subscriptions
        .iter()
        .find(|item| item.id == id)
        .and_then(|item| item.source_file.clone())
    {
        store.ignored_legacy_files.insert(path);
    }
    store.subscriptions.retain(|item| item.id != id);
    let _ = std::fs::remove_file(cache_path(&id));
    if let Err(e) = save_store(&store).and_then(|_| rebuild_generated(&store)) {
        return response::<Value>(false, Some(e), None);
    }
    let _ = restart_xray(&state).await;
    get_subscriptions().await
}

pub async fn put_refresh(State(state): State<AppState>, Json(req): Json<RefreshRequest>) -> Response {
    match refresh_selected(&state, req.id.as_deref()).await {
        Ok(count) => response(
            true,
            None,
            Some(json!({ "updated": count, "subscriptions": load_store().unwrap_or_default().subscriptions })),
        ),
        Err(e) => response::<Value>(false, Some(e), None),
    }
}

fn cache_path(id: &str) -> PathBuf {
    Path::new(CACHE_DIR).join(format!("{id}.json"))
}

fn archive_legacy_source(sub: &mut XraySubscription) -> Result<(), String> {
    let Some(source) = sub.source_file.as_deref() else {
        return Ok(());
    };
    let source = Path::new(source);
    if !source.starts_with(XRAY_CONFIG_DIR) {
        return Ok(());
    }
    std::fs::create_dir_all(CACHE_DIR).map_err(|e| e.to_string())?;
    let archive = Path::new(CACHE_DIR).join(format!("legacy-source-{}.json", sub.id));
    if archive.exists() {
        std::fs::remove_file(source).map_err(|e| format!("Не удалось убрать исходный файл: {e}"))?;
    } else {
        std::fs::rename(source, &archive).map_err(|e| format!("Не удалось перенести исходный файл: {e}"))?;
    }
    sub.source_file = Some(archive.to_string_lossy().into_owned());
    Ok(())
}

pub(crate) async fn refresh_selected(state: &AppState, selected_id: Option<&str>) -> Result<usize, String> {
    let _guard = state.app_config_lock.lock().await;
    let mut store = load_store()?;
    let mut updated = 0;
    let mut errors = Vec::new();
    for sub in &mut store.subscriptions {
        if !sub.enabled || sub.manual || selected_id.is_some_and(|id| id != sub.id) {
            continue;
        }
        match fetch_subscription(state, sub).await {
            Ok(outbounds) => {
                let bytes = serde_json::to_vec_pretty(&json!({ "outbounds": outbounds })).map_err(|e| e.to_string())?;
                atomic_write(&cache_path(&sub.id), &bytes)?;
                archive_legacy_source(sub)?;
                sub.node_count = outbounds.len();
                sub.last_updated = Some(now());
                sub.last_error = None;
                updated += 1;
            }
            Err(e) => {
                sub.last_error = Some(e.clone());
                errors.push(format!("{}: {}", sub.name, e));
            }
        }
    }
    save_store(&store)?;
    rebuild_generated(&store)?;
    if updated > 0 {
        restart_xray(state).await?;
    }
    if updated == 0 && !errors.is_empty() {
        return Err(errors.join("; "));
    }
    Ok(updated)
}

pub(crate) fn telegram_catalog() -> Result<Value, String> {
    let store = load_store()?;
    let subscriptions = store
        .subscriptions
        .iter()
        .map(|subscription| {
            json!({
                "id": subscription.id,
                "name": subscription.name,
                "enabled": subscription.enabled,
                "nodeCount": subscription.node_count,
                "lastError": subscription.last_error,
            })
        })
        .collect::<Vec<_>>();
    let servers = routing_destinations()?;
    Ok(json!({ "subscriptions": subscriptions, "servers": servers }))
}

fn rebuild_generated(store: &SubscriptionStore) -> Result<(), String> {
    let mut all = Vec::new();
    let mut used_tags = HashSet::new();
    for subscription in store.subscriptions.iter().filter(|subscription| subscription.enabled) {
        let path = cache_path(&subscription.id);
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let value: Value = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
        if let Some(items) = value.get("outbounds").and_then(Value::as_array) {
            all.extend(apply_routing_assignments(subscription, items, &mut used_tags));
        }
    }
    let bytes = serde_json::to_vec_pretty(&json!({ "outbounds": all })).map_err(|e| e.to_string())?;
    atomic_write(Path::new(GENERATED_PATH), &bytes)
}

/// The routing editor consumes the exact emitted outbound tags, rather than
/// guessing them from subscription names. This keeps destinations stable when
/// a subscription has a custom prefix or per-node routing assignments.
pub fn routing_destinations() -> Result<Vec<RoutingDestination>, String> {
    Ok(routing_outbounds()?.into_iter().map(|item| item.destination).collect())
}

/// Returns the exact emitted outbound objects together with their user-facing
/// destination metadata. Route probes use this instead of accepting arbitrary
/// outbound JSON from the browser.
pub(crate) fn routing_outbounds() -> Result<Vec<RoutingOutbound>, String> {
    let store = load_store()?;
    let mut used_tags = HashSet::new();
    let mut outbounds = Vec::new();
    for subscription in store.subscriptions.iter().filter(|subscription| subscription.enabled) {
        let path = cache_path(&subscription.id);
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let nodes = parse_cached_outbounds(&bytes)?;
        for (node, health_tag) in apply_routing_assignments_with_source(subscription, &nodes, &mut used_tags) {
            let server_tag = node.get("tag").and_then(Value::as_str).unwrap_or_default().to_string();
            if server_tag.is_empty() {
                continue;
            }
            outbounds.push(RoutingOutbound {
                destination: RoutingDestination {
                    subscription_id: subscription.id.clone(),
                    subscription_name: subscription.name.clone(),
                    server_name: server_tag.rsplit(" · ").next().unwrap_or(&server_tag).to_string(),
                    server_tag,
                    health_tag,
                },
                outbound: node,
            });
        }
    }
    Ok(outbounds)
}

fn apply_routing_assignments(
    subscription: &XraySubscription, nodes: &[Value], used_tags: &mut HashSet<String>,
) -> Vec<Value> {
    apply_routing_assignments_with_source(subscription, nodes, used_tags)
        .into_iter()
        .map(|(node, _)| node)
        .collect()
}

fn apply_routing_assignments_with_source(
    subscription: &XraySubscription, nodes: &[Value], used_tags: &mut HashSet<String>,
) -> Vec<(Value, String)> {
    let mut result = Vec::new();
    for node in nodes {
        let original_tag = node.get("tag").and_then(Value::as_str).unwrap_or("PROXY");
        if subscription.disabled_nodes.contains(original_tag) {
            continue;
        }
        let targets = subscription
            .node_targets
            .get(original_tag)
            .unwrap_or(&subscription.targets);
        if targets.is_empty() {
            let mut node = node.clone();
            set_unique_tag(&mut node, original_tag, used_tags);
            result.push((node, original_tag.to_string()));
            continue;
        }
        for target in targets {
            let mut node = node.clone();
            set_unique_tag(&mut node, &format!("{target} · {original_tag}"), used_tags);
            result.push((node, original_tag.to_string()));
        }
    }
    result
}

fn set_unique_tag(node: &mut Value, requested: &str, used_tags: &mut HashSet<String>) {
    let mut tag = requested.to_string();
    let mut suffix = 2;
    while !used_tags.insert(tag.clone()) {
        tag = format!("{requested} ({suffix})");
        suffix += 1;
    }
    if let Some(object) = node.as_object_mut() {
        object.insert("tag".into(), Value::String(tag));
    }
}

async fn fetch_subscription(state: &AppState, sub: &XraySubscription) -> Result<Vec<Value>, String> {
    if let Some(path) = &sub.source_file {
        let bytes = tokio::fs::read(path)
            .await
            .map_err(|e| format!("Ошибка чтения {path}: {e}"))?;
        return parse_subscription(&bytes, sub);
    }
    let mut request = state.http_client.get(&sub.url).header("User-Agent", &sub.user_agent);
    for (name, value) in &sub.headers {
        request = request.header(name, value);
    }
    let response = request.send().await.map_err(|e| format!("Ошибка загрузки: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    if response
        .content_length()
        .is_some_and(|len| len as usize > MAX_BODY_BYTES)
    {
        return Err("Ответ подписки слишком большой".into());
    }
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BODY_BYTES {
        return Err("Ответ подписки слишком большой".into());
    }
    parse_subscription(&bytes, sub)
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let compact: String = input.chars().filter(|c| !c.is_whitespace()).collect();
    for engine in [
        &base64::engine::general_purpose::STANDARD,
        &base64::engine::general_purpose::STANDARD_NO_PAD,
        &base64::engine::general_purpose::URL_SAFE,
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
    ] {
        if let Ok(bytes) = engine.decode(&compact) {
            return Some(bytes);
        }
    }
    None
}

fn parse_subscription(bytes: &[u8], sub: &XraySubscription) -> Result<Vec<Value>, String> {
    let raw = String::from_utf8_lossy(bytes)
        .trim()
        .trim_start_matches('\u{feff}')
        .to_string();
    if raw.is_empty() {
        return Err("Подписка вернула пустой ответ".into());
    }
    if let Ok(value) = serde_json::from_str::<Value>(&raw)
        && let Some(items) = value.get("outbounds").and_then(Value::as_array)
    {
        return finalize_nodes(items.clone(), sub);
    }
    let decoded = decode_base64(&raw)
        .and_then(|v| String::from_utf8(v).ok())
        .filter(|text| text.contains("://"))
        .unwrap_or(raw);
    let mut nodes = Vec::new();
    let mut failures = Vec::new();
    for line in decoded
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
    {
        match parse_uri(line) {
            Ok(node) => nodes.push(node),
            Err(e) => failures.push(e),
        }
    }
    if nodes.is_empty() {
        return Err(failures
            .into_iter()
            .next()
            .unwrap_or_else(|| "Поддерживаемые узлы не найдены".into()));
    }
    finalize_nodes(nodes, sub)
}

fn finalize_nodes(nodes: Vec<Value>, sub: &XraySubscription) -> Result<Vec<Value>, String> {
    let include = if sub.include.trim().is_empty() {
        None
    } else {
        Some(regex_lite::Regex::new(&sub.include).map_err(|e| format!("include: {e}"))?)
    };
    let exclude = if sub.exclude.trim().is_empty() {
        None
    } else {
        Some(regex_lite::Regex::new(&sub.exclude).map_err(|e| format!("exclude: {e}"))?)
    };
    let prefix = if sub.tag_prefix.is_empty() {
        format!("{} · ", sub.name)
    } else {
        sub.tag_prefix.clone()
    };
    let mut used = HashSet::new();
    let mut result = Vec::new();
    for (index, mut node) in nodes.into_iter().enumerate() {
        let old = node.get("tag").and_then(Value::as_str).unwrap_or("PROXY");
        if include.as_ref().is_some_and(|re| !re.is_match(old)) || exclude.as_ref().is_some_and(|re| re.is_match(old)) {
            continue;
        }
        let base = format!("{prefix}{old}");
        let mut tag = base.clone();
        let mut suffix = 2;
        while !used.insert(tag.clone()) {
            tag = format!("{base} ({suffix})");
            suffix += 1;
        }
        if let Some(obj) = node.as_object_mut() {
            obj.insert(
                "tag".into(),
                Value::String(if tag.trim().is_empty() {
                    format!("{}-{}", sub.name, index + 1)
                } else {
                    tag
                }),
            );
        }
        result.push(node);
    }
    if result.is_empty() {
        return Err("После фильтрации не осталось узлов".into());
    }
    Ok(result)
}

fn query(url: &Url, name: &str) -> Option<String> {
    url.query_pairs()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

fn node_tag(url: &Url) -> String {
    url.fragment()
        .map(|value| urlencoding::decode(value).map_or_else(|_| value.to_string(), |decoded| decoded.into_owned()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "PROXY".into())
}

fn stream_settings(url: &Url) -> Value {
    let network = query(url, "type").unwrap_or_else(|| "tcp".into());
    let security = query(url, "security").unwrap_or_else(|| "none".into());
    let mut stream = json!({ "network": network, "security": security, "sockopt": { "mark": 255 } });
    if security == "tls" {
        stream["tlsSettings"] = json!({
            "serverName": query(url, "sni").unwrap_or_else(|| url.host_str().unwrap_or_default().into()),
            "fingerprint": query(url, "fp").unwrap_or_else(|| "chrome".into()),
            "alpn": query(url, "alpn").map(|v| v.split(',').map(str::to_string).collect::<Vec<_>>())
        });
    } else if security == "reality" {
        stream["realitySettings"] = json!({
            "serverName": query(url, "sni").unwrap_or_else(|| url.host_str().unwrap_or_default().into()),
            "fingerprint": query(url, "fp").unwrap_or_else(|| "chrome".into()),
            "publicKey": query(url, "pbk").unwrap_or_default(),
            "shortId": query(url, "sid").unwrap_or_default(),
            "spiderX": query(url, "spx").unwrap_or_default()
        });
    }
    match network.as_str() {
        "ws" => {
            stream["wsSettings"] = json!({ "path": query(url, "path").unwrap_or_else(|| "/".into()), "host": query(url, "host").unwrap_or_default() })
        }
        "grpc" => {
            stream["grpcSettings"] = json!({ "serviceName": query(url, "serviceName").unwrap_or_default(), "multiMode": query(url, "mode").as_deref() == Some("multi") })
        }
        "xhttp" | "splithttp" => {
            stream["xhttpSettings"] = json!({ "path": query(url, "path").unwrap_or_else(|| "/".into()), "host": query(url, "host").unwrap_or_default(), "mode": query(url, "mode").unwrap_or_else(|| "auto".into()) })
        }
        "httpupgrade" => {
            stream["httpupgradeSettings"] = json!({ "path": query(url, "path").unwrap_or_else(|| "/".into()), "host": query(url, "host").unwrap_or_default() })
        }
        "kcp" => {
            stream["kcpSettings"] = json!({ "seed": query(url, "seed").unwrap_or_default(), "header": { "type": query(url, "headerType").unwrap_or_else(|| "none".into()) } })
        }
        _ => {}
    }
    stream
}

fn parse_uri(input: &str) -> Result<Value, String> {
    let scheme = input.split(':').next().unwrap_or_default().to_ascii_lowercase();
    match scheme.as_str() {
        "vmess" => parse_vmess(input),
        "ss" => parse_ss(input),
        "vless" | "trojan" | "hysteria2" | "hy2" => parse_url_node(input, &scheme),
        _ => Err(format!("Неподдерживаемая схема: {scheme}")),
    }
}

fn parse_url_node(input: &str, scheme: &str) -> Result<Value, String> {
    let url = Url::parse(input).map_err(|e| format!("{scheme}: {e}"))?;
    let address = url.host_str().ok_or("Не указан адрес")?;
    let port = url.port_or_known_default().unwrap_or(443);
    let user = url.username();
    if scheme == "vless" {
        return Ok(json!({
            "tag": node_tag(&url), "protocol": "vless",
            "settings": { "address": address, "port": port, "id": user, "encryption": query(&url, "encryption").unwrap_or_else(|| "none".into()), "flow": query(&url, "flow") },
            "streamSettings": stream_settings(&url)
        }));
    }
    if scheme == "trojan" {
        return Ok(json!({
            "tag": node_tag(&url), "protocol": "trojan",
            "settings": { "address": address, "port": port, "password": user },
            "streamSettings": stream_settings(&url)
        }));
    }
    let mut stream = stream_settings(&url);
    stream["security"] = Value::String("tls".into());
    Ok(json!({
        "tag": node_tag(&url), "protocol": "hysteria",
        "settings": { "address": address, "port": port, "version": 2 },
        "streamSettings": { "network": "hysteria", "security": "tls", "tlsSettings": { "serverName": query(&url, "sni").unwrap_or_else(|| address.into()), "allowInsecure": query(&url, "insecure").as_deref() == Some("1") }, "hysteriaSettings": { "auth": user, "version": 2 }, "sockopt": { "mark": 255 } }
    }))
}

fn parse_vmess(input: &str) -> Result<Value, String> {
    let data = decode_base64(input.trim_start_matches("vmess://")).ok_or("Некорректный VMess Base64")?;
    let value: Value = serde_json::from_slice(&data).map_err(|e| format!("VMess JSON: {e}"))?;
    let address = value.get("add").and_then(Value::as_str).ok_or("VMess: нет add")?;
    let port = value
        .get("port")
        .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
        .unwrap_or(443);
    let id = value.get("id").and_then(Value::as_str).ok_or("VMess: нет id")?;
    let net = value.get("net").and_then(Value::as_str).unwrap_or("tcp");
    let security = value
        .get("tls")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("none");
    let mut url = Url::parse(&format!("vmess://{id}@{address}:{port}")).map_err(|e| e.to_string())?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("type", net).append_pair("security", security);
        for (src, dst) in [
            ("sni", "sni"),
            ("host", "host"),
            ("path", "path"),
            ("fp", "fp"),
            ("type", "headerType"),
        ] {
            if let Some(v) = value.get(src).and_then(Value::as_str).filter(|v| !v.is_empty()) {
                q.append_pair(dst, v);
            }
        }
    }
    Ok(json!({
        "tag": value.get("ps").and_then(Value::as_str).unwrap_or("PROXY"), "protocol": "vmess",
        "settings": { "address": address, "port": port, "id": id, "alterId": value.get("aid").and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok())).unwrap_or(0), "security": value.get("scy").and_then(Value::as_str).unwrap_or("auto") },
        "streamSettings": stream_settings(&url)
    }))
}

fn parse_ss(input: &str) -> Result<Value, String> {
    let rest = input.trim_start_matches("ss://");
    let (head, fragment) = rest.split_once('#').unwrap_or((rest, "PROXY"));
    let head = head.split('?').next().unwrap_or(head);
    let decoded = if head.contains('@') {
        head.to_string()
    } else {
        String::from_utf8(decode_base64(head).ok_or("Некорректный SS Base64")?).map_err(|_| "SS не UTF-8")?
    };
    let (userinfo, server) = decoded.rsplit_once('@').ok_or("SS: нет @")?;
    let userinfo = if userinfo.contains(':') {
        userinfo.to_string()
    } else {
        String::from_utf8(decode_base64(userinfo).ok_or("SS userinfo Base64")?).map_err(|_| "SS userinfo не UTF-8")?
    };
    let (method, password) = userinfo.split_once(':').ok_or("SS: нет метода/пароля")?;
    let (address, port) = server.rsplit_once(':').ok_or("SS: нет порта")?;
    let port: u16 = port.parse().map_err(|_| "SS: неверный порт")?;
    Ok(
        json!({ "tag": urlencoding::decode(fragment).unwrap_or_default(), "protocol": "shadowsocks", "settings": { "address": address.trim_matches(['[', ']']), "port": port, "method": method, "password": password }, "streamSettings": { "sockopt": { "mark": 255 } } }),
    )
}

async fn restart_xray(state: &AppState) -> Result<(), String> {
    if state.core.read().unwrap().name != "xray" {
        return Ok(());
    }
    let Some(init) = state.init_file.read().unwrap().clone() else {
        return Ok(());
    };
    let status = Command::new(init)
        .arg("restart")
        .status()
        .await
        .map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("XKeen restart: {status}"))
    }
}

pub fn spawn_scheduler(state: AppState) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        loop {
            let due = load_store()
                .map(|store| {
                    let current = now();
                    store.subscriptions.into_iter().any(|sub| {
                        sub.enabled
                            && !sub.manual
                            && (sub.update_on_startup && sub.last_updated.is_none()
                                || sub.last_updated.is_some_and(|last| {
                                    current.saturating_sub(last) >= u64::from(sub.interval_minutes) * 60
                                }))
                    })
                })
                .unwrap_or(false);
            if due && let Err(e) = refresh_due(&state).await {
                log("WARN", format!("Обновление Xray-подписок: {e}"));
            }
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });
}

async fn refresh_due(state: &AppState) -> Result<usize, String> {
    let current = now();
    let ids: Vec<String> = load_store()?
        .subscriptions
        .into_iter()
        .filter(|sub| {
            sub.enabled
                && !sub.manual
                && (sub.last_updated.is_none()
                    || sub
                        .last_updated
                        .is_some_and(|last| current.saturating_sub(last) >= u64::from(sub.interval_minutes) * 60))
        })
        .map(|sub| sub.id)
        .collect();
    let mut count = 0;
    for id in ids {
        count += refresh_selected(state, Some(&id)).await?;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub() -> XraySubscription {
        XraySubscription {
            name: "main".into(),
            ..Default::default()
        }
    }

    #[test]
    fn validates_imported_file_without_remote_url() {
        let mut subscription = sub();
        subscription.source_file = Some("/opt/etc/xray/configs/05_subscription.json".into());
        assert!(validate_subscription(&mut subscription).is_ok());
        subscription.source_file = None;
        assert!(validate_subscription(&mut subscription).is_err());
    }

    #[test]
    fn validates_manual_collection_without_remote_url() {
        let mut subscription = sub();
        subscription.manual = true;
        assert!(validate_subscription(&mut subscription).is_ok());
    }

    #[test]
    fn appends_manual_nodes_with_stable_unique_tags() {
        let mut existing = vec![json!({"tag":"Ручные серверы · NL","protocol":"vless"})];
        let added = vec![
            json!({"tag":"Ручные серверы · NL","protocol":"vless"}),
            json!({"tag":"Ручные серверы · DE","protocol":"trojan"}),
        ];
        let tags = append_nodes_with_unique_tags(&mut existing, added);
        assert_eq!(tags, vec!["Ручные серверы · NL (2)", "Ручные серверы · DE"]);
        assert_eq!(existing.len(), 3);
    }

    #[test]
    fn imports_existing_subscription_config_file() {
        let directory = std::env::temp_dir().join(format!("xkeen-ui-subscription-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("05_subscription.json");
        std::fs::write(
            &path,
            br#"{"outbounds":[{"tag":"NL","protocol":"vless","settings":{}}]}"#,
        )
        .unwrap();
        let subscription = legacy_subscription_from_path(&path).unwrap();
        assert_eq!(subscription.name, "05 subscription");
        assert_eq!(subscription.node_count, 1);
        assert_eq!(subscription.source_file.as_deref(), path.to_str());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn parses_base64_vless_subscription() {
        let body = base64::engine::general_purpose::STANDARD
            .encode("vless://id@example.com:443?security=reality&sni=example.com&pbk=key&sid=ab#NL\n");
        let nodes = parse_subscription(body.as_bytes(), &sub()).unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0]["tag"], "main · NL");
        assert_eq!(nodes[0]["protocol"], "vless");
    }

    #[test]
    fn decodes_percent_encoded_node_name() {
        let nodes = parse_subscription(
            "vless://id@example.com:443?security=tls#%F0%9F%87%B3%F0%9F%87%B1%20Netherlands".as_bytes(),
            &sub(),
        )
        .unwrap();
        assert_eq!(nodes[0]["tag"], "main · 🇳🇱 Netherlands");
    }

    #[test]
    fn hysteria2_sets_transport_version_for_xray() {
        let nodes = parse_subscription(
            "hysteria2://secret@example.com:443?sni=example.com#HY2".as_bytes(),
            &sub(),
        )
        .unwrap();
        assert_eq!(nodes[0]["settings"]["version"], 2);
        assert_eq!(nodes[0]["streamSettings"]["hysteriaSettings"]["version"], 2);
    }

    #[test]
    fn reads_outbounds_from_subscription_cache() {
        let nodes = parse_cached_outbounds(br#"{"outbounds":[{"tag":"one","protocol":"vless"}]}"#).unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0]["tag"], "one");
    }

    #[test]
    fn parses_vmess_and_filters() {
        let vmess = json!({"v":"2","ps":"DE","add":"host","port":"443","id":"uuid","aid":"0","net":"ws","tls":"tls","host":"host","path":"/ws"});
        let line = format!(
            "vmess://{}",
            base64::engine::general_purpose::STANDARD.encode(vmess.to_string())
        );
        let mut subscription = sub();
        subscription.include = "DE".into();
        assert_eq!(parse_subscription(line.as_bytes(), &subscription).unwrap().len(), 1);
        subscription.exclude = "DE".into();
        assert!(parse_subscription(line.as_bytes(), &subscription).is_err());
    }

    #[test]
    fn preserves_json_outbounds() {
        let body = br#"{"outbounds":[{"tag":"custom","protocol":"freedom"}]}"#;
        let nodes = parse_subscription(body, &sub()).unwrap();
        assert_eq!(nodes[0]["tag"], "main · custom");
    }

    #[test]
    fn assigns_subscription_nodes_to_multiple_routing_targets() {
        let mut subscription = sub();
        subscription.targets = vec!["games".into(), "video".into()];
        let nodes = vec![json!({"tag":"main · NL","protocol":"vless"})];
        let generated = apply_routing_assignments(&subscription, &nodes, &mut HashSet::new());
        assert_eq!(generated.len(), 2);
        assert_eq!(generated[0]["tag"], "games · main · NL");
        assert_eq!(generated[1]["tag"], "video · main · NL");
    }

    #[test]
    fn node_assignment_overrides_subscription_and_disabled_node_is_omitted() {
        let mut subscription = sub();
        subscription.targets = vec!["default".into()];
        subscription
            .node_targets
            .insert("main · NL".into(), vec!["xbox".into(), "streaming".into()]);
        subscription.disabled_nodes.insert("main · DE".into());
        let nodes = vec![
            json!({"tag":"main · NL","protocol":"vless"}),
            json!({"tag":"main · DE","protocol":"vless"}),
        ];
        let generated = apply_routing_assignments(&subscription, &nodes, &mut HashSet::new());
        assert_eq!(generated.len(), 2);
        assert_eq!(generated[0]["tag"], "xbox · main · NL");
        assert_eq!(generated[1]["tag"], "streaming · main · NL");
    }

    #[test]
    fn target_normalization_is_stable_and_rejects_control_characters() {
        assert_eq!(
            normalize_targets(vec![" games ".into(), "games".into(), "video".into()]).unwrap(),
            vec!["games", "video"]
        );
        assert!(normalize_targets(vec!["bad\nselector".into()]).is_err());
    }
}
