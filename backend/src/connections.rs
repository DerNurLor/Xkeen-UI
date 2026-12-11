use crate::types::{AppState, access_log_path};
use axum::Json;
use axum::extract::ws::{Message, WebSocket};
use axum::extract::{State, WebSocketUpgrade};
use axum::response::Response;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::IpAddr;
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, BufReader};
use tokio::process::Command;
use tokio::sync::RwLock;

#[derive(Clone, Debug, Default, Serialize)]
pub struct DeviceIdentity {
    ip: String,
    name: String,
    mac: String,
    interface: String,
    ssid: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct TrafficConnection {
    id: String,
    family: String,
    protocol: String,
    state: String,
    timeout: u64,
    direction: String,
    source_ip: String,
    source_port: Option<u16>,
    destination_ip: String,
    destination_port: Option<u16>,
    packets_up: u64,
    bytes_up: u64,
    packets_down: u64,
    bytes_down: u64,
    device: Option<DeviceIdentity>,
    source_name: Option<String>,
    destination_name: Option<String>,
    request_rate: f64,
    response_rate: f64,
    request_delta: u64,
    response_delta: u64,
    first_seen: i64,
    last_activity: i64,
    last_request_at: i64,
    last_response_at: i64,
    activity_kind: String,
    is_new: bool,
    connmark: u64,
    mac: Option<String>,
    vpn_status: String,
    vpn_confidence: String,
    vpn_reason: String,
    outbound_tag: Option<String>,
    application: String,
    application_protocol: String,
    protocol_category: String,
    protocol_source: String,
    capture_observed: bool,
    last_packet_at: i64,
    service: String,
    service_url: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct PacketCaptureInfo {
    available: bool,
    active: bool,
    source: String,
    packets_seen: u64,
    flows_observed: usize,
    last_packet_at: i64,
    filter: String,
    error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeviceTrafficHistory {
    ip: String,
    name: String,
    rate_up: f64,
    rate_down: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TrafficHistoryPoint {
    timestamp: i64,
    rate_up: f64,
    rate_down: f64,
    connections: usize,
    devices: Vec<DeviceTrafficHistory>,
}

#[derive(Clone, Serialize)]
pub struct ConnectionsResponse {
    success: bool,
    source: String,
    updated_at: i64,
    connections: Vec<TrafficConnection>,
    devices: usize,
    device_list: Vec<DeviceIdentity>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    history: Vec<TrafficHistoryPoint>,
    capture: PacketCaptureInfo,
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionsOverview {
    success: bool,
    connections: usize,
    devices: usize,
    upload: f64,
    download: f64,
    protected_connections: usize,
    direct_connections: usize,
    unknown_connections: usize,
    error: Option<String>,
}

#[derive(Default)]
struct ConnectionHistory {
    previous: HashMap<String, (u64, u64)>,
    rates: HashMap<String, (f64, f64)>,
    deltas: HashMap<String, (u64, u64)>,
    first_seen: HashMap<String, i64>,
    last_activity: HashMap<String, i64>,
    last_request: HashMap<String, i64>,
    last_response: HashMap<String, i64>,
    previous_at: Option<i64>,
    points: VecDeque<TrafficHistoryPoint>,
    loaded: bool,
    last_point_at: Option<i64>,
    last_persisted_at: Option<i64>,
}

#[derive(Default)]
struct DeviceCache {
    updated_at: Option<Instant>,
    devices: HashMap<String, DeviceIdentity>,
}

#[derive(Default)]
struct AccessEvidenceCache {
    length: u64,
    modified: Option<std::time::SystemTime>,
    evidence: Vec<AccessEvidence>,
}

struct ConnectionsSnapshot {
    sampled_at: Instant,
    response: ConnectionsResponse,
}

type DnsCache = HashMap<String, (Instant, Option<String>)>;

#[derive(Clone, Debug, Default)]
struct PacketObservation {
    last_seen: i64,
    application_protocol: String,
    protocol_category: String,
}

#[derive(Default)]
struct PacketCaptureState {
    available: bool,
    active: bool,
    packets_seen: u64,
    last_packet_at: i64,
    observations: HashMap<String, PacketObservation>,
    error: Option<String>,
}

static HISTORY: OnceLock<tokio::sync::Mutex<ConnectionHistory>> = OnceLock::new();
static DNS_CACHE: OnceLock<Mutex<DnsCache>> = OnceLock::new();
static DEVICE_CACHE: OnceLock<tokio::sync::Mutex<DeviceCache>> = OnceLock::new();
static ACCESS_EVIDENCE_CACHE: OnceLock<tokio::sync::Mutex<AccessEvidenceCache>> = OnceLock::new();
static CONNECTIONS_SNAPSHOT: OnceLock<tokio::sync::Mutex<Option<ConnectionsSnapshot>>> = OnceLock::new();
static PACKET_CAPTURE: OnceLock<Arc<RwLock<PacketCaptureState>>> = OnceLock::new();
static PACKET_CAPTURE_STARTED: OnceLock<()> = OnceLock::new();
static PACKET_CAPTURE_CLIENTS: AtomicUsize = AtomicUsize::new(0);

const CONNECTIONS_SNAPSHOT_TTL: Duration = Duration::from_millis(850);
const CONNECTIONS_HISTORY_STREAM_INTERVAL: u64 = 30;
const DEVICE_CACHE_TTL: Duration = Duration::from_secs(5);
const DNS_CACHE_MAX_ENTRIES: usize = 2_048;
const DNS_CACHE_TRIM_TO: usize = 1_536;
const PACKET_OBSERVATIONS_MAX: usize = 8_192;
const PACKET_OBSERVATIONS_TRIM_TO: usize = 6_144;
const TRAFFIC_HISTORY_PATH: &str = "/opt/etc/xkeen-ui/traffic-history.json";
const TRAFFIC_HISTORY_MAX_POINTS: usize = 2_160;
const TRAFFIC_HISTORY_POINT_INTERVAL_MS: i64 = 10_000;
const TRAFFIC_HISTORY_PERSIST_INTERVAL_MS: i64 = 300_000;
const TRAFFIC_HISTORY_RETENTION_MS: i64 = 6 * 60 * 60 * 1_000;

const PACKET_CAPTURE_FILTER: &str = "(tcp[tcpflags] & (tcp-syn|tcp-fin|tcp-rst) != 0) or udp port 53 or udp port 5353 or udp port 5355 or udp port 1900 or udp port 3702 or udp port 67 or udp port 68 or icmp or icmp6";

fn token_value<'a>(tokens: &'a [&'a str], key: &str, occurrence: usize) -> Option<&'a str> {
    let prefix = format!("{key}=");
    tokens
        .iter()
        .filter_map(|token| token.strip_prefix(&prefix))
        .nth(occurrence)
}

fn parse_u64(value: Option<&str>) -> u64 {
    value
        .and_then(|value| {
            value
                .strip_prefix("0x")
                .map_or_else(|| value.parse().ok(), |hex| u64::from_str_radix(hex, 16).ok())
        })
        .unwrap_or(0)
}

fn parse_port(value: Option<&str>) -> Option<u16> {
    value.and_then(|value| value.parse().ok())
}

fn flow_id(
    protocol: &str, source_ip: &str, source_port: Option<u16>, destination_ip: &str, destination_port: Option<u16>,
) -> String {
    format!(
        "{}:{}:{}>{}:{}",
        protocol.to_ascii_lowercase(),
        source_ip,
        source_port.unwrap_or(0),
        destination_ip,
        destination_port.unwrap_or(0)
    )
}

fn parse_conntrack_line(line: &str, devices: &HashMap<String, DeviceIdentity>) -> Option<TrafficConnection> {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    if tokens.len() < 6 {
        return None;
    }
    let family = tokens[0].to_string();
    let protocol = tokens[2].to_ascii_lowercase();
    let timeout = tokens.get(4).and_then(|value| value.parse().ok()).unwrap_or(0);
    let state = tokens
        .get(5)
        .filter(|value| !value.contains('='))
        .map(|value| (*value).to_string())
        .unwrap_or_else(|| {
            if tokens.contains(&"[UNREPLIED]") {
                "UNREPLIED".into()
            } else {
                "ACTIVE".into()
            }
        });
    let source_ip = token_value(&tokens, "src", 0)?.to_string();
    let destination_ip = token_value(&tokens, "dst", 0)?.to_string();
    let source_port = parse_port(token_value(&tokens, "sport", 0));
    let destination_port = parse_port(token_value(&tokens, "dport", 0));
    let packets_up = parse_u64(token_value(&tokens, "packets", 0));
    let bytes_up = parse_u64(token_value(&tokens, "bytes", 0));
    let packets_down = parse_u64(token_value(&tokens, "packets", 1));
    let bytes_down = parse_u64(token_value(&tokens, "bytes", 1));
    let connmark = parse_u64(token_value(&tokens, "mark", 0));
    let mac = token_value(&tokens, "mac", 0)
        .map(str::to_string)
        .filter(|value| !value.is_empty());
    let source_device = devices.get(&source_ip).cloned();
    let destination_device = devices.get(&destination_ip).cloned();
    let source_name = source_device.as_ref().map(|item| item.name.clone());
    let destination_name = destination_device.as_ref().map(|item| item.name.clone());
    let (direction, device) = if source_device.is_some() {
        ("outbound".to_string(), source_device)
    } else if destination_device.is_some() {
        ("inbound".to_string(), destination_device)
    } else {
        ("router".to_string(), None)
    };
    let id = flow_id(&protocol, &source_ip, source_port, &destination_ip, destination_port);
    Some(TrafficConnection {
        id,
        family,
        protocol,
        state,
        timeout,
        direction,
        source_ip,
        source_port,
        destination_ip,
        destination_port,
        packets_up,
        bytes_up,
        packets_down,
        bytes_down,
        device,
        source_name,
        destination_name,
        request_rate: 0.0,
        response_rate: 0.0,
        request_delta: 0,
        response_delta: 0,
        first_seen: 0,
        last_activity: 0,
        last_request_at: 0,
        last_response_at: 0,
        activity_kind: "created".into(),
        is_new: false,
        connmark,
        mac,
        vpn_status: "unknown".into(),
        vpn_confidence: "unknown".into(),
        vpn_reason: "Недостаточно данных для определения маршрута".into(),
        outbound_tag: None,
        application: "Неизвестно".into(),
        application_protocol: "Другое".into(),
        protocol_category: "Прочее".into(),
        protocol_source: "conntrack".into(),
        capture_observed: false,
        last_packet_at: 0,
        service: "Неизвестный сервис".into(),
        service_url: None,
    })
}

fn is_public_ip(value: &str) -> bool {
    match value.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => {
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_multicast()
                || ip.is_broadcast())
        }
        Ok(IpAddr::V6(ip)) => {
            !(ip.is_loopback()
                || ip.is_unspecified()
                || ip.is_unique_local()
                || ip.is_unicast_link_local()
                || ip.is_multicast())
        }
        Err(_) => false,
    }
}

async fn resolve_remote_names(connections: &mut [TrafficConnection]) {
    let cache = DNS_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut candidates = HashSet::new();
    for connection in connections.iter() {
        if connection.source_name.is_none() && is_public_ip(&connection.source_ip) {
            candidates.insert(connection.source_ip.clone());
        }
        if connection.destination_name.is_none() && is_public_ip(&connection.destination_ip) {
            candidates.insert(connection.destination_ip.clone());
        }
    }
    let now = Instant::now();
    let uncached: Vec<_> = if let Ok(items) = cache.lock() {
        candidates
            .into_iter()
            .filter(|ip| {
                items
                    .get(ip)
                    .is_none_or(|(saved, _)| now.duration_since(*saved) > Duration::from_secs(600))
            })
            .take(16)
            .collect()
    } else {
        candidates.into_iter().take(16).collect()
    };
    let resolved = join_all(uncached.into_iter().map(|ip| async move {
        let lookup_ip = ip.clone();
        let name = tokio::time::timeout(
            Duration::from_millis(700),
            tokio::task::spawn_blocking(move || {
                lookup_ip
                    .parse::<IpAddr>()
                    .ok()
                    .and_then(|address| dns_lookup::lookup_addr(&address).ok())
            }),
        )
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .filter(|name| name != &ip);
        (ip, name)
    }))
    .await;
    if let Ok(mut items) = cache.lock() {
        for (ip, name) in resolved {
            items.insert(ip, (Instant::now(), name));
        }
        items.retain(|_, (saved, _)| saved.elapsed() < Duration::from_secs(3600));
        if items.len() > DNS_CACHE_MAX_ENTRIES {
            let mut oldest: Vec<_> = items.iter().map(|(ip, (saved, _))| (ip.clone(), *saved)).collect();
            oldest.sort_unstable_by_key(|(_, saved)| *saved);
            let remove_count = items.len().saturating_sub(DNS_CACHE_TRIM_TO);
            for (ip, _) in oldest.into_iter().take(remove_count) {
                items.remove(&ip);
            }
        }
    }
    if let Ok(items) = cache.lock() {
        for connection in connections {
            if connection.source_name.is_none() {
                connection.source_name = items.get(&connection.source_ip).and_then(|(_, name)| name.clone());
            }
            if connection.destination_name.is_none() {
                connection.destination_name = items.get(&connection.destination_ip).and_then(|(_, name)| name.clone());
            }
        }
    }
}

#[derive(Clone, Debug)]
struct AccessEvidence {
    source_ip: String,
    source_port: Option<u16>,
    target_host: String,
    target_port: Option<u16>,
    outbound: String,
    accepted: bool,
}

fn split_log_endpoint(value: &str) -> (String, Option<u16>) {
    let value = value
        .trim_matches(|character: char| character == '[' || character == ']' || character == ',' || character == ';')
        .strip_prefix("tcp:")
        .or_else(|| value.strip_prefix("udp:"))
        .unwrap_or(value);
    if let Some(value) = value.strip_prefix('[')
        && let Some((host, port)) = value.split_once("]:")
    {
        return (host.to_string(), port.parse().ok());
    }
    if let Some((host, port)) = value.rsplit_once(':')
        && !host.is_empty()
        && port.chars().all(|character| character.is_ascii_digit())
    {
        return (host.to_string(), port.parse().ok());
    }
    (value.trim_matches(['[', ']']).to_string(), None)
}

fn parse_access_line(line: &str) -> Option<AccessEvidence> {
    let action_at = line.find(" accepted ").or_else(|| line.find(" rejected "))?;
    let accepted = line[action_at..].starts_with(" accepted ");
    let before = &line[..action_at];
    let after = &line[action_at + 10..];
    let source_text = before
        .rsplit_once(" from ")
        .map(|(_, value)| value)
        .or_else(|| before.split_whitespace().last())?;
    let (source_ip, source_port) = split_log_endpoint(source_text);
    if source_ip.parse::<IpAddr>().is_err() {
        return None;
    }
    let target_text = after.split_whitespace().next()?;
    let (target_host, target_port) = split_log_endpoint(target_text);
    let outbound = after
        .split_once('[')
        .and_then(|(_, value)| value.split_once(']'))
        .and_then(|(route, _)| route.rsplit_once(" -> ").map(|(_, value)| value.trim().to_string()))
        .unwrap_or_default();
    Some(AccessEvidence {
        source_ip,
        source_port,
        target_host,
        target_port,
        outbound,
        accepted,
    })
}

async fn read_log_tail(path: &str, limit: u64) -> std::io::Result<String> {
    let mut file = tokio::fs::File::open(path).await?;
    let length = file.metadata().await?.len();
    let start = length.saturating_sub(limit);
    file.seek(std::io::SeekFrom::Start(start)).await?;
    let mut content = String::new();
    file.read_to_string(&mut content).await?;
    if start > 0
        && let Some(newline) = content.find('\n')
    {
        content.drain(..=newline);
    }
    Ok(content)
}

async fn load_access_evidence() -> Vec<AccessEvidence> {
    let path = access_log_path();
    let metadata = tokio::fs::metadata(&path).await.ok();
    let length = metadata.as_ref().map_or(0, std::fs::Metadata::len);
    let modified = metadata.and_then(|value| value.modified().ok());
    let cache = ACCESS_EVIDENCE_CACHE.get_or_init(|| tokio::sync::Mutex::new(AccessEvidenceCache::default()));
    {
        let current = cache.lock().await;
        if current.length == length && current.modified == modified {
            return current.evidence.clone();
        }
    }
    let evidence: Vec<_> = read_log_tail(&path, 256 * 1024)
        .await
        .unwrap_or_default()
        .lines()
        .rev()
        .take(2_000)
        .filter_map(parse_access_line)
        .collect();
    let mut current = cache.lock().await;
    current.length = length;
    current.modified = modified;
    current.evidence = evidence.clone();
    evidence
}

fn remote_endpoint(connection: &TrafficConnection) -> (&str, Option<u16>, Option<&str>) {
    if connection.direction == "inbound" {
        (
            &connection.source_ip,
            connection.source_port,
            connection.source_name.as_deref(),
        )
    } else {
        (
            &connection.destination_ip,
            connection.destination_port,
            connection.destination_name.as_deref(),
        )
    }
}

fn classify_protocol(port: Option<u16>, transport: &str) -> (String, String) {
    let result = match (port, transport) {
        (_, "icmp") => ("ICMP", "Сетевой уровень"),
        (_, "icmpv6") => ("ICMPv6", "Сетевой уровень"),
        (_, "igmp") => ("IGMP", "Сетевой уровень"),
        (Some(443), "udp") => ("QUIC / HTTP/3", "Веб"),
        (Some(80 | 8000 | 8080 | 8888), _) => ("HTTP", "Веб"),
        (Some(443 | 8443 | 9443), _) => ("HTTPS / TLS", "Веб"),
        (Some(3128), _) => ("HTTP-прокси", "Веб"),
        (Some(1080), _) => ("SOCKS-прокси", "Веб"),
        (Some(53), _) => ("DNS", "Имена и обнаружение"),
        (Some(853), _) => ("DNS over TLS", "Имена и обнаружение"),
        (Some(5353), _) => ("mDNS", "Имена и обнаружение"),
        (Some(5355), _) => ("LLMNR", "Имена и обнаружение"),
        (Some(1900), _) => ("SSDP / UPnP", "Имена и обнаружение"),
        (Some(3702), _) => ("WS-Discovery", "Имена и обнаружение"),
        (Some(67 | 68), _) => ("DHCP", "Имена и обнаружение"),
        (Some(22), _) => ("SSH", "Удалённый доступ"),
        (Some(23), _) => ("Telnet", "Удалённый доступ"),
        (Some(3389), _) => ("RDP", "Удалённый доступ"),
        (Some(5985), _) => ("WinRM", "Удалённый доступ"),
        (Some(5986), _) => ("WinRM HTTPS", "Удалённый доступ"),
        (Some(5900..=5999), _) => ("VNC", "Удалённый доступ"),
        (Some(20 | 21), _) => ("FTP", "Файлы"),
        (Some(69), _) => ("TFTP", "Файлы"),
        (Some(139 | 445), _) => ("SMB", "Файлы"),
        (Some(873), _) => ("rsync", "Файлы"),
        (Some(2049), _) => ("NFS", "Файлы"),
        (Some(25 | 465 | 587), _) => ("SMTP", "Почта"),
        (Some(110 | 995), _) => ("POP3", "Почта"),
        (Some(143 | 993), _) => ("IMAP", "Почта"),
        (Some(3478..=3481), _) => ("STUN / TURN", "Связь"),
        (Some(5060), _) => ("SIP", "Связь"),
        (Some(5061), _) => ("SIP TLS", "Связь"),
        (Some(5222 | 5269), _) => ("XMPP", "Связь"),
        (Some(5228), _) => ("Push-уведомления", "Связь"),
        (Some(1883), _) => ("MQTT", "Связь"),
        (Some(8883), _) => ("MQTT TLS", "Связь"),
        (Some(5671 | 5672), _) => ("AMQP", "Связь"),
        (Some(554), _) => ("RTSP", "Медиа"),
        (Some(1935), _) => ("RTMP", "Медиа"),
        (Some(32400), _) => ("Plex", "Медиа"),
        (Some(3074 | 3544), _) => ("Xbox Live", "Игры"),
        (Some(27017), _) => ("MongoDB", "Базы данных"),
        (Some(27000..=27100), _) => ("Steam", "Игры"),
        (Some(25565), _) => ("Minecraft", "Игры"),
        (Some(1194), _) => ("OpenVPN", "VPN и туннели"),
        (Some(51820), _) => ("WireGuard", "VPN и туннели"),
        (Some(500 | 4500), "udp") => ("IPsec", "VPN и туннели"),
        (Some(1701), _) => ("L2TP", "VPN и туннели"),
        (Some(1723), _) => ("PPTP", "VPN и туннели"),
        (Some(3306), _) => ("MySQL", "Базы данных"),
        (Some(5432), _) => ("PostgreSQL", "Базы данных"),
        (Some(6379), _) => ("Redis", "Базы данных"),
        (Some(1433), _) => ("Microsoft SQL Server", "Базы данных"),
        (Some(1521), _) => ("Oracle Database", "Базы данных"),
        (Some(9200), _) => ("Elasticsearch", "Базы данных"),
        (Some(123), _) => ("NTP", "Инфраструктура"),
        (Some(161 | 162), _) => ("SNMP", "Инфраструктура"),
        (Some(389), _) => ("LDAP", "Инфраструктура"),
        (Some(636), _) => ("LDAPS", "Инфраструктура"),
        (Some(88), _) => ("Kerberos", "Инфраструктура"),
        (Some(2375 | 2376), _) => ("Docker API", "Инфраструктура"),
        (Some(6443), _) => ("Kubernetes API", "Инфраструктура"),
        (Some(3000), _) => ("Grafana", "Инфраструктура"),
        (Some(9090), _) => ("Prometheus", "Инфраструктура"),
        _ => ("Другое", "Прочее"),
    };
    (result.0.into(), result.1.into())
}

fn classify_service(host: &str, port: Option<u16>, protocol: &str) -> (String, String, String, Option<String>) {
    let host_lower = host.to_ascii_lowercase();
    let named_service = [
        (&["xboxlive.com", "xbox.com", "playfabapi.com"][..], "Xbox Live"),
        (&["youtube.com", "googlevideo.com", "ytimg.com"][..], "YouTube"),
        (&["google.com", "gstatic.com", "googleapis.com"][..], "Google"),
        (&["yandex.ru", "yandex.net", "ya.ru"][..], "Яндекс"),
        (&["microsoft.com", "live.com", "windows.net"][..], "Microsoft"),
        (&["telegram.org", "t.me"][..], "Telegram"),
        (&["whatsapp.net", "whatsapp.com"][..], "WhatsApp"),
        (&["instagram.com", "facebook.com", "fbcdn.net"][..], "Meta"),
        (&["icloud.com", "apple.com", "mzstatic.com"][..], "Apple"),
        (
            &["steamcontent.com", "steampowered.com", "steamserver.net"][..],
            "Steam",
        ),
        (&["cloudflare.com", "cloudflare-dns.com"][..], "Cloudflare"),
    ]
    .into_iter()
    .find(|(domains, _)| {
        domains
            .iter()
            .any(|domain| host_lower == *domain || host_lower.ends_with(&format!(".{domain}")))
    })
    .map(|(_, name)| name.to_string());
    let (application, category) = classify_protocol(port, protocol);
    let service = named_service.unwrap_or_else(|| {
        if host.parse::<IpAddr>().is_ok() {
            application.clone()
        } else {
            host.to_string()
        }
    });
    let service_url =
        if host.parse::<IpAddr>().is_err() && matches!(port, Some(80 | 443 | 8000 | 8080 | 8443 | 8888 | 9443)) {
            Some(format!(
                "{}://{host}",
                if matches!(port, Some(80 | 8000 | 8080 | 8888)) {
                    "http"
                } else {
                    "https"
                }
            ))
        } else {
            None
        };
    (application, category, service, service_url)
}

fn split_capture_endpoint(value: &str) -> (String, Option<u16>) {
    let value = value.trim_matches(|character: char| matches!(character, ',' | ':' | '[' | ']'));
    if let Some((host, port)) = value.rsplit_once('.')
        && host.parse::<IpAddr>().is_ok()
        && port.chars().all(|character| character.is_ascii_digit())
    {
        return (host.to_string(), port.parse().ok());
    }
    (value.to_string(), None)
}

fn parse_capture_line(line: &str) -> Option<(String, PacketObservation)> {
    let tokens: Vec<&str> = line.split_whitespace().collect();
    let arrow = tokens.iter().position(|token| *token == ">")?;
    let (source_ip, source_port) = split_capture_endpoint(tokens.get(arrow.checked_sub(1)?)?);
    let (destination_ip, destination_port) = split_capture_endpoint(tokens.get(arrow + 1)?);
    if source_ip.parse::<IpAddr>().is_err() || destination_ip.parse::<IpAddr>().is_err() {
        return None;
    }
    let lower = line.to_ascii_lowercase();
    let protocol = if lower.contains("icmp6") || lower.contains("icmpv6") {
        "icmpv6"
    } else if lower.contains("icmp") {
        "icmp"
    } else if lower.contains(" udp") {
        "udp"
    } else {
        "tcp"
    };
    let destination_classification = classify_protocol(destination_port, protocol);
    let source_classification = classify_protocol(source_port, protocol);
    let (application_protocol, protocol_category) = if destination_classification.0 != "Другое" {
        destination_classification
    } else {
        source_classification
    };
    Some((
        flow_id(protocol, &source_ip, source_port, &destination_ip, destination_port),
        PacketObservation {
            last_seen: chrono::Utc::now().timestamp_millis(),
            application_protocol,
            protocol_category,
        },
    ))
}

fn tcpdump_path() -> Option<&'static str> {
    ["/opt/bin/tcpdump", "/usr/sbin/tcpdump", "/usr/bin/tcpdump"]
        .into_iter()
        .find(|path| std::path::Path::new(path).exists())
}

async fn run_packet_capture(state: Arc<RwLock<PacketCaptureState>>) {
    loop {
        let Some(path) = tcpdump_path() else {
            let mut current = state.write().await;
            current.available = false;
            current.active = false;
            current.error = Some("tcpdump не установлен".into());
            drop(current);
            tokio::time::sleep(Duration::from_secs(15)).await;
            continue;
        };
        if PACKET_CAPTURE_CLIENTS.load(Ordering::Relaxed) == 0 {
            let mut current = state.write().await;
            current.available = true;
            current.active = false;
            current.error = None;
            drop(current);
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        }
        {
            let mut current = state.write().await;
            current.available = true;
            current.error = None;
        }
        let child = Command::new(path)
            .args(["-l", "-nn", "-tt", "-q", "-i", "any", "-s", "192", PACKET_CAPTURE_FILTER])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn();
        let mut child = match child {
            Ok(child) => child,
            Err(error) => {
                let mut current = state.write().await;
                current.active = false;
                current.error = Some(error.to_string());
                drop(current);
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };
        let Some(stdout) = child.stdout.take() else {
            let mut current = state.write().await;
            current.active = false;
            current.error = Some("tcpdump не открыл поток данных".into());
            drop(current);
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        };
        state.write().await.active = true;
        let mut lines = BufReader::new(stdout).lines();
        loop {
            if PACKET_CAPTURE_CLIENTS.load(Ordering::Relaxed) == 0 {
                let _ = child.kill().await;
                break;
            }
            let line = tokio::select! {
                line = lines.next_line() => line,
                () = tokio::time::sleep(Duration::from_millis(500)) => continue,
            };
            match line {
                Ok(Some(line)) => {
                    let Some((id, observation)) = parse_capture_line(&line) else {
                        continue;
                    };
                    let mut current = state.write().await;
                    let duplicate = current
                        .observations
                        .get(&id)
                        .is_some_and(|previous| observation.last_seen.saturating_sub(previous.last_seen) < 50);
                    if !duplicate {
                        current.packets_seen = current.packets_seen.saturating_add(1);
                    }
                    current.last_packet_at = observation.last_seen;
                    current.observations.insert(id, observation);
                    let cutoff = current.last_packet_at.saturating_sub(300_000);
                    current.observations.retain(|_, item| item.last_seen >= cutoff);
                    if current.observations.len() > PACKET_OBSERVATIONS_MAX {
                        let mut oldest: Vec<_> = current
                            .observations
                            .iter()
                            .map(|(id, item)| (id.clone(), item.last_seen))
                            .collect();
                        oldest.sort_unstable_by_key(|(_, last_seen)| *last_seen);
                        let remove_count = current.observations.len().saturating_sub(PACKET_OBSERVATIONS_TRIM_TO);
                        for (id, _) in oldest.into_iter().take(remove_count) {
                            current.observations.remove(&id);
                        }
                    }
                }
                Ok(None) | Err(_) => break,
            }
        }
        let status = child.wait().await.ok();
        let mut current = state.write().await;
        current.active = false;
        current.error = if PACKET_CAPTURE_CLIENTS.load(Ordering::Relaxed) == 0 {
            None
        } else {
            Some(format!(
                "tcpdump остановлен: {}",
                status.map_or_else(|| "ошибка".into(), |value| value.to_string())
            ))
        };
        drop(current);
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

struct PacketCaptureClient;

impl PacketCaptureClient {
    fn attach() -> Self {
        PACKET_CAPTURE_CLIENTS.fetch_add(1, Ordering::Relaxed);
        let _ = ensure_packet_capture();
        Self
    }
}

impl Drop for PacketCaptureClient {
    fn drop(&mut self) {
        PACKET_CAPTURE_CLIENTS.fetch_sub(1, Ordering::Relaxed);
    }
}

fn ensure_packet_capture() -> Arc<RwLock<PacketCaptureState>> {
    let state = PACKET_CAPTURE
        .get_or_init(|| Arc::new(RwLock::new(PacketCaptureState::default())))
        .clone();
    PACKET_CAPTURE_STARTED.get_or_init(|| {
        tokio::spawn(run_packet_capture(state.clone()));
    });
    state
}

async fn apply_packet_capture(connections: &mut [TrafficConnection]) -> PacketCaptureInfo {
    let state = ensure_packet_capture();
    let current = state.read().await;
    for connection in connections {
        let reverse = flow_id(
            &connection.protocol,
            &connection.destination_ip,
            connection.destination_port,
            &connection.source_ip,
            connection.source_port,
        );
        if let Some(observation) = current
            .observations
            .get(&connection.id)
            .or_else(|| current.observations.get(&reverse))
        {
            connection.capture_observed = true;
            connection.last_packet_at = observation.last_seen;
            connection.protocol_source = "tcpdump".into();
            if observation.application_protocol != "Другое" {
                connection.application = observation.application_protocol.clone();
                connection.application_protocol = observation.application_protocol.clone();
                connection.protocol_category = observation.protocol_category.clone();
            }
        }
    }
    PacketCaptureInfo {
        available: current.available,
        active: current.active,
        source: if current.active {
            "tcpdump".into()
        } else {
            "conntrack".into()
        },
        packets_seen: current.packets_seen,
        flows_observed: current.observations.len(),
        last_packet_at: current.last_packet_at,
        filter: PACKET_CAPTURE_FILTER.into(),
        error: current.error.clone(),
    }
}

fn enrich_route_and_service(connections: &mut [TrafficConnection], evidence: &[AccessEvidence]) {
    for connection in connections {
        let matched = evidence.iter().find(|item| {
            item.source_ip == connection.source_ip
                && (item.source_port.is_none() || item.source_port == connection.source_port)
        });
        if let Some(item) = matched {
            if item.target_host.parse::<IpAddr>().is_err() {
                connection.destination_name = Some(item.target_host.clone());
            }
            if connection.destination_port.is_none() {
                connection.destination_port = item.target_port;
            }
            connection.outbound_tag = (!item.outbound.is_empty()).then(|| item.outbound.clone());
            let outbound = item.outbound.to_ascii_lowercase();
            if !item.accepted || outbound.contains("block") {
                connection.vpn_status = "blocked".into();
                connection.vpn_reason = "Xray отклонил или заблокировал запрос".into();
            } else if outbound.contains("direct") || outbound.contains("freedom") || outbound.contains("bypass") {
                connection.vpn_status = "direct".into();
                connection.vpn_reason = "Xray подтвердил прямой маршрут".into();
            } else {
                connection.vpn_status = "vpn".into();
                connection.vpn_reason = "Запрос найден в журнале Xray и направлен через VPN".into();
            }
            connection.vpn_confidence = "confirmed".into();
        } else {
            let (remote_ip, _, _) = remote_endpoint(connection);
            if !is_public_ip(remote_ip) {
                connection.vpn_status = "bypass".into();
                connection.vpn_confidence = "confirmed".into();
                connection.vpn_reason = "Локальный или служебный адрес не требует VPN".into();
            } else if connection.connmark == 0x0fff_faaa {
                connection.vpn_status = "vpn_policy".into();
                connection.vpn_confidence = "policy".into();
                connection.vpn_reason =
                    "Устройство выбрано политикой XKeen; подтверждение Xray появится в access.log".into();
            } else if connection.device.is_some() && connection.connmark == 0 {
                connection.vpn_status = "direct".into();
                connection.vpn_confidence = "observed".into();
                connection.vpn_reason = "У соединения нет метки политики XKeen".into();
            }
        }
        let (remote_ip, remote_port, remote_name) = remote_endpoint(connection);
        let host = remote_name.unwrap_or(remote_ip);
        let (application, category, service, service_url) = classify_service(host, remote_port, &connection.protocol);
        connection.application = application.clone();
        connection.application_protocol = application;
        connection.protocol_category = category;
        connection.protocol_source = if connection.application_protocol == "Другое" {
            "conntrack".into()
        } else {
            "port".into()
        };
        connection.service = service;
        connection.service_url = service_url;
    }
}

async fn update_history(connections: &mut [TrafficConnection], timestamp: i64) -> Vec<TrafficHistoryPoint> {
    let history = HISTORY.get_or_init(|| tokio::sync::Mutex::new(ConnectionHistory::default()));
    let mut history = history.lock().await;
    if !history.loaded {
        history.loaded = true;
        if let Ok(content) = tokio::fs::read_to_string(TRAFFIC_HISTORY_PATH).await
            && let Ok(mut points) = serde_json::from_str::<VecDeque<TrafficHistoryPoint>>(&content)
        {
            let cutoff = timestamp.saturating_sub(TRAFFIC_HISTORY_RETENTION_MS);
            points.retain(|point| point.timestamp >= cutoff && point.timestamp <= timestamp);
            while points.len() > TRAFFIC_HISTORY_MAX_POINTS {
                points.pop_front();
            }
            history.last_point_at = points.back().map(|point| point.timestamp);
            history.points = points;
        }
    }
    let elapsed = history.previous_at.map(|at| (timestamp - at).max(1) as f64 / 1000.0);
    if elapsed.is_some_and(|seconds| seconds < 0.5) {
        for connection in connections {
            let (request_rate, response_rate) = history.rates.get(&connection.id).copied().unwrap_or_default();
            let (request_delta, response_delta) = history.deltas.get(&connection.id).copied().unwrap_or_default();
            connection.request_rate = request_rate;
            connection.response_rate = response_rate;
            connection.request_delta = request_delta;
            connection.response_delta = response_delta;
            connection.first_seen = *history.first_seen.get(&connection.id).unwrap_or(&timestamp);
            connection.last_activity = *history.last_activity.get(&connection.id).unwrap_or(&timestamp);
            connection.last_request_at = *history.last_request.get(&connection.id).unwrap_or(&0);
            connection.last_response_at = *history.last_response.get(&connection.id).unwrap_or(&0);
            connection.activity_kind = match (
                connection.last_request_at == connection.last_activity && connection.last_request_at > 0,
                connection.last_response_at == connection.last_activity && connection.last_response_at > 0,
            ) {
                (true, true) => "request_response",
                (true, false) => "request",
                (false, true) => "response",
                _ if connection.first_seen == connection.last_activity => "created",
                _ => "idle",
            }
            .into();
            connection.is_new = timestamp.saturating_sub(connection.first_seen) <= 3_000;
        }
        return history.points.iter().cloned().collect();
    }
    let mut next = HashMap::new();
    let mut bytes_up = 0_u64;
    let mut bytes_down = 0_u64;
    let mut rates = HashMap::new();
    for connection in connections.iter_mut() {
        let first_seen = *history.first_seen.entry(connection.id.clone()).or_insert(timestamp);
        let mut request_rate = 0.0;
        let mut response_rate = 0.0;
        if let Some((old_up, old_down)) = history.previous.get(&connection.id) {
            let request_delta = connection.bytes_up.saturating_sub(*old_up);
            let response_delta = connection.bytes_down.saturating_sub(*old_down);
            bytes_up = bytes_up.saturating_add(request_delta);
            bytes_down = bytes_down.saturating_add(response_delta);
            let seconds = elapsed.unwrap_or(1.0);
            request_rate = request_delta as f64 / seconds;
            response_rate = response_delta as f64 / seconds;
            if request_delta > 0 || response_delta > 0 {
                history.last_activity.insert(connection.id.clone(), timestamp);
            }
            if request_delta > 0 {
                history.last_request.insert(connection.id.clone(), timestamp);
            }
            if response_delta > 0 {
                history.last_response.insert(connection.id.clone(), timestamp);
            }
            if request_delta > 0 || response_delta > 0 {
                history
                    .deltas
                    .insert(connection.id.clone(), (request_delta, response_delta));
            }
        }
        let last_activity = *history.last_activity.entry(connection.id.clone()).or_insert(timestamp);
        let (last_request_delta, last_response_delta) = history.deltas.get(&connection.id).copied().unwrap_or_default();
        connection.request_rate = request_rate;
        connection.response_rate = response_rate;
        connection.request_delta = last_request_delta;
        connection.response_delta = last_response_delta;
        connection.first_seen = first_seen;
        connection.last_activity = last_activity;
        connection.last_request_at = *history.last_request.get(&connection.id).unwrap_or(&0);
        connection.last_response_at = *history.last_response.get(&connection.id).unwrap_or(&0);
        connection.activity_kind = match (
            connection.last_request_at == last_activity && connection.last_request_at > 0,
            connection.last_response_at == last_activity && connection.last_response_at > 0,
        ) {
            (true, true) => "request_response",
            (true, false) => "request",
            (false, true) => "response",
            _ if first_seen == last_activity => "created",
            _ => "idle",
        }
        .into();
        connection.is_new = timestamp.saturating_sub(first_seen) <= 3_000;
        rates.insert(connection.id.clone(), (request_rate, response_rate));
        next.insert(connection.id.clone(), (connection.bytes_up, connection.bytes_down));
    }
    let seconds = elapsed.unwrap_or(1.0);
    let mut device_rates: HashMap<String, DeviceTrafficHistory> = HashMap::new();
    for connection in connections.iter() {
        let Some(device) = &connection.device else { continue };
        let entry = device_rates
            .entry(device.ip.clone())
            .or_insert_with(|| DeviceTrafficHistory {
                ip: device.ip.clone(),
                name: device.name.clone(),
                rate_up: 0.0,
                rate_down: 0.0,
            });
        entry.rate_up += connection.request_rate;
        entry.rate_down += connection.response_rate;
    }
    let mut devices: Vec<_> = device_rates.into_values().collect();
    devices.sort_by(|left, right| {
        (right.rate_up + right.rate_down)
            .partial_cmp(&(left.rate_up + left.rate_down))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    devices.truncate(16);
    let should_append = history
        .last_point_at
        .is_none_or(|last| timestamp.saturating_sub(last) >= TRAFFIC_HISTORY_POINT_INTERVAL_MS);
    if should_append {
        history.points.push_back(TrafficHistoryPoint {
            timestamp,
            rate_up: bytes_up as f64 / seconds,
            rate_down: bytes_down as f64 / seconds,
            connections: connections.len(),
            devices,
        });
        history.last_point_at = Some(timestamp);
        while history.points.len() > TRAFFIC_HISTORY_MAX_POINTS {
            history.points.pop_front();
        }
        let should_persist = history
            .last_persisted_at
            .is_none_or(|last| timestamp.saturating_sub(last) >= TRAFFIC_HISTORY_PERSIST_INTERVAL_MS);
        if should_persist {
            let serialized = serde_json::to_vec(&history.points).ok();
            if let Some(serialized) = serialized {
                if let Some(parent) = std::path::Path::new(TRAFFIC_HISTORY_PATH).parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                let temporary = format!("{TRAFFIC_HISTORY_PATH}.tmp");
                if tokio::fs::write(&temporary, serialized).await.is_ok()
                    && tokio::fs::rename(&temporary, TRAFFIC_HISTORY_PATH).await.is_ok()
                {
                    history.last_persisted_at = Some(timestamp);
                }
            }
        }
    }
    history.previous = next;
    history.rates = rates;
    let active_ids: HashSet<_> = history.previous.keys().cloned().collect();
    history.first_seen.retain(|id, _| active_ids.contains(id));
    history.last_activity.retain(|id, _| active_ids.contains(id));
    history.last_request.retain(|id, _| active_ids.contains(id));
    history.last_response.retain(|id, _| active_ids.contains(id));
    history.deltas.retain(|id, _| active_ids.contains(id));
    history.previous_at = Some(timestamp);
    history.points.iter().cloned().collect()
}

fn clean_ip(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(|value| value.split('%').next().unwrap_or(value).to_string())
}

fn parse_devices(value: &Value) -> HashMap<String, DeviceIdentity> {
    let mut devices = HashMap::new();
    for host in value.get("host").and_then(Value::as_array).into_iter().flatten() {
        let name = host
            .get("name")
            .or_else(|| host.get("hostname"))
            .and_then(Value::as_str)
            .unwrap_or("Неизвестное устройство")
            .to_string();
        let mac = host.get("mac").and_then(Value::as_str).unwrap_or("").to_string();
        let interface = host
            .get("interface")
            .and_then(|value| value.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let ssid = host.get("ssid").and_then(Value::as_str).unwrap_or("").to_string();
        let mut ips = Vec::new();
        if let Some(ip) = host.get("ip").and_then(clean_ip) {
            ips.push(ip);
        }
        if let Some(ip6) = host.get("ip6").and_then(Value::as_array) {
            ips.extend(ip6.iter().filter_map(clean_ip));
        }
        for ip in ips {
            devices.insert(
                ip.clone(),
                DeviceIdentity {
                    ip,
                    name: name.clone(),
                    mac: mac.clone(),
                    interface: interface.clone(),
                    ssid: ssid.clone(),
                },
            );
        }
    }
    devices
}

async fn load_devices(state: &AppState) -> HashMap<String, DeviceIdentity> {
    let cache = DEVICE_CACHE.get_or_init(|| tokio::sync::Mutex::new(DeviceCache::default()));
    let stale_devices = {
        let current = cache.lock().await;
        if current
            .updated_at
            .is_some_and(|updated_at| updated_at.elapsed() < DEVICE_CACHE_TTL)
        {
            return current.devices.clone();
        }
        current.devices.clone()
    };
    let mut request = state
        .http_client
        .get("http://127.0.0.1:79/rci/show/device-list")
        .timeout(Duration::from_secs(5));
    if let Some(token) = &state.rci_token {
        request = request.header("X-Ndma-Tkn", token);
    }
    let devices = match request.send().await {
        Ok(response) => response
            .json::<Value>()
            .await
            .map(|value| parse_devices(&value))
            .unwrap_or(stale_devices),
        Err(_) => stale_devices,
    };
    let mut current = cache.lock().await;
    current.updated_at = Some(Instant::now());
    current.devices = devices.clone();
    devices
}

async fn conntrack_output() -> Result<(String, String), String> {
    if let Ok(output) = Command::new("conntrack").args(["-L", "-o", "extended"]).output().await
        && output.status.success()
    {
        return Ok((String::from_utf8_lossy(&output.stdout).into_owned(), "conntrack".into()));
    }
    for path in ["/proc/net/nf_conntrack", "/proc/net/ip_conntrack"] {
        if let Ok(content) = tokio::fs::read_to_string(path).await {
            return Ok((content, path.into()));
        }
    }
    Err("Таблица активных соединений недоступна".into())
}

async fn collect_connections_data(state: &AppState) -> ConnectionsResponse {
    let devices = load_devices(state).await;
    let mut device_list: Vec<_> = devices.values().cloned().collect();
    device_list.sort_by(|left, right| left.name.cmp(&right.name).then(left.ip.cmp(&right.ip)));
    device_list.dedup_by(|left, right| left.ip == right.ip);
    match conntrack_output().await {
        Ok((output, source)) => {
            let mut connections: Vec<_> = output
                .lines()
                .filter_map(|line| parse_conntrack_line(line, &devices))
                .collect();
            connections.sort_by_key(|connection| std::cmp::Reverse(connection.bytes_up));
            resolve_remote_names(&mut connections).await;
            let access_evidence = load_access_evidence().await;
            enrich_route_and_service(&mut connections, &access_evidence);
            let capture = apply_packet_capture(&mut connections).await;
            let updated_at = chrono::Utc::now().timestamp_millis();
            let history = update_history(&mut connections, updated_at).await;
            connections.sort_by(|left, right| {
                right
                    .last_activity
                    .cmp(&left.last_activity)
                    .then_with(|| {
                        (right.request_delta + right.response_delta).cmp(&(left.request_delta + left.response_delta))
                    })
                    .then_with(|| right.first_seen.cmp(&left.first_seen))
                    .then_with(|| right.bytes_up.cmp(&left.bytes_up))
            });
            ConnectionsResponse {
                success: true,
                source,
                updated_at,
                connections,
                devices: devices.len(),
                device_list,
                history,
                capture,
                error: None,
            }
        }
        Err(message) => {
            let mut empty = Vec::new();
            let capture = apply_packet_capture(&mut empty).await;
            ConnectionsResponse {
                success: false,
                source: "none".into(),
                updated_at: chrono::Utc::now().timestamp_millis(),
                connections: Vec::new(),
                devices: devices.len(),
                device_list,
                history: HISTORY
                    .get()
                    .and_then(|history| {
                        history
                            .try_lock()
                            .ok()
                            .map(|value| value.points.iter().cloned().collect())
                    })
                    .unwrap_or_default(),
                capture,
                error: Some(message),
            }
        }
    }
}

async fn connections_data(state: &AppState) -> ConnectionsResponse {
    let cache = CONNECTIONS_SNAPSHOT.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut current = cache.lock().await;
    if let Some(snapshot) = current.as_ref()
        && snapshot.sampled_at.elapsed() < CONNECTIONS_SNAPSHOT_TTL
    {
        return snapshot.response.clone();
    }
    let sampled_at = Instant::now();
    let response = collect_connections_data(state).await;
    *current = Some(ConnectionsSnapshot {
        sampled_at,
        response: response.clone(),
    });
    response
}

pub async fn get_connections(State(state): State<AppState>) -> Json<ConnectionsResponse> {
    Json(connections_data(&state).await)
}

pub async fn get_devices(State(state): State<AppState>) -> Json<Value> {
    let devices = load_devices(&state).await;
    let mut device_list: Vec<_> = devices.values().cloned().collect();
    device_list.sort_by(|left, right| left.name.cmp(&right.name).then(left.ip.cmp(&right.ip)));
    device_list.dedup_by(|left, right| left.ip == right.ip);
    Json(serde_json::json!({ "success": true, "devices": device_list }))
}

pub async fn get_connections_overview(State(state): State<AppState>) -> Json<ConnectionsOverview> {
    if let Some(snapshot) = CONNECTIONS_SNAPSHOT
        .get()
        .and_then(|cache| cache.try_lock().ok())
        .and_then(|current| {
            current
                .as_ref()
                .filter(|snapshot| snapshot.sampled_at.elapsed() < Duration::from_secs(10))
                .map(|snapshot| snapshot.response.clone())
        })
    {
        let upload = snapshot.connections.iter().map(|item| item.request_rate).sum();
        let download = snapshot.connections.iter().map(|item| item.response_rate).sum();
        return Json(ConnectionsOverview {
            success: snapshot.success,
            connections: snapshot.connections.len(),
            devices: snapshot.devices,
            upload,
            download,
            protected_connections: snapshot
                .connections
                .iter()
                .filter(|item| matches!(item.vpn_status.as_str(), "vpn" | "vpn_policy"))
                .count(),
            direct_connections: snapshot
                .connections
                .iter()
                .filter(|item| item.vpn_status == "direct")
                .count(),
            unknown_connections: snapshot
                .connections
                .iter()
                .filter(|item| item.vpn_status == "unknown")
                .count(),
            error: snapshot.error,
        });
    }

    let devices = load_devices(&state).await;
    match conntrack_output().await {
        Ok((output, _)) => {
            let mut connections: Vec<_> = output
                .lines()
                .filter_map(|line| parse_conntrack_line(line, &devices))
                .collect();
            let evidence = load_access_evidence().await;
            enrich_route_and_service(&mut connections, &evidence);
            let (upload, download) = HISTORY
                .get()
                .and_then(|history| history.try_lock().ok())
                .map(|history| {
                    history
                        .rates
                        .values()
                        .fold((0.0, 0.0), |sum, rate| (sum.0 + rate.0, sum.1 + rate.1))
                })
                .unwrap_or_default();
            Json(ConnectionsOverview {
                success: true,
                connections: connections.len(),
                devices: devices.len(),
                upload,
                download,
                protected_connections: connections
                    .iter()
                    .filter(|item| matches!(item.vpn_status.as_str(), "vpn" | "vpn_policy"))
                    .count(),
                direct_connections: connections.iter().filter(|item| item.vpn_status == "direct").count(),
                unknown_connections: connections.iter().filter(|item| item.vpn_status == "unknown").count(),
                error: None,
            })
        }
        Err(error) => Json(ConnectionsOverview {
            success: false,
            connections: 0,
            devices: devices.len(),
            upload: 0.0,
            download: 0.0,
            protected_connections: 0,
            direct_connections: 0,
            unknown_connections: 0,
            error: Some(error),
        }),
    }
}

pub async fn stream_connections(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    ws.on_upgrade(move |socket| connections_socket(socket, state))
}

async fn connections_socket(mut socket: WebSocket, state: AppState) {
    let _capture_client = PacketCaptureClient::attach();
    let mut timer = tokio::time::interval(Duration::from_secs(1));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut tick = 0_u64;
    loop {
        timer.tick().await;
        let mut payload = connections_data(&state).await;
        if !tick.is_multiple_of(CONNECTIONS_HISTORY_STREAM_INTERVAL) {
            payload.history.clear();
        }
        tick = tick.wrapping_add(1);
        let Ok(text) = serde_json::to_string(&payload) else {
            continue;
        };
        if socket.send(Message::Text(text.into())).await.is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_conntrack_and_resolves_device() {
        let mut devices = HashMap::new();
        devices.insert(
            "192.168.1.85".into(),
            DeviceIdentity {
                ip: "192.168.1.85".into(),
                name: "Телефон".into(),
                mac: "aa:bb:cc:dd:ee:ff".into(),
                interface: "Home".into(),
                ssid: "Keenetic-5G".into(),
            },
        );
        let line = "ipv4 2 tcp 6 1172 ESTABLISHED src=192.168.1.85 dst=172.217.112.4 sport=43194 dport=443 packets=10 bytes=8222 src=172.217.112.4 dst=100.64.0.1 sport=443 dport=43194 packets=1 bytes=60 [ASSURED] mark=0 use=1";
        let parsed = parse_conntrack_line(line, &devices).unwrap();
        assert_eq!(parsed.device.as_ref().unwrap().name, "Телефон");
        assert_eq!(parsed.source_name.as_deref(), Some("Телефон"));
        assert_eq!(parsed.direction, "outbound");
        assert_eq!(parsed.destination_port, Some(443));
        assert_eq!(parsed.bytes_up, 8222);
        assert_eq!(parsed.bytes_down, 60);
        assert_eq!(parsed.connmark, 0);
    }

    #[test]
    fn parses_device_list_fields() {
        let data = serde_json::json!({"host":[{"ip":"192.168.1.2","name":"Xbox","mac":"00:11","ssid":"Keenetic","interface":{"name":"Home"}}]});
        let devices = parse_devices(&data);
        let device = devices.get("192.168.1.2").unwrap();
        assert_eq!(device.name, "Xbox");
        assert_eq!(device.ssid, "Keenetic");
    }

    #[test]
    fn parses_xray_access_route_and_domain() {
        let parsed = parse_access_line(
            "2026/11/14 18:30:00 from tcp:192.168.1.113:43194 accepted tcp:www.youtube.com:443 [tproxy -> vless-reality] email: user",
        )
        .unwrap();
        assert_eq!(parsed.source_ip, "192.168.1.113");
        assert_eq!(parsed.source_port, Some(43194));
        assert_eq!(parsed.target_host, "www.youtube.com");
        assert_eq!(parsed.target_port, Some(443));
        assert_eq!(parsed.outbound, "vless-reality");
        assert!(parsed.accepted);
    }

    #[test]
    fn classifies_service_and_safe_link() {
        let (application, category, service, url) = classify_service("www.youtube.com", Some(443), "tcp");
        assert_eq!(application, "HTTPS / TLS");
        assert_eq!(category, "Веб");
        assert_eq!(service, "YouTube");
        assert_eq!(url.as_deref(), Some("https://www.youtube.com"));
        assert_eq!(classify_service("8.8.8.8", Some(53), "udp").3, None);
    }

    #[test]
    fn classifies_common_protocol_categories() {
        assert_eq!(
            classify_protocol(Some(443), "udp"),
            ("QUIC / HTTP/3".into(), "Веб".into())
        );
        assert_eq!(classify_protocol(Some(445), "tcp"), ("SMB".into(), "Файлы".into()));
        assert_eq!(
            classify_protocol(Some(51820), "udp"),
            ("WireGuard".into(), "VPN и туннели".into())
        );
        assert_eq!(
            classify_protocol(Some(5432), "tcp"),
            ("PostgreSQL".into(), "Базы данных".into())
        );
        assert_eq!(
            classify_protocol(Some(5355), "udp"),
            ("LLMNR".into(), "Имена и обнаружение".into())
        );
    }

    #[test]
    fn parses_tcpdump_flow_and_protocol() {
        let (id, observation) =
            parse_capture_line("1794659000.120000 eth2 In IP 192.168.1.113.43194 > 1.1.1.1.443: tcp 0").unwrap();
        assert_eq!(id, "tcp:192.168.1.113:43194>1.1.1.1:443");
        assert_eq!(observation.application_protocol, "HTTPS / TLS");
        assert_eq!(observation.protocol_category, "Веб");
    }

    #[test]
    fn parses_decimal_and_hex_marks() {
        assert_eq!(parse_u64(Some("268434090")), 0x0fff_faaa);
        assert_eq!(parse_u64(Some("0xffffaaa")), 0x0fff_faaa);
    }

    #[test]
    fn multicast_is_local_service_traffic() {
        assert!(!is_public_ip("224.0.0.251"));
        assert!(!is_public_ip("ff02::fb"));
    }

    #[test]
    fn traffic_history_survives_json_round_trip() {
        let original = TrafficHistoryPoint {
            timestamp: 1_795_212_686_000,
            rate_up: 12_345.0,
            rate_down: 67_890.0,
            connections: 7,
            devices: vec![DeviceTrafficHistory {
                ip: "192.168.1.113".into(),
                name: "Рабочий компьютер".into(),
                rate_up: 1_234.0,
                rate_down: 5_678.0,
            }],
        };
        let json = serde_json::to_string(&vec![original.clone()]).unwrap();
        let restored: Vec<TrafficHistoryPoint> = serde_json::from_str(&json).unwrap();

        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].timestamp, original.timestamp);
        assert_eq!(restored[0].rate_up, original.rate_up);
        assert_eq!(restored[0].rate_down, original.rate_down);
        assert_eq!(restored[0].connections, original.connections);
        assert_eq!(restored[0].devices[0].ip, original.devices[0].ip);
        assert_eq!(restored[0].devices[0].name, original.devices[0].name);
    }
}
