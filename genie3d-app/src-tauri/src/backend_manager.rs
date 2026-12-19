use serde::Serialize;
use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, RwLock},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::{Child, ChildStdin, Command},
    sync::watch,
    time::{sleep, timeout, Instant},
};

const API_ADDRESS: &str = "127.0.0.1:8765";
const HEALTH_INTERVAL: Duration = Duration::from_secs(2);
const HEALTH_TIMEOUT: Duration = Duration::from_millis(1_500);
const STARTUP_NOTICE_AFTER: Duration = Duration::from_secs(45);
const STABLE_PROCESS_AGE: Duration = Duration::from_secs(30);
const LOG_READ_BUFFER_BYTES: usize = 4096;
const MAX_PENDING_LOG_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendStatus {
    phase: &'static str,
    message: String,
    managed: bool,
    pid: Option<u32>,
    restart_count: u32,
    process_tree_guarded: bool,
    last_exit_reason: Option<String>,
    fatal_crash: bool,
}

impl Default for BackendStatus {
    fn default() -> Self {
        Self {
            phase: "starting",
            message: "Preparing the Python backend…".into(),
            managed: true,
            pid: None,
            restart_count: 0,
            process_tree_guarded: false,
            last_exit_reason: None,
            fatal_crash: false,
        }
    }
}

#[derive(Clone)]
pub struct BackendManager {
    status: Arc<RwLock<BackendStatus>>,
    shutdown: watch::Sender<bool>,
    finished: watch::Sender<bool>,
}

impl Default for BackendManager {
    fn default() -> Self {
        Self::new()
    }
}

impl BackendManager {
    pub fn new() -> Self {
        let (shutdown, _) = watch::channel(false);
        Self {
            status: Arc::new(RwLock::new(BackendStatus::default())),
            shutdown,
            finished: watch::channel(false).0,
        }
    }

    pub fn start(&self, app: AppHandle) {
        let manager = self.clone();
        let shutdown = self.shutdown.subscribe();
        tauri::async_runtime::spawn(async move {
            supervise(app, manager.clone(), shutdown).await;
            manager.finished.send_replace(true);
        });
    }

    pub fn is_shutting_down(&self) -> bool {
        *self.shutdown.borrow()
    }

    pub fn is_finished(&self) -> bool {
        *self.finished.borrow()
    }

    pub fn request_exit(&self, app: AppHandle) {
        // Serialize the terminal transition with spawn and status publication.
        let mut status = self.status.write().unwrap_or_else(|e| e.into_inner());
        if self.shutdown.send_replace(true) { return; }
        status.phase = "shutting_down";
        status.message = "Closing Genie 3D…".into();
        crate::lifecycle_trace::record("shutdown-requested-recovery-disabled");
        let _ = app.emit("app-shutting-down", ());
        let _ = app.emit("backend-status", status.clone());
        drop(status);
        let mut finished = self.finished.subscribe();
        tauri::async_runtime::spawn(async move {
            while !*finished.borrow() {
                if finished.changed().await.is_err() { break; }
            }
            crate::lifecycle_trace::record("supervisor-finished-application-exit");
            app.exit(0);
        });
    }

    fn snapshot(&self) -> BackendStatus {
        self.status
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn publish(&self, app: &AppHandle, update: impl FnOnce(&mut BackendStatus)) {
        {
            let mut status = self
                .status
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if self.is_shutting_down() { return; }
            update(&mut status);
            let _ = app.emit("backend-status", status.clone());
        }
    }
}

#[tauri::command]
pub fn backend_status(manager: State<'_, BackendManager>) -> BackendStatus {
    manager.snapshot()
}

#[tauri::command]
pub fn exit_app(app: AppHandle, manager: State<'_, BackendManager>) {
    log::info!("Exit requested from UI");
    manager.request_exit(app);
}

#[derive(Clone, Serialize)]
struct BackendLog {
    stream: &'static str,
    line: String,
}

struct LaunchSpec {
    python: PathBuf,
    root: PathBuf,
    source: &'static str,
    data: Option<PathBuf>,
}

enum MonitorResult {
    Shutdown,
    Unavailable,
}

enum ChildResult {
    Shutdown,
    Exited(String),
}

async fn supervise(app: AppHandle, manager: BackendManager, mut shutdown: watch::Receiver<bool>) {
    let external = env_flag("GENIE_EXTERNAL_BACKEND");
    if external {
        monitor_external(&app, &manager, &mut shutdown, true).await;
        return;
    }

    #[cfg(windows)]
    let _lease = match BackendLease::acquire() {
        Ok(Some(lease)) => lease,
        _ => {
            monitor_external(&app, &manager, &mut shutdown, true).await;
            return;
        }
    };

    // Never kill or replace a process that this supervisor does not own.
    let occupied = tokio::select! {
        biased;
        _ = shutdown.changed() => return,
        result = timeout(Duration::from_millis(200), TcpStream::connect(API_ADDRESS)) => matches!(result, Ok(Ok(_))),
    };
    if occupied {
        monitor_external(&app, &manager, &mut shutdown, true).await;
        return;
    }

    let Some(spec) = resolve_launch_spec(&app) else {
        manager.publish(&app, |status| {
            status.phase = "degraded";
            status.message = "Could not find genie3d_api or Python. Set GENIE_PYTHON, or use GENIE_EXTERNAL_BACKEND=1.".into();
            status.managed = false;
            status.pid = None;
        });
        wait_for_shutdown(&mut shutdown).await;
        return;
    };

    let mut restart_count = 0_u32;
    loop {
        if *shutdown.borrow() {
            break;
        }

        let spawned = {
            let _gate = manager.status.write().unwrap_or_else(|e| e.into_inner());
            if manager.is_shutting_down() { break; }
            crate::lifecycle_trace::record("python-spawn-requested");
            spawn_backend(&spec)
        };
        match spawned {
            Ok(mut child) => {
                let pid = child.id();
                crate::lifecycle_trace::record(&format!("python-started ({})", spec.source));
                let process_tree_guard = ProcessTreeGuard::attach(&child).ok();
                let guarded = process_tree_guard.is_some();
                manager.publish(&app, |status| {
                    status.phase = if restart_count == 0 {
                        "starting"
                    } else {
                        "restarting"
                    };
                    status.message = format!(
                        "Python backend launched from {}{}",
                        spec.source,
                        if guarded {
                            " with crash-safe process-tree cleanup."
                        } else {
                            ". Process-tree cleanup is best-effort on this host."
                        }
                    );
                    status.managed = true;
                    status.pid = pid;
                    status.restart_count = restart_count;
                    status.process_tree_guarded = guarded;
                });

                pipe_child_logs(&app, &mut child);
                let started = Instant::now();
                let result = monitor_child(&app, &manager, &mut child, &mut shutdown, guarded).await;

                drop(process_tree_guard);

                if manager.is_shutting_down() { break; }
                match result {
                    ChildResult::Shutdown => break,
                    ChildResult::Exited(exit) => {
                        crate::lifecycle_trace::record(&format!("unexpected-exit-recovery-scheduled: {exit}"));
                        let is_fatal = exit.contains("3221225477") // 0xC0000005 Access Violation
                            || exit.contains("3221226505") // 0xC0000409 FastFail
                            || exit.contains("exit code: 1")
                            || exit.contains("signal");
                        let exit_reason = exit.clone();
                        restart_count = if started.elapsed() >= STABLE_PROCESS_AGE {
                            1
                        } else {
                            restart_count.saturating_add(1)
                        };
                        let delay = restart_delay(restart_count);
                        manager.publish(&app, |status| {
                            status.phase = "restarting";
                            status.message =
                                format!("Backend {exit}; retrying in {} seconds.", delay.as_secs());
                            status.pid = None;
                            status.restart_count = restart_count;
                            status.process_tree_guarded = false;
                            status.last_exit_reason = Some(exit_reason);
                            status.fatal_crash = is_fatal;
                        });
                        if wait_or_shutdown(delay, &mut shutdown).await {
                            break;
                        }
                    }
                }
            }
            Err(error) => {
                restart_count = restart_count.saturating_add(1);
                let delay = restart_delay(restart_count);
                manager.publish(&app, |status| {
                    status.phase = "degraded";
                    status.message = format!(
                        "Backend launch failed: {error}. Retrying in {} seconds.",
                        delay.as_secs()
                    );
                    status.pid = None;
                    status.restart_count = restart_count;
                    status.process_tree_guarded = false;
                });
                if wait_or_shutdown(delay, &mut shutdown).await {
                    break;
                }
            }
        }
    }

    manager.publish(&app, |status| {
        status.phase = "stopped";
        status.message = "Backend supervisor stopped.".into();
        status.pid = None;
        status.process_tree_guarded = false;
    });
}

async fn monitor_external(
    app: &AppHandle,
    manager: &BackendManager,
    shutdown: &mut watch::Receiver<bool>,
    explicit: bool,
) -> MonitorResult {
    let mut failures = 0_u8;
    loop {
        if *shutdown.borrow() { return MonitorResult::Shutdown; }
        let healthy = tokio::select! {
            biased;
            _ = shutdown.changed() => return MonitorResult::Shutdown,
            healthy = backend_is_healthy() => healthy,
        };
        if healthy {
            failures = 0;
            manager.publish(app, |status| {
                status.phase = "external";
                status.message = if explicit {
                    "External backend is healthy; lifecycle remains developer-managed.".into()
                } else {
                    "Using the healthy backend already on port 8765; lifecycle is not owned by this app.".into()
                };
                status.managed = false;
                status.pid = None;
                status.process_tree_guarded = false;
            });
        } else {
            failures = failures.saturating_add(1);
            if !explicit && failures >= 3 {
                return MonitorResult::Unavailable;
            }
            manager.publish(app, |status| {
                status.phase = "degraded";
                status.message = if explicit {
                    "Waiting for the external backend on 127.0.0.1:8765…".into()
                } else {
                    "The unowned backend stopped responding; preparing a managed replacement…"
                        .into()
                };
            });
        }

        if wait_or_shutdown(HEALTH_INTERVAL, shutdown).await {
            return MonitorResult::Shutdown;
        }
    }
}

async fn monitor_child(
    app: &AppHandle,
    manager: &BackendManager,
    child: &mut Child,
    shutdown: &mut watch::Receiver<bool>,
    guarded: bool,
) -> ChildResult {
    // Child::wait closes child.stdin; retain the private control pipe separately
    // so monitoring does not look like parent EOF to the worker.
    let mut shutdown_pipe = child.stdin.take();
    let startup = Instant::now();
    let mut ready = false;
    let mut slow_notice_sent = false;
    let mut health_failures = 0_u8;
    let mut health_degraded = false;

    loop {
        if *shutdown.borrow() {
            stop_child(child, guarded, shutdown_pipe.take()).await;
            return ChildResult::Shutdown;
        }
        tokio::select! {
            biased;
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    stop_child(child, guarded, shutdown_pipe.take()).await;
                    return ChildResult::Shutdown;
                }
            }
            result = child.wait() => {
                if *shutdown.borrow() { return ChildResult::Shutdown; }
                let exit = match result {
                    Ok(status) => format!("exited with {status}"),
                    Err(error) => format!("could not be monitored: {error}"),
                };
                return ChildResult::Exited(exit);
            }
            _ = sleep(HEALTH_INTERVAL) => {
                let healthy = tokio::select! {
                    biased;
                    _ = shutdown.changed() => {
                        stop_child(child, guarded, shutdown_pipe.take()).await;
                        return ChildResult::Shutdown;
                    },
                    healthy = backend_is_healthy() => healthy,
                };
                if healthy {
                    health_failures = 0;
                    if !ready || health_degraded {
                        crate::lifecycle_trace::record("api-health-ready");
                        ready = true;
                        health_degraded = false;
                        manager.publish(app, |status| {
                            status.phase = "ready";
                            status.message = "Managed backend is healthy.".into();
                        });
                    }
                } else if ready {
                    health_failures = health_failures.saturating_add(1);
                    if health_failures == 3 {
                        health_degraded = true;
                        manager.publish(app, |status| {
                            status.phase = "degraded";
                            status.message = "Backend process is alive but its health endpoint is not responding; it will restart only if the process exits.".into();
                        });
                    }
                } else if !slow_notice_sent && startup.elapsed() >= STARTUP_NOTICE_AFTER {
                    slow_notice_sent = true;
                    manager.publish(app, |status| {
                        status.phase = "starting";
                        status.message = "Python is still starting. CUDA discovery can be slow; the process remains supervised.".into();
                    });
                }
            }
        }
    }
}

async fn stop_child(child: &mut Child, guarded: bool, shutdown_pipe: Option<ChildStdin>) {
    crate::lifecycle_trace::record("graceful-shutdown-requested");
    if let Some(mut stdin) = shutdown_pipe {
        let _ = timeout(Duration::from_millis(100), stdin.write_all(b"shutdown\n")).await;
    }
    if matches!(timeout(Duration::from_millis(750), child.wait()).await, Ok(Ok(_))) {
        crate::lifecycle_trace::record("backend-exited-gracefully");
        return;
    }
    crate::lifecycle_trace::record("grace-expired-force-termination");
    #[cfg(windows)]
    if !guarded {
        // Fallback only for our recorded child, never sweep ports or processes.
        if let Some(pid) = child.id() {
            let mut command = Command::new("taskkill.exe");
            command.args(["/F", "/T", "/PID", &pid.to_string()]);
            command.creation_flags(0x0800_0000).kill_on_drop(true);
            let _ = timeout(Duration::from_secs(1), command.output()).await;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = guarded;
        if let Some(pid) = child.id() {
            let pgid = format!("-{pid}");
            let _ = std::process::Command::new("kill")
                .args(["-KILL", &pgid])
                .output();
        }
    }
    let _ = child.start_kill();
    let _ = timeout(Duration::from_secs(2), child.wait()).await;
    crate::lifecycle_trace::record("backend-termination-completed");
}

fn spawn_backend(spec: &LaunchSpec) -> std::io::Result<Child> {
    let mut command = Command::new(&spec.python);
    if let Some(data) = &spec.data {
        command.env("GENIE_DATA_DIR", data);
        command.env("PYTHONDONTWRITEBYTECODE", "1");
    }
    command
        .current_dir(&spec.root)
        .args(["-m", "genie3d_api.desktop_runtime"])
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.as_std_mut().creation_flags(CREATE_NO_WINDOW);
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.as_std_mut().process_group(0);
    }

    command.spawn()
}

fn pipe_child_logs(app: &AppHandle, child: &mut Child) {
    if let Some(stdout) = child.stdout.take() {
        spawn_log_reader(app.clone(), "stdout", stdout);
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_log_reader(app.clone(), "stderr", stderr);
    }
}

fn spawn_log_reader<R>(app: AppHandle, stream: &'static str, reader: R)
where
    R: AsyncRead + Unpin + Send + 'static,
{
    tauri::async_runtime::spawn(async move {
        let mut reader = reader;
        let mut decoder = LogLineDecoder::default();
        let mut chunk = [0_u8; LOG_READ_BUFFER_BYTES];

        loop {
            match reader.read(&mut chunk).await {
                Ok(0) => {
                    if let Some(line) = decoder.finish() {
                        emit_backend_log(&app, stream, line);
                    }
                    break;
                }
                Ok(read) => {
                    for line in decoder.push(&chunk[..read]) {
                        emit_backend_log(&app, stream, line);
                    }
                }
                Err(error) => {
                    log::warn!(target: "python_backend", "[{stream}] pipe read failed: {error}");
                    break;
                }
            }
        }
    });
}

fn emit_backend_log(app: &AppHandle, stream: &'static str, line: String) {
    let line = truncate_line(line, 600);
    log::info!(target: "python_backend", "[{stream}] {line}");
    let _ = app.emit("backend-log", BackendLog { stream, line });
}

#[derive(Default)]
struct LogLineDecoder {
    pending: Vec<u8>,
}

impl LogLineDecoder {
    fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(bytes);
        let mut lines = Vec::new();

        while let Some(end) = self
            .pending
            .iter()
            .position(|byte| matches!(byte, b'\n' | b'\r'))
        {
            let raw: Vec<u8> = self.pending.drain(..=end).collect();
            if let Some(line) = decode_log_bytes(&raw[..raw.len() - 1]) {
                lines.push(line);
            }
        }

        if self.pending.len() > MAX_PENDING_LOG_BYTES {
            let raw: Vec<u8> = self.pending.drain(..MAX_PENDING_LOG_BYTES).collect();
            if let Some(mut line) = decode_log_bytes(&raw) {
                line.push('…');
                lines.push(line);
            }
        }

        lines
    }

    fn finish(&mut self) -> Option<String> {
        let raw = std::mem::take(&mut self.pending);
        decode_log_bytes(&raw)
    }
}

fn decode_log_bytes(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(bytes).into_owned())
}

async fn backend_is_healthy() -> bool {
    timeout(HEALTH_TIMEOUT, async {
        let mut stream = TcpStream::connect(API_ADDRESS).await?;
        stream
            .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1:8765\r\nConnection: close\r\n\r\n")
            .await?;
        let mut response = Vec::with_capacity(1024);
        stream.take(8192).read_to_end(&mut response).await?;
        let response = String::from_utf8_lossy(&response);
        Ok::<bool, std::io::Error>(is_genie_health_response(&response))
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or(false)
}

fn is_genie_health_response(response: &str) -> bool {
    let status_ok = response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200");
    let Some((_, body)) = response.split_once("\r\n\r\n") else {
        return false;
    };
    let Ok(payload) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    status_ok
        && payload.get("status").and_then(|value| value.as_str()) == Some("ok")
        && payload.get("app").and_then(|value| value.as_str()) == Some("Genie 3D API")
}

fn installed_python_relpath() -> &'static str {
    if cfg!(windows) {
        "python/python.exe"
    } else {
        "python/bin/python3"
    }
}

fn venv_python_relpath() -> &'static str {
    if cfg!(windows) {
        "venv/Scripts/python.exe"
    } else {
        "venv/bin/python3"
    }
}

fn resolve_launch_spec(app: &AppHandle) -> Option<LaunchSpec> {
    let resource_dir = app.path().resource_dir().ok();
    if let Some(resources) = resource_dir.as_ref() {
        let payload = resources.join("payload");
        if payload.join("distribution/runtime-lock.json").is_file()
            || payload.join("distribution/model-lock.json").is_file()
        {
            let data = app.path().app_local_data_dir().ok()?;
            // The bundled bootstrap always resolves the current package payload,
            // including after MSIX replaces the versioned installation folder.
            let python = resources.join(installed_python_relpath());
            return Some(LaunchSpec { python, root: payload, source: "installed Python", data: Some(data) });
        }
    }
    let mut roots = Vec::new();
    if let Some(path) = resource_dir.as_ref() {
        roots.push(path.clone());
    }
    if let Ok(path) = env::current_dir() {
        roots.push(path);
    }
    if let Ok(path) = env::current_exe() {
        if let Some(parent) = path.parent() {
            roots.push(parent.to_path_buf());
        }
    }
    let root = find_project_root(&roots)?;

    if let Some(explicit) = env::var_os("GENIE_PYTHON").filter(|value| !value.is_empty()) {
        return Some(LaunchSpec {
            python: PathBuf::from(explicit),
            root,
            source: "GENIE_PYTHON",
            data: None,
        });
    }

    let mut candidates = Vec::new();
    if let Some(resource_dir) = resource_dir {
        candidates.push((resource_dir.join(installed_python_relpath()), "bundled Python"));
        candidates.push((resource_dir.join(venv_python_relpath()), "bundled venv"));
    }
    candidates.push((root.join(venv_python_relpath()), "workspace venv"));

    if let Some((python, source)) = candidates.into_iter().find(|(path, _)| path.is_file()) {
        return Some(LaunchSpec {
            python,
            root,
            source,
            data: None,
        });
    }

    Some(LaunchSpec {
        python: PathBuf::from(if cfg!(windows) { "python" } else { "python3" }),
        root,
        source: "system PATH",
        data: None,
    })
}

fn find_project_root(starts: &[PathBuf]) -> Option<PathBuf> {
    starts.iter().find_map(|start| {
        start
            .ancestors()
            .find(|candidate| candidate.join("genie3d_api/server.py").is_file())
            .map(Path::to_path_buf)
    })
}

fn env_flag(name: &str) -> bool {
    env::var(name)
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

fn restart_delay(restart_count: u32) -> Duration {
    Duration::from_secs(2_u64.saturating_pow(restart_count.min(4)))
}

fn truncate_line(mut line: String, max_chars: usize) -> String {
    if let Some((byte_index, _)) = line.char_indices().nth(max_chars) {
        line.truncate(byte_index);
        line.push('…');
    }
    line
}

async fn wait_or_shutdown(duration: Duration, shutdown: &mut watch::Receiver<bool>) -> bool {
    if *shutdown.borrow() {
        return true;
    }
    tokio::select! {
        _ = sleep(duration) => false,
        changed = shutdown.changed() => changed.is_err() || *shutdown.borrow(),
    }
}

async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    while !*shutdown.borrow() && shutdown.changed().await.is_ok() {}
}

#[cfg(windows)]
struct BackendLease(windows_sys::Win32::Foundation::HANDLE);
#[cfg(windows)]
unsafe impl Send for BackendLease {}
#[cfg(windows)]
impl BackendLease {
    fn acquire() -> std::io::Result<Option<Self>> {
        use windows_sys::Win32::{Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS}, System::Threading::CreateMutexW};
        let name: Vec<u16> = "Local\\Genie3D-Backend-8765\0".encode_utf16().collect();
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            if handle.is_null() { return Err(std::io::Error::last_os_error()); }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                CloseHandle(handle);
                return Ok(None);
            }
            Ok(Some(Self(handle)))
        }
    }
}
#[cfg(windows)]
impl Drop for BackendLease {
    fn drop(&mut self) { unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0); } }
}

#[cfg(windows)]
struct ProcessTreeGuard(windows_sys::Win32::Foundation::HANDLE);

// A Windows kernel handle may be closed from any thread. This guard owns the
// handle exclusively and never dereferences the pointer value.
#[cfg(windows)]
unsafe impl Send for ProcessTreeGuard {}

#[cfg(windows)]
impl ProcessTreeGuard {
    fn attach(child: &Child) -> std::io::Result<Self> {
        use std::{
            mem::{size_of, zeroed},
            ptr::null,
        };
        use windows_sys::Win32::{
            Foundation::{CloseHandle, GetLastError},
            System::{
                JobObjects::{
                    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                },
                Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
            },
        };

        let pid = child
            .id()
            .ok_or_else(|| std::io::Error::other("spawned process has no PID"))?;
        unsafe {
            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                return Err(std::io::Error::from_raw_os_error(GetLastError() as i32));
            }

            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                let error = std::io::Error::from_raw_os_error(GetLastError() as i32);
                CloseHandle(job);
                return Err(error);
            }

            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                let error = std::io::Error::from_raw_os_error(GetLastError() as i32);
                CloseHandle(job);
                return Err(error);
            }
            let assigned = AssignProcessToJobObject(job, process);
            CloseHandle(process);
            if assigned == 0 {
                let error = std::io::Error::from_raw_os_error(GetLastError() as i32);
                CloseHandle(job);
                return Err(error);
            }
            Ok(Self(job))
        }
    }
}

#[cfg(windows)]
impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(not(windows))]
struct ProcessTreeGuard {
    pid: u32,
}

#[cfg(not(windows))]
impl ProcessTreeGuard {
    fn attach(child: &Child) -> std::io::Result<Self> {
        let pid = child
            .id()
            .ok_or_else(|| std::io::Error::other("spawned process has no PID"))?;
        Ok(Self { pid })
    }
}

#[cfg(not(windows))]
impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        let pgid = format!("-{}", self.pid);
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &pgid])
            .output();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_survives_without_a_receiver() {
        let manager = BackendManager::new();
        manager.shutdown.send_replace(true);
        assert!(*manager.shutdown.subscribe().borrow());
    }

    #[test]
    fn shutdown_interrupts_restart_backoff() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let (sender, mut receiver) = watch::channel(false);
            let start = Instant::now();
            let task = tokio::spawn(async move {
                sleep(Duration::from_millis(20)).await;
                sender.send_replace(true);
            });
            assert!(wait_or_shutdown(Duration::from_secs(16), &mut receiver).await);
            assert!(start.elapsed() < Duration::from_secs(1));
            task.await.unwrap();
        });
    }

    #[test]
    fn process_worker() {
        match env::var("GENIE_TEST_WORKER").as_deref() {
            Ok("graceful") => {
                let mut line = String::new();
                let _ = std::io::stdin().read_line(&mut line);
            }
            Ok("stuck") => std::thread::sleep(Duration::from_secs(30)),
            _ => {}
        }
    }

    #[test]
    fn owned_child_shutdown_is_bounded_and_reaped() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            for mode in ["graceful", "stuck"] {
                let mut command = Command::new(env::current_exe().unwrap());
                command.args(["--exact", "backend_manager::tests::process_worker"])
                    .env("GENIE_TEST_WORKER", mode)
                    .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
                #[cfg(windows)]
                command.creation_flags(0x0800_0000);
                let mut child = command.spawn().unwrap();
                let guard = ProcessTreeGuard::attach(&child).ok();
                let start = Instant::now();
                let pipe = child.stdin.take();
                assert!(timeout(Duration::from_millis(100), child.wait()).await.is_err(),
                    "monitoring must not close the retained shutdown pipe");
                stop_child(&mut child, guard.is_some(), pipe).await;
                drop(guard);
                assert!(child.try_wait().unwrap().is_some(), "{mode} child not reaped");
                assert!(start.elapsed() < Duration::from_secs(4));
            }
        });
    }

    #[test]
    fn restart_backoff_is_bounded() {
        assert_eq!(restart_delay(1), Duration::from_secs(2));
        assert_eq!(restart_delay(2), Duration::from_secs(4));
        assert_eq!(restart_delay(20), Duration::from_secs(16));
    }

    #[test]
    fn log_lines_are_truncated_on_character_boundaries() {
        assert_eq!(truncate_line("ab🙂cd".into(), 3), "ab🙂…");
        assert_eq!(truncate_line("short".into(), 20), "short");
    }

    #[test]
    fn health_probe_rejects_an_unrelated_http_service() {
        assert!(is_genie_health_response(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"status\":\"ok\",\"app\":\"Genie 3D API\"}"
        ));
        assert!(!is_genie_health_response(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"status\":\"ok\"}"
        ));
    }

    #[test]
    fn log_decoder_survives_non_utf8_and_chunk_boundaries() {
        let mut decoder = LogLineDecoder::default();
        assert!(decoder.push(b"model \x85 lo").is_empty());
        assert_eq!(
            decoder.push(b"aded\rnext\n"),
            vec!["model � loaded".to_string(), "next".to_string()]
        );
        assert_eq!(decoder.finish(), None);
    }
}
