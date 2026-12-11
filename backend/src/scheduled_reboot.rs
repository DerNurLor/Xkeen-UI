use crate::logger::log;
use crate::types::{AppState, RebootScheduleSettings};
use axum::Json;
use axum::extract::State;
use chrono::{Datelike, FixedOffset, NaiveTime, TimeZone, Timelike, Utc};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;
use tokio::process::Command;

const STATE_PATH: &str = "/opt/etc/xkeen-ui/reboot-schedule-state.json";
const NDM_CLIENT: &str = "/bin/ndmc";

#[derive(Clone, Default, Serialize, Deserialize)]
struct RebootState {
    last_run_key: String,
    last_run_at: Option<String>,
    last_error: Option<String>,
}

fn parse_time(value: &str) -> Result<NaiveTime, String> {
    NaiveTime::parse_from_str(value, "%H:%M").map_err(|_| "Время перезагрузки должно быть в формате ЧЧ:ММ".into())
}

pub fn validate(schedule: &mut RebootScheduleSettings) -> Result<(), String> {
    schedule.time = schedule.time.trim().to_string();
    parse_time(&schedule.time)?;
    schedule.weekdays.sort_unstable();
    schedule.weekdays.dedup();
    if schedule.weekdays.iter().any(|day| !(1..=7).contains(day)) {
        return Err("Дни недели должны быть в диапазоне от 1 до 7".into());
    }
    if schedule.enabled && schedule.weekdays.is_empty() {
        return Err("Выберите хотя бы один день для перезагрузки".into());
    }
    Ok(())
}

fn offset(hours: i32) -> FixedOffset {
    FixedOffset::east_opt(hours.clamp(-12, 14) * 3600).unwrap_or_else(|| FixedOffset::east_opt(0).unwrap())
}

fn next_run(
    schedule: &RebootScheduleSettings, timezone: i32, now: chrono::DateTime<Utc>,
) -> Option<chrono::DateTime<FixedOffset>> {
    if !schedule.enabled || schedule.weekdays.is_empty() {
        return None;
    }
    let time = parse_time(&schedule.time).ok()?;
    let zone = offset(timezone);
    let local_now = now.with_timezone(&zone);
    for days in 0..=7 {
        let date = local_now.date_naive().checked_add_days(chrono::Days::new(days))?;
        if !schedule.weekdays.contains(&(date.weekday().number_from_monday() as u8)) {
            continue;
        }
        let candidate = zone.from_local_datetime(&date.and_time(time)).single()?;
        if candidate > local_now {
            return Some(candidate);
        }
    }
    None
}

async fn load_state() -> RebootState {
    let Ok(content) = tokio::fs::read_to_string(STATE_PATH).await else {
        return RebootState::default();
    };
    serde_json::from_str(&content).unwrap_or_default()
}

async fn save_state(state: &RebootState) -> Result<(), String> {
    let parent = Path::new(STATE_PATH)
        .parent()
        .ok_or_else(|| "Некорректный путь состояния".to_string())?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|error| error.to_string())?;
    let content = serde_json::to_vec_pretty(state).map_err(|error| error.to_string())?;
    let temporary = format!("{STATE_PATH}.tmp");
    tokio::fs::write(&temporary, content)
        .await
        .map_err(|error| error.to_string())?;
    tokio::fs::rename(&temporary, STATE_PATH)
        .await
        .map_err(|error| error.to_string())
}

pub(crate) async fn reboot_router() -> Result<(), String> {
    let output = Command::new(NDM_CLIENT)
        .args(["-c", "system reboot"])
        .env_clear()
        .env("PATH", "/bin:/sbin:/usr/bin:/usr/sbin")
        .output()
        .await
        .map_err(|error| format!("Не удалось запустить NDM: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let message = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if message.is_empty() {
        format!("NDM завершился с кодом {}", output.status)
    } else {
        message
    })
}

async fn scheduler_tick(state: &AppState) {
    let (schedule, timezone) = {
        let settings = state.settings.read().unwrap();
        (settings.reboot_schedule.clone(), settings.log.timezone)
    };
    if !schedule.enabled || schedule.weekdays.is_empty() {
        return;
    }
    let Ok(time) = parse_time(&schedule.time) else {
        return;
    };
    let local_now = Utc::now().with_timezone(&offset(timezone));
    let weekday = local_now.weekday().number_from_monday() as u8;
    if !schedule.weekdays.contains(&weekday) || local_now.hour() != time.hour() || local_now.minute() != time.minute() {
        return;
    }

    let run_key = format!("{}@{}", local_now.format("%Y-%m-%d"), schedule.time);
    let mut reboot_state = load_state().await;
    if reboot_state.last_run_key == run_key {
        return;
    }
    reboot_state.last_run_key = run_key;
    reboot_state.last_run_at = Some(Utc::now().to_rfc3339());
    reboot_state.last_error = None;
    if let Err(error) = save_state(&reboot_state).await {
        log(
            "ERROR",
            format!("Не удалось сохранить состояние плановой перезагрузки: {error}"),
        );
        return;
    }

    log("INFO", "Запуск плановой перезагрузки роутера через NDM".into());
    if let Err(error) = reboot_router().await {
        reboot_state.last_error = Some(error.clone());
        let _ = save_state(&reboot_state).await;
        log("ERROR", format!("Плановая перезагрузка не выполнена: {error}"));
    }
}

pub fn spawn_scheduler(state: AppState) {
    tokio::spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_secs(20));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            timer.tick().await;
            scheduler_tick(&state).await;
        }
    });
}

pub async fn get_status(State(state): State<AppState>) -> Json<serde_json::Value> {
    let (schedule, timezone) = {
        let settings = state.settings.read().unwrap();
        (settings.reboot_schedule.clone(), settings.log.timezone)
    };
    let persisted = load_state().await;
    let next = next_run(&schedule, timezone, Utc::now());
    Json(serde_json::json!({
        "success": true,
        "available": Path::new(NDM_CLIENT).is_file(),
        "method": "NDM",
        "next_run": next.map(|value| value.to_rfc3339()),
        "next_run_display": next.map(|value| value.format("%d.%m.%Y %H:%M").to_string()),
        "timezone": timezone,
        "last_run_at": persisted.last_run_at,
        "last_error": persisted.last_error,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn validates_and_normalizes_schedule() {
        let mut schedule = RebootScheduleSettings {
            enabled: true,
            time: " 04:30 ".into(),
            weekdays: vec![7, 1, 1, 3],
        };
        validate(&mut schedule).unwrap();
        assert_eq!(schedule.time, "04:30");
        assert_eq!(schedule.weekdays, vec![1, 3, 7]);
    }

    #[test]
    fn rejects_enabled_schedule_without_days() {
        let mut schedule = RebootScheduleSettings {
            enabled: true,
            time: "04:00".into(),
            weekdays: vec![],
        };
        assert!(validate(&mut schedule).is_err());
    }

    #[test]
    fn calculates_next_selected_weekday_in_configured_timezone() {
        let schedule = RebootScheduleSettings {
            enabled: true,
            time: "04:00".into(),
            weekdays: vec![1],
        };
        let now = Utc.with_ymd_and_hms(2026, 11, 20, 22, 30, 0).unwrap();
        let next = next_run(&schedule, 3, now).unwrap();
        assert_eq!(next.to_rfc3339(), "2026-11-23T04:00:00+03:00");
    }
}
