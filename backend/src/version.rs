use crate::types::{AppState, VERSION};
use axum::extract::State;
use axum::response::{IntoResponse, Json};
use serde_json::json;
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;

pub async fn get_local_core_version(core: &str) -> Option<String> {
    let arg = if core == "mihomo" { "-v" } else { "version" };
    let mut cmd = Command::new(format!("/opt/sbin/{}", core));
    cmd.arg(arg);
    let out = timeout(Duration::from_secs(5), cmd.output()).await.ok()?.ok()?;

    let s = String::from_utf8_lossy(&out.stdout);
    let p: Vec<&str> = s.split_whitespace().collect();

    let ver = match core {
        "xray" => p.get(1).copied(),
        "mihomo" => p.get(if p.first() == Some(&"mihomo") { 1 } else { 2 }).copied(),
        _ => None,
    }?;

    Some(if ver.starts_with('v') || ver.starts_with("alpha") {
        ver.to_string()
    } else {
        format!("v{}", ver)
    })
}

/// Lightweight local status probe used by multi-router discovery.
/// It intentionally performs no remote release checks.
pub async fn version_handler(State(state): State<AppState>) -> impl IntoResponse {
    let current_core = state.core.read().unwrap().name.clone();
    let (xray_version, mihomo_version) = tokio::join!(get_local_core_version("xray"), get_local_core_version("mihomo"));

    Json(json!({
        "success": true,
        "current_core": current_core,
        "xkeen-ui": { "version": VERSION.trim_start_matches('v') },
        "cores": {
            "xray": xray_version,
            "mihomo": mihomo_version
        }
    }))
}
