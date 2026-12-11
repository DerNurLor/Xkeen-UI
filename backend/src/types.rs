use serde::{Deserialize, Serialize};
use std::io::BufReader;
use std::sync::{Arc, LazyLock, RwLock};
use tokio::sync::{Mutex, broadcast};
use tokio::task::AbortHandle;

pub const APP_CONFIG: &str = "/opt/etc/xkeen/xkeen-ui.json";
pub const APP_CONFIG_LEGACY: &str = "/opt/share/www/XKeen-UI/config.json";
pub const DEFAULT_ACCESS_LOG: &str = "/opt/var/log/xray/access.log";
pub const DEFAULT_ERROR_LOG: &str = "/opt/var/log/xray/error.log";
pub const MIHOMO_CONF: &str = "/opt/etc/mihomo/config.yaml";
pub const MIHOMO_CONF_DIR: &str = "/opt/etc/mihomo";
pub const S24XRAY: &str = "/opt/etc/init.d/S24xray";
pub const S99XKEEN: &str = "/opt/etc/init.d/S99xkeen";
pub const S99XKEEN_UI: &str = "/opt/etc/init.d/S99xkeen-ui";
pub const VERSION: &str = concat!("v", env!("CARGO_PKG_VERSION"));
pub const XKEEN_CONF_DIR: &str = "/opt/etc/xkeen";
pub const XKEEN_CONF: &str = "/opt/etc/xkeen/xkeen.json";
pub const XKEEN_UI_LOG: &str = "/opt/var/log/xkeen-ui.log";
pub const XRAY_ROOT_DIR: &str = "/opt/etc/xray";
pub const XRAY_ASSET_DIR: &str = "/opt/etc/xray/dat";
pub const XRAY_CONF_DIR: &str = "/opt/etc/xray/configs";

pub type GeoCache = std::collections::HashMap<String, (std::time::SystemTime, bool, bool)>;

#[derive(Clone)]
pub struct XrayLogPaths {
    pub error: String,
    pub access: String,
}

impl Default for XrayLogPaths {
    fn default() -> Self {
        Self {
            error: DEFAULT_ERROR_LOG.into(),
            access: DEFAULT_ACCESS_LOG.into(),
        }
    }
}

static XRAY_LOG_PATHS: LazyLock<RwLock<XrayLogPaths>> = LazyLock::new(|| RwLock::new(XrayLogPaths::default()));

fn normalize_xray_log_path(path: Option<&str>, fallback: &str) -> String {
    path.map(str::trim)
        .filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("none"))
        .unwrap_or(fallback)
        .to_string()
}

fn resolve_xray_log_paths() -> XrayLogPaths {
    let mut paths = XrayLogPaths::default();
    let Ok(entries) = std::fs::read_dir(XRAY_CONF_DIR) else {
        return paths;
    };

    let mut json_files: Vec<_> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json")))
        .collect();

    json_files.sort();

    for path in json_files {
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        let reader = BufReader::new(file);

        let Ok(json) = serde_json::from_reader::<_, serde_json::Value>(reader) else {
            continue;
        };

        if let Some(log) = json.get("log").and_then(|v| v.as_object()) {
            if let Some(access) = log.get("access").and_then(|v| v.as_str()) {
                paths.access = normalize_xray_log_path(Some(access), DEFAULT_ACCESS_LOG);
            }
            if let Some(error) = log.get("error").and_then(|v| v.as_str()) {
                paths.error = normalize_xray_log_path(Some(error), DEFAULT_ERROR_LOG);
            }
        }
    }

    paths
}

pub fn refresh_xray_log_paths() {
    *XRAY_LOG_PATHS.write().unwrap() = resolve_xray_log_paths();
}

pub fn error_log_path() -> String {
    XRAY_LOG_PATHS.read().unwrap().error.clone()
}

pub fn access_log_path() -> String {
    XRAY_LOG_PATHS.read().unwrap().access.clone()
}

#[derive(Clone)]
pub struct AppState {
    pub core: Arc<RwLock<CoreInfo>>,
    pub settings: Arc<RwLock<AppSettings>>,
    pub init_file: Arc<RwLock<Option<String>>>,
    pub http_client: reqwest::Client,
    pub geo_cache: Arc<RwLock<GeoCache>>,
    pub log_tx: Arc<broadcast::Sender<String>>,
    pub log_watcher: Arc<Mutex<Option<AbortHandle>>>,
    pub app_config_lock: Arc<Mutex<()>>,
    pub debug: bool,
    pub rci_token: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct CoreInfo {
    pub name: String,
    pub conf_dir: String,
    pub is_json: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
#[derive(Default)]
pub struct GuiSettings {
    pub routing: bool,
    pub outbounds: bool,
    pub log: bool,
    pub auto_apply: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct LogSettings {
    pub timezone: i32,
}

impl Default for LogSettings {
    fn default() -> Self {
        Self { timezone: 3 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PingMode {
    Single,
    Double,
    DoubleKeepAlive,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ClashApiSettings {
    pub ping_url: String,
    pub ping_timeout: u32,
    pub show_source_name: bool,
    pub hide_unavailable_proxies: bool,
    pub hide_unavailable_proxies_counter: u32,
    pub proxy_sort_order: String,
    pub auto_dns: String,
    pub close_connections_on_apply: bool,
    pub mobile_layout: bool,
    pub ping_mode: PingMode,
}

impl Default for ClashApiSettings {
    fn default() -> Self {
        Self {
            ping_url: "http://cp.cloudflare.com/generate_204".into(),
            ping_timeout: 5000,
            show_source_name: false,
            hide_unavailable_proxies: false,
            hide_unavailable_proxies_counter: 3,
            proxy_sort_order: "default".into(),
            auto_dns: "disabled".into(),
            close_connections_on_apply: false,
            mobile_layout: true,
            ping_mode: PingMode::DoubleKeepAlive,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct AuthSettings {
    pub enabled: bool,
    pub password_hash: Option<String>,
    pub session_ids: Vec<String>,
    pub must_change_password: bool,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct AppendConfigPaths {
    pub xray: Vec<String>,
    pub mihomo: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RemoteRouter {
    pub host: String,
    pub port: u16,
    pub name: String,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct UiSettings {
    pub hidden_files: Vec<String>,
}

pub const DEFAULT_CONFIG_HISTORY_MAX_SNAPSHOTS: usize = 20;
pub const MAX_CONFIG_HISTORY_SNAPSHOTS: usize = 100;

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ConfigHistorySettings {
    pub max_snapshots: usize,
}

impl Default for ConfigHistorySettings {
    fn default() -> Self {
        Self {
            max_snapshots: DEFAULT_CONFIG_HISTORY_MAX_SNAPSHOTS,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RebootScheduleSettings {
    pub enabled: bool,
    pub time: String,
    /// ISO weekday numbers: Monday = 1, Sunday = 7.
    pub weekdays: Vec<u8>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TelegramBotSettings {
    pub enabled: bool,
    pub token: String,
    pub allowed_chat_ids: Vec<i64>,
    pub panel_url: String,
    /// direct | subscription | server
    pub route_mode: String,
    pub subscription_id: String,
    pub server_tag: String,
    pub notify_service_events: bool,
}

impl Default for TelegramBotSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            token: String::new(),
            allowed_chat_ids: Vec::new(),
            panel_url: String::new(),
            route_mode: "direct".into(),
            subscription_id: String::new(),
            server_tag: String::new(),
            notify_service_events: true,
        }
    }
}

impl Default for RebootScheduleSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            time: "04:00".into(),
            weekdays: (1..=7).collect(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct PluginsSettings {
    pub multi_router: bool,
    pub routers: Vec<RemoteRouter>,
}

#[derive(Clone, Serialize, Default)]
pub struct AppSettings {
    pub gui: GuiSettings,
    pub log: LogSettings,
    pub clash_api: ClashApiSettings,
    pub append_config_paths: AppendConfigPaths,
    pub auth: AuthSettings,
    pub plugins: PluginsSettings,
    pub ui: UiSettings,
    pub config_history: ConfigHistorySettings,
    pub reboot_schedule: RebootScheduleSettings,
    pub telegram_bot: TelegramBotSettings,
}

impl<'de> Deserialize<'de> for AppSettings {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct RawConfig {
            #[serde(default)]
            gui: GuiSettings,
            #[serde(default)]
            log: LogSettings,
            #[serde(default)]
            clash_api: ClashApiSettings,
            #[serde(default)]
            append_config_paths: AppendConfigPaths,
            #[serde(default)]
            auth: AuthSettings,
            #[serde(default)]
            plugins: PluginsSettings,
            #[serde(default)]
            ui: UiSettings,
            #[serde(default)]
            config_history: ConfigHistorySettings,
            #[serde(default)]
            reboot_schedule: RebootScheduleSettings,
            #[serde(default)]
            telegram_bot: TelegramBotSettings,
            #[serde(rename = "timezoneOffset")]
            legacy_tz: Option<i32>,
        }
        let mut raw = RawConfig::deserialize(deserializer)?;
        if let Some(tz) = raw.legacy_tz {
            raw.log.timezone = tz;
        }
        Ok(Self {
            gui: raw.gui,
            log: raw.log,
            clash_api: raw.clash_api,
            append_config_paths: raw.append_config_paths,
            auth: raw.auth,
            plugins: raw.plugins,
            ui: raw.ui,
            config_history: raw.config_history,
            reboot_schedule: raw.reboot_schedule,
            telegram_bot: raw.telegram_bot,
        })
    }
}

impl AppSettings {
    pub fn validate_plugins(&self) -> Result<(), String> {
        for router in &self.plugins.routers {
            if router.host.trim().is_empty() {
                return Err("Хост роутера не может быть пустым".into());
            }
            if router.port == 0 {
                return Err("Неверный порт роутера".into());
            }
        }
        Ok(())
    }

    pub fn validate_telegram_bot(&mut self) -> Result<(), String> {
        let bot = &mut self.telegram_bot;
        bot.token = bot.token.trim().to_string();
        bot.panel_url = bot.panel_url.trim().trim_end_matches('/').to_string();
        bot.subscription_id = bot.subscription_id.trim().to_string();
        bot.server_tag = bot.server_tag.trim().to_string();
        bot.allowed_chat_ids.sort_unstable();
        bot.allowed_chat_ids.dedup();
        if !matches!(bot.route_mode.as_str(), "direct" | "subscription" | "server") {
            return Err("Неизвестный режим маршрута Telegram-бота".into());
        }
        if !bot.token.is_empty() {
            let Some((id, secret)) = bot.token.split_once(':') else {
                return Err("Токен Telegram должен иметь формат 123456:ABC…".into());
            };
            if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) || secret.len() < 20 {
                return Err("Некорректный токен Telegram-бота".into());
            }
        }
        if bot.enabled && bot.token.is_empty() {
            return Err("Укажите токен Telegram-бота перед включением".into());
        }
        if bot.route_mode == "subscription" && bot.subscription_id.is_empty() {
            return Err("Выберите подписку для Telegram-бота".into());
        }
        if bot.route_mode == "server" && bot.server_tag.is_empty() {
            return Err("Выберите сервер для Telegram-бота".into());
        }
        if !bot.panel_url.is_empty() && !bot.panel_url.starts_with("http://") && !bot.panel_url.starts_with("https://")
        {
            return Err("Адрес панели должен начинаться с http:// или https://".into());
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub struct ApiResponse<T> {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(flatten)]
    pub data: Option<T>,
}

#[cfg(test)]
mod telegram_settings_tests {
    use super::*;

    #[test]
    fn telegram_bot_allows_owner_bootstrap_with_whoami() {
        let mut settings = AppSettings::default();
        settings.telegram_bot.enabled = true;
        settings.telegram_bot.token = "123456:abcdefghijklmnopqrstuvwxyz".into();
        settings.validate_telegram_bot().unwrap();
        assert!(settings.telegram_bot.allowed_chat_ids.is_empty());
    }

    #[test]
    fn telegram_bot_normalizes_and_deduplicates() {
        let mut settings = AppSettings::default();
        settings.telegram_bot.token = " 123456:abcdefghijklmnopqrstuvwxyz ".into();
        settings.telegram_bot.allowed_chat_ids = vec![42, -100, 42];
        settings.telegram_bot.panel_url = " https://router.example/ ".into();
        settings.validate_telegram_bot().unwrap();
        assert_eq!(settings.telegram_bot.allowed_chat_ids, vec![-100, 42]);
        assert_eq!(settings.telegram_bot.panel_url, "https://router.example");
        assert_eq!(settings.telegram_bot.token, "123456:abcdefghijklmnopqrstuvwxyz");
    }

    #[test]
    fn telegram_bot_requires_selected_vpn_target() {
        let mut settings = AppSettings::default();
        settings.telegram_bot.route_mode = "server".into();
        assert_eq!(
            settings.validate_telegram_bot().unwrap_err(),
            "Выберите сервер для Telegram-бота"
        );
    }
}
