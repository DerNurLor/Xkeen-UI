use axum::response::Json;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, Default)]
struct PreviousSample {
    captured_at: Option<Instant>,
    cpu_total: u64,
    cpu_idle: u64,
    network: HashMap<String, (u64, u64)>,
    process_ticks: HashMap<u32, u64>,
}

static PREVIOUS: OnceLock<Mutex<PreviousSample>> = OnceLock::new();
static MONITOR_CACHE: OnceLock<tokio::sync::Mutex<Option<(Instant, serde_json::Value)>>> = OnceLock::new();

const MONITOR_CACHE_TTL: Duration = Duration::from_millis(2_000);
const PROCESS_DETAILS_LIMIT: usize = 64;
const PROCESS_FD_SCAN_LIMIT: usize = 256;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MemoryStats {
    total: u64,
    used: u64,
    available: u64,
    cached: u64,
    swap_total: u64,
    swap_used: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageStats {
    total: u64,
    used: u64,
    available: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NetworkInterface {
    name: String,
    received: u64,
    sent: u64,
    receive_rate: f64,
    send_rate: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessStats {
    pid: u32,
    name: String,
    command: String,
    user: String,
    state: String,
    cpu_percent: f64,
    memory: u64,
    memory_percent: f64,
    read_bytes: u64,
    write_bytes: u64,
    sockets: usize,
    threads: u32,
    uptime: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MonitorResponse {
    success: bool,
    sampled: bool,
    cpu_percent: f64,
    cpu_cores: usize,
    load: [f64; 3],
    uptime: u64,
    memory: MemoryStats,
    storage: StorageStats,
    network_receive_rate: f64,
    network_send_rate: f64,
    interfaces: Vec<NetworkInterface>,
    processes: Vec<ProcessStats>,
}

#[derive(Clone)]
struct RawProcess {
    pid: u32,
    name: String,
    command: String,
    user: String,
    state: String,
    ticks: u64,
    memory: u64,
    read_bytes: u64,
    write_bytes: u64,
    sockets: usize,
    threads: u32,
    uptime: u64,
}

fn parse_kib_fields(contents: &str) -> HashMap<&str, u64> {
    contents
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(':')?;
            let number = value.split_whitespace().next()?.parse::<u64>().ok()?;
            Some((key, number * 1024))
        })
        .collect()
}

fn memory_stats(contents: &str) -> MemoryStats {
    let values = parse_kib_fields(contents);
    let total = values.get("MemTotal").copied().unwrap_or(0);
    let available = values
        .get("MemAvailable")
        .copied()
        .unwrap_or_else(|| values.get("MemFree").copied().unwrap_or(0));
    let cached = values.get("Cached").copied().unwrap_or(0) + values.get("SReclaimable").copied().unwrap_or(0);
    let swap_total = values.get("SwapTotal").copied().unwrap_or(0);
    let swap_free = values.get("SwapFree").copied().unwrap_or(0);
    MemoryStats {
        total,
        used: total.saturating_sub(available),
        available,
        cached,
        swap_total,
        swap_used: swap_total.saturating_sub(swap_free),
    }
}

fn parse_cpu(contents: &str) -> (u64, u64, usize) {
    let mut total = 0;
    let mut idle = 0;
    let mut cores = 0;
    for line in contents.lines() {
        if let Some(rest) = line.strip_prefix("cpu ") {
            let values: Vec<u64> = rest.split_whitespace().filter_map(|value| value.parse().ok()).collect();
            total = values.iter().sum();
            idle = values.get(3).copied().unwrap_or(0) + values.get(4).copied().unwrap_or(0);
        } else if line.as_bytes().get(0..3) == Some(b"cpu") && line.as_bytes().get(3).is_some_and(u8::is_ascii_digit) {
            cores += 1;
        }
    }
    (total, idle, cores.max(1))
}

fn parse_network(contents: &str) -> HashMap<String, (u64, u64)> {
    contents
        .lines()
        .skip(2)
        .filter_map(|line| {
            let (name, values) = line.split_once(':')?;
            let columns: Vec<&str> = values.split_whitespace().collect();
            Some((
                name.trim().to_string(),
                (columns.first()?.parse().ok()?, columns.get(8)?.parse().ok()?),
            ))
        })
        .collect()
}

fn read_passwd() -> HashMap<u32, String> {
    fs::read_to_string("/etc/passwd")
        .unwrap_or_default()
        .lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split(':').collect();
            Some((fields.get(2)?.parse().ok()?, fields.first()?.to_string()))
        })
        .collect()
}

fn read_status(pid: u32) -> (u32, u32) {
    let text = fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
    let mut uid = 0;
    let mut threads = 1;
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("Uid:") {
            uid = value
                .split_whitespace()
                .next()
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
        } else if let Some(value) = line.strip_prefix("Threads:") {
            threads = value.trim().parse().unwrap_or(1);
        }
    }
    (uid, threads)
}

fn read_process_io(pid: u32) -> (u64, u64) {
    let text = fs::read_to_string(format!("/proc/{pid}/io")).unwrap_or_default();
    let mut read_bytes = 0;
    let mut write_bytes = 0;
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("read_bytes:") {
            read_bytes = value.trim().parse().unwrap_or(0);
        } else if let Some(value) = line.strip_prefix("write_bytes:") {
            write_bytes = value.trim().parse().unwrap_or(0);
        }
    }
    (read_bytes, write_bytes)
}

fn count_sockets(pid: u32) -> usize {
    fs::read_dir(format!("/proc/{pid}/fd"))
        .into_iter()
        .flatten()
        .flatten()
        .take(PROCESS_FD_SCAN_LIMIT)
        .filter(|entry| {
            fs::read_link(entry.path())
                .ok()
                .is_some_and(|target| target.to_string_lossy().starts_with("socket:["))
        })
        .count()
}

fn parse_process_stat(stat: &str) -> Option<(&str, &str, Vec<&str>)> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    let pid = stat[..open].trim();
    let name = &stat[open + 1..close];
    let rest = stat[close + 1..].split_whitespace().collect::<Vec<_>>();
    Some((pid, name, rest))
}

fn read_processes(uptime: f64, total_memory: u64) -> (Vec<RawProcess>, HashMap<u32, u64>) {
    let users = read_passwd();
    let clock_ticks = 100_f64;
    let page_size = 4096_u64;
    let mut processes = Vec::new();
    let mut ticks_by_pid = HashMap::new();
    let entries = match fs::read_dir("/proc") {
        Ok(entries) => entries,
        Err(_) => return (processes, ticks_by_pid),
    };

    for entry in entries.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<u32>().ok()) else {
            continue;
        };
        let Ok(stat) = fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        let Some((_, name, fields)) = parse_process_stat(&stat) else {
            continue;
        };
        if fields.len() < 22 {
            continue;
        }
        let user_ticks = fields.get(11).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        let system_ticks = fields.get(12).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        let ticks = user_ticks + system_ticks;
        let started = fields.get(19).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) as f64 / clock_ticks;
        let rss_pages = fields.get(21).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        let command = fs::read(entry.path().join("cmdline"))
            .ok()
            .map(|value| {
                String::from_utf8_lossy(&value)
                    .split('\0')
                    .filter(|item| !item.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| name.to_string());
        let (uid, threads) = read_status(pid);
        let memory = rss_pages.saturating_mul(page_size).min(total_memory);
        ticks_by_pid.insert(pid, ticks);
        processes.push(RawProcess {
            pid,
            name: name.to_string(),
            command,
            user: users.get(&uid).cloned().unwrap_or_else(|| uid.to_string()),
            state: fields.first().copied().unwrap_or("?").to_string(),
            ticks,
            memory,
            read_bytes: 0,
            write_bytes: 0,
            sockets: 0,
            threads,
            uptime: (uptime - started).max(0.0) as u64,
        });
    }

    // Reading every /proc/<pid>/fd symlink is the dominant cost on routers.
    // Keep the complete searchable process list, but enrich only the most
    // relevant rows; the UI already sorts these to the top.
    let mut detail_indices = (0..processes.len()).collect::<Vec<_>>();
    detail_indices.sort_unstable_by_key(|index| std::cmp::Reverse(processes[*index].memory));
    for index in detail_indices.into_iter().take(PROCESS_DETAILS_LIMIT) {
        let process = &mut processes[index];
        (process.read_bytes, process.write_bytes) = read_process_io(process.pid);
        process.sockets = count_sockets(process.pid);
    }
    (processes, ticks_by_pid)
}

fn storage_stats() -> StorageStats {
    let path = if Path::new("/opt").exists() { "/opt" } else { "/" };
    let Ok(stats) = nix::sys::statvfs::statvfs(Path::new(path)) else {
        return StorageStats {
            total: 0,
            used: 0,
            available: 0,
        };
    };
    let block = stats.fragment_size() as u128;
    let total = ((stats.blocks() as u128).saturating_mul(block)).min(u64::MAX as u128) as u64;
    let available = ((stats.blocks_available() as u128).saturating_mul(block)).min(u64::MAX as u128) as u64;
    StorageStats {
        total,
        used: total.saturating_sub(available),
        available,
    }
}

fn collect_monitor() -> Result<MonitorResponse, String> {
    let stat = fs::read_to_string("/proc/stat").map_err(|error| error.to_string())?;
    let memory = memory_stats(&fs::read_to_string("/proc/meminfo").map_err(|error| error.to_string())?);
    let network = parse_network(&fs::read_to_string("/proc/net/dev").map_err(|error| error.to_string())?);
    let uptime_value = fs::read_to_string("/proc/uptime").map_err(|error| error.to_string())?;
    let uptime = uptime_value
        .split_whitespace()
        .next()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.0);
    let load_value = fs::read_to_string("/proc/loadavg").unwrap_or_default();
    let loads: Vec<f64> = load_value
        .split_whitespace()
        .take(3)
        .filter_map(|v| v.parse().ok())
        .collect();
    let (cpu_total, cpu_idle, cpu_cores) = parse_cpu(&stat);
    let (raw_processes, process_ticks) = read_processes(uptime, memory.total);
    let now = Instant::now();
    let mut previous = PREVIOUS
        .get_or_init(|| Mutex::new(PreviousSample::default()))
        .lock()
        .map_err(|_| "monitor lock poisoned")?;
    let elapsed = previous
        .captured_at
        .map(|value| now.duration_since(value))
        .unwrap_or(Duration::ZERO)
        .as_secs_f64();
    let total_delta = cpu_total.saturating_sub(previous.cpu_total);
    let idle_delta = cpu_idle.saturating_sub(previous.cpu_idle);
    let sampled = elapsed > 0.0 && total_delta > 0;
    let cpu_percent = if sampled {
        (1.0 - idle_delta as f64 / total_delta as f64) * 100.0
    } else {
        0.0
    };

    let mut interfaces = network
        .iter()
        .filter(|(name, (received, sent))| name.as_str() != "lo" && (*received > 0 || *sent > 0))
        .map(|(name, (received, sent))| {
            let old = previous.network.get(name).copied().unwrap_or((*received, *sent));
            NetworkInterface {
                name: name.clone(),
                received: *received,
                sent: *sent,
                receive_rate: if elapsed > 0.0 {
                    received.saturating_sub(old.0) as f64 / elapsed
                } else {
                    0.0
                },
                send_rate: if elapsed > 0.0 {
                    sent.saturating_sub(old.1) as f64 / elapsed
                } else {
                    0.0
                },
            }
        })
        .collect::<Vec<_>>();
    interfaces.sort_by(|a, b| (b.receive_rate + b.send_rate).total_cmp(&(a.receive_rate + a.send_rate)));
    let network_receive_rate = interfaces.iter().map(|item| item.receive_rate).sum();
    let network_send_rate = interfaces.iter().map(|item| item.send_rate).sum();

    let mut processes = raw_processes
        .into_iter()
        .map(|process| {
            let cpu_percent = if sampled {
                let old = previous
                    .process_ticks
                    .get(&process.pid)
                    .copied()
                    .unwrap_or(process.ticks);
                process.ticks.saturating_sub(old) as f64 / total_delta as f64 * 100.0 * cpu_cores as f64
            } else {
                0.0
            };
            ProcessStats {
                pid: process.pid,
                name: process.name,
                command: process.command,
                user: process.user,
                state: process.state,
                cpu_percent,
                memory: process.memory,
                memory_percent: if memory.total > 0 {
                    process.memory as f64 / memory.total as f64 * 100.0
                } else {
                    0.0
                },
                read_bytes: process.read_bytes,
                write_bytes: process.write_bytes,
                sockets: process.sockets,
                threads: process.threads,
                uptime: process.uptime,
            }
        })
        .collect::<Vec<_>>();
    processes.sort_by(|a, b| {
        b.cpu_percent
            .total_cmp(&a.cpu_percent)
            .then_with(|| b.memory.cmp(&a.memory))
    });
    processes.truncate(256);

    *previous = PreviousSample {
        captured_at: Some(now),
        cpu_total,
        cpu_idle,
        network,
        process_ticks,
    };

    Ok(MonitorResponse {
        success: true,
        sampled,
        cpu_percent: cpu_percent.clamp(0.0, 100.0),
        cpu_cores,
        load: [
            loads.first().copied().unwrap_or(0.0),
            loads.get(1).copied().unwrap_or(0.0),
            loads.get(2).copied().unwrap_or(0.0),
        ],
        uptime: uptime as u64,
        memory,
        storage: storage_stats(),
        network_receive_rate,
        network_send_rate,
        interfaces,
        processes,
    })
}

pub async fn get_system_monitor() -> Json<serde_json::Value> {
    let cache = MONITOR_CACHE.get_or_init(|| tokio::sync::Mutex::new(None));
    let mut current = cache.lock().await;
    if let Some((sampled_at, response)) = current.as_ref()
        && sampled_at.elapsed() < MONITOR_CACHE_TTL
    {
        return Json(response.clone());
    }
    let response = match tokio::task::spawn_blocking(collect_monitor).await {
        Ok(Ok(response)) => serde_json::to_value(response)
            .unwrap_or_else(|error| serde_json::json!({ "success": false, "error": error.to_string() })),
        Ok(Err(error)) => serde_json::json!({ "success": false, "error": error }),
        Err(error) => serde_json::json!({ "success": false, "error": error.to_string() }),
    };
    *current = Some((Instant::now(), response.clone()));
    Json(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_memory_without_mem_available() {
        let stats =
            memory_stats("MemTotal: 1000 kB\nMemFree: 200 kB\nCached: 100 kB\nSwapTotal: 50 kB\nSwapFree: 20 kB\n");
        assert_eq!(stats.total, 1_024_000);
        assert_eq!(stats.used, 819_200);
        assert_eq!(stats.swap_used, 30_720);
    }

    #[test]
    fn parses_network_interfaces() {
        let rows = parse_network("head\nhead\n eth0: 10 1 2 3 4 5 6 7 20 1 2 3 4 5 6 7\n");
        assert_eq!(rows.get("eth0"), Some(&(10, 20)));
    }

    #[test]
    fn parses_process_names_with_spaces() {
        let (_, name, fields) =
            parse_process_stat("42 (worker thread) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22")
                .unwrap();
        assert_eq!(name, "worker thread");
        assert_eq!(fields.first(), Some(&"S"));
    }
}
