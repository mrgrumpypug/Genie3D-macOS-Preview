use std::{io::Write, sync::{Mutex, OnceLock}, time::Instant};

static WRITER: Mutex<()> = Mutex::new(());
static START: OnceLock<Instant> = OnceLock::new();

// Opt-in, bounded milestone diagnostics; never records requests or user content.
pub fn record(event: &str) {
    let _writer = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    let elapsed = START.get_or_init(Instant::now).elapsed().as_millis();
    log::info!("Lifecycle T+{elapsed}ms: {event}");
    if let Some(path) = std::env::var_os("GENIE_LIFECYCLE_TRACE") {
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(file, "T+{elapsed}ms {event}");
        }
    }
}

#[tauri::command]
pub fn frontend_milestone(app: tauri::AppHandle, milestone: String) {
    if milestone == "react-loaded" {
        use tauri::Manager;
        app.state::<crate::window_manager::RendererRecoveryState>()
            .failed.store(false, std::sync::atomic::Ordering::Relaxed);
    }
    if matches!(milestone.as_str(), "react-loaded" | "first-paint" | "api-reachable" | "start-boot" | "boot-ready") {
        record(&milestone);
    }
}
