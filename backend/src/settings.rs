use crate::types::*;
use axum::extract::State;
use axum::response::{IntoResponse, Json};
use std::os::unix::fs::PermissionsExt;

pub async fn get_settings(State(state): State<AppState>) -> impl IntoResponse {
    let s = state.settings.read().unwrap();
    let token_hint = if s.telegram_bot.token.is_empty() {
        String::new()
    } else {
        let prefix = s.telegram_bot.token.split(':').next().unwrap_or_default();
        format!("{}••••", prefix.chars().take(6).collect::<String>())
    };
    Json(
        serde_json::json!({ "success": true, "gui": s.gui, "log": s.log, "clash_api": s.clash_api, "append_config_paths": s.append_config_paths, "auth": { "enabled": s.auth.enabled }, "plugins": s.plugins, "ui": s.ui, "config_history": s.config_history, "reboot_schedule": s.reboot_schedule, "telegram_bot": { "enabled": s.telegram_bot.enabled, "token_configured": !s.telegram_bot.token.is_empty(), "token_hint": token_hint, "allowed_chat_ids": s.telegram_bot.allowed_chat_ids, "panel_url": s.telegram_bot.panel_url, "route_mode": s.telegram_bot.route_mode, "subscription_id": s.telegram_bot.subscription_id, "server_tag": s.telegram_bot.server_tag, "notify_service_events": s.telegram_bot.notify_service_events } }),
    )
}

pub async fn patch_settings(State(state): State<AppState>, Json(patch): Json<serde_json::Value>) -> impl IntoResponse {
    let _guard = state.app_config_lock.lock().await;
    let mut file_json = tokio::fs::read_to_string(APP_CONFIG)
        .await
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or(serde_json::json!({}));

    let patch_sets_tz = patch.get("log").and_then(|l| l.get("timezone")).is_some();
    let patch_enables_auth = patch
        .get("auth")
        .and_then(|auth| auth.get("enabled"))
        .and_then(serde_json::Value::as_bool)
        == Some(true);

    json_merge(&mut file_json, patch);

    if let serde_json::Value::Object(ref mut map) = file_json
        && let Some(legacy) = map.remove("timezoneOffset")
        && !patch_sets_tz
        && let Some(log) = map.entry("log").or_insert(serde_json::json!({})).as_object_mut()
    {
        log.insert("timezone".into(), legacy);
    }

    let mut settings: AppSettings = match serde_json::from_value(file_json.clone()) {
        Ok(s) => s,
        Err(e) => return Json(serde_json::json!({"success": false, "error": e.to_string()})),
    };

    if patch_enables_auth && settings.auth.password_hash.is_none() {
        return Json(serde_json::json!({
            "success": false,
            "error": "Сначала установите пароль, затем включите авторизацию"
        }));
    }

    if settings.log.timezone < -12 || settings.log.timezone > 14 {
        return Json(serde_json::json!({"success": false, "error": "Неверный часовой пояс"}));
    }
    if settings.config_history.max_snapshots > MAX_CONFIG_HISTORY_SNAPSHOTS {
        return Json(serde_json::json!({"success": false, "error": "Количество снимков должно быть от 0 до 100"}));
    }
    if let Err(error) = crate::scheduled_reboot::validate(&mut settings.reboot_schedule) {
        return Json(serde_json::json!({"success": false, "error": error}));
    }
    file_json["reboot_schedule"] = serde_json::to_value(&settings.reboot_schedule).unwrap_or_default();
    settings.clash_api.ping_url = settings.clash_api.ping_url.trim().to_string();
    if settings.clash_api.ping_url.is_empty() {
        return Json(serde_json::json!({"success": false, "error": "URL пинг-теста не может быть пустым"}));
    }
    if settings.clash_api.ping_timeout == 0 {
        return Json(serde_json::json!({"success": false, "error": "Таймаут пинг-теста должен быть больше 0"}));
    }
    if let Err(e) = settings.validate_plugins() {
        return Json(serde_json::json!({"success": false, "error": e}));
    }
    if let Err(e) = settings.validate_telegram_bot() {
        return Json(serde_json::json!({"success": false, "error": e}));
    }
    file_json["config_history"]["max_snapshots"] = settings.config_history.max_snapshots.into();
    settings.ui.hidden_files = {
        let mut seen = std::collections::HashSet::new();
        settings
            .ui
            .hidden_files
            .iter()
            .map(|f| f.trim())
            .filter(|f| !f.is_empty() && seen.insert((*f).to_string()))
            .map(|f| f.to_string())
            .collect()
    };

    match write_settings(&file_json).await {
        Ok(_) => {
            *state.settings.write().unwrap() = settings;
            Json(serde_json::json!({"success": true}))
        }
        Err(e) => Json(serde_json::json!({"success": false, "error": e.to_string()})),
    }
}

async fn write_settings(file_json: &serde_json::Value) -> std::io::Result<()> {
    tokio::fs::create_dir_all(XKEEN_CONF_DIR).await?;
    let serialized = serde_json::to_string_pretty(file_json).unwrap();
    let tmp = format!("{}.tmp", APP_CONFIG);
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .await?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600)).await?;
    tokio::io::AsyncWriteExt::write_all(&mut file, serialized.as_bytes()).await?;
    tokio::io::AsyncWriteExt::flush(&mut file).await?;
    drop(file);
    tokio::fs::rename(&tmp, APP_CONFIG).await
}

#[cfg(any(target_arch = "aarch64", target_arch = "mips"))]
pub(crate) async fn hide_config_file(state: &AppState, file: &str) -> Result<(), String> {
    let _guard = state.app_config_lock.lock().await;
    let mut hidden = state.settings.read().unwrap().ui.hidden_files.clone();
    if hidden.iter().any(|entry| entry == file) {
        return Ok(());
    }
    hidden.push(file.to_owned());
    let mut file_json = match tokio::fs::read_to_string(APP_CONFIG).await {
        Ok(content) => serde_json::from_str::<serde_json::Value>(&content).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(e) => return Err(e.to_string()),
    };
    json_merge(&mut file_json, serde_json::json!({"ui": {"hidden_files": hidden}}));
    write_settings(&file_json).await.map_err(|e| e.to_string())?;
    state.settings.write().unwrap().ui.hidden_files = hidden;
    Ok(())
}

fn json_merge(a: &mut serde_json::Value, b: serde_json::Value) {
    match (a, b) {
        (serde_json::Value::Object(a), serde_json::Value::Object(b)) => {
            for (k, v) in b {
                json_merge(a.entry(k).or_insert(serde_json::Value::Null), v);
            }
        }
        (a, b) => *a = b,
    }
}
