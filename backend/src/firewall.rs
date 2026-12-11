use crate::types::ApiResponse;
use axum::Json;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use tokio::process::Command;

const MANAGED_COMMENT: &str = "XKeen-UI";
const PERSISTENCE_FILE: &str = "/opt/etc/xkeen-ui/firewall-managed.json";
const HISTORY_DIR: &str = "/opt/etc/xkeen-ui/firewall-history";
const PROFILES_FILE: &str = "/opt/etc/xkeen-ui/firewall-profiles.json";
const PENDING_ROLLBACK_FILE: &str = "/opt/etc/xkeen-ui/firewall-pending-rollback.json";
const ROLLBACK_SECONDS: u64 = 45;

fn default_family() -> String {
    "ipv4".into()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Provider {
    Nftables,
    Ufw,
    Iptables,
}

impl Provider {
    fn as_str(self) -> &'static str {
        match self {
            Self::Nftables => "nftables",
            Self::Ufw => "ufw",
            Self::Iptables => "iptables",
        }
    }
}

#[derive(Clone, Serialize)]
pub struct FirewallRule {
    id: usize,
    table: Option<String>,
    chain: Option<String>,
    action: String,
    specification: String,
    managed: bool,
    editable: bool,
    direction: Option<String>,
    protocol: Option<String>,
    family: String,
    port: Option<u16>,
    source: Option<String>,
    destination: Option<String>,
    ports: Option<String>,
    source_ports: Option<String>,
    name: Option<String>,
    interface: Option<String>,
    states: Option<String>,
    rate_limit: Option<String>,
    packets: u64,
    bytes: u64,
    enabled: bool,
    logging: bool,
    last_hit: Option<String>,
    never_used: bool,
    shadowed_by: Option<usize>,
    device_mac: Option<String>,
    device_ip: Option<String>,
}

#[derive(Serialize)]
pub struct FirewallResponse {
    provider: String,
    active: bool,
    version: String,
    rules: Vec<FirewallRule>,
    note: String,
    rollback_token: Option<String>,
    rollback_seconds: Option<u64>,
    connectivity_ok: bool,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct AddRuleRequest {
    action: String,
    direction: String,
    protocol: String,
    #[serde(default = "default_family")]
    family: String,
    port: u16,
    #[serde(default)]
    source: String,
    #[serde(default)]
    destination: String,
    #[serde(default)]
    ports: String,
    #[serde(default)]
    source_ports: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    interface: String,
    #[serde(default)]
    states: String,
    #[serde(default)]
    rate_limit: String,
    #[serde(default)]
    logging: bool,
    #[serde(default)]
    device_mac: String,
    #[serde(default)]
    device_ip: String,
}

impl Default for AddRuleRequest {
    fn default() -> Self {
        Self {
            action: String::new(),
            direction: String::new(),
            protocol: String::new(),
            family: default_family(),
            port: 0,
            source: String::new(),
            destination: String::new(),
            ports: String::new(),
            source_ports: String::new(),
            name: String::new(),
            interface: String::new(),
            states: String::new(),
            rate_limit: String::new(),
            logging: false,
            device_mac: String::new(),
            device_ip: String::new(),
        }
    }
}

#[derive(Deserialize)]
pub struct DeleteRuleRequest {
    provider: String,
    index: usize,
    table: Option<String>,
    chain: Option<String>,
    #[serde(default = "default_family")]
    family: String,
}

#[derive(Deserialize)]
pub struct RuleActionRequest {
    provider: String,
    index: usize,
    table: Option<String>,
    chain: Option<String>,
    action: String,
    #[serde(default = "default_family")]
    family: String,
    #[serde(default)]
    target_index: Option<usize>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct PersistedRule {
    #[serde(default = "default_family")]
    family: String,
    table: String,
    chain: String,
    args: Vec<String>,
}

#[derive(Serialize)]
pub struct PersistenceResponse {
    success: bool,
    path: String,
    saved_rules: usize,
    history: Vec<String>,
    error: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    details: Vec<HistoryDetail>,
}

#[derive(Clone, Serialize)]
pub struct FirewallLogsResponse {
    success: bool,
    lines: Vec<String>,
    events: Vec<FirewallLogEvent>,
    error: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct FirewallLogEvent {
    line: String,
    timestamp: Option<String>,
    action: String,
    source: Option<String>,
    destination: Option<String>,
    source_port: Option<u16>,
    destination_port: Option<u16>,
    protocol: Option<String>,
    rule_name: Option<String>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct SnapshotRequest {
    #[serde(default)]
    author: String,
    #[serde(default)]
    reason: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct HistoryDetail {
    name: String,
    author: String,
    reason: String,
    created_at: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct FirewallProfile {
    name: String,
    author: String,
    reason: String,
    created_at: String,
    rules: Vec<PersistedRule>,
}

#[derive(Deserialize)]
pub struct ProfileRequest {
    name: String,
    #[serde(default)]
    author: String,
    #[serde(default)]
    reason: String,
}

#[derive(Deserialize)]
pub struct ProfileActionRequest {
    name: String,
    action: String,
}

#[derive(Serialize)]
pub struct ProfilesResponse {
    success: bool,
    profiles: Vec<FirewallProfile>,
    error: Option<String>,
}

#[derive(Serialize)]
pub struct PreviewResponse {
    success: bool,
    command: String,
    matching_rule: Option<usize>,
    conflicts: Vec<usize>,
    shadowed_by: Option<usize>,
    lockout_risk: bool,
    connectivity_ok: bool,
    error: Option<String>,
}

#[derive(Deserialize)]
pub struct ConfirmRollbackRequest {
    token: String,
}

#[derive(Serialize)]
pub struct ConnectivityResponse {
    success: bool,
    reachable: bool,
    message: String,
}

#[derive(Clone, Deserialize, Serialize)]
struct PendingRollback {
    token: String,
    deadline: i64,
    rules: Vec<PersistedRule>,
}

#[derive(Clone, Default)]
struct UsageState {
    packets: u64,
    bytes: u64,
    last_hit: Option<String>,
}

static USAGE: OnceLock<Mutex<HashMap<String, UsageState>>> = OnceLock::new();

#[derive(Deserialize)]
pub struct HistoryRestoreRequest {
    name: String,
}

#[derive(Deserialize)]
pub struct EditRuleRequest {
    provider: String,
    index: usize,
    table: Option<String>,
    chain: Option<String>,
    #[serde(default)]
    action: String,
    #[serde(default)]
    direction: String,
    #[serde(default)]
    protocol: String,
    #[serde(default = "default_family")]
    family: String,
    #[serde(default)]
    port: u16,
    #[serde(default)]
    source: String,
    #[serde(default)]
    destination: String,
    #[serde(default)]
    ports: String,
    #[serde(default)]
    source_ports: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    interface: String,
    #[serde(default)]
    states: String,
    #[serde(default)]
    rate_limit: String,
    #[serde(default)]
    logging: bool,
    #[serde(default)]
    device_mac: String,
    #[serde(default)]
    device_ip: String,
    #[serde(default)]
    raw_specification: String,
}

impl EditRuleRequest {
    fn rule(&self) -> AddRuleRequest {
        AddRuleRequest {
            action: self.action.clone(),
            direction: self.direction.clone(),
            protocol: self.protocol.clone(),
            family: self.family.clone(),
            port: self.port,
            source: self.source.clone(),
            destination: self.destination.clone(),
            ports: self.ports.clone(),
            source_ports: self.source_ports.clone(),
            name: self.name.clone(),
            interface: self.interface.clone(),
            states: self.states.clone(),
            rate_limit: self.rate_limit.clone(),
            logging: self.logging,
            device_mac: self.device_mac.clone(),
            device_ip: self.device_ip.clone(),
        }
    }
}

struct CommandResult {
    success: bool,
    stdout: String,
    stderr: String,
}

async fn run(program: &str, args: &[String]) -> Result<CommandResult, String> {
    let output = Command::new(program)
        .args(args)
        .output()
        .await
        .map_err(|error| format!("{program}: {error}"))?;
    Ok(CommandResult {
        success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    })
}

fn ufw_is_active(output: &str) -> bool {
    output.lines().any(|line| {
        let line = line.trim().to_ascii_lowercase();
        line == "status: active" || line == "статус: активен"
    })
}

async fn detect_provider() -> Result<Provider, String> {
    let no_args: Vec<String> = Vec::new();
    if let Ok(result) = run("nft", &["list".into(), "ruleset".into()]).await
        && result.success
    {
        return Ok(Provider::Nftables);
    }
    if let Ok(result) = run("ufw", &["status".into()]).await
        && result.success
        && ufw_is_active(&result.stdout)
    {
        return Ok(Provider::Ufw);
    }
    if let Ok(result) = run("iptables-save", &no_args).await
        && result.success
    {
        return Ok(Provider::Iptables);
    }
    if let Ok(result) = run("ufw", &["status".into()]).await
        && result.success
    {
        return Ok(Provider::Ufw);
    }
    Err("Не найдены доступные nftables, ufw или iptables".into())
}

fn iptables_program(family: &str) -> &'static str {
    if family.eq_ignore_ascii_case("ipv6") {
        "ip6tables"
    } else {
        "iptables"
    }
}

fn value_after<'a>(parts: &'a [&'a str], key: &str) -> Option<&'a str> {
    parts
        .iter()
        .position(|part| *part == key)
        .and_then(|index| parts.get(index + 1).copied())
}

fn parse_counter_prefix(line: &str) -> (u64, u64, &str) {
    let Some(rest) = line.strip_prefix('[') else {
        return (0, 0, line);
    };
    let Some(end) = rest.find(']') else {
        return (0, 0, line);
    };
    let mut values = rest[..end].split(':');
    let packets = values.next().and_then(|value| value.parse().ok()).unwrap_or(0);
    let bytes = values.next().and_then(|value| value.parse().ok()).unwrap_or(0);
    (packets, bytes, rest[end + 1..].trim_start())
}

fn managed_metadata(comment: Option<&str>, target: &str) -> (bool, bool, Option<String>, String) {
    let comment = comment.unwrap_or("").trim_matches('"');
    if !comment.starts_with(MANAGED_COMMENT) {
        return (false, true, None, target.to_string());
    }
    let mut enabled = true;
    let mut action = target.to_string();
    let mut name = None;
    for value in comment.split('|').skip(1) {
        if let Some(original) = value.strip_prefix("disabled=") {
            enabled = false;
            action = original.to_string();
        } else if let Some(value) = value.strip_prefix("name=") {
            name = Some(value.replace('_', " "));
        } else if !value.is_empty() && !value.contains('=') {
            name = Some(value.replace('_', " "));
        }
    }
    (true, enabled, name, action)
}

fn metadata_value(comment: Option<&str>, key: &str) -> Option<String> {
    let prefix = format!("{key}=");
    comment?
        .trim_matches('"')
        .split('|')
        .find_map(|part| part.strip_prefix(&prefix).map(|value| value.replace('_', " ")))
}

fn decorate_rule_usage(rules: &mut [FirewallRule]) {
    let usage = USAGE.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut usage) = usage.lock() else { return };
    let now = chrono::Utc::now().to_rfc3339();
    for rule in &mut *rules {
        let key = format!(
            "{}|{}|{}|{}",
            rule.family,
            rule.table.as_deref().unwrap_or(""),
            rule.chain.as_deref().unwrap_or(""),
            rule.specification
        );
        let state = usage.entry(key).or_default();
        if rule.packets > state.packets || rule.bytes > state.bytes {
            state.last_hit = Some(now.clone());
        }
        state.packets = rule.packets;
        state.bytes = rule.bytes;
        rule.last_hit = state.last_hit.clone();
        rule.never_used = rule.packets == 0 && rule.bytes == 0 && rule.last_hit.is_none();
    }
    for index in 0..rules.len() {
        rules[index].shadowed_by = (0..index).find_map(|earlier| {
            let first = &rules[earlier];
            let current = &rules[index];
            (first.chain == current.chain
                && first.family == current.family
                && first.protocol == current.protocol
                && first.source == current.source
                && first.destination == current.destination
                && first.ports == current.ports
                && first.source_ports == current.source_ports
                && first.enabled)
                .then_some(first.id)
        });
    }
}

fn parse_iptables_rules(output: &str, family: &str) -> Vec<FirewallRule> {
    let mut table = String::new();
    let mut indexes: HashMap<(String, String), usize> = HashMap::new();
    let mut rules = Vec::new();

    for original_line in output.lines().map(str::trim) {
        let (packets, bytes, line) = parse_counter_prefix(original_line);
        if let Some(value) = line.strip_prefix('*') {
            table = value.to_string();
            continue;
        }
        if !line.starts_with("-A ") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        let Some(chain) = parts.get(1).copied() else {
            continue;
        };
        let key = (table.clone(), chain.to_string());
        let index = indexes.entry(key).or_default();
        *index += 1;
        let target = value_after(&parts, "-j").unwrap_or("—");
        let specification = line.strip_prefix(&format!("-A {chain} ")).unwrap_or(line).to_string();
        let comment = value_after(&parts, "--comment");
        if comment.is_some_and(|value| value.trim_matches('"').starts_with("XKeen-UI-LOG")) {
            continue;
        }
        let (managed, enabled, name, action) = managed_metadata(comment, target);
        let logging = metadata_value(comment, "log").as_deref() == Some("1");
        let device_mac = metadata_value(comment, "mac");
        let device_ip = metadata_value(comment, "ip");
        let direction = match chain {
            "INPUT" => Some("in".to_string()),
            "OUTPUT" => Some("out".to_string()),
            _ => None,
        };
        let protocol = value_after(&parts, "-p")
            .map(|value| value.to_ascii_lowercase())
            .or_else(|| Some("all".into()));
        let ports = value_after(&parts, "--dports")
            .or_else(|| value_after(&parts, "--dport"))
            .map(|value| value.replace(':', "-"));
        let port = ports
            .as_deref()
            .and_then(|value| value.split([',', '-']).next())
            .and_then(|value| value.parse::<u16>().ok());
        let source_ports = value_after(&parts, "--sports")
            .or_else(|| value_after(&parts, "--sport"))
            .map(|value| value.replace(':', "-"));
        let source = Some(value_after(&parts, "-s").unwrap_or("any").to_string());
        let destination = Some(value_after(&parts, "-d").unwrap_or("any").to_string());
        let interface = match chain {
            "INPUT" => value_after(&parts, "-i"),
            "OUTPUT" => value_after(&parts, "-o"),
            _ => None,
        }
        .map(str::to_string);
        let states = value_after(&parts, "--ctstate").map(str::to_string);
        let rate_limit = value_after(&parts, "--limit").map(str::to_string);
        let editable = managed || (!table.is_empty() && !chain.is_empty() && !specification.is_empty());
        rules.push(FirewallRule {
            id: *index,
            table: Some(table.clone()),
            chain: Some(chain.to_string()),
            action,
            specification,
            managed,
            editable,
            direction,
            protocol,
            family: family.into(),
            port,
            source,
            destination,
            ports,
            source_ports,
            name,
            interface,
            states,
            rate_limit,
            packets,
            bytes,
            enabled,
            logging,
            last_hit: None,
            never_used: packets == 0 && bytes == 0,
            shadowed_by: None,
            device_mac,
            device_ip,
        });
    }
    rules
}

fn parse_ufw_rules(output: &str) -> Vec<FirewallRule> {
    output
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            let rest = trimmed.strip_prefix('[')?;
            let end = rest.find(']')?;
            let id = rest[..end].trim().parse::<usize>().ok()?;
            let specification = rest[end + 1..].trim().to_string();
            let upper = specification.to_ascii_uppercase();
            let action = ["ALLOW", "DENY", "REJECT", "LIMIT"]
                .iter()
                .find(|candidate| upper.contains(**candidate))
                .copied()
                .unwrap_or("—")
                .to_string();
            let parts: Vec<&str> = specification.split_whitespace().collect();
            let action_index = parts.iter().position(|part| {
                matches!(part.to_ascii_uppercase().as_str(), "ALLOW" | "DENY" | "REJECT" | "LIMIT")
            });
            let direction = action_index
                .and_then(|index| parts.get(index + 1))
                .map(|value| if value.eq_ignore_ascii_case("OUT") { "out" } else { "in" }.to_string());
            let port_protocol = action_index.and_then(|index| {
                parts[..index].iter().find_map(|part| {
                    let (port, protocol) = part.split_once('/')?;
                    let port = port.parse::<u16>().ok()?;
                    matches!(protocol.to_ascii_lowercase().as_str(), "tcp" | "udp")
                        .then(|| (port, protocol.to_ascii_lowercase()))
                })
            });
            let source = action_index.map(|index| {
                let start = if matches!(parts.get(index + 1), Some(value) if value.eq_ignore_ascii_case("IN") || value.eq_ignore_ascii_case("OUT")) {
                    index + 2
                } else {
                    index + 1
                };
                normalize_ufw_address(&parts[start..].join(" "))
            });
            let destination = action_index.map(|index| {
                let values: Vec<&str> = parts[..index]
                    .iter()
                    .copied()
                    .filter(|part| {
                        part.split_once('/')
                            .and_then(|(port, protocol)| {
                                port.parse::<u16>().ok().map(|_| protocol)
                            })
                            .is_none()
                    })
                    .collect();
                normalize_ufw_address(&values.join(" "))
            });
            let protocol = port_protocol.as_ref().map(|(_, protocol)| protocol.clone());
            let port = port_protocol.map(|(port, _)| port);
            let editable = matches!(action.as_str(), "ALLOW" | "DENY" | "REJECT")
                && direction.is_some()
                && protocol.is_some()
                && port.is_some()
                && source.as_deref().is_some_and(|value| validate_address(value).is_ok())
                && destination.as_deref().is_some_and(|value| validate_address(value).is_ok());
            let family = if specification.contains("(v6)") { "ipv6".into() } else { "ipv4".into() };
            Some(FirewallRule {
                id,
                table: None,
                chain: None,
                action,
                specification,
                managed: true,
                editable,
                direction,
                protocol,
                family,
                port,
                source,
                destination,
                ports: port.map(|value| value.to_string()),
                source_ports: None,
                name: None,
                interface: None,
                states: None,
                rate_limit: None,
                packets: 0,
                bytes: 0,
                enabled: true,
                logging: upper.contains(" LOG ") || upper.ends_with(" LOG"),
                last_hit: None,
                never_used: true,
                shadowed_by: None,
                device_mac: None,
                device_ip: None,
            })
        })
        .collect()
}

fn normalize_ufw_address(value: &str) -> String {
    let value = value.trim().trim_end_matches("(v6)").trim();
    if value.is_empty() || value.eq_ignore_ascii_case("anywhere") {
        "any".into()
    } else {
        value.to_string()
    }
}

fn validate_address(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() || value.eq_ignore_ascii_case("any") {
        return Ok("any".into());
    }
    let (address, prefix) = match value.split_once('/') {
        Some((address, prefix)) => (address, Some(prefix)),
        None => (value, None),
    };
    let ip: IpAddr = address.parse().map_err(|_| format!("Неверный IP/CIDR: {value}"))?;
    if let Some(prefix) = prefix {
        let prefix: u8 = prefix.parse().map_err(|_| format!("Неверный IP/CIDR: {value}"))?;
        let max = if ip.is_ipv4() { 32 } else { 128 };
        if prefix > max {
            return Err(format!("Неверный IP/CIDR: {value}"));
        }
    }
    Ok(value.to_string())
}

fn validate_port_expression(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    let mut count = 0;
    for item in value.split(',') {
        count += 1;
        let item = item.trim();
        let (start, end) = item.split_once('-').unwrap_or((item, item));
        let start: u16 = start
            .parse()
            .map_err(|_| format!("Неверный порт или диапазон: {item}"))?;
        let end: u16 = end.parse().map_err(|_| format!("Неверный порт или диапазон: {item}"))?;
        if start == 0 || end == 0 || start > end {
            return Err(format!("Неверный порт или диапазон: {item}"));
        }
    }
    if count > 15 {
        return Err("В одном правиле допускается не более 15 портов или диапазонов".into());
    }
    Ok(value.split_whitespace().collect::<String>())
}

fn destination_ports(request: &AddRuleRequest) -> Result<String, String> {
    if !request.ports.trim().is_empty() {
        validate_port_expression(&request.ports)
    } else if request.port > 0 {
        Ok(request.port.to_string())
    } else {
        Ok(String::new())
    }
}

fn normalize_rate_limit(value: &str) -> Result<Option<String>, String> {
    let value = value.trim().to_ascii_lowercase();
    if value.is_empty() || value == "none" {
        return Ok(None);
    }
    let Some((amount, period)) = value.split_once('/') else {
        return Err("Лимит должен иметь вид 10/second, 60/minute или 100/hour".into());
    };
    let amount: u32 = amount.parse().map_err(|_| "Неверный лимит запросов")?;
    if amount == 0 || !matches!(period, "second" | "minute" | "hour" | "day") {
        return Err("Лимит должен иметь вид 10/second, 60/minute или 100/hour".into());
    }
    Ok(Some(format!("{amount}/{period}")))
}

fn normalize_interface(value: &str) -> Result<Option<String>, String> {
    let value = value.trim();
    if value.is_empty() || value.eq_ignore_ascii_case("any") {
        return Ok(None);
    }
    if value.len() > 32
        || !value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '+' | ':'))
    {
        return Err("Неверное имя интерфейса".into());
    }
    Ok(Some(value.to_string()))
}

fn normalize_states(value: &str) -> Result<Option<String>, String> {
    let value = value.trim().to_ascii_uppercase();
    if value.is_empty() || value == "ANY" {
        return Ok(None);
    }
    if !value
        .split(',')
        .all(|state| matches!(state.trim(), "NEW" | "ESTABLISHED" | "RELATED" | "INVALID"))
    {
        return Err("Допустимые состояния: NEW, ESTABLISHED, RELATED, INVALID".into());
    }
    Ok(Some(value))
}

fn normalize_name(value: &str) -> String {
    value
        .trim()
        .chars()
        .filter(|ch| ch.is_alphanumeric() || matches!(ch, ' ' | '-' | '_' | '.'))
        .take(48)
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("_")
}

fn normalize_add_request(request: &AddRuleRequest) -> Result<(String, String, String, String, String), String> {
    let action = request.action.to_ascii_lowercase();
    if !matches!(action.as_str(), "allow" | "deny" | "reject") {
        return Err("Действие должно быть allow, deny или reject".into());
    }
    let direction = request.direction.to_ascii_lowercase();
    if !matches!(direction.as_str(), "in" | "out") {
        return Err("Направление должно быть in или out".into());
    }
    let protocol = request.protocol.to_ascii_lowercase();
    if !matches!(
        protocol.as_str(),
        "all" | "tcp" | "udp" | "icmp" | "icmpv6" | "ipv6-icmp"
    ) {
        return Err("Протокол должен быть all, tcp, udp, icmp или icmpv6".into());
    }
    let family = request.family.trim().to_ascii_lowercase();
    if !matches!(family.as_str(), "ipv4" | "ipv6") {
        return Err("Семейство адресов должно быть ipv4 или ipv6".into());
    }
    destination_ports(request)?;
    validate_port_expression(&request.source_ports)?;
    normalize_rate_limit(&request.rate_limit)?;
    let source = validate_address(&request.source)?;
    let destination = validate_address(&request.destination)?;
    for value in [&source, &destination] {
        if value != "any" {
            let address = value.split('/').next().unwrap_or(value);
            let is_v6 = address.parse::<IpAddr>().is_ok_and(|ip| ip.is_ipv6());
            if is_v6 != (family == "ipv6") {
                return Err(format!("Адрес {value} не соответствует семейству {family}"));
            }
        }
    }
    Ok((action, direction, protocol, source, destination))
}

fn iptables_rule_args(request: &AddRuleRequest) -> Result<(String, Vec<String>), String> {
    let (action, direction, protocol, source, destination) = normalize_add_request(request)?;
    let chain = if direction == "in" { "INPUT" } else { "OUTPUT" };
    let target = match action.as_str() {
        "allow" => "ACCEPT",
        "deny" => "DROP",
        _ => "REJECT",
    };
    let ports = destination_ports(request)?.replace('-', ":");
    let source_ports = validate_port_expression(&request.source_ports)?.replace('-', ":");
    let interface = normalize_interface(&request.interface)?;
    let states = normalize_states(&request.states)?;
    let name = normalize_name(&request.name);
    let rate_limit = normalize_rate_limit(&request.rate_limit)?;
    let protocol = if protocol == "icmpv6" {
        "ipv6-icmp".into()
    } else {
        protocol
    };
    let mut args = Vec::new();
    if protocol != "all" {
        args.extend(["-p".into(), protocol.clone()]);
    }
    if let Some(interface) = interface {
        args.extend([if direction == "in" { "-i".into() } else { "-o".into() }, interface]);
    }
    if source != "any" {
        args.extend(["-s".into(), source]);
    }
    if destination != "any" {
        args.extend(["-d".into(), destination]);
    }
    if let Some(states) = states {
        args.extend(["-m".into(), "conntrack".into(), "--ctstate".into(), states]);
    }
    if !source_ports.is_empty() {
        if !matches!(protocol.as_str(), "tcp" | "udp") {
            return Err("Порты источника доступны только для TCP и UDP".into());
        }
        if source_ports.contains(',') {
            args.extend(["-m".into(), "multiport".into(), "--sports".into(), source_ports]);
        } else {
            args.extend(["--sport".into(), source_ports]);
        }
    }
    if !ports.is_empty() {
        if !matches!(protocol.as_str(), "tcp" | "udp") {
            return Err("Порты назначения доступны только для TCP и UDP".into());
        }
        if ports.contains(',') {
            args.extend(["-m".into(), "multiport".into(), "--dports".into(), ports]);
        } else {
            args.extend(["--dport".into(), ports]);
        }
    }
    if let Some(limit) = rate_limit {
        args.extend(["-m".into(), "limit".into(), "--limit".into(), limit]);
    }
    let mut metadata = vec![MANAGED_COMMENT.to_string()];
    if !name.is_empty() {
        metadata.push(format!("name={name}"));
    }
    if request.logging {
        metadata.push("log=1".into());
    }
    let mac = request.device_mac.trim().replace(['|', ' '], "");
    let device_ip = request.device_ip.trim().replace(['|', ' '], "");
    if !mac.is_empty() {
        metadata.push(format!("mac={mac}"));
    }
    if !device_ip.is_empty() {
        metadata.push(format!("ip={device_ip}"));
    }
    let comment = metadata.join("|");
    args.extend([
        "-m".into(),
        "comment".into(),
        "--comment".into(),
        comment,
        "-j".into(),
        target.into(),
    ]);
    Ok((chain.into(), args))
}

fn iptables_add_args(request: &AddRuleRequest) -> Result<Vec<String>, String> {
    let (chain, specification) = iptables_rule_args(request)?;
    let mut args = vec!["-t".into(), "filter".into(), "-A".into(), chain];
    args.extend(specification);
    Ok(args)
}

fn iptables_log_specification(action_specification: &[String]) -> Option<Vec<String>> {
    let comment_index = action_specification.iter().rposition(|value| value == "-m")?;
    if action_specification.get(comment_index + 1).map(String::as_str) != Some("comment") {
        return None;
    }
    let action_comment = action_specification.get(comment_index + 3).cloned().unwrap_or_default();
    if !action_comment.split('|').any(|part| part == "log=1") {
        return None;
    }
    let name = metadata_value(Some(&action_comment), "name")
        .unwrap_or_else(|| "rule".into())
        .replace(' ', "_");
    let mut args = action_specification[..comment_index].to_vec();
    if !args.iter().any(|value| value == "--limit") {
        args.extend([
            "-m".into(),
            "limit".into(),
            "--limit".into(),
            "10/minute".into(),
            "--limit-burst".into(),
            "20".into(),
        ]);
    }
    args.extend([
        "-m".into(),
        "comment".into(),
        "--comment".into(),
        format!("XKeen-UI-LOG|{name}"),
        "-j".into(),
        "LOG".into(),
        "--log-prefix".into(),
        format!("[XKeen-UI:{name}] "),
    ]);
    Some(args)
}

fn iptables_nflog_args(args: &[String]) -> Vec<String> {
    args.iter()
        .map(|value| match value.as_str() {
            "LOG" => "NFLOG".into(),
            "--log-prefix" => "--nflog-prefix".into(),
            _ => value.clone(),
        })
        .collect()
}

async fn ensure_nflog_target(program: &str) -> bool {
    let targets = if program == "ip6tables" {
        "/proc/net/ip6_tables_targets"
    } else {
        "/proc/net/ip_tables_targets"
    };
    if tokio::fs::read_to_string(targets)
        .await
        .is_ok_and(|value| value.lines().any(|line| line == "NFLOG"))
    {
        return true;
    }
    let Ok(mut modules) = tokio::fs::read_dir("/lib/modules").await else {
        return false;
    };
    while let Ok(Some(version)) = modules.next_entry().await {
        let module = version.path().join("xt_NFLOG.ko");
        if tokio::fs::try_exists(&module).await.unwrap_or(false) {
            let loader = if tokio::fs::try_exists("/opt/sbin/insmod").await.unwrap_or(false) {
                "/opt/sbin/insmod"
            } else {
                "insmod"
            };
            let _ = run(loader, &[module.to_string_lossy().into_owned()]).await;
            break;
        }
    }
    tokio::fs::read_to_string(targets)
        .await
        .is_ok_and(|value| value.lines().any(|line| line == "NFLOG"))
}

async fn run_iptables_log(program: &str, args: &[String]) -> Result<CommandResult, String> {
    let standard = run(program, args).await?;
    if standard.success || !ensure_nflog_target(program).await {
        return Ok(standard);
    }
    run(program, &iptables_nflog_args(args)).await
}

async fn run_iptables_add(request: &AddRuleRequest) -> Result<CommandResult, String> {
    let (chain, specification) = iptables_rule_args(request)?;
    let program = iptables_program(&request.family);
    if let Some(log_specification) = iptables_log_specification(&specification) {
        let mut log_args = vec!["-t".into(), "filter".into(), "-A".into(), chain.clone()];
        log_args.extend(log_specification);
        let logged = run_iptables_log(program, &log_args).await?;
        if !logged.success {
            return Ok(logged);
        }
    }
    let mut args = vec!["-t".into(), "filter".into(), "-A".into(), chain];
    args.extend(specification);
    let result = run(program, &args).await?;
    if !result.success && request.logging {
        let _ = run(
            program,
            &[
                "-t".into(),
                "filter".into(),
                "-D".into(),
                if request.direction == "in" {
                    "INPUT".into()
                } else {
                    "OUTPUT".into()
                },
                "-m".into(),
                "comment".into(),
                "--comment".into(),
                format!("XKeen-UI-LOG|{}", normalize_name(&request.name)),
                "-j".into(),
                "LOG".into(),
            ],
        )
        .await;
    }
    Ok(result)
}

fn iptables_replace_args(
    request: &AddRuleRequest, table: &str, chain: &str, index: usize,
) -> Result<Vec<String>, String> {
    let (requested_chain, specification) = iptables_rule_args(request)?;
    if table != "filter" || chain != requested_chain {
        return Err("Направление должно соответствовать исходной цепочке INPUT/OUTPUT".into());
    }
    let mut args = vec!["-t".into(), table.into(), "-R".into(), chain.into(), index.to_string()];
    args.extend(specification);
    Ok(args)
}

fn split_rule_specification(value: &str) -> Result<Vec<String>, String> {
    if value.trim().is_empty() || value.contains(['\n', '\r', '\0']) {
        return Err("Укажите непустое правило iptables в одной строке".into());
    }
    let mut result = Vec::new();
    let mut current = String::new();
    let mut quote = None;
    let mut escaped = false;
    for character in value.chars() {
        if escaped {
            current.push(character);
            escaped = false;
            continue;
        }
        if character == '\\' && quote != Some('\'') {
            escaped = true;
            continue;
        }
        if let Some(open) = quote {
            if character == open {
                quote = None;
            } else {
                current.push(character);
            }
            continue;
        }
        if matches!(character, '\'' | '"') {
            quote = Some(character);
        } else if character.is_whitespace() {
            if !current.is_empty() {
                result.push(std::mem::take(&mut current));
            }
        } else {
            current.push(character);
        }
    }
    if escaped || quote.is_some() {
        return Err("В правиле iptables не закрыта кавычка или экранирование".into());
    }
    if !current.is_empty() {
        result.push(current);
    }
    if result.is_empty() {
        return Err("Укажите правило iptables".into());
    }
    Ok(result)
}

fn iptables_raw_replace_args(
    table: &str, chain: &str, index: usize, specification: &str,
) -> Result<Vec<String>, String> {
    let tokens = split_rule_specification(specification)?;
    const CONTROL_OPTIONS: &[&str] = &[
        "-A",
        "--append",
        "-I",
        "--insert",
        "-D",
        "--delete",
        "-R",
        "--replace",
        "-F",
        "--flush",
        "-X",
        "--delete-chain",
        "-t",
        "--table",
    ];
    if tokens.iter().any(|token| CONTROL_OPTIONS.contains(&token.as_str())) {
        return Err("В поле правила нельзя менять таблицу, цепочку или тип операции".into());
    }
    let jump = tokens
        .iter()
        .position(|token| matches!(token.as_str(), "-j" | "--jump"));
    if jump.is_none_or(|position| tokens.get(position + 1).is_none()) {
        return Err("Правило должно содержать действие -j/--jump".into());
    }
    let mut args = vec!["-t".into(), table.into(), "-R".into(), chain.into(), index.to_string()];
    args.extend(tokens);
    Ok(args)
}

fn ufw_add_args(request: &AddRuleRequest) -> Result<Vec<String>, String> {
    let (action, direction, protocol, source, destination) = normalize_add_request(request)?;
    let ports = destination_ports(request)?;
    let source_ports = validate_port_expression(&request.source_ports)?;
    if ports.contains(',') {
        return Err("UFW принимает один порт или диапазон в одном правиле".into());
    }
    if normalize_rate_limit(&request.rate_limit)?.is_some() {
        return Err("Ограничение частоты в редакторе поддерживается для iptables".into());
    }
    let mut args = vec![action];
    if request.logging {
        args.push("log".into());
    }
    args.push(direction);
    if protocol != "all" {
        args.extend(["proto".into(), protocol]);
    }
    args.extend(["from".into(), source]);
    if !source_ports.is_empty() {
        args.extend(["port".into(), source_ports.replace('-', ":")]);
    }
    args.extend(["to".into(), destination]);
    if !ports.is_empty() {
        args.extend(["port".into(), ports.replace('-', ":")]);
    }
    let name = request.name.trim();
    if !name.is_empty() {
        args.extend(["comment".into(), name.chars().take(48).collect()]);
    }
    Ok(args)
}

fn ufw_insert_args(request: &AddRuleRequest, index: usize) -> Result<Vec<String>, String> {
    let mut args = vec!["insert".into(), index.to_string()];
    args.extend(ufw_add_args(request)?);
    Ok(args)
}

fn nft_rule_args(request: &AddRuleRequest) -> Result<(String, Vec<String>), String> {
    let (action, direction, protocol, source, destination) = normalize_add_request(request)?;
    let chain = if direction == "in" { "input" } else { "output" };
    let family_key = if request.family == "ipv6" { "ip6" } else { "ip" };
    let mut args = Vec::new();
    if let Some(interface) = normalize_interface(&request.interface)? {
        args.extend([
            if direction == "in" {
                "iifname".into()
            } else {
                "oifname".into()
            },
            interface,
        ]);
    }
    if source != "any" {
        args.extend([family_key.into(), "saddr".into(), source]);
    }
    if destination != "any" {
        args.extend([family_key.into(), "daddr".into(), destination]);
    }
    let nft_protocol = if protocol == "icmpv6" {
        "icmpv6"
    } else {
        protocol.as_str()
    };
    if nft_protocol != "all" {
        args.push(nft_protocol.into());
    }
    let source_ports = validate_port_expression(&request.source_ports)?;
    let ports = destination_ports(request)?;
    if (!source_ports.is_empty() || !ports.is_empty()) && !matches!(protocol.as_str(), "tcp" | "udp") {
        return Err("Порты доступны только для TCP и UDP".into());
    }
    for (keyword, value) in [("sport", source_ports), ("dport", ports)] {
        if !value.is_empty() {
            args.push(keyword.into());
            if value.contains(',') {
                args.push("{".into());
                args.extend(value.split(',').flat_map(|item| [item.trim().to_string(), ",".into()]));
                args.pop();
                args.push("}".into());
            } else {
                args.push(value);
            }
        }
    }
    if let Some(states) = normalize_states(&request.states)? {
        args.extend(["ct".into(), "state".into(), states.to_ascii_lowercase()]);
    }
    if let Some(limit) = normalize_rate_limit(&request.rate_limit)? {
        args.extend(["limit".into(), "rate".into(), limit]);
    }
    let name = normalize_name(&request.name);
    if request.logging {
        args.extend([
            "log".into(),
            "prefix".into(),
            format!("[XKeen-UI:{}] ", if name.is_empty() { "rule" } else { &name }),
        ]);
    }
    args.push("counter".into());
    let mut metadata = vec![MANAGED_COMMENT.to_string()];
    if !name.is_empty() {
        metadata.push(format!("name={name}"));
    }
    if request.logging {
        metadata.push("log=1".into());
    }
    if !request.device_mac.trim().is_empty() {
        metadata.push(format!("mac={}", request.device_mac.trim()));
    }
    if !request.device_ip.trim().is_empty() {
        metadata.push(format!("ip={}", request.device_ip.trim()));
    }
    args.extend(["comment".into(), metadata.join("|")]);
    args.push(
        match action.as_str() {
            "allow" => "accept",
            "deny" => "drop",
            _ => "reject",
        }
        .into(),
    );
    Ok((chain.into(), args))
}

async fn ensure_nft_base() -> Result<(), String> {
    if run(
        "nft",
        &["list".into(), "table".into(), "inet".into(), "xkeen_ui".into()],
    )
    .await
    .is_ok_and(|r| r.success)
    {
        return Ok(());
    }
    let create = run("nft", &["add".into(), "table".into(), "inet".into(), "xkeen_ui".into()]).await?;
    if !create.success {
        return Err(create.stderr);
    }
    for (chain, hook) in [("input", "input"), ("output", "output")] {
        let args = vec![
            "add".into(),
            "chain".into(),
            "inet".into(),
            "xkeen_ui".into(),
            chain.into(),
            "{".into(),
            "type".into(),
            "filter".into(),
            "hook".into(),
            hook.into(),
            "priority".into(),
            "0".into(),
            ";".into(),
            "policy".into(),
            "accept".into(),
            ";".into(),
            "}".into(),
        ];
        let result = run("nft", &args).await?;
        if !result.success {
            return Err(result.stderr);
        }
    }
    Ok(())
}

fn parse_nft_rules(output: &str) -> Vec<FirewallRule> {
    let mut chain = String::new();
    let mut rules = Vec::new();
    for line in output.lines().map(str::trim) {
        if let Some(value) = line
            .strip_prefix("chain ")
            .and_then(|value| value.split_whitespace().next())
        {
            chain = value.to_string();
            continue;
        }
        if chain.is_empty() || !line.contains("# handle ") {
            continue;
        }
        let id = line
            .rsplit_once("# handle ")
            .and_then(|(_, value)| value.trim().parse().ok())
            .unwrap_or(0);
        if id == 0 {
            continue;
        }
        let comment = line.split("comment \"").nth(1).and_then(|rest| rest.split('"').next());
        let target = ["accept", "drop", "reject", "return"]
            .into_iter()
            .find(|value| line.split_whitespace().any(|part| part == *value))
            .unwrap_or("—");
        let (managed, enabled, name, action) = managed_metadata(comment, &target.to_ascii_uppercase());
        let family = if line.contains("ip6 ") || line.contains("icmpv6") {
            "ipv6"
        } else {
            "ipv4"
        };
        let protocol = ["tcp", "udp", "icmpv6", "icmp"]
            .into_iter()
            .find(|value| line.split_whitespace().any(|part| part == *value))
            .unwrap_or("all");
        let tokens: Vec<&str> = line.split_whitespace().collect();
        let source = value_after(&tokens, "saddr")
            .unwrap_or("any")
            .trim_matches(['{', '}', ','])
            .to_string();
        let destination = value_after(&tokens, "daddr")
            .unwrap_or("any")
            .trim_matches(['{', '}', ','])
            .to_string();
        let ports = value_after(&tokens, "dport").map(|value| value.trim_matches(['{', '}', ',']).to_string());
        let source_ports = value_after(&tokens, "sport").map(|value| value.trim_matches(['{', '}', ',']).to_string());
        let packets = value_after(&tokens, "packets")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let bytes = value_after(&tokens, "bytes").and_then(|v| v.parse().ok()).unwrap_or(0);
        rules.push(FirewallRule {
            id,
            table: Some("xkeen_ui".into()),
            chain: Some(chain.clone()),
            action,
            specification: line.split("# handle ").next().unwrap_or(line).trim().to_string(),
            managed,
            editable: managed,
            direction: Some(if chain == "input" { "in" } else { "out" }.into()),
            protocol: Some(protocol.into()),
            family: family.into(),
            port: ports.as_deref().and_then(|v| v.parse().ok()),
            source: Some(source),
            destination: Some(destination),
            ports,
            source_ports,
            name,
            interface: value_after(&tokens, if chain == "input" { "iifname" } else { "oifname" })
                .map(|v| v.trim_matches('"').into()),
            states: value_after(&tokens, "state").map(str::to_string),
            rate_limit: value_after(&tokens, "rate").map(str::to_string),
            packets,
            bytes,
            enabled,
            logging: line.contains(" log "),
            last_hit: None,
            never_used: packets == 0 && bytes == 0,
            shadowed_by: None,
            device_mac: metadata_value(comment, "mac"),
            device_ip: metadata_value(comment, "ip"),
        });
    }
    rules
}

async fn firewall_data(provider: Provider) -> Result<FirewallResponse, String> {
    match provider {
        Provider::Nftables => {
            ensure_nft_base().await?;
            let status = run(
                "nft",
                &["-a".into(), "list".into(), "table".into(), "inet".into(), "xkeen_ui".into()],
            )
            .await?;
            if !status.success {
                return Err(status.stderr);
            }
            let version = run("nft", &["--version".into()])
                .await
                .map(|r| r.stdout.trim().to_string())
                .unwrap_or_else(|_| "nftables".into());
            let mut rules = parse_nft_rules(&status.stdout);
            decorate_rule_usage(&mut rules);
            Ok(FirewallResponse {
                provider: provider.as_str().into(),
                active: true,
                version,
                rules,
                note: "nftables выбран автоматически; правила хранятся в таблице inet xkeen_ui".into(),
                rollback_token: None,
                rollback_seconds: None,
                connectivity_ok: true,
            })
        }
        Provider::Ufw => {
            let status = run("ufw", &["status".into(), "numbered".into()]).await?;
            if !status.success {
                return Err(status.stderr);
            }
            let version = run("ufw", &["--version".into()])
                .await
                .map(|result| result.stdout.lines().next().unwrap_or("ufw").to_string())
                .unwrap_or_else(|_| "ufw".into());
            let mut rules = parse_ufw_rules(&status.stdout);
            decorate_rule_usage(&mut rules);
            Ok(FirewallResponse {
                provider: provider.as_str().into(),
                active: ufw_is_active(&status.stdout),
                version,
                rules,
                note: "UFW активен и выбран автоматически".into(),
                rollback_token: None,
                rollback_seconds: None,
                connectivity_ok: true,
            })
        }
        Provider::Iptables => {
            let status = run("iptables-save", &["-c".into()]).await?;
            if !status.success {
                return Err(status.stderr);
            }
            let version = run("iptables", &["--version".into()])
                .await
                .map(|result| result.stdout.trim().to_string())
                .unwrap_or_else(|_| "iptables".into());
            let mut rules = parse_iptables_rules(&status.stdout, "ipv4");
            if let Ok(ipv6) = run("ip6tables-save", &["-c".into()]).await
                && ipv6.success
            {
                rules.extend(parse_iptables_rules(&ipv6.stdout, "ipv6"));
            }
            decorate_rule_usage(&mut rules);
            Ok(FirewallResponse {
                provider: provider.as_str().into(),
                active: true,
                version,
                rules,
                note: "UFW не активен; используется iptables. Правила XKeen-UI сохраняются автоматически".into(),
                rollback_token: None,
                rollback_seconds: None,
                connectivity_ok: true,
            })
        }
    }
}

fn ok(data: FirewallResponse) -> Json<ApiResponse<FirewallResponse>> {
    Json(ApiResponse {
        success: true,
        error: None,
        data: Some(data),
    })
}

fn error(message: impl Into<String>) -> Json<ApiResponse<FirewallResponse>> {
    Json(ApiResponse {
        success: false,
        error: Some(message.into()),
        data: None,
    })
}

fn clean_specification_args(specification: &str) -> Vec<String> {
    specification
        .split_whitespace()
        .map(|value| value.trim_matches('"').to_string())
        .collect()
}

async fn persistence_history() -> Vec<String> {
    let mut result = Vec::new();
    let Ok(mut entries) = tokio::fs::read_dir(HISTORY_DIR).await else {
        return result;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if let Some(name) = entry.file_name().to_str()
            && name.ends_with(".json")
            && !name.ends_with(".meta.json")
        {
            result.push(name.to_string());
        }
    }
    result.sort_by(|left, right| right.cmp(left));
    result.truncate(20);
    result
}

async fn history_details() -> Vec<HistoryDetail> {
    let mut details = Vec::new();
    for name in persistence_history().await {
        let path = format!("{HISTORY_DIR}/{name}.meta.json");
        let detail = tokio::fs::read(path)
            .await
            .ok()
            .and_then(|data| serde_json::from_slice::<HistoryDetail>(&data).ok())
            .unwrap_or_else(|| HistoryDetail {
                name: name.clone(),
                author: String::new(),
                reason: "Автоматическая резервная копия".into(),
                created_at: name.trim_end_matches(".json").to_string(),
            });
        details.push(detail);
    }
    details
}

async fn current_persisted(provider: Provider) -> Result<Vec<PersistedRule>, String> {
    let data = firewall_data(provider).await?;
    Ok(data
        .rules
        .into_iter()
        .filter(|rule| rule.managed)
        .filter_map(|rule| {
            Some(PersistedRule {
                family: rule.family,
                table: rule.table?,
                chain: rule.chain?,
                args: clean_specification_args(&rule.specification),
            })
        })
        .collect())
}

async fn persist_managed(provider: Provider) -> Result<usize, String> {
    if provider == Provider::Ufw {
        return Ok(0);
    }
    let data = firewall_data(provider).await?;
    let rules: Vec<PersistedRule> = data
        .rules
        .into_iter()
        .filter(|rule| rule.managed)
        .filter_map(|rule| {
            Some(PersistedRule {
                family: rule.family,
                table: rule.table?,
                chain: rule.chain?,
                args: clean_specification_args(&rule.specification),
            })
        })
        .collect();
    if let Some(parent) = Path::new(PERSISTENCE_FILE).parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| error.to_string())?;
    }
    tokio::fs::create_dir_all(HISTORY_DIR)
        .await
        .map_err(|error| error.to_string())?;
    if let Ok(previous) = tokio::fs::read(PERSISTENCE_FILE).await {
        let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S-%3f");
        let history = format!("{HISTORY_DIR}/{stamp}.json");
        tokio::fs::write(history, previous)
            .await
            .map_err(|error| error.to_string())?;
    }
    let encoded = serde_json::to_vec_pretty(&rules).map_err(|error| error.to_string())?;
    let temporary = format!("{PERSISTENCE_FILE}.tmp");
    tokio::fs::write(&temporary, encoded)
        .await
        .map_err(|error| error.to_string())?;
    tokio::fs::rename(&temporary, PERSISTENCE_FILE)
        .await
        .map_err(|error| error.to_string())?;
    let history = persistence_history().await;
    for old in history.iter().skip(10) {
        let _ = tokio::fs::remove_file(format!("{HISTORY_DIR}/{old}")).await;
    }
    Ok(rules.len())
}

async fn restore_rules(rules: &[PersistedRule], replace: bool) -> Result<usize, String> {
    let provider = detect_provider().await?;
    if provider == Provider::Ufw {
        return Err("UFW сохраняет правила самостоятельно".into());
    }
    if provider == Provider::Nftables {
        ensure_nft_base().await?;
        if replace {
            for chain in ["input", "output"] {
                let result = run(
                    "nft",
                    &["flush".into(), "chain".into(), "inet".into(), "xkeen_ui".into(), chain.into()],
                )
                .await?;
                if !result.success {
                    return Err(result.stderr);
                }
            }
        }
        let mut restored = 0;
        for rule in rules
            .iter()
            .filter(|rule| rule.table == "xkeen_ui" && matches!(rule.chain.as_str(), "input" | "output"))
        {
            let mut args = vec![
                "add".into(),
                "rule".into(),
                "inet".into(),
                "xkeen_ui".into(),
                rule.chain.clone(),
            ];
            args.extend(rule.args.clone());
            let result = run("nft", &args).await?;
            if !result.success {
                return Err(result.stderr);
            }
            restored += 1;
        }
        return Ok(restored);
    }
    if replace {
        let mut managed: Vec<_> = firewall_data(provider)
            .await?
            .rules
            .into_iter()
            .filter(|rule| rule.managed)
            .collect();
        managed.sort_by_key(|rule| std::cmp::Reverse(rule.id));
        for rule in managed {
            let (Some(table), Some(chain)) = (rule.table, rule.chain) else {
                continue;
            };
            let args = vec!["-t".into(), table, "-D".into(), chain, rule.id.to_string()];
            let result = run(iptables_program(&rule.family), &args).await?;
            if !result.success {
                return Err(result.stderr);
            }
        }
    }
    let mut restored = 0;
    for rule in rules {
        if rule.table != "filter" || !matches!(rule.chain.as_str(), "INPUT" | "OUTPUT") {
            continue;
        }
        if !rule
            .args
            .windows(2)
            .any(|pair| pair[0] == "--comment" && pair[1].starts_with(MANAGED_COMMENT))
        {
            continue;
        }
        if let Some(log_specification) = iptables_log_specification(&rule.args) {
            let mut log_args = vec!["-t".into(), rule.table.clone(), "-A".into(), rule.chain.clone()];
            log_args.extend(log_specification);
            let logged = run_iptables_log(iptables_program(&rule.family), &log_args).await?;
            if !logged.success {
                return Err(logged.stderr);
            }
        }
        let mut args = vec!["-t".into(), rule.table.clone(), "-A".into(), rule.chain.clone()];
        args.extend(rule.args.clone());
        let result = run(iptables_program(&rule.family), &args).await?;
        if !result.success {
            return Err(if result.stderr.is_empty() {
                result.stdout
            } else {
                result.stderr
            });
        }
        restored += 1;
    }
    Ok(restored)
}

pub async fn restore_persistent_rules() {
    let Ok(encoded) = tokio::fs::read(PERSISTENCE_FILE).await else {
        return;
    };
    let Ok(rules) = serde_json::from_slice::<Vec<PersistedRule>>(&encoded) else {
        return;
    };
    if let Ok(provider) = detect_provider().await
        && provider != Provider::Ufw
        && firewall_data(provider)
            .await
            .is_ok_and(|data| !data.rules.iter().any(|rule| rule.managed))
    {
        let _ = restore_rules(&rules, false).await;
    }
}

pub async fn get_firewall_persistence() -> Json<PersistenceResponse> {
    let saved_rules = tokio::fs::read(PERSISTENCE_FILE)
        .await
        .ok()
        .and_then(|encoded| serde_json::from_slice::<Vec<PersistedRule>>(&encoded).ok())
        .map(|rules| rules.len())
        .unwrap_or(0);
    Json(PersistenceResponse {
        success: true,
        path: PERSISTENCE_FILE.into(),
        saved_rules,
        history: persistence_history().await,
        error: None,
        details: history_details().await,
    })
}

pub async fn post_firewall_persistence() -> Json<PersistenceResponse> {
    match detect_provider().await {
        Ok(provider) => match persist_managed(provider).await {
            Ok(saved_rules) => Json(PersistenceResponse {
                success: true,
                path: PERSISTENCE_FILE.into(),
                saved_rules,
                history: persistence_history().await,
                error: None,
                details: history_details().await,
            }),
            Err(message) => Json(PersistenceResponse {
                success: false,
                path: PERSISTENCE_FILE.into(),
                saved_rules: 0,
                history: persistence_history().await,
                error: Some(message),
                details: history_details().await,
            }),
        },
        Err(message) => Json(PersistenceResponse {
            success: false,
            path: PERSISTENCE_FILE.into(),
            saved_rules: 0,
            history: persistence_history().await,
            error: Some(message),
            details: history_details().await,
        }),
    }
}

pub async fn put_firewall_persistence(Json(rules): Json<Vec<PersistedRule>>) -> Json<PersistenceResponse> {
    match restore_rules(&rules, true).await {
        Ok(_) => match detect_provider().await {
            Ok(provider) => match persist_managed(provider).await {
                Ok(saved_rules) => Json(PersistenceResponse {
                    success: true,
                    path: PERSISTENCE_FILE.into(),
                    saved_rules,
                    history: persistence_history().await,
                    error: None,
                    details: history_details().await,
                }),
                Err(message) => Json(PersistenceResponse {
                    success: false,
                    path: PERSISTENCE_FILE.into(),
                    saved_rules: 0,
                    history: persistence_history().await,
                    error: Some(message),
                    details: history_details().await,
                }),
            },
            Err(message) => Json(PersistenceResponse {
                success: false,
                path: PERSISTENCE_FILE.into(),
                saved_rules: 0,
                history: persistence_history().await,
                error: Some(message),
                details: history_details().await,
            }),
        },
        Err(message) => Json(PersistenceResponse {
            success: false,
            path: PERSISTENCE_FILE.into(),
            saved_rules: 0,
            history: persistence_history().await,
            error: Some(message),
            details: history_details().await,
        }),
    }
}

pub async fn get_firewall_export() -> Json<Vec<PersistedRule>> {
    let rules = tokio::fs::read(PERSISTENCE_FILE)
        .await
        .ok()
        .and_then(|encoded| serde_json::from_slice(&encoded).ok())
        .unwrap_or_default();
    Json(rules)
}

pub async fn post_firewall_history(Json(request): Json<HistoryRestoreRequest>) -> Json<PersistenceResponse> {
    if !request.name.ends_with(".json")
        || request.name.contains('/')
        || request.name.contains('\\')
        || request.name.contains("..")
    {
        return Json(PersistenceResponse {
            success: false,
            path: PERSISTENCE_FILE.into(),
            saved_rules: 0,
            history: persistence_history().await,
            error: Some("Неверное имя резервной версии".into()),
            details: history_details().await,
        });
    }
    let path = format!("{HISTORY_DIR}/{}", request.name);
    let rules = match tokio::fs::read(&path)
        .await
        .map_err(|error| error.to_string())
        .and_then(|encoded| serde_json::from_slice::<Vec<PersistedRule>>(&encoded).map_err(|error| error.to_string()))
    {
        Ok(rules) => rules,
        Err(message) => {
            return Json(PersistenceResponse {
                success: false,
                path: PERSISTENCE_FILE.into(),
                saved_rules: 0,
                history: persistence_history().await,
                error: Some(message),
                details: history_details().await,
            });
        }
    };
    match restore_rules(&rules, true).await {
        Ok(_) => post_firewall_persistence().await,
        Err(message) => Json(PersistenceResponse {
            success: false,
            path: PERSISTENCE_FILE.into(),
            saved_rules: 0,
            history: persistence_history().await,
            error: Some(message),
            details: history_details().await,
        }),
    }
}

pub async fn get_firewall_logs() -> Json<FirewallLogsResponse> {
    let result = match run("logread", &[]).await {
        Ok(result) if result.success => Ok(result),
        _ => run("dmesg", &[]).await,
    };
    match result {
        Ok(result) if result.success => {
            let mut lines: Vec<String> = result
                .stdout
                .lines()
                .filter(|line| {
                    let lower = line.to_ascii_lowercase();
                    lower.contains("xkeen-ui")
                        || lower.contains("iptables")
                        || lower.contains("ufw")
                        || lower.contains("firewall")
                })
                .map(str::to_string)
                .collect();
            if lines.len() > 500 {
                lines = lines.split_off(lines.len() - 500);
            }
            let events = lines.iter().map(|line| parse_log_event(line)).collect();
            Json(FirewallLogsResponse {
                success: true,
                lines,
                events,
                error: None,
            })
        }
        Ok(result) => Json(FirewallLogsResponse {
            success: false,
            lines: Vec::new(),
            events: Vec::new(),
            error: Some(result.stderr),
        }),
        Err(message) => Json(FirewallLogsResponse {
            success: false,
            lines: Vec::new(),
            events: Vec::new(),
            error: Some(message),
        }),
    }
}

fn log_field(line: &str, key: &str) -> Option<String> {
    let prefix = format!("{key}=");
    line.split_whitespace().find_map(|part| {
        part.strip_prefix(&prefix)
            .map(|value| value.trim_matches([',', ']', '"']).to_string())
    })
}

fn parse_log_event(line: &str) -> FirewallLogEvent {
    let upper = line.to_ascii_uppercase();
    let action =
        if upper.contains("DROP") || upper.contains("BLOCK") || upper.contains("DENY") || upper.contains("REJECT") {
            "blocked"
        } else {
            "allowed"
        }
        .to_string();
    let rule_name = line
        .split("[XKeen-UI:")
        .nth(1)
        .and_then(|rest| rest.split(']').next())
        .map(|value| value.replace('_', " "));
    FirewallLogEvent {
        line: line.into(),
        timestamp: line.split_whitespace().next().map(str::to_string),
        action,
        source: log_field(line, "SRC"),
        destination: log_field(line, "DST"),
        source_port: log_field(line, "SPT").and_then(|value| value.parse().ok()),
        destination_port: log_field(line, "DPT").and_then(|value| value.parse().ok()),
        protocol: log_field(line, "PROTO").map(|value| value.to_ascii_lowercase()),
        rule_name,
    }
}

async fn connectivity_ok() -> bool {
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        tokio::net::TcpStream::connect(("127.0.0.1", 1000)),
    )
    .await
    .is_ok_and(|result| result.is_ok())
}

pub async fn get_firewall_connectivity() -> Json<ConnectivityResponse> {
    let reachable = connectivity_ok().await;
    Json(ConnectivityResponse {
        success: true,
        reachable,
        message: if reachable {
            "Панель доступна"
        } else {
            "Панель не отвечает"
        }
        .into(),
    })
}

fn shell_display(program: &str, args: &[String]) -> String {
    std::iter::once(program.to_string())
        .chain(args.iter().map(|value| {
            if value
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || "-._/:,{}".contains(ch))
            {
                value.clone()
            } else {
                format!("'{}'", value.replace('\'', "'\\''"))
            }
        }))
        .collect::<Vec<_>>()
        .join(" ")
}

pub async fn post_firewall_preview(Json(request): Json<AddRuleRequest>) -> Json<PreviewResponse> {
    let provider = match detect_provider().await {
        Ok(value) => value,
        Err(message) => {
            return Json(PreviewResponse {
                success: false,
                command: String::new(),
                matching_rule: None,
                conflicts: Vec::new(),
                shadowed_by: None,
                lockout_risk: false,
                connectivity_ok: false,
                error: Some(message),
            });
        }
    };
    let built = match provider {
        Provider::Iptables => iptables_add_args(&request).map(|args| (iptables_program(&request.family), args)),
        Provider::Ufw => ufw_add_args(&request).map(|args| ("ufw", args)),
        Provider::Nftables => nft_rule_args(&request).map(|(chain, specification)| {
            let mut args = vec!["add".into(), "rule".into(), "inet".into(), "xkeen_ui".into(), chain];
            args.extend(specification);
            ("nft", args)
        }),
    };
    let (program, args) = match built {
        Ok(value) => value,
        Err(message) => {
            return Json(PreviewResponse {
                success: false,
                command: String::new(),
                matching_rule: None,
                conflicts: Vec::new(),
                shadowed_by: None,
                lockout_risk: false,
                connectivity_ok: connectivity_ok().await,
                error: Some(message),
            });
        }
    };
    let data = firewall_data(provider).await.ok();
    let ports = destination_ports(&request).unwrap_or_default();
    let conflicts: Vec<usize> = data
        .as_ref()
        .map(|data| {
            data.rules
                .iter()
                .filter(|rule| {
                    rule.enabled
                        && rule.direction.as_deref() == Some(request.direction.as_str())
                        && rule
                            .protocol
                            .as_deref()
                            .is_some_and(|p| p == request.protocol || p == "all")
                        && (rule.ports.as_deref().unwrap_or("") == ports || ports.is_empty())
                })
                .map(|rule| rule.id)
                .collect()
        })
        .unwrap_or_default();
    let lockout_risk = request.direction == "in"
        && matches!(request.action.as_str(), "deny" | "reject")
        && (ports.is_empty()
            || ports
                .split([',', '-'])
                .any(|value| matches!(value.trim(), "22" | "1000")));
    Json(PreviewResponse {
        success: true,
        command: shell_display(program, &args),
        matching_rule: conflicts.first().copied(),
        shadowed_by: conflicts.first().copied(),
        conflicts,
        lockout_risk,
        connectivity_ok: connectivity_ok().await,
        error: None,
    })
}

async fn arm_rollback(provider: Provider) -> Option<PendingRollback> {
    if provider == Provider::Ufw {
        return None;
    }
    let rules = current_persisted(provider).await.ok()?;
    let pending = PendingRollback {
        token: uuid::Uuid::new_v4().to_string(),
        deadline: chrono::Utc::now().timestamp() + ROLLBACK_SECONDS as i64,
        rules,
    };
    if let Some(parent) = Path::new(PENDING_ROLLBACK_FILE).parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let encoded = serde_json::to_vec_pretty(&pending).ok()?;
    tokio::fs::write(PENDING_ROLLBACK_FILE, encoded).await.ok()?;
    let copy = pending.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(ROLLBACK_SECONDS)).await;
        let current = tokio::fs::read(PENDING_ROLLBACK_FILE)
            .await
            .ok()
            .and_then(|data| serde_json::from_slice::<PendingRollback>(&data).ok());
        if current.as_ref().is_some_and(|value| value.token == copy.token) {
            let _ = restore_rules(&copy.rules, true).await;
            if let Ok(provider) = detect_provider().await {
                let _ = persist_managed(provider).await;
            }
            let _ = tokio::fs::remove_file(PENDING_ROLLBACK_FILE).await;
        }
    });
    Some(pending)
}

async fn clear_pending(pending: &Option<PendingRollback>) {
    if let Some(pending) = pending {
        let current = tokio::fs::read(PENDING_ROLLBACK_FILE)
            .await
            .ok()
            .and_then(|data| serde_json::from_slice::<PendingRollback>(&data).ok());
        if current.as_ref().is_some_and(|value| value.token == pending.token) {
            let _ = tokio::fs::remove_file(PENDING_ROLLBACK_FILE).await;
        }
    }
}

async fn rollback_now(pending: &Option<PendingRollback>) {
    if let Some(pending) = pending {
        let _ = restore_rules(&pending.rules, true).await;
    }
    clear_pending(pending).await;
}

async fn mutation_ok(provider: Provider, pending: Option<PendingRollback>) -> Json<ApiResponse<FirewallResponse>> {
    let _ = persist_managed(provider).await;
    match firewall_data(provider).await {
        Ok(mut data) => {
            data.connectivity_ok = connectivity_ok().await;
            if let Some(pending) = pending {
                data.rollback_token = Some(pending.token);
                data.rollback_seconds = Some(ROLLBACK_SECONDS);
            }
            ok(data)
        }
        Err(message) => error(message),
    }
}

pub async fn post_firewall_confirm(Json(request): Json<ConfirmRollbackRequest>) -> Json<ConnectivityResponse> {
    let current = tokio::fs::read(PENDING_ROLLBACK_FILE)
        .await
        .ok()
        .and_then(|data| serde_json::from_slice::<PendingRollback>(&data).ok());
    if current.as_ref().is_some_and(|value| value.token == request.token) {
        let _ = tokio::fs::remove_file(PENDING_ROLLBACK_FILE).await;
        Json(ConnectivityResponse {
            success: true,
            reachable: connectivity_ok().await,
            message: "Изменения подтверждены".into(),
        })
    } else {
        Json(ConnectivityResponse {
            success: false,
            reachable: connectivity_ok().await,
            message: "Ожидающее подтверждение не найдено".into(),
        })
    }
}

async fn load_profiles() -> Vec<FirewallProfile> {
    tokio::fs::read(PROFILES_FILE)
        .await
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default()
}

async fn save_profiles(profiles: &[FirewallProfile]) -> Result<(), String> {
    if let Some(parent) = Path::new(PROFILES_FILE).parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }
    tokio::fs::write(
        PROFILES_FILE,
        serde_json::to_vec_pretty(profiles).map_err(|e| e.to_string())?,
    )
    .await
    .map_err(|e| e.to_string())
}

pub async fn get_firewall_profiles() -> Json<ProfilesResponse> {
    Json(ProfilesResponse {
        success: true,
        profiles: load_profiles().await,
        error: None,
    })
}

pub async fn post_firewall_profile(Json(request): Json<ProfileRequest>) -> Json<ProfilesResponse> {
    let name = request.name.trim();
    if name.is_empty() || name.len() > 48 {
        return Json(ProfilesResponse {
            success: false,
            profiles: load_profiles().await,
            error: Some("Название профиля должно содержать от 1 до 48 символов".into()),
        });
    }
    let provider = match detect_provider().await {
        Ok(value) => value,
        Err(message) => {
            return Json(ProfilesResponse {
                success: false,
                profiles: load_profiles().await,
                error: Some(message),
            });
        }
    };
    let rules = match current_persisted(provider).await {
        Ok(value) => value,
        Err(message) => {
            return Json(ProfilesResponse {
                success: false,
                profiles: load_profiles().await,
                error: Some(message),
            });
        }
    };
    let mut profiles = load_profiles().await;
    profiles.retain(|profile| profile.name != name);
    profiles.push(FirewallProfile {
        name: name.into(),
        author: request.author.trim().into(),
        reason: request.reason.trim().into(),
        created_at: chrono::Utc::now().to_rfc3339(),
        rules,
    });
    profiles.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    match save_profiles(&profiles).await {
        Ok(()) => Json(ProfilesResponse {
            success: true,
            profiles,
            error: None,
        }),
        Err(message) => Json(ProfilesResponse {
            success: false,
            profiles,
            error: Some(message),
        }),
    }
}

pub async fn post_firewall_profile_action(Json(request): Json<ProfileActionRequest>) -> Json<ProfilesResponse> {
    let mut profiles = load_profiles().await;
    let Some(profile) = profiles.iter().find(|profile| profile.name == request.name).cloned() else {
        return Json(ProfilesResponse {
            success: false,
            profiles,
            error: Some("Профиль не найден".into()),
        });
    };
    match request.action.as_str() {
        "apply" => {
            if let Err(message) = restore_rules(&profile.rules, true).await {
                return Json(ProfilesResponse {
                    success: false,
                    profiles,
                    error: Some(message),
                });
            }
            if let Ok(provider) = detect_provider().await {
                let _ = persist_managed(provider).await;
            }
        }
        "delete" => {
            profiles.retain(|item| item.name != request.name);
            if let Err(message) = save_profiles(&profiles).await {
                return Json(ProfilesResponse {
                    success: false,
                    profiles,
                    error: Some(message),
                });
            }
        }
        _ => {
            return Json(ProfilesResponse {
                success: false,
                profiles,
                error: Some("Неизвестное действие".into()),
            });
        }
    }
    Json(ProfilesResponse {
        success: true,
        profiles,
        error: None,
    })
}

pub async fn post_firewall_snapshot(Json(request): Json<SnapshotRequest>) -> Json<PersistenceResponse> {
    let provider = match detect_provider().await {
        Ok(value) => value,
        Err(message) => {
            return Json(PersistenceResponse {
                success: false,
                path: PERSISTENCE_FILE.into(),
                saved_rules: 0,
                history: persistence_history().await,
                error: Some(message),
                details: history_details().await,
            });
        }
    };
    let rules = match current_persisted(provider).await {
        Ok(value) => value,
        Err(message) => {
            return Json(PersistenceResponse {
                success: false,
                path: PERSISTENCE_FILE.into(),
                saved_rules: 0,
                history: persistence_history().await,
                error: Some(message),
                details: history_details().await,
            });
        }
    };
    let _ = tokio::fs::create_dir_all(HISTORY_DIR).await;
    let name = format!("{}.json", chrono::Utc::now().format("%Y%m%d-%H%M%S-%3f"));
    let path = format!("{HISTORY_DIR}/{name}");
    let detail = HistoryDetail {
        name: name.clone(),
        author: request.author.trim().into(),
        reason: request.reason.trim().into(),
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    let result = async {
        tokio::fs::write(&path, serde_json::to_vec_pretty(&rules).map_err(|e| e.to_string())?)
            .await
            .map_err(|e| e.to_string())?;
        tokio::fs::write(
            format!("{path}.meta.json"),
            serde_json::to_vec_pretty(&detail).map_err(|e| e.to_string())?,
        )
        .await
        .map_err(|e| e.to_string())?;
        persist_managed(provider).await
    }
    .await;
    match result {
        Ok(saved_rules) => Json(PersistenceResponse {
            success: true,
            path: PERSISTENCE_FILE.into(),
            saved_rules,
            history: persistence_history().await,
            error: None,
            details: history_details().await,
        }),
        Err(message) => Json(PersistenceResponse {
            success: false,
            path: PERSISTENCE_FILE.into(),
            saved_rules: 0,
            history: persistence_history().await,
            error: Some(message),
            details: history_details().await,
        }),
    }
}

pub async fn get_firewall() -> Json<ApiResponse<FirewallResponse>> {
    match detect_provider().await {
        Ok(provider) => match firewall_data(provider).await {
            Ok(data) => ok(data),
            Err(message) => error(message),
        },
        Err(message) => error(message),
    }
}

pub async fn post_firewall_rule(Json(request): Json<AddRuleRequest>) -> Json<ApiResponse<FirewallResponse>> {
    let provider = match detect_provider().await {
        Ok(provider) => provider,
        Err(message) => return error(message),
    };
    let pending = arm_rollback(provider).await;
    if provider == Provider::Iptables {
        return match run_iptables_add(&request).await {
            Ok(result) if result.success => mutation_ok(provider, pending).await,
            Ok(result) => {
                rollback_now(&pending).await;
                error(if result.stderr.is_empty() {
                    result.stdout
                } else {
                    result.stderr
                })
            }
            Err(message) => {
                rollback_now(&pending).await;
                error(message)
            }
        };
    }
    let built: Result<(&str, Vec<String>), String> = match provider {
        Provider::Ufw => ufw_add_args(&request).map(|args| ("ufw", args)),
        Provider::Nftables => nft_rule_args(&request).map(|(chain, specification)| {
            let mut args = vec!["add".into(), "rule".into(), "inet".into(), "xkeen_ui".into(), chain];
            args.extend(specification);
            ("nft", args)
        }),
        Provider::Iptables => unreachable!(),
    };
    let (program, args) = match built {
        Ok(value) => value,
        Err(message) => {
            clear_pending(&pending).await;
            return error(message);
        }
    };
    match run(program, &args).await {
        Ok(result) if result.success => mutation_ok(provider, pending).await,
        Ok(result) => {
            rollback_now(&pending).await;
            error(if result.stderr.is_empty() {
                result.stdout
            } else {
                result.stderr
            })
        }
        Err(message) => {
            rollback_now(&pending).await;
            error(message)
        }
    }
}

pub async fn patch_firewall_rule(Json(request): Json<EditRuleRequest>) -> Json<ApiResponse<FirewallResponse>> {
    let provider = match detect_provider().await {
        Ok(provider) => provider,
        Err(message) => return error(message),
    };
    if request.provider != provider.as_str() || request.index == 0 {
        return error("Активный firewall изменился или номер правила неверен; обновите список");
    }
    let current = match firewall_data(provider).await {
        Ok(data) => data,
        Err(message) => return error(message),
    };
    let target = current.rules.iter().find(|rule| match provider {
        Provider::Ufw => rule.id == request.index,
        Provider::Iptables => {
            rule.id == request.index
                && rule.table == request.table
                && rule.chain == request.chain
                && rule.family == request.family
        }
        Provider::Nftables => rule.id == request.index && rule.chain == request.chain,
    });
    if !target.is_some_and(|rule| rule.editable) {
        return error("Это правило недоступно для редактирования");
    }
    let old_logging = target.is_some_and(|rule| rule.logging);
    let target_managed = target.is_some_and(|rule| rule.managed);
    let pending = arm_rollback(provider).await;
    let rule = request.rule();
    let result = match provider {
        Provider::Iptables => {
            let table = request.table.as_deref().unwrap_or("");
            let chain = request.chain.as_deref().unwrap_or("");
            let program = iptables_program(&request.family);
            if !target_managed {
                let args = match iptables_raw_replace_args(table, chain, request.index, &request.raw_specification) {
                    Ok(value) => value,
                    Err(message) => {
                        clear_pending(&pending).await;
                        return error(message);
                    }
                };
                run(program, &args).await
            } else {
                let mut actual_index = request.index;
                if old_logging && request.index > 1 {
                    let removed = run(
                        program,
                        &[
                            "-t".into(),
                            table.into(),
                            "-D".into(),
                            chain.into(),
                            (request.index - 1).to_string(),
                        ],
                    )
                    .await;
                    if !removed.as_ref().is_ok_and(|done| done.success) {
                        clear_pending(&pending).await;
                        return error("Не удалось обновить связанное правило журнала");
                    }
                    actual_index -= 1;
                }
                let args = match iptables_replace_args(&rule, table, chain, actual_index) {
                    Ok(value) => value,
                    Err(message) => {
                        clear_pending(&pending).await;
                        return error(message);
                    }
                };
                let replaced = run(program, &args).await;
                if replaced.as_ref().is_ok_and(|done| done.success) && request.logging {
                    let (_, specification) = match iptables_rule_args(&rule) {
                        Ok(value) => value,
                        Err(message) => {
                            clear_pending(&pending).await;
                            return error(message);
                        }
                    };
                    if let Some(log_specification) = iptables_log_specification(&specification) {
                        let mut log_args =
                            vec!["-t".into(), table.into(), "-I".into(), chain.into(), actual_index.to_string()];
                        log_args.extend(log_specification);
                        let logged = run_iptables_log(program, &log_args).await;
                        if !logged.as_ref().is_ok_and(|done| done.success) {
                            clear_pending(&pending).await;
                            return error("Правило обновлено, но журнал включить не удалось");
                        }
                    }
                }
                replaced
            }
        }
        Provider::Ufw => {
            let insert = match ufw_insert_args(&rule, request.index) {
                Ok(value) => value,
                Err(message) => {
                    clear_pending(&pending).await;
                    return error(message);
                }
            };
            match run("ufw", &insert).await {
                Ok(done) if done.success => {
                    run(
                        "ufw",
                        &["--force".into(), "delete".into(), (request.index + 1).to_string()],
                    )
                    .await
                }
                other => other,
            }
        }
        Provider::Nftables => {
            let (chain, specification) = match nft_rule_args(&rule) {
                Ok(value) => value,
                Err(message) => {
                    clear_pending(&pending).await;
                    return error(message);
                }
            };
            let mut args = vec![
                "replace".into(),
                "rule".into(),
                "inet".into(),
                "xkeen_ui".into(),
                chain,
                "handle".into(),
                request.index.to_string(),
            ];
            args.extend(specification);
            run("nft", &args).await
        }
    };
    match result {
        Ok(done) if done.success => mutation_ok(provider, pending).await,
        Ok(done) => {
            rollback_now(&pending).await;
            error(if done.stderr.is_empty() {
                done.stdout
            } else {
                done.stderr
            })
        }
        Err(message) => {
            rollback_now(&pending).await;
            error(message)
        }
    }
}

pub async fn delete_firewall_rule(Json(request): Json<DeleteRuleRequest>) -> Json<ApiResponse<FirewallResponse>> {
    let provider = match detect_provider().await {
        Ok(provider) => provider,
        Err(message) => return error(message),
    };
    if request.provider != provider.as_str() || request.index == 0 {
        return error("Активный firewall изменился или номер правила неверен; обновите список");
    }
    let current = match firewall_data(provider).await {
        Ok(data) => data,
        Err(message) => return error(message),
    };
    let target = current.rules.iter().find(|rule| {
        rule.id == request.index
            && rule.managed
            && (provider == Provider::Ufw || (rule.chain == request.chain && rule.family == request.family))
    });
    if target.is_none() {
        return error("Это правило не создано XKeen-UI и доступно только для просмотра");
    }
    let logging = target.is_some_and(|rule| rule.logging);
    let pending = arm_rollback(provider).await;
    let (program, args): (&str, Vec<String>) = match provider {
        Provider::Ufw => (
            "ufw",
            vec!["--force".into(), "delete".into(), request.index.to_string()],
        ),
        Provider::Iptables => {
            let table = request.table.as_deref().unwrap_or("");
            let chain = request.chain.as_deref().unwrap_or("");
            if table != "filter" || !matches!(chain, "INPUT" | "OUTPUT") {
                clear_pending(&pending).await;
                return error("Удалять можно только правила XKeen-UI в INPUT/OUTPUT таблицы filter");
            }
            (
                iptables_program(&request.family),
                vec!["-t".into(), table.into(), "-D".into(), chain.into(), request.index.to_string()],
            )
        }
        Provider::Nftables => (
            "nft",
            vec![
                "delete".into(),
                "rule".into(),
                "inet".into(),
                "xkeen_ui".into(),
                request.chain.clone().unwrap_or_else(|| "input".into()),
                "handle".into(),
                request.index.to_string(),
            ],
        ),
    };
    match run(program, &args).await {
        Ok(done) if done.success => {
            if provider == Provider::Iptables && logging && request.index > 1 {
                let table = request.table.as_deref().unwrap_or("filter");
                let chain = request.chain.as_deref().unwrap_or("INPUT");
                let helper = run(
                    program,
                    &[
                        "-t".into(),
                        table.into(),
                        "-D".into(),
                        chain.into(),
                        (request.index - 1).to_string(),
                    ],
                )
                .await;
                if !helper.as_ref().is_ok_and(|value| value.success) {
                    clear_pending(&pending).await;
                    return error("Основное правило удалено, но связанный журнал удалить не удалось");
                }
            }
            mutation_ok(provider, pending).await
        }
        Ok(done) => {
            rollback_now(&pending).await;
            error(if done.stderr.is_empty() {
                done.stdout
            } else {
                done.stderr
            })
        }
        Err(message) => {
            rollback_now(&pending).await;
            error(message)
        }
    }
}

fn replace_disabled_metadata(args: &mut [String], enabled: bool, original_action: &str) {
    if let Some(index) = args.iter().position(|value| value == "--comment")
        && let Some(comment) = args.get_mut(index + 1)
    {
        let mut pieces: Vec<String> = comment
            .split('|')
            .filter(|piece| !piece.starts_with("disabled="))
            .map(str::to_string)
            .collect();
        if !enabled {
            pieces.insert(1, format!("disabled={original_action}"));
        }
        *comment = pieces.join("|");
    }
}

async fn run_iptables_rule_action(
    request: &RuleActionRequest, rule: &FirewallRule, current: &FirewallResponse,
) -> Result<CommandResult, String> {
    let table = request.table.as_deref().unwrap_or("");
    let chain = request.chain.as_deref().unwrap_or("");
    if table != "filter" || !matches!(chain, "INPUT" | "OUTPUT") {
        return Err("Неверная таблица или цепочка".into());
    }
    let program = iptables_program(&request.family);
    let mut specification = clean_specification_args(&rule.specification);
    match request.action.as_str() {
        "reset" => {
            run(
                program,
                &["-t".into(), table.into(), "-Z".into(), chain.into(), request.index.to_string()],
            )
            .await
        }
        "duplicate" => {
            let position = request.index + 1;
            let mut action = vec!["-t".into(), table.into(), "-I".into(), chain.into(), position.to_string()];
            action.extend(specification.clone());
            let added = run(program, &action).await?;
            if !added.success || !rule.logging || !rule.enabled {
                return Ok(added);
            }
            let Some(log_specification) = iptables_log_specification(&specification) else {
                return Ok(added);
            };
            let mut helper = vec!["-t".into(), table.into(), "-I".into(), chain.into(), position.to_string()];
            helper.extend(log_specification);
            run_iptables_log(program, &helper).await
        }
        "up" | "down" | "move" => {
            let mut siblings: Vec<&FirewallRule> = current
                .rules
                .iter()
                .filter(|item| {
                    item.table.as_deref() == Some(table)
                        && item.chain.as_deref() == Some(chain)
                        && item.family == request.family
                })
                .collect();
            siblings.sort_by_key(|item| item.id);
            let Some(position) = siblings.iter().position(|item| item.id == rule.id) else {
                return Err("Правило не найдено".into());
            };
            let target = if let Some(target_index) = request.target_index {
                siblings.iter().find(|item| item.id == target_index).copied()
            } else if request.action == "up" {
                position.checked_sub(1).and_then(|index| siblings.get(index).copied())
            } else {
                siblings.get(position + 1).copied()
            };
            let Some(target) = target else {
                return Err("Правило уже находится на границе цепочки".into());
            };
            if target.id == rule.id {
                return Err("Порядок правила не изменился".into());
            }
            let width = if rule.logging && rule.enabled { 2 } else { 1 };
            let insert_position = if target.id < rule.id {
                target
                    .id
                    .saturating_sub(usize::from(target.logging && target.enabled))
                    .max(1)
            } else {
                target.id.saturating_sub(width) + 1
            };
            let deleted = run(
                program,
                &["-t".into(), table.into(), "-D".into(), chain.into(), rule.id.to_string()],
            )
            .await?;
            if !deleted.success {
                return Ok(deleted);
            }
            if rule.logging && rule.enabled {
                let helper_deleted = run(
                    program,
                    &["-t".into(), table.into(), "-D".into(), chain.into(), (rule.id - 1).to_string()],
                )
                .await?;
                if !helper_deleted.success {
                    return Ok(helper_deleted);
                }
                let Some(log_specification) = iptables_log_specification(&specification) else {
                    return Err("Не удалось восстановить параметры журнала".into());
                };
                let mut helper = vec![
                    "-t".into(),
                    table.into(),
                    "-I".into(),
                    chain.into(),
                    insert_position.to_string(),
                ];
                helper.extend(log_specification);
                let helper_added = run_iptables_log(program, &helper).await?;
                if !helper_added.success {
                    return Ok(helper_added);
                }
                let mut action = vec![
                    "-t".into(),
                    table.into(),
                    "-I".into(),
                    chain.into(),
                    (insert_position + 1).to_string(),
                ];
                action.extend(specification);
                run(program, &action).await
            } else {
                let mut action = vec![
                    "-t".into(),
                    table.into(),
                    "-I".into(),
                    chain.into(),
                    insert_position.to_string(),
                ];
                action.extend(specification);
                run(program, &action).await
            }
        }
        "disable" | "enable" => {
            let enable = request.action == "enable";
            if enable == rule.enabled {
                return Err("Состояние правила уже установлено".into());
            }
            let Some(target_index) = specification.iter().position(|value| value == "-j") else {
                return Err("В правиле не найдено действие".into());
            };
            let original = if enable {
                rule.action.clone()
            } else {
                specification.get(target_index + 1).cloned().unwrap_or_default()
            };
            specification[target_index + 1] = if enable { original.clone() } else { "RETURN".into() };
            replace_disabled_metadata(&mut specification, enable, &original);
            let mut actual_index = request.index;
            if !enable && rule.logging && request.index > 1 {
                let removed = run(
                    program,
                    &[
                        "-t".into(),
                        table.into(),
                        "-D".into(),
                        chain.into(),
                        (request.index - 1).to_string(),
                    ],
                )
                .await?;
                if !removed.success {
                    return Ok(removed);
                }
                actual_index -= 1;
            }
            let mut replace = vec!["-t".into(), table.into(), "-R".into(), chain.into(), actual_index.to_string()];
            replace.extend(specification.clone());
            let replaced = run(program, &replace).await?;
            if !replaced.success || !enable || !rule.logging {
                return Ok(replaced);
            }
            let Some(log_specification) = iptables_log_specification(&specification) else {
                return Ok(replaced);
            };
            let mut helper = vec!["-t".into(), table.into(), "-I".into(), chain.into(), actual_index.to_string()];
            helper.extend(log_specification);
            run_iptables_log(program, &helper).await
        }
        _ => Err("Неизвестное действие с правилом".into()),
    }
}

pub async fn post_firewall_rule_action(Json(request): Json<RuleActionRequest>) -> Json<ApiResponse<FirewallResponse>> {
    let provider = match detect_provider().await {
        Ok(value) => value,
        Err(message) => return error(message),
    };
    if request.provider != provider.as_str() || request.index == 0 {
        return error("Активный firewall изменился или номер правила неверен; обновите список");
    }
    if provider == Provider::Ufw {
        return error("Перемещение, копирование и счётчики для UFW недоступны");
    }
    let current = match firewall_data(provider).await {
        Ok(value) => value,
        Err(message) => return error(message),
    };
    let Some(rule) = current
        .rules
        .iter()
        .find(|rule| {
            rule.id == request.index
                && rule.managed
                && rule.family == request.family
                && (provider == Provider::Nftables || rule.table == request.table && rule.chain == request.chain)
        })
        .cloned()
    else {
        return error("Управлять можно только правилами XKeen-UI");
    };
    let pending = arm_rollback(provider).await;
    let result = if provider == Provider::Nftables {
        let chain = rule.chain.clone().unwrap_or_else(|| "input".into());
        match request.action.as_str() {
            "reset" => {
                run(
                    "nft",
                    &[
                        "reset".into(),
                        "counters".into(),
                        "table".into(),
                        "inet".into(),
                        "xkeen_ui".into(),
                    ],
                )
                .await
            }
            "duplicate" => {
                let mut args = vec!["add".into(), "rule".into(), "inet".into(), "xkeen_ui".into(), chain];
                args.extend(clean_specification_args(&rule.specification));
                run("nft", &args).await
            }
            "up" | "down" | "move" => {
                clear_pending(&pending).await;
                return error(
                    "Для nftables порядок меняется через перетаскивание профиля; прямое перемещение текущим nft не поддерживается",
                );
            }
            "disable" | "enable" => {
                clear_pending(&pending).await;
                return error("Для nftables используйте редактирование действия");
            }
            _ => {
                clear_pending(&pending).await;
                return error("Неизвестное действие с правилом");
            }
        }
    } else {
        run_iptables_rule_action(&request, &rule, &current).await
    };
    match result {
        Ok(done) if done.success => mutation_ok(provider, pending).await,
        Ok(done) => {
            rollback_now(&pending).await;
            error(if done.stderr.is_empty() {
                done.stdout
            } else {
                done.stderr
            })
        }
        Err(message) => {
            rollback_now(&pending).await;
            error(message)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_active_ufw() {
        assert!(ufw_is_active("Status: active\n"));
        assert!(!ufw_is_active("Status: inactive\n"));
    }

    #[test]
    fn parses_numbered_ufw_rules() {
        let rules =
            parse_ufw_rules("Status: active\n\n[ 1] 22/tcp  ALLOW IN  Anywhere\n[ 2] 53/udp DENY OUT 10.0.0.0/8\n");
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].id, 1);
        assert!(rules[0].editable);
        assert_eq!(rules[0].direction.as_deref(), Some("in"));
        assert_eq!(rules[0].protocol.as_deref(), Some("tcp"));
        assert_eq!(rules[0].port, Some(22));
        assert_eq!(rules[0].source.as_deref(), Some("any"));
        assert_eq!(rules[1].action, "DENY");
        assert_eq!(rules[1].direction.as_deref(), Some("out"));
        assert_eq!(rules[1].source.as_deref(), Some("10.0.0.0/8"));
    }

    #[test]
    fn parses_iptables_indexes_and_managed_marker() {
        let rules = parse_iptables_rules(
            "*filter\n-A INPUT -p tcp --dport 22 -j ACCEPT\n-A INPUT -p udp --dport 65534 -m comment --comment XKeen-UI -j DROP\nCOMMIT\n",
            "ipv4",
        );
        assert_eq!(rules.len(), 2);
        assert!(!rules[0].managed);
        assert!(rules[0].editable);
        assert_eq!(rules[1].id, 2);
        assert_eq!(rules[1].table.as_deref(), Some("filter"));
        assert!(rules[1].managed);
        assert!(rules[1].editable);
        assert_eq!(rules[1].direction.as_deref(), Some("in"));
        assert_eq!(rules[1].protocol.as_deref(), Some("udp"));
        assert_eq!(rules[1].port, Some(65534));
    }

    #[test]
    fn makes_complex_system_iptables_rules_raw_editable() {
        let rules = parse_iptables_rules(
            "*filter\n-A INPUT -m set --match-set private src -j ACCEPT\nCOMMIT\n",
            "ipv4",
        );
        assert_eq!(rules.len(), 1);
        assert!(!rules[0].managed);
        assert!(rules[0].editable);
    }

    #[test]
    fn builds_raw_iptables_replace_without_shell() {
        assert_eq!(
            iptables_raw_replace_args(
                "nat",
                "PREROUTING",
                4,
                "-m set --match-set private src -m comment --comment \"local traffic\" -j RETURN",
            )
            .unwrap(),
            vec![
                "-t",
                "nat",
                "-R",
                "PREROUTING",
                "4",
                "-m",
                "set",
                "--match-set",
                "private",
                "src",
                "-m",
                "comment",
                "--comment",
                "local traffic",
                "-j",
                "RETURN"
            ]
        );
    }

    #[test]
    fn rejects_operation_flags_in_raw_iptables_rule() {
        assert!(iptables_raw_replace_args("filter", "INPUT", 1, "-A OUTPUT -j ACCEPT").is_err());
        assert!(iptables_raw_replace_args("filter", "INPUT", 1, "-p tcp").is_err());
        assert!(iptables_raw_replace_args("filter", "INPUT", 1, "-j ACCEPT\n-F").is_err());
    }

    #[test]
    fn builds_iptables_rule_without_shell() {
        let request = AddRuleRequest {
            action: "deny".into(),
            direction: "in".into(),
            protocol: "udp".into(),
            port: 65534,
            source: "192.0.2.1".into(),
            destination: "any".into(),
            ..Default::default()
        };
        assert_eq!(
            iptables_add_args(&request).unwrap(),
            vec![
                "-t",
                "filter",
                "-A",
                "INPUT",
                "-p",
                "udp",
                "-s",
                "192.0.2.1",
                "--dport",
                "65534",
                "-m",
                "comment",
                "--comment",
                "XKeen-UI",
                "-j",
                "DROP"
            ]
        );
    }

    #[test]
    fn builds_ufw_rule_without_shell() {
        let request = AddRuleRequest {
            action: "allow".into(),
            direction: "out".into(),
            protocol: "tcp".into(),
            port: 443,
            source: "any".into(),
            destination: "203.0.113.0/24".into(),
            ..Default::default()
        };
        assert_eq!(
            ufw_add_args(&request).unwrap(),
            vec![
                "allow",
                "out",
                "proto",
                "tcp",
                "from",
                "any",
                "to",
                "203.0.113.0/24",
                "port",
                "443"
            ]
        );
    }

    #[test]
    fn builds_iptables_replace_without_shell() {
        let request = AddRuleRequest {
            action: "allow".into(),
            direction: "out".into(),
            protocol: "tcp".into(),
            port: 8443,
            source: "any".into(),
            destination: "203.0.113.2".into(),
            ..Default::default()
        };
        assert_eq!(
            iptables_replace_args(&request, "filter", "OUTPUT", 7).unwrap(),
            vec![
                "-t",
                "filter",
                "-R",
                "OUTPUT",
                "7",
                "-p",
                "tcp",
                "-d",
                "203.0.113.2",
                "--dport",
                "8443",
                "-m",
                "comment",
                "--comment",
                "XKeen-UI",
                "-j",
                "ACCEPT"
            ]
        );
        assert!(iptables_replace_args(&request, "filter", "INPUT", 7).is_err());
    }

    #[test]
    fn builds_ufw_insert_at_original_position() {
        let request = AddRuleRequest {
            action: "reject".into(),
            direction: "in".into(),
            protocol: "udp".into(),
            port: 5353,
            source: "192.0.2.0/24".into(),
            destination: "any".into(),
            ..Default::default()
        };
        assert_eq!(
            ufw_insert_args(&request, 3).unwrap(),
            vec![
                "insert",
                "3",
                "reject",
                "in",
                "proto",
                "udp",
                "from",
                "192.0.2.0/24",
                "to",
                "any",
                "port",
                "5353"
            ]
        );
    }

    #[test]
    fn builds_ipv6_icmp_rule_without_ports() {
        let request = AddRuleRequest {
            action: "allow".into(),
            direction: "in".into(),
            protocol: "icmpv6".into(),
            family: "ipv6".into(),
            source: "2001:db8::/64".into(),
            destination: "any".into(),
            ..Default::default()
        };
        let args = iptables_add_args(&request).unwrap();
        assert!(args.windows(2).any(|pair| pair == ["-p", "ipv6-icmp"]));
        assert!(!args.iter().any(|value| value == "--dport"));
        assert_eq!(iptables_program(&request.family), "ip6tables");
    }

    #[test]
    fn builds_and_parses_source_ports_and_rate_limit() {
        let request = AddRuleRequest {
            action: "deny".into(),
            direction: "out".into(),
            protocol: "tcp".into(),
            ports: "443,8443-8444".into(),
            source_ports: "50000-50010".into(),
            source: "192.0.2.0/24".into(),
            destination: "203.0.113.4".into(),
            rate_limit: "10/second".into(),
            ..Default::default()
        };
        let args = iptables_add_args(&request).unwrap();
        assert!(args.windows(2).any(|pair| pair == ["--sport", "50000:50010"]));
        assert!(args.windows(2).any(|pair| pair == ["--limit", "10/second"]));
        let line = format!("*filter\n-A OUTPUT {}\nCOMMIT\n", args[4..].join(" "));
        let parsed = parse_iptables_rules(&line, "ipv4");
        assert_eq!(parsed[0].source_ports.as_deref(), Some("50000-50010"));
        assert_eq!(parsed[0].rate_limit.as_deref(), Some("10/second"));
    }

    #[test]
    fn rejects_invalid_network() {
        assert!(validate_address("192.168.1.1/99").is_err());
        assert!(validate_address("$(reboot)").is_err());
    }

    #[test]
    fn builds_logging_companion_and_device_metadata() {
        let request = AddRuleRequest {
            action: "allow".into(),
            direction: "in".into(),
            protocol: "tcp".into(),
            ports: "3074".into(),
            source: "192.168.1.40".into(),
            destination: "any".into(),
            name: "Xbox Live".into(),
            logging: true,
            device_mac: "AA:BB:CC:DD:EE:FF".into(),
            device_ip: "192.168.1.40".into(),
            ..Default::default()
        };
        let (_, args) = iptables_rule_args(&request).unwrap();
        let tokens = args.iter().map(String::as_str).collect::<Vec<_>>();
        let comment = value_after(&tokens, "--comment").unwrap();
        assert!(comment.contains("name=Xbox_Live"));
        assert!(comment.contains("log=1"));
        assert!(comment.contains("mac=AA:BB:CC:DD:EE:FF"));
        let helper = iptables_log_specification(&args).unwrap();
        assert!(helper.windows(2).any(|pair| pair == ["-j", "LOG"]));
        assert!(helper.iter().any(|value| value == "[XKeen-UI:Xbox_Live] "));
        let fallback = iptables_nflog_args(&helper);
        assert!(fallback.windows(2).any(|pair| pair == ["-j", "NFLOG"]));
        assert!(fallback.iter().any(|value| value == "--nflog-prefix"));
    }

    #[test]
    fn parses_structured_firewall_log_event() {
        let event = parse_log_event(
            "Nov 14 kernel: [XKeen-UI:Xbox_Live] DROP IN=br0 SRC=192.168.1.40 DST=1.1.1.1 PROTO=UDP SPT=50000 DPT=3074",
        );
        assert_eq!(event.action, "blocked");
        assert_eq!(event.source.as_deref(), Some("192.168.1.40"));
        assert_eq!(event.destination_port, Some(3074));
        assert_eq!(event.rule_name.as_deref(), Some("Xbox Live"));
    }

    #[test]
    fn parses_nft_managed_rule_with_counters() {
        let rules = parse_nft_rules(
            "table inet xkeen_ui {\n chain input {\n  ip saddr 192.168.1.40 tcp dport 3074 counter packets 7 bytes 512 comment \"XKeen-UI|name=Xbox|log=1\" log prefix \"[XKeen-UI:Xbox] \" accept # handle 18\n }\n}\n",
        );
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].id, 18);
        assert_eq!(rules[0].packets, 7);
        assert_eq!(rules[0].bytes, 512);
        assert!(rules[0].logging);
        assert_eq!(rules[0].name.as_deref(), Some("Xbox"));
    }
}
