use crate::healthchecker::{OutboundCheckResult, check_outbounds};
use crate::route_test::cidr::Cidr;
use crate::route_test::normalize_target;
use crate::types::{ApiResponse, AppState};
use crate::xray_subscriptions::{RoutingDestination, RoutingOutbound, routing_destinations, routing_outbounds};
use axum::Json;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tokio::process::Command;
use uuid::Uuid;

const STORE_PATH: &str = "/opt/etc/xkeen-ui/xray-routes.json";
const XRAY_CONFIG_DIR: &str = "/opt/etc/xray/configs";
const PREFERRED_ROUTING_FILE: &str = "/opt/etc/xray/configs/05_routing.json";
const MANAGED_PREFIX: &str = "xkeen-ui:";
const TELEGRAM_TRANSPORT_TAG: &str = "xkeen-ui:telegram-bot";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ManagedRoute {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub priority: i32,
    pub match_type: String,
    pub values: Vec<String>,
    pub destination_type: String,
    pub subscription_id: String,
    pub server_tag: String,
    pub network: String,
    pub port: String,
    pub source: Vec<String>,
    pub inbound_tags: Vec<String>,
    pub selection_mode: String,
    pub preferred_server_tags: Vec<String>,
    pub fallback_server_tags: Vec<String>,
    pub disabled_server_tags: Vec<String>,
    pub server_priorities: HashMap<String, u8>,
    pub block_on_failure: bool,
    pub probe_attempts: u8,
}

impl Default for ManagedRoute {
    fn default() -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: String::new(),
            enabled: true,
            priority: 100,
            match_type: "domain".into(),
            values: Vec::new(),
            destination_type: "subscription".into(),
            subscription_id: String::new(),
            server_tag: String::new(),
            network: "tcp,udp".into(),
            port: String::new(),
            source: Vec::new(),
            inbound_tags: vec!["redirect".into(), "tproxy".into()],
            selection_mode: "leastPing".into(),
            preferred_server_tags: Vec::new(),
            fallback_server_tags: Vec::new(),
            disabled_server_tags: Vec::new(),
            server_priorities: HashMap::new(),
            block_on_failure: true,
            probe_attempts: 5,
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct RouteStore {
    routes: Vec<ManagedRoute>,
}

#[derive(Deserialize)]
pub struct RouteQuery {
    id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerTestRequest {
    server_tags: Vec<String>,
    url: Option<String>,
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteProbeRequest {
    route_id: String,
    url: String,
    timeout_ms: Option<u64>,
    source_ip: Option<String>,
}

const MAX_SERVER_TESTS: usize = 32;
const MAX_PROBE_ATTEMPTS: usize = 5;

fn response<T: Serialize>(success: bool, error: Option<String>, data: Option<T>) -> Response {
    Json(ApiResponse { success, error, data }).into_response()
}

fn atomic_write(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("Некорректный путь")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id()
    ));
    std::fs::write(&tmp, data).map_err(|error| error.to_string())?;
    std::fs::rename(&tmp, path).map_err(|error| error.to_string())
}

fn load_store() -> Result<RouteStore, String> {
    match std::fs::read_to_string(STORE_PATH) {
        Ok(text) => serde_json::from_str(&text).map_err(|error| format!("Ошибка чтения маршрутов: {error}")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(RouteStore::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn routing_file() -> Result<PathBuf, String> {
    let preferred = PathBuf::from(PREFERRED_ROUTING_FILE);
    if preferred.is_file() {
        return Ok(preferred);
    }
    let entries = std::fs::read_dir(XRAY_CONFIG_DIR).map_err(|error| error.to_string())?;
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if !entry.file_type().is_ok_and(|kind| kind.is_file())
            || path.extension().and_then(|value| value.to_str()) != Some("json")
        {
            continue;
        }
        if let Ok(bytes) = std::fs::read(&path)
            && serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|value| value.get("routing").cloned())
                .is_some()
        {
            return Ok(path);
        }
    }
    Err("Файл маршрутизации Xray не найден".into())
}

fn normalize_lines(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .flat_map(|value| value.lines().map(str::to_string).collect::<Vec<_>>())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && seen.insert(value.clone()))
        .collect()
}

fn validate_route(route: &mut ManagedRoute, destinations: &[RoutingDestination]) -> Result<(), String> {
    route.name = route.name.trim().to_string();
    route.values = normalize_lines(std::mem::take(&mut route.values));
    route.source = normalize_lines(std::mem::take(&mut route.source));
    route.inbound_tags = normalize_lines(std::mem::take(&mut route.inbound_tags));
    route.preferred_server_tags = normalize_lines(std::mem::take(&mut route.preferred_server_tags));
    route.fallback_server_tags = normalize_lines(std::mem::take(&mut route.fallback_server_tags));
    route.disabled_server_tags = normalize_lines(std::mem::take(&mut route.disabled_server_tags));
    route.server_priorities.retain(|tag, priority| {
        *priority = (*priority).clamp(1, 5);
        !tag.trim().is_empty()
    });
    route.port = route.port.trim().to_string();
    route.server_tag = route.server_tag.trim().to_string();
    route.subscription_id = route.subscription_id.trim().to_string();
    if route.id.trim().is_empty() {
        route.id = Uuid::new_v4().to_string();
    }
    if route.name.is_empty() || route.name.len() > 96 || route.name.contains(['\r', '\n']) {
        return Err("Укажите корректное название маршрута".into());
    }
    if route.match_type != "device" && (route.values.is_empty() || route.values.len() > 128) {
        return Err("Укажите от 1 до 128 сайтов или IP-адресов".into());
    }
    match route.match_type.as_str() {
        "domain" => {
            for value in &route.values {
                let plain = value
                    .strip_prefix("domain:")
                    .or_else(|| value.strip_prefix("full:"))
                    .unwrap_or(value);
                if !value.starts_with("regexp:")
                    && !value.starts_with("keyword:")
                    && !value.starts_with("geosite:")
                    && !value.starts_with("ext:")
                    && normalize_target(plain).is_err()
                {
                    return Err(format!("Некорректный сайт: {value}"));
                }
            }
        }
        "ip" => {
            if let Some(value) = route.values.iter().find(|value| Cidr::parse_or_host(value).is_none()) {
                return Err(format!("Некорректный IP или CIDR: {value}"));
            }
        }
        "device" => {
            route.values.clear();
            if route.source.is_empty() {
                return Err("Выберите устройство или укажите его IP-адрес".into());
            }
        }
        _ => return Err("Неизвестный тип условия".into()),
    }
    if !matches!(route.network.as_str(), "tcp" | "udp" | "tcp,udp") {
        return Err("Некорректный транспорт".into());
    }
    if !route.port.is_empty()
        && !route.port.split(',').all(|part| {
            part.trim().split_once('-').map_or_else(
                || part.trim().parse::<u16>().is_ok(),
                |(a, b)| a.trim().parse::<u16>().is_ok() && b.trim().parse::<u16>().is_ok(),
            )
        })
    {
        return Err("Некорректные порты".into());
    }
    if let Some(value) = route.source.iter().find(|value| Cidr::parse_or_host(value).is_none()) {
        return Err(format!("Некорректный источник: {value}"));
    }
    if !matches!(route.selection_mode.as_str(), "leastPing" | "random") {
        return Err("Неизвестный режим выбора сервера".into());
    }
    route.probe_attempts = route.probe_attempts.clamp(1, MAX_PROBE_ATTEMPTS as u8);
    let available_tags: HashSet<_> = destinations.iter().map(|item| item.server_tag.as_str()).collect();
    if let Some(tag) = route
        .preferred_server_tags
        .iter()
        .chain(route.fallback_server_tags.iter())
        .chain(route.disabled_server_tags.iter())
        .chain(route.server_priorities.keys())
        .find(|tag| !available_tags.contains(tag.as_str()))
    {
        return Err(format!("Сервер больше недоступен: {tag}"));
    }
    match route.destination_type.as_str() {
        "subscription" => {
            if !destinations
                .iter()
                .any(|item| item.subscription_id == route.subscription_id)
            {
                return Err("Выбранная подписка не содержит доступных серверов".into());
            }
            if route.preferred_server_tags.iter().any(|tag| {
                !destinations
                    .iter()
                    .any(|item| item.subscription_id == route.subscription_id && item.server_tag == *tag)
            }) {
                return Err("Предпочтительный сервер не входит в выбранную подписку".into());
            }
            let subscription_tags: HashSet<_> = destinations
                .iter()
                .filter(|item| item.subscription_id == route.subscription_id)
                .map(|item| item.server_tag.as_str())
                .collect();
            if route
                .disabled_server_tags
                .iter()
                .any(|tag| !subscription_tags.contains(tag.as_str()))
                || route
                    .server_priorities
                    .keys()
                    .any(|tag| !subscription_tags.contains(tag.as_str()))
            {
                return Err("Настройка сервера не относится к выбранной подписке".into());
            }
            if subscription_tags
                .iter()
                .all(|tag| route.disabled_server_tags.iter().any(|disabled| disabled == *tag))
            {
                return Err("Включите хотя бы один сервер подписки".into());
            }
            // Старые маршруты с «предпочтительными» серверами автоматически
            // превращаются в два строгих приоритета без потери настроек.
            if route.server_priorities.is_empty() && !route.preferred_server_tags.is_empty() {
                for tag in &subscription_tags {
                    route.server_priorities.insert(
                        (*tag).to_string(),
                        if route.preferred_server_tags.iter().any(|preferred| preferred == *tag) {
                            1
                        } else {
                            2
                        },
                    );
                }
            }
            route.fallback_server_tags.clear();
        }
        "server" => {
            if !destinations.iter().any(|item| item.server_tag == route.server_tag) {
                return Err("Выбранный сервер больше недоступен".into());
            }
            route.preferred_server_tags.clear();
            route.disabled_server_tags.clear();
            route.fallback_server_tags.retain(|tag| tag != &route.server_tag);
            let allowed: HashSet<_> = std::iter::once(route.server_tag.as_str())
                .chain(route.fallback_server_tags.iter().map(String::as_str))
                .collect();
            route.server_priorities.retain(|tag, priority| {
                if tag != &route.server_tag {
                    *priority = (*priority).clamp(2, 5);
                }
                allowed.contains(tag.as_str())
            });
            route.server_priorities.insert(route.server_tag.clone(), 1);
        }
        "direct" | "block" => {
            route.preferred_server_tags.clear();
            route.fallback_server_tags.clear();
            route.disabled_server_tags.clear();
            route.server_priorities.clear();
        }
        _ => return Err("Выберите назначение маршрута".into()),
    }
    Ok(())
}

fn route_server_tiers(route: &ManagedRoute, destinations: &[RoutingDestination]) -> Vec<(u8, Vec<String>)> {
    let disabled: HashSet<_> = route.disabled_server_tags.iter().map(String::as_str).collect();
    let mut tiers: std::collections::BTreeMap<u8, Vec<String>> = std::collections::BTreeMap::new();
    if route.destination_type == "subscription" {
        let legacy_preferred = route.server_priorities.is_empty() && !route.preferred_server_tags.is_empty();
        for destination in destinations
            .iter()
            .filter(|item| item.subscription_id == route.subscription_id)
        {
            if disabled.contains(destination.server_tag.as_str()) {
                continue;
            }
            let priority = if legacy_preferred {
                if route.preferred_server_tags.contains(&destination.server_tag) {
                    1
                } else {
                    2
                }
            } else {
                route
                    .server_priorities
                    .get(&destination.server_tag)
                    .copied()
                    .unwrap_or(1)
                    .clamp(1, 5)
            };
            tiers.entry(priority).or_default().push(destination.server_tag.clone());
        }
    } else if route.destination_type == "server" {
        tiers.entry(1).or_default().push(route.server_tag.clone());
        for tag in &route.fallback_server_tags {
            let priority = route.server_priorities.get(tag).copied().unwrap_or(2).clamp(2, 5);
            tiers.entry(priority).or_default().push(tag.clone());
        }
    }
    tiers.into_iter().collect()
}

fn balancer_tag(route: &ManagedRoute, tier_index: usize, priority: u8) -> String {
    if tier_index == 0 {
        format!("{MANAGED_PREFIX}{}", route.id)
    } else {
        format!("{MANAGED_PREFIX}{}:priority:{priority}", route.id)
    }
}

fn loopback_tag(route: &ManagedRoute, tier_index: usize) -> String {
    format!("{MANAGED_PREFIX}{}:fallback:{tier_index}", route.id)
}

fn domain_value(value: &str) -> String {
    if ["domain:", "full:", "keyword:", "regexp:", "geosite:", "ext:"]
        .iter()
        .any(|prefix| value.starts_with(prefix))
    {
        value.to_string()
    } else {
        format!("domain:{value}")
    }
}

fn build_managed_rule(route: &ManagedRoute) -> Value {
    let mut rule = Map::new();
    rule.insert("type".into(), Value::String("field".into()));
    rule.insert("ruleTag".into(), Value::String(format!("{MANAGED_PREFIX}{}", route.id)));
    if route.match_type == "domain" {
        rule.insert(
            "domain".into(),
            Value::Array(
                route
                    .values
                    .iter()
                    .map(|value| Value::String(domain_value(value)))
                    .collect(),
            ),
        );
    } else if route.match_type == "ip" {
        rule.insert(
            "ip".into(),
            Value::Array(route.values.iter().cloned().map(Value::String).collect()),
        );
    }
    if !route.inbound_tags.is_empty() {
        rule.insert(
            "inboundTag".into(),
            Value::Array(route.inbound_tags.iter().cloned().map(Value::String).collect()),
        );
    }
    rule.insert("network".into(), Value::String(route.network.clone()));
    if !route.port.is_empty() {
        rule.insert("port".into(), Value::String(route.port.clone()));
    }
    if !route.source.is_empty() {
        rule.insert(
            "source".into(),
            Value::Array(route.source.iter().cloned().map(Value::String).collect()),
        );
    }
    match route.destination_type.as_str() {
        "subscription" => {
            rule.insert(
                "balancerTag".into(),
                Value::String(format!("{MANAGED_PREFIX}{}", route.id)),
            );
        }
        "server" => {
            if route.fallback_server_tags.is_empty() {
                rule.insert("outboundTag".into(), Value::String(route.server_tag.clone()));
            } else {
                rule.insert(
                    "balancerTag".into(),
                    Value::String(format!("{MANAGED_PREFIX}{}", route.id)),
                );
            }
        }
        "direct" | "block" => {
            rule.insert("outboundTag".into(), Value::String(route.destination_type.clone()));
        }
        _ => {}
    }
    Value::Object(rule)
}

fn is_managed(value: &Value, field: &str) -> bool {
    value
        .get(field)
        .and_then(Value::as_str)
        .is_some_and(|tag| tag.starts_with(MANAGED_PREFIX) && tag != TELEGRAM_TRANSPORT_TAG)
}

fn is_final_rule(rule: &Value) -> bool {
    let Some(object) = rule.as_object() else { return false };
    (object.contains_key("outboundTag") || object.contains_key("balancerTag"))
        && !["domain", "ip", "source", "sourcePort", "port", "protocol", "user", "attrs"]
            .iter()
            .any(|field| object.contains_key(*field))
}

fn is_block_rule(rule: &Value) -> bool {
    rule.get("outboundTag").and_then(Value::as_str) == Some("block")
}

fn render_routing_config(
    store: &RouteStore, destinations: &[RoutingDestination], bytes: &[u8],
) -> Result<Vec<u8>, String> {
    let mut root: Value =
        serde_json::from_slice(bytes).map_err(|error| format!("Ошибка чтения конфигурации маршрутизации: {error}"))?;
    let mut outbounds = root
        .get_mut("outbounds")
        .and_then(Value::as_array_mut)
        .map(std::mem::take)
        .unwrap_or_default();
    outbounds.retain(|outbound| {
        !(is_managed(outbound, "tag") && outbound.get("protocol").and_then(Value::as_str) == Some("loopback"))
    });
    let routing = root
        .get_mut("routing")
        .and_then(Value::as_object_mut)
        .ok_or("В конфигурации отсутствует объект routing")?;
    let mut rules = routing
        .remove("rules")
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default();
    rules.retain(|rule| !is_managed(rule, "ruleTag"));
    let mut fallback_rules = Vec::new();
    let mut managed_balancers = Vec::new();
    for route in store.routes.iter().filter(|route| route.enabled) {
        let tiers = route_server_tiers(route, destinations);
        if tiers.is_empty() || (route.destination_type == "server" && tiers.len() == 1) {
            continue;
        }
        for (index, (priority, selector)) in tiers.iter().enumerate() {
            let final_tier = index + 1 == tiers.len();
            let fallback = if final_tier {
                if route.block_on_failure {
                    "block".to_string()
                } else {
                    "direct".to_string()
                }
            } else {
                let tag = loopback_tag(route, index);
                outbounds.push(json!({
                    "tag": tag,
                    "protocol": "loopback",
                    "settings": { "inboundTag": tag }
                }));
                let next_priority = tiers[index + 1].0;
                fallback_rules.push(json!({
                    "type": "field",
                    "ruleTag": format!("{MANAGED_PREFIX}{}:fallback-rule:{index}", route.id),
                    "inboundTag": [tag],
                    "balancerTag": balancer_tag(route, index + 1, next_priority)
                }));
                tag
            };
            managed_balancers.push(json!({
                "tag": balancer_tag(route, index, *priority),
                "selector": selector,
                "strategy": { "type": route.selection_mode },
                "fallbackTag": fallback
            }));
        }
    }
    rules.splice(0..0, fallback_rules);
    let mut enabled: Vec<_> = store.routes.iter().filter(|route| route.enabled).collect();
    enabled.sort_by_key(|route| route.priority);
    let (device_routes, regular_routes): (Vec<_>, Vec<_>) =
        enabled.into_iter().partition(|route| route.match_type == "device");
    let device_insert_at = rules
        .iter()
        .position(|rule| !is_block_rule(rule))
        .unwrap_or(rules.len());
    rules.splice(
        device_insert_at..device_insert_at,
        device_routes.into_iter().map(build_managed_rule),
    );
    let regular_insert_at = rules.iter().rposition(is_final_rule).unwrap_or(rules.len());
    rules.splice(
        regular_insert_at..regular_insert_at,
        regular_routes.into_iter().map(build_managed_rule),
    );
    routing.insert("rules".into(), Value::Array(rules));

    let mut balancers = routing
        .remove("balancers")
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default();
    balancers.retain(|balancer| !is_managed(balancer, "tag"));
    balancers.extend(managed_balancers);
    routing.insert("balancers".into(), Value::Array(balancers));
    root.as_object_mut()
        .ok_or("Корень конфигурации должен быть объектом")?
        .insert("outbounds".into(), Value::Array(outbounds));
    serde_json::to_vec_pretty(&root).map_err(|error| error.to_string())
}

fn outbound_tags() -> Vec<String> {
    let mut tags = Vec::new();
    let Ok(entries) = std::fs::read_dir(XRAY_CONFIG_DIR) else {
        return tags;
    };
    for entry in entries.filter_map(Result::ok) {
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        tags.extend(
            value["outbounds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|outbound| outbound["tag"].as_str().map(str::to_string)),
        );
    }
    tags
}

fn system_summary(bytes: &[u8]) -> Result<Value, String> {
    let root: Value = serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
    let routing = root
        .get("routing")
        .and_then(Value::as_object)
        .ok_or("В конфигурации отсутствует routing")?;
    let rules = routing
        .get("rules")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let managed_rules = rules.iter().filter(|rule| is_managed(rule, "ruleTag")).count();
    let unmanaged_rules = rules.len().saturating_sub(managed_rules);
    let default_route = rules
        .iter()
        .rev()
        .find_map(|rule| {
            rule.get("outboundTag")
                .or_else(|| rule.get("balancerTag"))
                .and_then(Value::as_str)
        })
        .unwrap_or("не задан");
    let default_candidates = if let Some(balancer) = routing["balancers"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|balancer| balancer["tag"].as_str() == Some(default_route))
    {
        let selectors = balancer["selector"].as_array().cloned().unwrap_or_default();
        outbound_tags()
            .into_iter()
            .filter(|tag| {
                selectors
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|selector| tag.starts_with(selector))
            })
            .collect::<Vec<_>>()
    } else if default_route != "не задан" {
        vec![default_route.to_string()]
    } else {
        Vec::new()
    };
    Ok(json!({
        "domainStrategy": routing.get("domainStrategy").and_then(Value::as_str).unwrap_or("AsIs"),
        "unmanagedRules": unmanaged_rules,
        "managedRules": managed_rules,
        "defaultRoute": default_route,
        "defaultCandidates": default_candidates,
    }))
}

pub(crate) fn default_route_description() -> Result<String, String> {
    let bytes = std::fs::read(routing_file()?).map_err(|error| error.to_string())?;
    let summary = system_summary(&bytes)?;
    let route = summary["defaultRoute"].as_str().unwrap_or("не задан");
    let candidates = summary["defaultCandidates"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    Ok(if candidates.is_empty() {
        format!("Общий маршрут: {route}; подходящих серверов не найдено")
    } else {
        format!("Общий маршрут: {route}\nКандидаты: {}", candidates.join(", "))
    })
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
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("Xray не запустился с новой маршрутизацией".into())
    }
}

async fn save_and_apply(state: &AppState, store: &RouteStore) -> Result<(), String> {
    let path = routing_file()?;
    let old_config = std::fs::read(&path).map_err(|error| error.to_string())?;
    let old_store = std::fs::read(STORE_PATH).ok();
    let destinations = routing_destinations()?;
    let new_config = render_routing_config(store, &destinations, &old_config)?;
    let new_store = serde_json::to_vec_pretty(store).map_err(|error| error.to_string())?;
    if let Err(error) = atomic_write(Path::new(STORE_PATH), &new_store).and_then(|_| atomic_write(&path, &new_config)) {
        if let Some(old_store) = old_store.as_deref() {
            let _ = atomic_write(Path::new(STORE_PATH), old_store);
        } else {
            let _ = std::fs::remove_file(STORE_PATH);
        }
        let _ = atomic_write(&path, &old_config);
        return Err(error);
    }
    if let Err(error) = restart_xray(state).await {
        if let Some(old_store) = old_store.as_deref() {
            let _ = atomic_write(Path::new(STORE_PATH), old_store);
        } else {
            let _ = std::fs::remove_file(STORE_PATH);
        }
        let _ = atomic_write(&path, &old_config);
        let _ = restart_xray(state).await;
        return Err(error);
    }
    Ok(())
}

fn response_data(store: RouteStore) -> Result<Value, String> {
    let path = routing_file()?;
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    let destinations = routing_destinations()?;
    Ok(json!({ "routes": store.routes, "destinations": destinations, "system": system_summary(&bytes)? }))
}

pub async fn get_routes() -> Response {
    match load_store().and_then(response_data) {
        Ok(data) => response(true, None, Some(data)),
        Err(error) => response::<Value>(false, Some(error), None),
    }
}

pub async fn post_route(State(state): State<AppState>, Json(mut route): Json<ManagedRoute>) -> Response {
    let _guard = state.app_config_lock.lock().await;
    let destinations = match routing_destinations() {
        Ok(value) => value,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    route.id = Uuid::new_v4().to_string();
    if let Err(error) = validate_route(&mut route, &destinations) {
        return response::<Value>(false, Some(error), None);
    }
    let mut store = match load_store() {
        Ok(value) => value,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    store.routes.push(route);
    match save_and_apply(&state, &store).await.and_then(|_| response_data(store)) {
        Ok(data) => response(true, None, Some(data)),
        Err(error) => response::<Value>(false, Some(error), None),
    }
}

pub async fn patch_route(State(state): State<AppState>, Json(mut route): Json<ManagedRoute>) -> Response {
    let _guard = state.app_config_lock.lock().await;
    let destinations = match routing_destinations() {
        Ok(value) => value,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    if let Err(error) = validate_route(&mut route, &destinations) {
        return response::<Value>(false, Some(error), None);
    }
    let mut store = match load_store() {
        Ok(value) => value,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    let Some(index) = store.routes.iter().position(|item| item.id == route.id) else {
        return response::<Value>(false, Some("Маршрут не найден".into()), None);
    };
    store.routes[index] = route;
    match save_and_apply(&state, &store).await.and_then(|_| response_data(store)) {
        Ok(data) => response(true, None, Some(data)),
        Err(error) => response::<Value>(false, Some(error), None),
    }
}

pub async fn delete_route(State(state): State<AppState>, Query(query): Query<RouteQuery>) -> Response {
    let Some(id) = query.id.filter(|id| !id.trim().is_empty()) else {
        return response::<Value>(false, Some("Не указан маршрут".into()), None);
    };
    let _guard = state.app_config_lock.lock().await;
    let mut store = match load_store() {
        Ok(value) => value,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    let previous = store.routes.len();
    store.routes.retain(|route| route.id != id);
    if store.routes.len() == previous {
        return response::<Value>(false, Some("Маршрут не найден".into()), None);
    }
    match save_and_apply(&state, &store).await.and_then(|_| response_data(store)) {
        Ok(data) => response(true, None, Some(data)),
        Err(error) => response::<Value>(false, Some(error), None),
    }
}

fn route_matches_source(route: &ManagedRoute, source: &str) -> bool {
    let Ok(source) = source.parse() else {
        return false;
    };
    route
        .source
        .iter()
        .filter_map(|value| Cidr::parse_or_host(value))
        .any(|network| network.contains(source))
}

pub(crate) fn device_route_for_source(source: &str) -> Result<Option<ManagedRoute>, String> {
    Ok(load_store()?
        .routes
        .into_iter()
        .filter(|route| route.enabled && route.match_type == "device")
        .filter(|route| route_matches_source(route, source))
        .min_by_key(|route| route.priority))
}

async fn router_device(state: &AppState, query: &str) -> Result<(String, Vec<String>), String> {
    let mut request = state
        .http_client
        .get("http://127.0.0.1:79/rci/show/device-list")
        .timeout(std::time::Duration::from_secs(5));
    if let Some(token) = &state.rci_token {
        request = request.header("X-Ndma-Tkn", token);
    }
    let value = request
        .send()
        .await
        .map_err(|error| error.to_string())?
        .json::<Value>()
        .await
        .map_err(|error| error.to_string())?;
    let query_lower = query.trim().to_lowercase();
    for host in value["host"].as_array().into_iter().flatten() {
        let name = host["name"]
            .as_str()
            .or_else(|| host["hostname"].as_str())
            .unwrap_or("Устройство");
        let mut sources = host["ip"].as_str().into_iter().map(str::to_string).collect::<Vec<_>>();
        sources.extend(
            host["ip6"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|value| value.split('%').next().unwrap_or(value).to_string()),
        );
        let matches = sources.iter().any(|source| source == query)
            || name.to_lowercase().contains(&query_lower)
            || host["hostname"]
                .as_str()
                .is_some_and(|hostname| hostname.to_lowercase().contains(&query_lower));
        if matches && !sources.is_empty() {
            return Ok((name.to_string(), sources));
        }
    }
    if Cidr::parse_or_host(query).is_some() {
        Ok((query.to_string(), vec![query.to_string()]))
    } else {
        Err("Устройство не найдено. Укажите его IP или часть имени".into())
    }
}

pub(crate) async fn configure_device_route(
    state: &AppState, query: &str, destination_type: &str, target: &str,
) -> Result<Option<ManagedRoute>, String> {
    let _guard = state.app_config_lock.lock().await;
    let (device_name, sources) = router_device(state, query).await?;
    let mut store = load_store()?;
    let existing = store.routes.iter().position(|route| {
        route.match_type == "device" && sources.iter().any(|source| route_matches_source(route, source))
    });
    if destination_type == "clear" {
        if let Some(index) = existing {
            store.routes.remove(index);
            save_and_apply(state, &store).await?;
        }
        return Ok(None);
    }
    let destinations = routing_destinations()?;
    let mut route = existing
        .and_then(|index| store.routes.get(index).cloned())
        .unwrap_or_else(|| ManagedRoute {
            name: format!("Устройство: {device_name}"),
            priority: 10,
            match_type: "device".into(),
            ..ManagedRoute::default()
        });
    route.enabled = true;
    route.source = sources;
    route.destination_type = destination_type.to_string();
    route.subscription_id.clear();
    route.server_tag.clear();
    match destination_type {
        "subscription" => route.subscription_id = target.trim().to_string(),
        "server" => route.server_tag = target.trim().to_string(),
        "direct" | "block" => {}
        _ => return Err("Используйте subscription, server, direct, block или clear".into()),
    }
    validate_route(&mut route, &destinations)?;
    if let Some(index) = existing {
        store.routes[index] = route.clone();
    } else {
        store.routes.push(route.clone());
    }
    save_and_apply(state, &store).await?;
    Ok(Some(route))
}

pub async fn post_server_test(State(state): State<AppState>, Json(request): Json<ServerTestRequest>) -> Response {
    let requested: HashSet<_> = request
        .server_tags
        .into_iter()
        .map(|tag| tag.trim().to_string())
        .filter(|tag| !tag.is_empty())
        .take(MAX_SERVER_TESTS + 1)
        .collect();
    if requested.is_empty() {
        return response::<Value>(false, Some("Выберите сервер для проверки".into()), None);
    }
    if requested.len() > MAX_SERVER_TESTS {
        return response::<Value>(
            false,
            Some(format!("За один раз можно проверить до {MAX_SERVER_TESTS} серверов")),
            None,
        );
    }
    let outbounds = match routing_outbounds() {
        Ok(items) => items
            .into_iter()
            .filter(|item| requested.contains(&item.destination.server_tag))
            .map(|item| item.outbound)
            .collect::<Vec<_>>(),
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    if outbounds.len() != requested.len() {
        return response::<Value>(
            false,
            Some("Один или несколько серверов больше недоступны".into()),
            None,
        );
    }
    match check_outbounds(&state, &outbounds, request.url.as_deref(), request.timeout_ms).await {
        Ok(results) => response(true, None, Some(json!({ "results": results }))),
        Err(error) => response::<Value>(false, Some(error), None),
    }
}

fn probe_candidates(route: &ManagedRoute, outbounds: Vec<RoutingOutbound>) -> Result<(String, Vec<Value>), String> {
    let limit = usize::from(route.probe_attempts.clamp(1, MAX_PROBE_ATTEMPTS as u8));
    match route.destination_type.as_str() {
        "block" => Err("Маршрут блокирует соединение — запрос не отправлялся".into()),
        "direct" => Ok((
            "direct".into(),
            vec![json!({ "tag": "direct", "protocol": "freedom", "settings": {} })],
        )),
        "server" | "subscription" => {
            let destinations = outbounds
                .iter()
                .map(|item| item.destination.clone())
                .collect::<Vec<_>>();
            let order = route_server_tiers(route, &destinations)
                .into_iter()
                .flat_map(|(_, tags)| tags)
                .take(limit)
                .collect::<Vec<_>>();
            let by_tag: HashMap<_, _> = outbounds
                .into_iter()
                .map(|item| (item.destination.server_tag, item.outbound))
                .collect();
            let candidates = order
                .into_iter()
                .filter_map(|tag| by_tag.get(&tag).cloned())
                .collect::<Vec<_>>();
            if candidates.is_empty() {
                Err(if route.destination_type == "server" {
                    "Выбранный сервер больше недоступен".into()
                } else {
                    "В выбранной подписке нет включённых серверов".into()
                })
            } else {
                Ok((route.destination_type.clone(), candidates))
            }
        }
        _ => Err("Неизвестное назначение маршрута".into()),
    }
}

pub async fn post_route_probe(State(state): State<AppState>, Json(request): Json<RouteProbeRequest>) -> Response {
    let store = match load_store() {
        Ok(store) => store,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    let Some(route) = store.routes.iter().find(|route| route.id == request.route_id.trim()) else {
        return response::<Value>(false, Some("Маршрут не найден".into()), None);
    };
    if !route.enabled {
        return response::<Value>(false, Some("Сначала включите маршрут".into()), None);
    }
    let outbounds = match routing_outbounds() {
        Ok(outbounds) => outbounds,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    let (mode, candidates) = match probe_candidates(route, outbounds) {
        Ok(value) => value,
        Err(error) => return response::<Value>(false, Some(error), None),
    };
    let mut attempts: Vec<OutboundCheckResult> = Vec::new();
    for outbound in candidates {
        let result = match check_outbounds(&state, &[outbound], Some(request.url.trim()), request.timeout_ms).await {
            Ok(mut results) => results
                .pop()
                .ok_or_else(|| "Xray не вернул результат проверки".to_string()),
            Err(error) => Err(error),
        };
        match result {
            Ok(result) => {
                let success = result.success;
                attempts.push(result);
                if success {
                    break;
                }
            }
            Err(error) => {
                attempts.push(OutboundCheckResult {
                    tag: String::new(),
                    success: false,
                    latency_ms: 0,
                    status: None,
                    error: Some(error),
                });
            }
        }
    }
    let success = attempts.iter().any(|attempt| attempt.success);
    let successful_attempt = attempts.iter().position(|attempt| attempt.success);
    let destinations = routing_destinations().unwrap_or_default();
    let tiers = route_server_tiers(route, &destinations);
    let primary_tags: HashSet<_> = tiers
        .first()
        .into_iter()
        .flat_map(|(_, tags)| tags.iter())
        .map(String::as_str)
        .collect();
    let successful_tag = successful_attempt
        .and_then(|index| attempts.get(index))
        .map(|attempt| attempt.tag.as_str());
    response(
        true,
        None,
        Some(json!({
            "probe": {
                "success": success,
                "mode": mode,
                "url": request.url.trim(),
                "attempts": attempts,
                "decision": {
                    "routeName": route.name,
                    "destinationType": route.destination_type,
                    "sourceIp": request.source_ip.as_deref().unwrap_or("маршрутизатор"),
                    "blockOnFailure": route.block_on_failure,
                    "failoverEnabled": tiers.len() > 1,
                    "fallbackUsed": successful_tag.is_some_and(|tag| !primary_tags.contains(tag)),
                }
            }
        })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn destination() -> RoutingDestination {
        RoutingDestination {
            subscription_id: "sub-1".into(),
            subscription_name: "VPN".into(),
            server_tag: "VPN · NL".into(),
            server_name: "NL".into(),
            health_tag: "VPN · NL".into(),
        }
    }

    #[test]
    fn validates_domain_and_ip_routes() {
        let destinations = vec![destination()];
        let mut domain = ManagedRoute {
            name: "YouTube".into(),
            values: vec!["youtube.com".into()],
            subscription_id: "sub-1".into(),
            ..Default::default()
        };
        assert!(validate_route(&mut domain, &destinations).is_ok());
        let mut ip = ManagedRoute {
            name: "IP".into(),
            match_type: "ip".into(),
            values: vec!["1.1.1.0/24".into()],
            destination_type: "server".into(),
            server_tag: "VPN · NL".into(),
            ..Default::default()
        };
        assert!(validate_route(&mut ip, &destinations).is_ok());
        ip.values = vec!["999.1.1.1".into()];
        assert!(validate_route(&mut ip, &destinations).is_err());

        let mut device = ManagedRoute {
            name: "Xbox".into(),
            match_type: "device".into(),
            values: Vec::new(),
            source: vec!["192.168.1.55".into(), "2001:db8::55".into()],
            destination_type: "server".into(),
            server_tag: "VPN · NL".into(),
            ..Default::default()
        };
        assert!(validate_route(&mut device, &destinations).is_ok());
    }

    #[test]
    fn inserts_managed_rules_before_final_rule_and_preserves_system_rules() {
        let store = RouteStore {
            routes: vec![ManagedRoute {
                id: "r1".into(),
                name: "YouTube".into(),
                values: vec!["youtube.com".into()],
                subscription_id: "sub-1".into(),
                ..Default::default()
            }],
        };
        let input = serde_json::to_vec(&json!({ "routing": { "rules": [
            { "type": "field", "ruleTag": TELEGRAM_TRANSPORT_TAG, "inboundTag": ["xkeen-ui-telegram"], "balancerTag": TELEGRAM_TRANSPORT_TAG },
            { "type": "field", "domain": ["domain:local"], "outboundTag": "direct" },
            { "type": "field", "network": "tcp,udp", "balancerTag": "auto" }
        ], "balancers": [
            { "tag": TELEGRAM_TRANSPORT_TAG, "selector": ["VPN"] },
            { "tag": "auto", "selector": ["VPN"] }
        ] } }))
        .unwrap();
        let output: Value =
            serde_json::from_slice(&render_routing_config(&store, &[destination()], &input).unwrap()).unwrap();
        let rules = output["routing"]["rules"].as_array().unwrap();
        assert_eq!(rules.len(), 4);
        assert_eq!(rules[0]["ruleTag"], TELEGRAM_TRANSPORT_TAG);
        assert_eq!(rules[2]["ruleTag"], "xkeen-ui:r1");
        assert_eq!(rules[3]["balancerTag"], "auto");
        assert_eq!(output["routing"]["balancers"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn rerender_replaces_managed_entries_instead_of_duplicating() {
        let store = RouteStore {
            routes: vec![ManagedRoute {
                id: "r1".into(),
                name: "Reddit".into(),
                values: vec!["reddit.com".into()],
                subscription_id: "sub-1".into(),
                ..Default::default()
            }],
        };
        let input = serde_json::to_vec(&json!({ "routing": { "rules": [], "balancers": [] } })).unwrap();
        let once = render_routing_config(&store, &[destination()], &input).unwrap();
        let twice = render_routing_config(&store, &[destination()], &once).unwrap();
        let output: Value = serde_json::from_slice(&twice).unwrap();
        assert_eq!(output["routing"]["rules"].as_array().unwrap().len(), 1);
        assert_eq!(output["routing"]["balancers"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn device_route_overrides_direct_rules_but_keeps_leading_blocks() {
        let store = RouteStore {
            routes: vec![ManagedRoute {
                id: "xbox".into(),
                name: "Xbox".into(),
                match_type: "device".into(),
                values: Vec::new(),
                source: vec!["192.168.1.55".into()],
                destination_type: "server".into(),
                server_tag: "VPN · NL".into(),
                priority: 10,
                ..Default::default()
            }],
        };
        let input = serde_json::to_vec(&json!({ "routing": { "rules": [
            { "type": "field", "port": "135", "outboundTag": "block" },
            { "type": "field", "ip": ["ext:geoip.dat:ru"], "outboundTag": "direct" },
            { "type": "field", "network": "tcp,udp", "balancerTag": "auto" }
        ] } }))
        .unwrap();
        let output: Value =
            serde_json::from_slice(&render_routing_config(&store, &[destination()], &input).unwrap()).unwrap();
        let rules = output["routing"]["rules"].as_array().unwrap();
        assert_eq!(rules[0]["outboundTag"], "block");
        assert_eq!(rules[1]["ruleTag"], "xkeen-ui:xbox");
        assert_eq!(rules[1]["source"][0], "192.168.1.55");
        assert_eq!(rules[2]["outboundTag"], "direct");
    }

    #[test]
    fn probe_uses_exact_server_and_limits_subscription_fallbacks() {
        let make_outbound = |index: usize| RoutingOutbound {
            destination: RoutingDestination {
                subscription_id: "sub-1".into(),
                subscription_name: "VPN".into(),
                server_tag: format!("VPN · node-{index}"),
                server_name: format!("node-{index}"),
                health_tag: format!("VPN · node-{index}"),
            },
            outbound: json!({ "tag": format!("VPN · node-{index}"), "protocol": "freedom" }),
        };
        let outbounds = (0..8).map(make_outbound).collect::<Vec<_>>();
        let subscription = ManagedRoute {
            destination_type: "subscription".into(),
            subscription_id: "sub-1".into(),
            ..Default::default()
        };
        let (_, candidates) = probe_candidates(&subscription, outbounds.clone()).unwrap();
        assert_eq!(candidates.len(), MAX_PROBE_ATTEMPTS);

        let server = ManagedRoute {
            destination_type: "server".into(),
            server_tag: "VPN · node-6".into(),
            ..Default::default()
        };
        let (_, candidates) = probe_candidates(&server, outbounds).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0]["tag"], "VPN · node-6");
    }

    #[test]
    fn renders_server_failover_with_kill_switch() {
        let primary = destination();
        let backup = RoutingDestination {
            server_tag: "VPN · DE".into(),
            server_name: "DE".into(),
            health_tag: "VPN · DE".into(),
            ..primary.clone()
        };
        let store = RouteStore {
            routes: vec![ManagedRoute {
                id: "reliable".into(),
                name: "Reliable VPN".into(),
                values: vec!["example.com".into()],
                destination_type: "server".into(),
                server_tag: primary.server_tag.clone(),
                fallback_server_tags: vec![backup.server_tag.clone()],
                block_on_failure: true,
                ..Default::default()
            }],
        };
        let input = serde_json::to_vec(&json!({ "routing": { "rules": [], "balancers": [] } })).unwrap();
        let output: Value =
            serde_json::from_slice(&render_routing_config(&store, &[primary, backup], &input).unwrap()).unwrap();
        let rules = output["routing"]["rules"].as_array().unwrap();
        assert!(
            rules
                .iter()
                .any(|rule| rule["ruleTag"] == "xkeen-ui:reliable" && rule["balancerTag"] == "xkeen-ui:reliable")
        );
        assert!(
            rules
                .iter()
                .any(|rule| rule["ruleTag"] == "xkeen-ui:reliable:fallback-rule:0"
                    && rule["balancerTag"] == "xkeen-ui:reliable:priority:2")
        );
        assert_eq!(output["routing"]["balancers"][0]["selector"], json!(["VPN · NL"]));
        assert_eq!(
            output["routing"]["balancers"][0]["fallbackTag"],
            "xkeen-ui:reliable:fallback:0"
        );
        assert_eq!(output["routing"]["balancers"][0]["strategy"]["type"], "leastPing");
        assert_eq!(output["routing"]["balancers"][1]["selector"], json!(["VPN · DE"]));
        assert_eq!(output["routing"]["balancers"][1]["fallbackTag"], "block");
        assert_eq!(output["outbounds"][0]["protocol"], "loopback");
        assert_eq!(
            output["outbounds"][0]["settings"]["inboundTag"],
            "xkeen-ui:reliable:fallback:0"
        );
    }

    #[test]
    fn subscription_priorities_exclude_disabled_servers_and_rerender_cleanly() {
        let first = destination();
        let second = RoutingDestination {
            server_tag: "VPN · DE".into(),
            server_name: "DE".into(),
            health_tag: "VPN · DE".into(),
            ..first.clone()
        };
        let disabled = RoutingDestination {
            server_tag: "VPN · RU".into(),
            server_name: "RU".into(),
            health_tag: "VPN · RU".into(),
            ..first.clone()
        };
        let destinations = vec![first.clone(), second.clone(), disabled.clone()];
        let store = RouteStore {
            routes: vec![ManagedRoute {
                id: "tiered".into(),
                name: "Tiered subscription".into(),
                values: vec!["example.com".into()],
                subscription_id: "sub-1".into(),
                disabled_server_tags: vec![disabled.server_tag.clone()],
                server_priorities: HashMap::from([(first.server_tag.clone(), 1), (second.server_tag.clone(), 2)]),
                ..Default::default()
            }],
        };
        let input =
            serde_json::to_vec(&json!({ "routing": { "rules": [], "balancers": [] }, "outbounds": [] })).unwrap();
        let once = render_routing_config(&store, &destinations, &input).unwrap();
        let twice = render_routing_config(&store, &destinations, &once).unwrap();
        let output: Value = serde_json::from_slice(&twice).unwrap();
        let text = String::from_utf8(twice).unwrap();
        assert!(!text.contains("VPN · RU"));
        assert_eq!(output["routing"]["balancers"].as_array().unwrap().len(), 2);
        assert_eq!(output["outbounds"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn validation_rejects_subscription_with_every_server_disabled() {
        let destinations = vec![destination()];
        let mut route = ManagedRoute {
            name: "Offline".into(),
            values: vec!["example.com".into()],
            subscription_id: "sub-1".into(),
            disabled_server_tags: vec!["VPN · NL".into()],
            ..Default::default()
        };
        assert_eq!(
            validate_route(&mut route, &destinations).unwrap_err(),
            "Включите хотя бы один сервер подписки"
        );
    }
}
