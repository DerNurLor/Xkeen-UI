use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use axum::Json;
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

use crate::types::{APP_CONFIG, ApiResponse, AppState};

const SESSION_COOKIE: &str = "xkeen_ui_session";
const LEGACY_SESSION_COOKIE: &str = "session_id";
const MAX_ATTEMPTS: u32 = 5;
const LOCKOUT_SECS: u64 = 60;

static BRUTE_CACHE: LazyLock<Mutex<HashMap<String, (u32, Instant)>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Deserialize)]
pub struct PasswordReq {
    password: String,
    #[serde(default)]
    remember: bool,
}

#[derive(Deserialize)]
pub struct ChangePasswordReq {
    #[serde(default)]
    current_password: String,
    new_password: String,
}

fn validate_new_password(password: &str) -> Result<(), &'static str> {
    let length = password.chars().count();
    if length < 5 {
        return Err("Пароль должен содержать не менее 5 символов");
    }
    if length > 128 {
        return Err("Пароль должен содержать не более 128 символов");
    }
    Ok(())
}

fn now_ts() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

fn cookie_values<'a>(headers: &'a HeaderMap, name: &str) -> Vec<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .filter_map(|(key, value)| (key == name).then_some(value))
        .collect()
}

fn valid_session_cookie<'a>(headers: &'a HeaderMap, session_ids: &[String]) -> Option<&'a str> {
    [SESSION_COOKIE, LEGACY_SESSION_COOKIE]
        .into_iter()
        .flat_map(|name| cookie_values(headers, name))
        .find(|cookie| is_session_valid(session_ids, cookie))
}

fn is_session_valid(session_ids: &[String], cookie: &str) -> bool {
    let ts = now_ts();
    session_ids.iter().any(|id| {
        if id == cookie {
            return true;
        }
        if let Some((uid, exp_str)) = id.split_once(':')
            && uid == cookie
        {
            return exp_str.parse::<u64>().unwrap_or(0) > ts;
        }
        false
    })
}

fn active_session_count(session_ids: &[String]) -> usize {
    let ts = now_ts();
    session_ids
        .iter()
        .filter(|id| {
            id.split_once(':')
                .map(|(_, exp)| exp.parse::<u64>().unwrap_or(0) > ts)
                .unwrap_or(true)
        })
        .count()
}

fn set_cookie_header(headers_in: &HeaderMap, value: String, max_age: u64) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let secure = if headers_in.get("x-forwarded-proto").and_then(|v| v.to_str().ok()) == Some("https") {
        "Secure; "
    } else {
        ""
    };
    let cookie = if max_age > 0 {
        format!(
            "{}={}; HttpOnly; {}SameSite=Strict; Path=/; Max-Age={}",
            SESSION_COOKIE, value, secure, max_age
        )
    } else {
        format!(
            "{}={}; HttpOnly; {}SameSite=Strict; Path=/",
            SESSION_COOKIE, value, secure
        )
    };
    headers.insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    headers
}

fn clear_cookie_header() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.append(
        header::SET_COOKIE,
        HeaderValue::from_static("xkeen_ui_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"),
    );
    headers.append(
        header::SET_COOKIE,
        HeaderValue::from_static("session_id=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"),
    );
    headers
}

pub async fn get_login_info(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let s = state.settings.read().unwrap();
    let valid_cookie = valid_session_cookie(&headers, &s.auth.session_ids);
    let authenticated = valid_cookie.is_some();
    let should_migrate = authenticated && cookie_values(&headers, SESSION_COOKIE).is_empty();
    let body = Json(serde_json::json!({
        "enabled": s.auth.enabled,
        "has_password": s.auth.password_hash.is_some(),
        "authenticated": authenticated,
        "must_change_password": s.auth.must_change_password,
        "active_sessions": active_session_count(&s.auth.session_ids)
    }));
    if should_migrate {
        (set_cookie_header(&headers, valid_cookie.unwrap().to_string(), 0), body).into_response()
    } else {
        body.into_response()
    }
}

pub async fn post_setup(
    State(state): State<AppState>, headers: HeaderMap, Json(req): Json<PasswordReq>,
) -> impl IntoResponse {
    if state.settings.read().unwrap().auth.password_hash.is_some() {
        return (
            StatusCode::FORBIDDEN,
            Json(ApiResponse::<()> {
                success: false,
                error: Some("Password already set".into()),
                data: None,
            }),
        )
            .into_response();
    }

    if let Err(error) = validate_new_password(&req.password) {
        return (
            StatusCode::BAD_REQUEST,
            Json(ApiResponse::<()> {
                success: false,
                error: Some(error.into()),
                data: None,
            }),
        )
            .into_response();
    }

    let password = req.password;
    let hash = tokio::task::spawn_blocking(move || hash_password(&password))
        .await
        .unwrap();
    let session_id = Uuid::new_v4().to_string();
    let ttl = 86400;
    let session_val = format!("{}:{}", session_id, now_ts() + ttl);

    update_auth(&state, |auth| {
        auth.password_hash = Some(hash);
        auth.must_change_password = false;
        auth.session_ids.push(session_val);
    })
    .await;

    (
        set_cookie_header(&headers, session_id, 0),
        Json(ApiResponse::<()> {
            success: true,
            error: None,
            data: None,
        }),
    )
        .into_response()
}

pub async fn post_change_password(
    State(state): State<AppState>, headers: HeaderMap, Json(req): Json<ChangePasswordReq>,
) -> Response {
    if let Err(error) = validate_new_password(&req.new_password) {
        return (
            StatusCode::BAD_REQUEST,
            Json(ApiResponse::<()> {
                success: false,
                error: Some(error.into()),
                data: None,
            }),
        )
            .into_response();
    }

    let old_hash = state.settings.read().unwrap().auth.password_hash.clone();
    if let Some(hash) = old_hash {
        let current_password = req.current_password;
        let valid = tokio::task::spawn_blocking(move || verify_password(&current_password, &hash))
            .await
            .unwrap_or(false);
        if !valid {
            return (
                StatusCode::UNAUTHORIZED,
                Json(ApiResponse::<()> {
                    success: false,
                    error: Some("Текущий пароль указан неверно".into()),
                    data: None,
                }),
            )
                .into_response();
        }
    }

    let new_password = req.new_password;
    let new_hash = tokio::task::spawn_blocking(move || hash_password(&new_password))
        .await
        .unwrap();
    let session_ids = state.settings.read().unwrap().auth.session_ids.clone();
    let current_cookie = valid_session_cookie(&headers, &session_ids).map(str::to_owned);
    update_auth(&state, |auth| {
        let current_session = current_cookie.as_deref().and_then(|cookie| {
            auth.session_ids
                .iter()
                .find(|id| id.as_str() == cookie || id.starts_with(&format!("{}:", cookie)))
                .cloned()
        });
        auth.password_hash = Some(new_hash);
        auth.must_change_password = false;
        auth.session_ids.clear();
        if let Some(session) = current_session {
            auth.session_ids.push(session);
        }
    })
    .await;

    Json(ApiResponse::<()> {
        success: true,
        error: None,
        data: None,
    })
    .into_response()
}

pub async fn post_login(
    State(state): State<AppState>, ConnectInfo(addr): ConnectInfo<SocketAddr>, headers: HeaderMap,
    Json(req): Json<PasswordReq>,
) -> Response {
    let ip = addr.ip().to_string();
    {
        let mut cache = BRUTE_CACHE.lock().unwrap();
        cache.retain(|_, (_, t)| t.elapsed() < Duration::from_secs(LOCKOUT_SECS * 2));
        let entry = cache.entry(ip.clone()).or_insert((0, Instant::now()));
        if entry.1.elapsed() > Duration::from_secs(LOCKOUT_SECS) {
            entry.0 = 0;
        }
        if entry.0 >= MAX_ATTEMPTS {
            println!("{} [WARN] Authorization blocked [{}]", crate::logger::ts(), ip);
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(ApiResponse::<()> {
                    success: false,
                    error: Some(format!(
                        "Слишком много попыток. Повторите через {} секунд",
                        LOCKOUT_SECS
                    )),
                    data: None,
                }),
            )
                .into_response();
        }
    }

    let hash = match state.settings.read().unwrap().auth.password_hash.clone() {
        Some(h) => h,
        None => {
            return (
                StatusCode::FORBIDDEN,
                Json(ApiResponse::<()> {
                    success: false,
                    error: Some("No password set".into()),
                    data: None,
                }),
            )
                .into_response();
        }
    };

    let password = req.password;
    let is_default_password = password == "12345";
    let is_valid = tokio::task::spawn_blocking(move || verify_password(&password, &hash))
        .await
        .unwrap_or(false);

    if !is_valid {
        let mut cache = BRUTE_CACHE.lock().unwrap();
        let entry = cache.entry(ip.clone()).or_insert((0, Instant::now()));
        entry.0 += 1;
        entry.1 = Instant::now();
        println!(
            "{} [WARN] Incorrect password attempt [{}] ({}/{})",
            crate::logger::ts(),
            ip,
            entry.0,
            MAX_ATTEMPTS
        );
        return (
            StatusCode::UNAUTHORIZED,
            Json(ApiResponse::<()> {
                success: false,
                error: Some("Неверный пароль".into()),
                data: None,
            }),
        )
            .into_response();
    }

    BRUTE_CACHE.lock().unwrap().remove(&ip);
    println!("{} [INFO] Successful auth {}", crate::logger::ts(), ip);

    let max_age = if req.remember { 2592000 } else { 0 };
    let backend_ttl = if req.remember { 2592000 } else { 86400 };

    let session_id = Uuid::new_v4().to_string();
    let session_val = format!("{}:{}", session_id, now_ts() + backend_ttl);

    update_auth(&state, |auth| {
        if is_default_password {
            auth.must_change_password = true;
        }
        auth.session_ids.push(session_val);
    })
    .await;

    (
        set_cookie_header(&headers, session_id, max_age),
        Json(ApiResponse::<()> {
            success: true,
            error: None,
            data: None,
        }),
    )
        .into_response()
}

pub async fn post_logout(State(state): State<AppState>, headers: HeaderMap) -> impl IntoResponse {
    let session_ids = state.settings.read().unwrap().auth.session_ids.clone();
    if let Some(cookie) = valid_session_cookie(&headers, &session_ids) {
        let cookie = cookie.to_string();
        update_auth(&state, |auth| {
            auth.session_ids.retain(|id| !id.starts_with(&cookie) && id != &cookie)
        })
        .await;
    }
    (
        clear_cookie_header(),
        Json(ApiResponse::<()> {
            success: true,
            error: None,
            data: None,
        }),
    )
}

pub async fn post_logout_all(State(state): State<AppState>) -> impl IntoResponse {
    update_auth(&state, |auth| auth.session_ids.clear()).await;
    (
        clear_cookie_header(),
        Json(ApiResponse::<()> {
            success: true,
            error: None,
            data: None,
        }),
    )
}

pub async fn post_auth_reset(State(state): State<AppState>) -> impl IntoResponse {
    update_auth(&state, |auth| {
        auth.password_hash = None;
        auth.session_ids.clear();
        auth.must_change_password = false;
    })
    .await;
    (
        clear_cookie_header(),
        Json(ApiResponse::<()> {
            success: true,
            error: None,
            data: None,
        }),
    )
}

pub async fn auth_middleware(state: AppState, request: Request, next: Next) -> Response {
    let (enabled, must_change_password) = {
        let settings = state.settings.read().unwrap();
        (settings.auth.enabled, settings.auth.must_change_password)
    };
    if !enabled {
        return next.run(request).await;
    }
    let session_ids = state.settings.read().unwrap().auth.session_ids.clone();
    if session_ids.is_empty() {
        return StatusCode::UNAUTHORIZED.into_response();
    }

    let is_valid = valid_session_cookie(request.headers(), &session_ids).is_some();
    if !is_valid {
        return StatusCode::UNAUTHORIZED.into_response();
    }

    if must_change_password
        && !matches!(
            request.uri().path(),
            "/api/auth/password" | "/api/auth/logout" | "/api/auth/logout-all"
        )
    {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "success": false,
                "error": "Необходимо сменить первоначальный пароль",
                "must_change_password": true
            })),
        )
            .into_response();
    }

    next.run(request).await
}

fn hash_password(password: &str) -> String {
    Argon2::default()
        .hash_password(password.as_bytes())
        .unwrap()
        .to_string()
}

fn verify_password(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .map(|parsed| Argon2::default().verify_password(password.as_bytes(), &parsed).is_ok())
        .unwrap_or(false)
}

async fn update_auth(state: &AppState, modify: impl FnOnce(&mut crate::types::AuthSettings)) {
    {
        let mut s = state.settings.write().unwrap();
        modify(&mut s.auth);

        let ts = now_ts();
        s.auth.session_ids.retain(|id| {
            if let Some((_, exp)) = id.split_once(':') {
                exp.parse::<u64>().unwrap_or(0) > ts
            } else {
                true
            }
        });
    }
    save_auth_to_config(state).await;
}

async fn save_auth_to_config(state: &AppState) {
    let _guard = state.app_config_lock.lock().await;
    let auth = state.settings.read().unwrap().auth.clone();
    let mut file_json: serde_json::Value = tokio::fs::read_to_string(APP_CONFIG)
        .await
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or(serde_json::json!({}));
    file_json["auth"] = serde_json::to_value(auth).unwrap();
    let serialized = serde_json::to_string_pretty(&file_json).unwrap();
    let tmp = format!("{}.tmp", APP_CONFIG);
    if tokio::fs::write(&tmp, &serialized).await.is_ok() {
        let _ = tokio::fs::rename(&tmp, APP_CONFIG).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_accepts_requested_five_character_value() {
        assert_eq!(validate_new_password("12345"), Ok(()));
    }

    #[test]
    fn password_rejects_too_short_and_too_long_values() {
        assert!(validate_new_password("1234").is_err());
        assert!(validate_new_password(&"a".repeat(129)).is_err());
    }

    #[test]
    fn password_hash_round_trip() {
        let hash = hash_password("12345");
        assert!(verify_password("12345", &hash));
        assert!(!verify_password("wrong", &hash));
    }

    #[test]
    fn active_sessions_exclude_expired_entries() {
        let sessions = vec![
            format!("active:{}", now_ts() + 60),
            format!("expired:{}", now_ts().saturating_sub(1)),
        ];
        assert_eq!(active_session_count(&sessions), 1);
    }

    #[test]
    fn valid_cookie_ignores_conflicting_router_session_and_accepts_legacy_panel_session() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("session_id=router-cookie; session_id=panel-cookie"),
        );
        let sessions = vec![format!("panel-cookie:{}", now_ts() + 60)];
        assert_eq!(valid_session_cookie(&headers, &sessions), Some("panel-cookie"));
    }

    #[test]
    fn dedicated_cookie_takes_priority_over_legacy_cookie() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("session_id=legacy; xkeen_ui_session=dedicated"),
        );
        let sessions = vec![format!("legacy:{}", now_ts() + 60), format!("dedicated:{}", now_ts() + 60)];
        assert_eq!(valid_session_cookie(&headers, &sessions), Some("dedicated"));
    }
}
