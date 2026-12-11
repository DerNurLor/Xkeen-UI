use axum::Json;
use axum::extract::Path;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path as FsPath, PathBuf};
use std::time::Instant;
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::{Duration, timeout};

const PLUGIN_ROOT: &str = "/opt/etc/xkeen/plugins";
const API_VERSION: u32 = 1;
const MAX_LOG_BYTES: usize = 128 * 1024;
const MAX_OUTPUT_BYTES: usize = 64 * 1024;
const MAX_CONFIG_BYTES: usize = 64 * 1024;
const MAX_INPUT_BYTES: usize = 32 * 1024;

type ApiError = (StatusCode, Json<Value>);
type ApiResult = Result<Json<Value>, ApiError>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginHook {
    pub command: String,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
}

fn default_timeout() -> u64 {
    10_000
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub hooks: BTreeMap<String, PluginHook>,
    #[serde(default = "default_schema")]
    pub config_schema: Value,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

fn default_version() -> String {
    "1.0.0".into()
}
fn default_schema() -> Value {
    json!({"type": "object", "properties": {}})
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPackage {
    #[serde(default = "api_version")]
    pub api_version: u32,
    pub manifest: PluginManifest,
    #[serde(default = "default_config")]
    pub config: Value,
}

fn api_version() -> u32 {
    API_VERSION
}
fn default_config() -> Value {
    json!({})
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
    pub hook: String,
    #[serde(default)]
    pub input: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateRequest {
    pub template_id: String,
    pub id: Option<String>,
    pub name: Option<String>,
}

#[derive(Clone)]
struct PluginRepository {
    root: PathBuf,
}

impl PluginRepository {
    fn production() -> Self {
        Self {
            root: PathBuf::from(PLUGIN_ROOT),
        }
    }
    fn dir(&self, id: &str) -> Result<PathBuf, String> {
        validate_id(id)?;
        Ok(self.root.join(id))
    }
    async fn list(&self) -> Result<Vec<PluginManifest>, String> {
        fs::create_dir_all(&self.root).await.map_err(io_error)?;
        let mut entries = fs::read_dir(&self.root).await.map_err(io_error)?;
        let mut plugins = Vec::new();
        while let Some(entry) = entries.next_entry().await.map_err(io_error)? {
            if !entry.file_type().await.map_err(io_error)?.is_dir() {
                continue;
            }
            let path = entry.path().join("plugin.json");
            if let Ok(text) = fs::read_to_string(path).await
                && let Ok(manifest) = serde_json::from_str::<PluginManifest>(&text)
            {
                plugins.push(manifest);
            }
        }
        plugins.sort_by_key(|plugin| plugin.name.to_lowercase());
        Ok(plugins)
    }
    async fn read(&self, id: &str) -> Result<PluginManifest, String> {
        let text = fs::read_to_string(self.dir(id)?.join("plugin.json"))
            .await
            .map_err(|_| "Плагин не найден".to_string())?;
        serde_json::from_str(&text).map_err(|e| format!("Повреждён манифест: {e}"))
    }
    async fn config(&self, id: &str) -> Result<Value, String> {
        let path = self.dir(id)?.join("config.json");
        match fs::read_to_string(path).await {
            Ok(text) => serde_json::from_str(&text).map_err(|e| format!("Повреждена конфигурация: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
            Err(e) => Err(io_error(e)),
        }
    }
    async fn create(&self, mut package: PluginPackage, overwrite: bool) -> Result<PluginManifest, String> {
        validate_package(&package)?;
        let dir = self.dir(&package.manifest.id)?;
        if fs::try_exists(&dir).await.map_err(io_error)? && !overwrite {
            return Err("Плагин с таким ID уже существует".into());
        }
        let now = Utc::now().to_rfc3339();
        if package.manifest.created_at.is_empty() {
            package.manifest.created_at = now.clone();
        }
        package.manifest.updated_at = now;
        fs::create_dir_all(&dir).await.map_err(io_error)?;
        write_package_atomic(&dir, &package.manifest, &package.config).await?;
        Ok(package.manifest)
    }
    async fn set_config(&self, id: &str, value: &Value) -> Result<(), String> {
        let manifest = self.read(id).await?;
        validate_config(&manifest.config_schema, value)?;
        write_json_atomic(&self.dir(id)?.join("config.json"), value).await
    }
    async fn remove(&self, id: &str) -> Result<(), String> {
        self.read(id).await?;
        fs::remove_dir_all(self.dir(id)?).await.map_err(io_error)
    }
    async fn export(&self, id: &str) -> Result<PluginPackage, String> {
        Ok(PluginPackage {
            api_version: API_VERSION,
            manifest: self.read(id).await?,
            config: self.config(id).await?,
        })
    }
}

fn io_error(error: std::io::Error) -> String {
    format!("Ошибка хранилища плагинов: {error}")
}

async fn write_json_atomic<T: Serialize + ?Sized>(path: &FsPath, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes).await.map_err(io_error)?;
    fs::rename(tmp, path).await.map_err(io_error)
}

async fn write_package_atomic(dir: &FsPath, manifest: &PluginManifest, config: &Value) -> Result<(), String> {
    let manifest_path = dir.join("plugin.json");
    let config_path = dir.join("config.json");
    let manifest_next = dir.join("plugin.json.next");
    let config_next = dir.join("config.json.next");
    let manifest_bytes = serde_json::to_vec_pretty(manifest).map_err(|e| e.to_string())?;
    let config_bytes = serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?;
    let old_manifest = fs::read(&manifest_path).await.ok();
    let old_config = fs::read(&config_path).await.ok();

    fs::write(&manifest_next, manifest_bytes).await.map_err(io_error)?;
    if let Err(error) = fs::write(&config_next, config_bytes).await {
        let _ = fs::remove_file(&manifest_next).await;
        return Err(io_error(error));
    }
    if let Err(error) = fs::rename(&manifest_next, &manifest_path).await {
        let _ = fs::remove_file(&manifest_next).await;
        let _ = fs::remove_file(&config_next).await;
        return Err(io_error(error));
    }
    if let Err(error) = fs::rename(&config_next, &config_path).await {
        match old_manifest {
            Some(bytes) => {
                let _ = fs::write(&manifest_path, bytes).await;
            }
            None => {
                let _ = fs::remove_file(&manifest_path).await;
            }
        }
        match old_config {
            Some(bytes) => {
                let _ = fs::write(&config_path, bytes).await;
            }
            None => {
                let _ = fs::remove_file(&config_path).await;
            }
        }
        let _ = fs::remove_file(&config_next).await;
        return Err(io_error(error));
    }
    Ok(())
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.len() < 2
        || id.len() > 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("ID: 2–64 символа, только a-z, 0-9 и дефис".into());
    }
    Ok(())
}

fn validate_manifest(manifest: &PluginManifest) -> Result<(), String> {
    validate_id(&manifest.id)?;
    if manifest.name.trim().is_empty() || manifest.name.chars().count() > 80 {
        return Err("Название должно содержать 1–80 символов".into());
    }
    if manifest.description.chars().count() > 1000 {
        return Err("Описание слишком длинное".into());
    }
    if !valid_version(&manifest.version) {
        return Err("Версия должна иметь формат 1.2.3".into());
    }
    if manifest.author.chars().count() > 120 || manifest.category.chars().count() > 40 {
        return Err("Автор или категория слишком длинные".into());
    }
    if manifest.hooks.len() > 20 {
        return Err("Допускается не более 20 обработчиков".into());
    }
    let allowed = ["command", "network", "config:read", "config:write", "service:control"];
    if let Some(permission) = manifest.permissions.iter().find(|p| !allowed.contains(&p.as_str())) {
        return Err(format!("Неизвестное разрешение: {permission}"));
    }
    for (name, hook) in &manifest.hooks {
        if name.is_empty()
            || name.len() > 40
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(format!("Некорректное имя обработчика: {name}"));
        }
        if hook.command.trim().is_empty() || hook.command.len() > 4096 {
            return Err(format!("Некорректная команда обработчика {name}"));
        }
        if !(250..=60_000).contains(&hook.timeout_ms) {
            return Err(format!("Тайм-аут {name} должен быть 250–60000 мс"));
        }
    }
    validate_schema(&manifest.config_schema)?;
    Ok(())
}

fn valid_version(version: &str) -> bool {
    let core = version.split(['-', '+']).next().unwrap_or_default();
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn validate_schema(schema: &Value) -> Result<(), String> {
    let object = schema
        .as_object()
        .ok_or_else(|| "configSchema должен быть JSON-объектом".to_string())?;
    if object
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|value| value != "object")
    {
        return Err("Корневой тип configSchema должен быть object".into());
    }
    let properties = object.get("properties").and_then(Value::as_object);
    if object.contains_key("properties") && properties.is_none() {
        return Err("configSchema.properties должен быть объектом".into());
    }
    if let Some(required) = object.get("required") {
        let values = required
            .as_array()
            .ok_or_else(|| "configSchema.required должен быть массивом".to_string())?;
        for value in values {
            let name = value
                .as_str()
                .ok_or_else(|| "configSchema.required содержит не строку".to_string())?;
            if !properties.is_some_and(|items| items.contains_key(name)) {
                return Err(format!("Обязательное поле {name} отсутствует в properties"));
            }
        }
    }
    if let Some(properties) = properties {
        for (name, property) in properties {
            let property = property
                .as_object()
                .ok_or_else(|| format!("Схема поля {name} должна быть объектом"))?;
            if let Some(kind) = property.get("type").and_then(Value::as_str)
                && !["string", "number", "integer", "boolean", "object", "array"].contains(&kind)
            {
                return Err(format!("Неизвестный тип поля {name}: {kind}"));
            }
        }
    }
    Ok(())
}

fn validate_package(package: &PluginPackage) -> Result<(), String> {
    if package.api_version != API_VERSION {
        return Err(format!("Версия API {} не поддерживается", package.api_version));
    }
    validate_manifest(&package.manifest)?;
    let config_size = serde_json::to_vec(&package.config)
        .map_err(|error| error.to_string())?
        .len();
    if config_size > MAX_CONFIG_BYTES {
        return Err(format!("Конфигурация превышает {} КБ", MAX_CONFIG_BYTES / 1024));
    }
    validate_config(&package.manifest.config_schema, &package.config)
}

fn validate_config(schema: &Value, config: &Value) -> Result<(), String> {
    let config = config
        .as_object()
        .ok_or_else(|| "Конфигурация должна быть JSON-объектом".to_string())?;
    let schema = schema
        .as_object()
        .ok_or_else(|| "configSchema должен быть JSON-объектом".to_string())?;
    let properties = schema.get("properties").and_then(Value::as_object);
    if let Some(required) = schema.get("required").and_then(Value::as_array) {
        for name in required.iter().filter_map(Value::as_str) {
            if !config.contains_key(name) {
                return Err(format!("Не заполнено обязательное поле config.{name}"));
            }
        }
    }
    let Some(properties) = properties else { return Ok(()) };
    for (name, value) in config {
        let Some(rule) = properties.get(name).and_then(Value::as_object) else {
            continue;
        };
        let valid_type = match rule.get("type").and_then(Value::as_str) {
            Some("string") => value.is_string(),
            Some("number") => value.is_number(),
            Some("integer") => value.as_i64().is_some() || value.as_u64().is_some(),
            Some("boolean") => value.is_boolean(),
            Some("object") => value.is_object(),
            Some("array") => value.is_array(),
            _ => true,
        };
        if !valid_type {
            return Err(format!("Неверный тип config.{name}"));
        }
        if let Some(allowed) = rule.get("enum").and_then(Value::as_array)
            && !allowed.contains(value)
        {
            return Err(format!("Недопустимое значение config.{name}"));
        }
        if let Some(text) = value.as_str() {
            if rule
                .get("minLength")
                .and_then(Value::as_u64)
                .is_some_and(|min| text.chars().count() < min as usize)
            {
                return Err(format!("config.{name} короче допустимого"));
            }
            if rule
                .get("maxLength")
                .and_then(Value::as_u64)
                .is_some_and(|max| text.chars().count() > max as usize)
            {
                return Err(format!("config.{name} длиннее допустимого"));
            }
        }
    }
    Ok(())
}

fn bad(error: impl Into<String>) -> ApiError {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"success": false, "error": error.into()})),
    )
}
fn missing(error: impl Into<String>) -> ApiError {
    (
        StatusCode::NOT_FOUND,
        Json(json!({"success": false, "error": error.into()})),
    )
}
fn server(error: impl Into<String>) -> ApiError {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({"success": false, "error": error.into()})),
    )
}

fn templates() -> Vec<PluginPackage> {
    let make = |id: &str, name: &str, description: &str, category: &str, command: &str, permissions: Vec<String>| {
        let mut hooks = BTreeMap::new();
        hooks.insert(
            "run".into(),
            PluginHook {
                command: command.into(),
                timeout_ms: 15_000,
            },
        );
        PluginPackage {
            api_version: API_VERSION,
            manifest: PluginManifest {
                id: id.into(),
                name: name.into(),
                version: "1.0.0".into(),
                description: description.into(),
                author: "XKeen".into(),
                category: category.into(),
                enabled: false,
                permissions,
                hooks,
                config_schema: default_schema(),
                created_at: String::new(),
                updated_at: String::new(),
            },
            config: json!({}),
        }
    };
    vec![
        make(
            "network-health",
            "Проверка интернета",
            "Проверяет доступность внешней сети через ICMP.",
            "monitoring",
            "ping -c 1 -W 3 1.1.1.1",
            vec!["command".into(), "network".into()],
        ),
        make(
            "xray-restart",
            "Перезапуск Xray",
            "Перезапускает службу Xray и возвращает результат команды.",
            "automation",
            "/opt/etc/init.d/S24xray restart",
            vec!["command".into(), "service:control".into()],
        ),
        make(
            "xray-backup",
            "Резервная копия Xray",
            "Создаёт архив конфигурации Xray в /opt/var/backups.",
            "backup",
            "mkdir -p /opt/var/backups && tar -czf /opt/var/backups/xray-plugin.tar.gz /opt/etc/xray",
            vec!["command".into(), "config:read".into()],
        ),
    ]
}

pub async fn get_plugins() -> ApiResult {
    let plugins = PluginRepository::production().list().await.map_err(server)?;
    Ok(Json(
        json!({"success": true, "apiVersion": API_VERSION, "plugins": plugins}),
    ))
}

pub async fn post_plugin(Json(package): Json<PluginPackage>) -> ApiResult {
    let plugin = PluginRepository::production()
        .create(package, false)
        .await
        .map_err(bad)?;
    Ok(Json(json!({"success": true, "plugin": plugin})))
}

pub async fn get_plugin(Path(id): Path<String>) -> ApiResult {
    let repo = PluginRepository::production();
    let plugin = repo.read(&id).await.map_err(missing)?;
    let config = repo.config(&id).await.map_err(server)?;
    Ok(Json(json!({"success": true, "plugin": plugin, "config": config})))
}

pub async fn patch_plugin(Path(id): Path<String>, Json(mut manifest): Json<PluginManifest>) -> ApiResult {
    if id != manifest.id {
        return Err(bad("ID плагина нельзя изменить"));
    }
    let repo = PluginRepository::production();
    let existing = repo.read(&id).await.map_err(missing)?;
    manifest.created_at = existing.created_at;
    let config = repo.config(&id).await.map_err(server)?;
    let plugin = repo
        .create(
            PluginPackage {
                api_version: API_VERSION,
                manifest,
                config,
            },
            true,
        )
        .await
        .map_err(bad)?;
    Ok(Json(json!({"success": true, "plugin": plugin})))
}

pub async fn put_plugin(Path(id): Path<String>, Json(mut package): Json<PluginPackage>) -> ApiResult {
    if id != package.manifest.id {
        return Err(bad("ID плагина нельзя изменить"));
    }
    let repo = PluginRepository::production();
    let existing = repo.read(&id).await.map_err(missing)?;
    package.manifest.created_at = existing.created_at;
    let plugin = repo.create(package, true).await.map_err(bad)?;
    Ok(Json(json!({"success": true, "plugin": plugin})))
}

pub async fn delete_plugin(Path(id): Path<String>) -> ApiResult {
    PluginRepository::production().remove(&id).await.map_err(missing)?;
    Ok(Json(json!({"success": true})))
}

async fn set_enabled(id: String, enabled: bool) -> ApiResult {
    let repo = PluginRepository::production();
    let mut package = repo.export(&id).await.map_err(missing)?;
    package.manifest.enabled = enabled;
    let plugin = repo.create(package, true).await.map_err(bad)?;
    Ok(Json(json!({"success": true, "plugin": plugin})))
}

pub async fn post_plugin_enable(Path(id): Path<String>) -> ApiResult {
    set_enabled(id, true).await
}
pub async fn post_plugin_disable(Path(id): Path<String>) -> ApiResult {
    set_enabled(id, false).await
}

pub async fn post_plugin_duplicate(Path(id): Path<String>) -> ApiResult {
    let repo = PluginRepository::production();
    let mut package = repo.export(&id).await.map_err(missing)?;
    let base = format!("{}-copy", package.manifest.id);
    let mut candidate = base.clone();
    for suffix in 2..100 {
        if !fs::try_exists(repo.dir(&candidate).map_err(bad)?)
            .await
            .map_err(io_error)
            .map_err(server)?
        {
            break;
        }
        candidate = format!("{base}-{suffix}");
    }
    package.manifest.id = candidate;
    package.manifest.name = format!("{} — копия", package.manifest.name);
    package.manifest.enabled = false;
    package.manifest.created_at.clear();
    let plugin = repo.create(package, false).await.map_err(bad)?;
    Ok(Json(json!({"success": true, "plugin": plugin})))
}

pub async fn get_plugin_export(Path(id): Path<String>) -> ApiResult {
    let package = PluginRepository::production().export(&id).await.map_err(missing)?;
    Ok(Json(json!({"success": true, "package": package})))
}

pub async fn post_plugin_import(Json(package): Json<PluginPackage>) -> ApiResult {
    let plugin = PluginRepository::production()
        .create(package, false)
        .await
        .map_err(bad)?;
    Ok(Json(json!({"success": true, "plugin": plugin})))
}

pub async fn post_plugin_validate(Json(package): Json<PluginPackage>) -> ApiResult {
    validate_package(&package).map_err(bad)?;
    let warnings = if package.manifest.hooks.is_empty() {
        vec!["Добавьте хотя бы один обработчик, чтобы плагин можно было запустить"]
    } else {
        Vec::new()
    };
    Ok(Json(json!({"success": true, "valid": true, "warnings": warnings})))
}

pub async fn get_plugin_templates() -> ApiResult {
    Ok(Json(json!({"success": true, "templates": templates()})))
}

pub async fn post_plugin_from_template(Json(request): Json<TemplateRequest>) -> ApiResult {
    let mut package = templates()
        .into_iter()
        .find(|p| p.manifest.id == request.template_id)
        .ok_or_else(|| missing("Шаблон не найден"))?;
    if let Some(id) = request.id {
        package.manifest.id = id;
    }
    if let Some(name) = request.name {
        package.manifest.name = name;
    }
    let plugin = PluginRepository::production()
        .create(package, false)
        .await
        .map_err(bad)?;
    Ok(Json(json!({"success": true, "plugin": plugin})))
}

pub async fn get_plugin_config(Path(id): Path<String>) -> ApiResult {
    let repo = PluginRepository::production();
    repo.read(&id).await.map_err(missing)?;
    let config = repo.config(&id).await.map_err(server)?;
    Ok(Json(json!({"success": true, "config": config})))
}

pub async fn put_plugin_config(Path(id): Path<String>, Json(config): Json<Value>) -> ApiResult {
    if !config.is_object() {
        return Err(bad("Конфигурация должна быть JSON-объектом"));
    }
    PluginRepository::production()
        .set_config(&id, &config)
        .await
        .map_err(bad)?;
    Ok(Json(json!({"success": true, "config": config})))
}

pub async fn post_plugin_run(Path(id): Path<String>, Json(request): Json<RunRequest>) -> ApiResult {
    let repo = PluginRepository::production();
    let plugin = repo.read(&id).await.map_err(missing)?;
    if !plugin.enabled {
        return Err(bad("Сначала включите плагин"));
    }
    if !plugin.permissions.iter().any(|p| p == "command") {
        return Err(bad("Плагину не выдано разрешение command"));
    }
    if serde_json::to_vec(&request.input)
        .map_err(|error| bad(error.to_string()))?
        .len()
        > MAX_INPUT_BYTES
    {
        return Err(bad(format!("Входные данные превышают {} КБ", MAX_INPUT_BYTES / 1024)));
    }
    let hook = plugin
        .hooks
        .get(&request.hook)
        .ok_or_else(|| missing("Обработчик не найден"))?;
    let config = repo.config(&id).await.map_err(server)?;
    let started = Instant::now();
    let mut command = Command::new("sh");
    command
        .arg("-c")
        .arg(&hook.command)
        .current_dir(repo.dir(&id).map_err(bad)?)
        .env("XKEEN_PLUGIN_ID", &id)
        .env(
            "XKEEN_PLUGIN_CONFIG",
            serde_json::to_string(&config).unwrap_or_default(),
        )
        .env(
            "XKEEN_PLUGIN_INPUT",
            serde_json::to_string(&request.input).unwrap_or_default(),
        )
        .kill_on_drop(true);
    let output = timeout(Duration::from_millis(hook.timeout_ms), command.output())
        .await
        .map_err(|_| bad(format!("Тайм-аут обработчика: {} мс", hook.timeout_ms)))?
        .map_err(|e| server(format!("Не удалось запустить обработчик: {e}")))?;
    let duration_ms = started.elapsed().as_millis();
    let stdout = truncate(String::from_utf8_lossy(&output.stdout).into_owned(), MAX_OUTPUT_BYTES);
    let stderr = truncate(String::from_utf8_lossy(&output.stderr).into_owned(), MAX_OUTPUT_BYTES);
    let code = output.status.code().unwrap_or(-1);
    append_log(&repo.dir(&id).map_err(bad)?.join("events.log"), &json!({"at": Utc::now().to_rfc3339(), "hook": request.hook, "code": code, "durationMs": duration_ms, "stdout": stdout, "stderr": stderr})).await;
    Ok(Json(
        json!({"success": output.status.success(), "code": code, "durationMs": duration_ms, "stdout": stdout, "stderr": stderr}),
    ))
}

fn truncate(mut value: String, max: usize) -> String {
    if value.len() <= max {
        return value;
    }
    let mut boundary = max.min(value.len());
    while boundary > 0 && !value.is_char_boundary(boundary) {
        boundary -= 1;
    }
    value.truncate(boundary);
    value.push_str("\n… вывод сокращён");
    value
}

async fn append_log(path: &FsPath, value: &Value) {
    let mut previous = fs::read(path).await.unwrap_or_default();
    if previous.len() > MAX_LOG_BYTES {
        previous = previous.split_off(previous.len() - MAX_LOG_BYTES);
    }
    if let Ok(mut file) = fs::File::create(path).await {
        let _ = file.write_all(&previous).await;
        let _ = file.write_all(format!("{}\n", value).as_bytes()).await;
    }
}

pub async fn get_plugin_logs(Path(id): Path<String>) -> ApiResult {
    let repo = PluginRepository::production();
    repo.read(&id).await.map_err(missing)?;
    let text = fs::read_to_string(repo.dir(&id).map_err(bad)?.join("events.log"))
        .await
        .unwrap_or_default();
    let events: Vec<Value> = text
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    Ok(Json(json!({"success": true, "events": events})))
}

pub async fn delete_plugin_logs(Path(id): Path<String>) -> ApiResult {
    let repo = PluginRepository::production();
    repo.read(&id).await.map_err(missing)?;
    let path = repo.dir(&id).map_err(bad)?.join("events.log");
    let _ = fs::remove_file(path).await;
    Ok(Json(json!({"success": true})))
}

pub async fn get_plugin_schema() -> impl IntoResponse {
    Json(json!({
        "success": true, "apiVersion": API_VERSION,
        "packageFormat": "xkeen-plugin+json",
        "permissions": ["command", "network", "config:read", "config:write", "service:control"],
        "hooks": {"custom": "Пользовательские обработчики, запускаемые через POST /run"},
        "limits": {"idLength": 64, "hooks": 20, "timeoutMs": 60000, "outputBytes": MAX_OUTPUT_BYTES, "configBytes": MAX_CONFIG_BYTES, "inputBytes": MAX_INPUT_BYTES},
        "endpoints": [
            "GET/POST /api/plugins", "GET/PUT/PATCH/DELETE /api/plugins/{id}",
            "POST /api/plugins/{id}/enable", "POST /api/plugins/{id}/disable", "POST /api/plugins/{id}/duplicate",
            "GET /api/plugins/{id}/export", "POST /api/plugins/import", "POST /api/plugins/validate",
            "GET /api/plugins/templates", "POST /api/plugins/from-template", "GET/PUT /api/plugins/{id}/config",
            "POST /api/plugins/{id}/run", "GET/DELETE /api/plugins/{id}/logs", "GET /api/plugins/schema"
        ]
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_repo() -> PluginRepository {
        PluginRepository {
            root: std::env::temp_dir().join(format!("xkeen-plugins-test-{}", uuid::Uuid::new_v4())),
        }
    }
    fn package(id: &str) -> PluginPackage {
        let mut hooks = BTreeMap::new();
        hooks.insert(
            "run".into(),
            PluginHook {
                command: "printf ok".into(),
                timeout_ms: 1000,
            },
        );
        PluginPackage {
            api_version: API_VERSION,
            manifest: PluginManifest {
                id: id.into(),
                name: "Test".into(),
                version: "1.0.0".into(),
                description: String::new(),
                author: String::new(),
                category: "test".into(),
                enabled: false,
                permissions: vec!["command".into()],
                hooks,
                config_schema: default_schema(),
                created_at: String::new(),
                updated_at: String::new(),
            },
            config: json!({"answer": 42}),
        }
    }

    #[tokio::test]
    async fn create_list_export_update_and_remove() {
        let repo = temp_repo();
        repo.create(package("test-plugin"), false).await.unwrap();
        assert_eq!(repo.list().await.unwrap().len(), 1);
        assert_eq!(repo.export("test-plugin").await.unwrap().config["answer"], 42);
        repo.set_config("test-plugin", &json!({"changed": true})).await.unwrap();
        assert_eq!(repo.config("test-plugin").await.unwrap()["changed"], true);
        assert!(repo.create(package("test-plugin"), false).await.is_err());
        repo.remove("test-plugin").await.unwrap();
        assert!(repo.list().await.unwrap().is_empty());
        let _ = fs::remove_dir_all(repo.root).await;
    }

    #[tokio::test]
    async fn package_update_keeps_manifest_and_config_in_sync() {
        let repo = temp_repo();
        let mut original = package("atomic-plugin");
        repo.create(original.clone(), false).await.unwrap();
        original.manifest.name = "Updated".into();
        original.config = json!({"answer": 84});
        repo.create(original, true).await.unwrap();
        let exported = repo.export("atomic-plugin").await.unwrap();
        assert_eq!(exported.manifest.name, "Updated");
        assert_eq!(exported.config["answer"], 84);
        let _ = fs::remove_dir_all(repo.root).await;
    }

    #[test]
    fn validates_semver_and_config_schema() {
        let mut value = package("schema-plugin");
        value.manifest.config_schema = json!({
            "type": "object",
            "properties": {
                "url": {"type": "string", "minLength": 8},
                "retries": {"type": "integer"},
                "enabled": {"type": "boolean"}
            },
            "required": ["url"]
        });
        value.config = json!({"url": "https://example.com", "retries": 3, "enabled": true});
        assert!(validate_package(&value).is_ok());
        value.config["retries"] = json!("three");
        assert_eq!(validate_package(&value).unwrap_err(), "Неверный тип config.retries");
        value.config = json!({"retries": 3});
        assert_eq!(
            validate_package(&value).unwrap_err(),
            "Не заполнено обязательное поле config.url"
        );
        value.manifest.version = "latest".into();
        assert_eq!(
            validate_manifest(&value.manifest).unwrap_err(),
            "Версия должна иметь формат 1.2.3"
        );
    }

    #[test]
    fn rejects_broken_schema_and_oversized_config() {
        let mut value = package("limits-plugin");
        value.manifest.config_schema = json!({"type": "array"});
        assert_eq!(
            validate_package(&value).unwrap_err(),
            "Корневой тип configSchema должен быть object"
        );
        value.manifest.config_schema = default_schema();
        value.config = json!({"payload": "x".repeat(MAX_CONFIG_BYTES + 1)});
        assert!(validate_package(&value).unwrap_err().contains("Конфигурация превышает"));
    }

    #[test]
    fn rejects_path_traversal_and_unknown_permissions() {
        assert!(validate_id("../root").is_err());
        assert!(validate_id("UPPER").is_err());
        let mut value = package("valid-plugin").manifest;
        value.permissions.push("root".into());
        assert!(validate_manifest(&value).is_err());
    }

    #[test]
    fn built_in_templates_are_valid() {
        assert!(templates().len() >= 3);
        for template in templates() {
            validate_manifest(&template.manifest).unwrap();
        }
    }
}
