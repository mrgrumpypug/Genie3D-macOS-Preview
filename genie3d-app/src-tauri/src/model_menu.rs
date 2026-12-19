//! Selective native hosting for the Model → Instructions → View chain only.
//! The originating renderer retains all business state and callbacks.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Panel {
    Model,
    Instructions,
    View,
}
impl Panel {
    const ALL: [Self; 3] = [Self::Model, Self::Instructions, Self::View];
    const COUNT: usize = 3;
    fn name(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Instructions => "instructions",
            Self::View => "view",
        }
    }
    fn rank(self) -> usize {
        match self {
            Self::Model => 0,
            Self::Instructions => 1,
            Self::View => 2,
        }
    }
    fn parent(self) -> Option<Self> {
        match self {
            Self::Model => None,
            Self::Instructions => Some(Self::Model),
            Self::View => Some(Self::Instructions),
        }
    }
}
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
pub struct Rect {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}
impl Rect {
    fn contains(self, other: Self) -> bool {
        other.left >= self.left
            && other.top >= self.top
            && other.right <= self.right
            && other.bottom <= self.bottom
    }
    fn valid(self) -> bool {
        [self.left, self.top, self.right, self.bottom]
            .iter()
            .all(|n| n.is_finite())
            && self.right >= self.left
            && self.bottom >= self.top
    }
}
#[derive(Clone, Serialize)]
struct Payload {
    session: String,
    panel: Panel,
    revision: u64,
    snapshot: Value,
    focus: bool,
}
struct Host {
    label: String,
    payload: Payload,
    painted: u64,
    visible: bool,
    material_size: Option<(u32, u32)>,
    operation: Arc<Mutex<()>>,
    focus_token: Option<String>,
}
/// Code-enforced Cascade Hierarchy invariant:
/// Open levels are represented ONLY as a contiguous prefix depth `0..=Panel::COUNT`.
/// `panel` is open iff `panel.rank() < open_depth`.
/// Non-contiguous states (such as Model + View without Instructions) are unrepresentable.
#[derive(Default)]
struct CascadePath {
    open_depth: usize,
    latest_depth_seq: u64,
    presentations: [u64; Panel::COUNT],
}
impl CascadePath {
    fn is_open(&self, panel: Panel) -> bool {
        panel.rank() < self.open_depth
    }
}
struct Session {
    owner: String,
    hosts: HashMap<Panel, Host>,
    seen: HashSet<String>,
    path: CascadePath,
}
impl Session {
    fn new(owner: String) -> Self {
        Self {
            owner,
            hosts: HashMap::new(),
            seen: HashSet::new(),
            path: CascadePath::default(),
        }
    }
    fn is_open(&self, panel: Panel) -> bool {
        self.path.is_open(panel)
    }
    fn can_show(&self, panel: Panel, sequence: u64, revision: u64) -> bool {
        self.is_open(panel)
            && self.path.presentations[panel.rank()] == sequence
            && self
                .hosts
                .get(&panel)
                .is_some_and(|h| h.payload.revision == revision)
    }
    fn caller_allowed(&self, panel: Panel, caller: &str) -> bool {
        let Some(parent) = panel.parent() else {
            return caller == self.owner;
        };
        if !self.is_open(parent) {
            return false;
        }
        match self.hosts.get(&parent) {
            Some(parent_host) if parent_host.visible => caller == parent_host.label,
            _ => caller == self.owner,
        }
    }
    fn invalidate_from(&mut self, from_depth: usize, sequence: u64) -> Vec<String> {
        let mut labels = Vec::new();
        self.path.open_depth = self.path.open_depth.min(from_depth);
        for kind in Panel::ALL {
            if kind.rank() < from_depth {
                continue;
            }
            // Invalidate pending shows even before their HWND/Host exists.
            // Retain newer child sequence tombstones without retaining the child.
            let slot = &mut self.path.presentations[kind.rank()];
            *slot = (*slot).max(sequence);
            if let Some(host) = self.hosts.get_mut(&kind) {
                host.visible = false;
                host.payload.revision += 1;
                labels.push(host.label.clone());
            }
        }
        labels
    }
    fn reserve_presentation(
        &mut self,
        panel: Panel,
        sequence: u64,
        active_depth: Option<usize>,
    ) -> Result<Vec<String>, String> {
        let rank = panel.rank();
        let mut hidden_labels = Vec::new();
        if let Some(depth) = active_depth {
            if depth > Panel::COUNT || rank >= depth {
                return Err("superseded menu branch".into());
            }
            // If a newer owner transition shrunk the authoritative path (e.g.
            // reopen Instructions arrived before an older hide), truncate the
            // obsolete descendant branch immediately so no child can survive.
            if sequence > self.path.latest_depth_seq {
                if depth < self.path.open_depth {
                    hidden_labels = self.invalidate_from(depth, sequence);
                }
                self.path.latest_depth_seq = sequence;
            }
        }
        // Design invariant: an open cascade is a contiguous prefix, including
        // contained ancestors with no HWND. A child cannot open without its
        // direct parent already open.
        if rank > self.path.open_depth {
            return Err("superseded menu branch".into());
        }
        if sequence <= self.path.presentations[rank] {
            return Err("superseded menu request".into());
        }
        self.path.presentations[rank] = sequence;
        if rank == self.path.open_depth {
            self.path.open_depth = rank + 1;
        }
        if sequence > self.path.latest_depth_seq {
            self.path.latest_depth_seq = sequence;
        }
        Ok(hidden_labels)
    }
    fn hide_from(&mut self, panel: Panel, sequence: u64) -> Vec<String> {
        // Compare the branch root once. A newer descendant snapshot is not
        // permission to survive its parent; only a reopened parent supersedes hide.
        if sequence <= self.path.presentations[panel.rank()] {
            return Vec::new();
        }
        if sequence > self.path.latest_depth_seq {
            self.path.latest_depth_seq = sequence;
        }
        self.invalidate_from(panel.rank(), sequence)
    }
    fn hide_panel_host(&mut self, panel: Panel) -> Option<String> {
        let host = self.hosts.get_mut(&panel)?;
        if !host.visible {
            return None;
        }
        host.visible = false;
        host.payload.revision += 1;
        Some(host.label.clone())
    }
}
fn hide_labels(app: &AppHandle, session: &str, labels: Vec<String>) -> Result<(), String> {
    for label in labels {
        if let Some(popup) = app.get_webview_window(&label) {
            let app_ui = app.clone();
            let session_ui = session.to_string();
            let target = popup.clone();
            popup
                .run_on_main_thread(move || {
                    let state = app_ui.state::<MenuState>();
                    let mut sessions = state.0.lock().unwrap_or_else(|e| e.into_inner());
                    let should_hide = match sessions.get_mut(&session_ui) {
                        None => true,
                        Some(entry) => match entry.hosts.iter_mut().find(|(_, h)| h.label == label) {
                            None => true,
                            Some((kind, host)) => {
                                if !entry.path.is_open(*kind) || !host.visible {
                                    host.visible = false;
                                    true
                                } else {
                                    false
                                }
                            }
                        },
                    };
                    drop(sessions);
                    if should_hide {
                        if let Err(error) = target.hide() {
                            log::error!("model menu hide: {error}");
                        }
                    }
                })
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
#[derive(Default)]
pub struct MenuState(Mutex<HashMap<String, Session>>);

fn owner(app: &AppHandle, caller: &WebviewWindow, session: &str) -> Result<String, String> {
    let state = app.state::<MenuState>();
    let sessions = state.0.lock().map_err(|e| e.to_string())?;
    let entry = sessions.get(session).ok_or("stale menu session")?;
    if caller.label() != entry.owner {
        return Err("menu command requires originating window".into());
    }
    Ok(entry.owner.clone())
}
fn close(app: &AppHandle, session: &str, notify: bool) {
    let entry = app
        .state::<MenuState>()
        .0
        .lock()
        .ok()
        .and_then(|mut state| state.remove(session));
    if let Some(entry) = entry {
        if notify {
            let _=app.emit_to(&entry.owner,"model-menu:action",json!({"session":session,"actionId":format!("dismiss-{session}"),"caller":entry.owner,"action":{"type":"model","panel":"model"}}));
        }
        log::info!(
            "model menu session disposed: {session}, hosts={}",
            entry.hosts.len()
        );
        for host in entry.hosts.into_values() {
            if let Some(window) = app.get_webview_window(&host.label) {
                let _ = window.hide();
                let cleanup = window.clone();
                let _ = window.run_on_main_thread(move || {
                    #[cfg(windows)]
                    crate::model_menu_material::disable(cleanup.label());
                    let _ = cleanup.destroy();
                });
            }
        }
    }
}

#[tauri::command]
pub async fn model_menu_begin(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
) -> Result<bool, String> {
    if !cfg!(windows) {
        return Ok(false);
    }
    if window.label().starts_with("model-")
        || session.len() > 64
        || !session
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("invalid menu owner/session".into());
    }
    let previous: Vec<String> = app
        .state::<MenuState>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .iter()
        .filter(|(_, s)| s.owner == window.label())
        .map(|(id, _)| id.clone())
        .collect();
    for id in previous {
        close(&app, &id, false);
    }
    app.state::<MenuState>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .insert(session.clone(), Session::new(window.label().into()));
    log::info!("model menu owner ready: {} / {session}", window.label());
    #[cfg(windows)]
    monitor_session(app.clone(), session);
    Ok(true)
}
#[tauri::command]
pub async fn model_menu_end(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
) -> Result<(), String> {
    log::info!("model menu owner end requested: {session}");
    // Idempotent cleanup also covers StrictMode setup/teardown and failed begin.
    if app
        .state::<MenuState>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(&session)
    {
        owner(&app, &window, &session)?;
        close(&app, &session, false);
    }
    Ok(())
}
#[tauri::command]
pub async fn model_menu_hide(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
    sequence: u64,
    panel: Panel,
) -> Result<(), String> {
    if owner(&app, &window, &session).is_err() {
        return Ok(());
    }
    let labels = {
        let state = app.state::<MenuState>();
        let mut sessions = state.0.lock().map_err(|e| e.to_string())?;
        sessions
            .get_mut(&session)
            .map(|entry| entry.hide_from(panel, sequence))
            .unwrap_or_default()
    };
    hide_labels(&app, &session, labels)?;
    Ok(())
}

// Desired placement is tested against the physical owner BEFORE monitor flipping.
fn desired(panel: Panel, anchor: Rect, w: f64, h: f64, gap: f64, top: bool, right: bool) -> Rect {
    let x = if panel == Panel::Model {
        if right {
            anchor.right - w
        } else {
            anchor.left
        }
    } else {
        anchor.right + gap
    };
    let y = if panel == Panel::Model {
        if top {
            anchor.top - h - gap * 2.
        } else {
            anchor.bottom + gap * 2.
        }
    } else {
        anchor.top
    };
    Rect {
        left: x,
        top: y,
        right: x + w,
        bottom: y + h,
    }
}
fn fit_monitor(
    panel: Panel,
    anchor: Rect,
    mut rect: Rect,
    work: Rect,
    gap: f64,
    top: bool,
) -> Rect {
    let w = (rect.right - rect.left)
        .min(work.right - work.left - 16.)
        .max(1.);
    let h = (rect.bottom - rect.top)
        .min(work.bottom - work.top - 16.)
        .max(1.);
    if panel != Panel::Model && rect.left + w > work.right - 8. {
        rect.left = anchor.left - w - gap;
    }
    if panel == Panel::Model && (rect.top < work.top + 8. || rect.top + h > work.bottom - 8.) {
        let other = if top {
            anchor.bottom + gap * 2.
        } else {
            anchor.top - h - gap * 2.
        };
        if other >= work.top + 8. && other + h <= work.bottom - 8. {
            rect.top = other;
        }
    }
    rect.left = rect
        .left
        .clamp(work.left + 8., (work.right - w - 8.).max(work.left + 8.));
    rect.top = rect
        .top
        .clamp(work.top + 8., (work.bottom - h - 8.).max(work.top + 8.));
    rect.right = rect.left + w;
    rect.bottom = rect.top + h;
    rect
}

#[tauri::command]
pub async fn model_menu_present(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
    sequence: u64,
    panel: Panel,
    active_depth: Option<usize>,
    anchor: Rect,
    caller: String,
    width: f64,
    height: f64,
    placement: String,
    align_right: bool,
    force_native: bool,
    keyboard: bool,
    focus_request: Option<String>,
    snapshot: Value,
) -> Result<bool, String> {
    owner(&app, &window, &session)?;
    if !anchor.valid() || !width.is_finite() || !height.is_finite() || width < 1. || height < 1. {
        return Err("invalid menu geometry".into());
    }
    let hidden = app
        .state::<MenuState>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .get_mut(&session)
        .ok_or("stale menu session")?
        .reserve_presentation(panel, sequence, active_depth)?;
    if !hidden.is_empty() {
        hide_labels(&app, &session, hidden)?;
    }
    #[cfg(not(windows))]
    {
        let _ = (
            panel,
            caller,
            placement,
            align_right,
            force_native,
            keyboard,
            focus_request,
            snapshot,
        );
        Ok(false)
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            present_windows(
                app,
                window,
                session,
                sequence,
                panel,
                anchor,
                caller,
                width,
                height,
                placement == "top",
                align_right,
                force_native,
                keyboard,
                focus_request,
                snapshot,
            )
        })
        .await
        .map_err(|e| format!("menu host task: {e}"))?
    }
}

#[cfg(windows)]
fn present_windows(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
    sequence: u64,
    panel: Panel,
    anchor: Rect,
    caller: String,
    width: f64,
    height: f64,
    top: bool,
    right: bool,
    force_native: bool,
    keyboard: bool,
    focus_request: Option<String>,
    snapshot: Value,
) -> Result<bool, String> {
    use tauri::{PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};
    let caller_allowed = {
        let state = app.state::<MenuState>();
        let sessions = state.0.lock().map_err(|e| e.to_string())?;
        let entry = sessions.get(&session).ok_or("stale menu session")?;
        entry.caller_allowed(panel, &caller)
    };
    if !caller_allowed {
        return Err("anchor caller outside menu chain".into());
    }
    let source = app
        .get_webview_window(&caller)
        .ok_or("anchor window missing")?;
    let origin = source
        .inner_position()
        .map_err(|e| format!("anchor client origin: {e}"))?;
    let scale = source
        .scale_factor()
        .map_err(|e| format!("anchor scale: {e}"))?;
    let anchor = Rect {
        left: origin.x as f64 + anchor.left * scale,
        top: origin.y as f64 + anchor.top * scale,
        right: origin.x as f64 + anchor.right * scale,
        bottom: origin.y as f64 + anchor.bottom * scale,
    };
    let (work, target_scale) = work_area(anchor)?;
    let proposed = desired(
        panel,
        anchor,
        width * target_scale,
        height * target_scale,
        4. * target_scale,
        top,
        right,
    );
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let frame = Rect {
        left: pos.x as f64,
        top: pos.y as f64,
        right: pos.x as f64 + size.width as f64,
        bottom: pos.y as f64 + size.height as f64,
    };
    if !force_native && frame.contains(proposed) {
        let stale_label = {
            let state = app.state::<MenuState>();
            let mut sessions = state.0.lock().map_err(|e| e.to_string())?;
            sessions
                .get_mut(&session)
                .and_then(|entry| entry.hide_panel_host(panel))
        };
        if let Some(label) = stale_label {
            hide_labels(&app, &session, vec![label])?;
        }
        return Ok(false);
    }
    let rect = fit_monitor(panel, anchor, proposed, work, 4. * target_scale, top);
    let physical = (
        ((rect.right - rect.left).round() as u32).max(1),
        ((rect.bottom - rect.top).round() as u32).max(1),
    );
    let (label, payload, operation) = {
        let state = app.state::<MenuState>();
        let mut sessions = state.0.lock().map_err(|e| e.to_string())?;
        let entry = sessions.get_mut(&session).ok_or("stale menu session")?;
        if !entry.is_open(panel) || entry.path.presentations[panel.rank()] != sequence {
            return Err("superseded menu request".into());
        }
        let host = entry.hosts.entry(panel).or_insert_with(|| Host {
            label: format!("model-menu-{session}-{}-popup", panel.name()),
            payload: Payload {
                session: session.clone(),
                panel,
                revision: 0,
                snapshot: Value::Null,
                focus: false,
            },
            painted: 0,
            visible: false,
            material_size: None,
            operation: Arc::new(Mutex::new(())),
            focus_token: None,
        });
        host.payload = Payload {
            session: session.clone(),
            panel,
            revision: host.payload.revision + 1,
            snapshot,
            focus: keyboard && (!host.visible || host.focus_token != focus_request),
        };
        (
            host.label.clone(),
            host.payload.clone(),
            host.operation.clone(),
        )
    };
    let revision = payload.revision;
    let _operation = operation.lock().map_err(|e| e.to_string())?;
    let material_changed = {
        let state = app.state::<MenuState>();
        let sessions = state.0.lock().map_err(|e| e.to_string())?;
        let entry = sessions
            .get(&session)
            .ok_or("menu closed before presentation")?;
        if !entry.can_show(panel, sequence, revision) {
            return Err("superseded menu presentation".into());
        }
        let host = entry
            .hosts
            .get(&panel)
            .ok_or("menu closed before presentation")?;
        host.material_size != Some(physical)
    };
    let new = app.get_webview_window(&label).is_none();
    let run = || -> Result<bool, String> {
        let popup = if new {
            log::info!("model menu {panel:?}: owner assignment / creation");
            let popup = WebviewWindowBuilder::new(&app, &label, WebviewUrl::default())
                .title(format!("Genie3D {} menu", panel.name()))
                .inner_size(width, height)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .skip_taskbar(true)
                .resizable(false)
                .minimizable(false)
                .maximizable(false)
                .focused(false)
                .visible(false)
                .owner(&window)
                .map_err(|e| format!("menu owner assignment: {e}"))?
                .on_page_load(|window, event| {
                    log::debug!("menu page load {}: {:?}", window.label(), event.event())
                })
                .on_navigation(|url| {
                    url.scheme() == "tauri"
                        || url.host_str() == Some("tauri.localhost")
                        || (cfg!(debug_assertions)
                            && matches!(url.host_str(), Some("127.0.0.1" | "localhost")))
                })
                .build()
                .map_err(|e| format!("menu popup creation: {e}"))?;
            log::info!(
                "model menu {panel:?}: HWND lookup {:?}",
                popup.hwnd().map_err(|e| format!("menu HWND: {e}"))?
            );
            popup
        } else {
            app.get_webview_window(&label)
                .ok_or("native menu disappeared")?
        };
        {
            let state = app.state::<MenuState>();
            let sessions = state.0.lock().map_err(|e| e.to_string())?;
            let still_valid = sessions
                .get(&session)
                .is_some_and(|entry| entry.can_show(panel, sequence, payload.revision));
            if !still_valid {
                drop(sessions);
                let _ = hide_labels(&app, &session, vec![label.clone()]);
                return Err("superseded menu presentation".into());
            }
        }
        popup
            .set_position(PhysicalPosition::new(
                rect.left.round() as i32,
                rect.top.round() as i32,
            ))
            .map_err(|e| format!("menu position: {e}"))?;
        popup
            .set_size(PhysicalSize::new(physical.0, physical.1))
            .map_err(|e| format!("menu size: {e}"))?;
        if !new {
            popup
                .emit_to(&label, "model-menu:snapshot", &payload)
                .map_err(|e| format!("menu snapshot: {e}"))?;
        }
        let start = Instant::now();
        loop {
            let state = app.state::<MenuState>();
            let sessions = state.0.lock().map_err(|e| e.to_string())?;
            let entry = sessions
                .get(&session)
                .ok_or("menu closed during readiness")?;
            if !entry.can_show(panel, sequence, payload.revision) {
                return Err("superseded menu presentation".into());
            }
            let host = entry
                .hosts
                .get(&panel)
                .ok_or("menu closed during readiness")?;
            if host.painted >= payload.revision {
                break;
            }
            drop(sessions);
            if start.elapsed() > Duration::from_secs(5) {
                return Err(format!(
                    "menu renderer paint readiness timeout: {panel:?} revision {}",
                    payload.revision
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        log::debug!(
            "model menu {panel:?}: renderer painted revision {}",
            payload.revision
        );
        let ui = popup.clone();
        let app_ui = app.clone();
        let session_ui = session.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        popup
            .run_on_main_thread(move || {
                let result = (|| {
                    let state = app_ui.state::<MenuState>();
                    {
                        let sessions = state.0.lock().map_err(|e| e.to_string())?;
                        let entry = sessions
                            .get(&session_ui)
                            .ok_or("menu closed before show")?;
                        if !entry.can_show(panel, sequence, payload.revision) {
                            drop(sessions);
                            let _ = ui.hide();
                            return Err("superseded menu show".into());
                        }
                    }
                    if material_changed {
                        crate::model_menu_material::prepare(&ui)?;
                    }
                    crate::model_menu_material::show(&ui)?;
                    if payload.focus {
                        ui.set_focus().map_err(|e| e.to_string())?;
                        // Window activation does not focus WebView2's input
                        // controller. Hover-created hosts start unfocused.
                        ui.as_ref().set_focus().map_err(|e| e.to_string())?;
                        crate::model_menu_material::restore_clip(&ui)?;
                    }
                    // Atomic post-show hierarchy verification: if an ancestor
                    // or this panel closed while Win32 prepare/show executed,
                    // hide immediately so no orphan can ever stay on screen.
                    let labels = {
                        let mut sessions = state.0.lock().map_err(|e| e.to_string())?;
                        let still_valid = sessions
                            .get(&session_ui)
                            .is_some_and(|entry| entry.can_show(panel, sequence, payload.revision));
                        if !still_valid {
                            if let Some(host) = sessions
                                .get_mut(&session_ui)
                                .and_then(|s| s.hosts.get_mut(&panel))
                            {
                                host.visible = false;
                            }
                            drop(sessions);
                            let _ = ui.hide();
                            return Err("superseded menu show".into());
                        }
                        let entry = sessions.get_mut(&session_ui).unwrap();
                        if let Some(host) = entry.hosts.get_mut(&panel) {
                            host.visible = true;
                        }
                        let mut hosts = entry
                            .hosts
                            .iter()
                            .filter(|(kind, h)| entry.is_open(**kind) && h.visible)
                            .collect::<Vec<_>>();
                        hosts.sort_by_key(|(kind, _)| kind.rank());
                        hosts
                            .into_iter()
                            .map(|(_, h)| h.label.clone())
                            .collect::<Vec<_>>()
                    };
                    for label in labels {
                        if let Some(host) = app_ui.get_webview_window(&label) {
                            crate::model_menu_material::raise(&host)?;
                        }
                    }
                    Ok::<_, String>(())
                })();
                let _ = tx.send(result);
            })
            .map_err(|e| format!("menu UI dispatch: {e}"))?;
        rx.recv_timeout(Duration::from_secs(5))
            .map_err(|e| format!("menu material/show readiness: {e}"))??;
        let state = app.state::<MenuState>();
        let mut sessions = state.0.lock().map_err(|e| e.to_string())?;
        let entry = sessions
            .get_mut(&session)
            .ok_or("menu closed after show")?;
        // Hide may run after the UI show but before this worker resumes. Never
        // mark a hidden host visible again from that obsolete completion.
        if !entry.can_show(panel, sequence, revision) {
            let label = entry.hosts.get(&panel).map(|h| h.label.clone());
            drop(sessions);
            if let Some(label) = label {
                let _ = hide_labels(&app, &session, vec![label]);
            }
            return Err("superseded menu completion".into());
        }
        let host = entry
            .hosts
            .get_mut(&panel)
            .ok_or("menu closed after show")?;
        host.material_size = Some(physical);
        if keyboard {
            host.focus_token = focus_request.clone();
        }
        Ok(true)
    };
    let result = run();
    if let Err(error) = &result {
        log::error!("model menu {panel:?}: {error}");
        let (destroyed, hide_orphan) = app
            .state::<MenuState>()
            .0
            .lock()
            .ok()
            .map(|mut sessions| {
                let Some(entry) = sessions.get_mut(&session) else {
                    return (None, Some(label.clone()));
                };
                if entry
                    .hosts
                    .get(&panel)
                    .is_some_and(|h| h.payload.revision == revision)
                {
                    (entry.hosts.remove(&panel), None)
                } else if !entry.is_open(panel) {
                    if let Some(host) = entry.hosts.get_mut(&panel) {
                        host.visible = false;
                    }
                    (None, Some(label.clone()))
                } else {
                    (None, None)
                }
            })
            .unwrap_or((None, None));
        if let Some(host) = destroyed {
            if let Some(popup) = app.get_webview_window(&host.label) {
                let cleanup = popup.clone();
                let _ = popup.run_on_main_thread(move || {
                    crate::model_menu_material::disable(cleanup.label());
                    let _ = cleanup.destroy();
                });
            }
        } else if let Some(orphan_label) = hide_orphan {
            let _ = hide_labels(&app, &session, vec![orphan_label]);
        }
    }
    result
}

#[tauri::command]
pub fn model_menu_ready(app: AppHandle, window: WebviewWindow) -> Result<Value, String> {
    let state = app.state::<MenuState>();
    let sessions = state.0.lock().map_err(|e| e.to_string())?;
    let host = sessions
        .values()
        .flat_map(|s| s.hosts.values())
        .find(|h| h.label == window.label())
        .ok_or("unowned menu renderer")?;
    log::debug!("model menu renderer ready: {}", window.label());
    serde_json::to_value(&host.payload).map_err(|e| e.to_string())
}
#[tauri::command]
pub fn model_menu_painted(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
    revision: u64,
) -> Result<(), String> {
    let state = app.state::<MenuState>();
    let mut sessions = state.0.lock().map_err(|e| e.to_string())?;
    let host = sessions
        .get_mut(&session)
        .and_then(|s| s.hosts.values_mut().find(|h| h.label == window.label()))
        .ok_or("stale menu paint")?;
    if revision == host.payload.revision {
        host.painted = revision;
    }
    Ok(())
}
#[tauri::command]
pub fn model_menu_action(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
    action_id: String,
    action: Value,
) -> Result<(), String> {
    let state = app.state::<MenuState>();
    let mut sessions = state.0.lock().map_err(|e| e.to_string())?;
    let entry = sessions.get_mut(&session).ok_or("stale menu action")?;
    let source = entry
        .hosts
        .iter()
        .find(|(p, h)| entry.is_open(**p) && h.label == window.label() && h.visible)
        .map(|(p, _)| *p)
        .ok_or("inactive menu source")?;
    let kind = action
        .get("type")
        .and_then(Value::as_str)
        .ok_or("missing menu action type")?;
    let target = action
        .get("panel")
        .and_then(Value::as_str)
        .ok_or("missing menu action panel")?;
    let valid = match kind {
        "open" => {
            (source == Panel::Model && target == "instructions")
                || (source == Panel::Instructions && target == "view")
        }
        "model" | "download" | "manager" | "trim" => source == Panel::Model && target == "model",
        "view" => source == Panel::View && target == "view",
        "enter" | "leave" | "back" => target == source.name(),
        _ => false,
    };
    if !valid || action_id.len() > 80 {
        return Err("invalid menu action".into());
    }
    if !entry.seen.insert(action_id.clone()) {
        return Ok(());
    }
    let owner = entry.owner.clone();
    drop(sessions);
    app.emit_to(
        owner,
        "model-menu:action",
        json!({"session":session,"actionId":action_id,"caller":window.label(),"action":action}),
    )
    .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn model_menu_focus(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
    panel: Panel,
    trigger: Panel,
) -> Result<(), String> {
    owner(&app, &window, &session)?;
    let label = app
        .state::<MenuState>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .get(&session)
        .filter(|s| s.is_open(panel))
        .and_then(|s| s.hosts.get(&panel))
        .filter(|h| h.visible)
        .map(|h| h.label.clone())
        .ok_or("focus host missing")?;
    let popup = app
        .get_webview_window(&label)
        .ok_or("focus window missing")?;
    popup.set_focus().map_err(|e| e.to_string())?;
    popup.as_ref().set_focus().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    crate::model_menu_material::restore_clip(&popup)?;
    popup
        .eval(format!(
            "document.querySelector('[data-menu-trigger=\"{}\"]')?.focus()",
            trigger.name()
        ))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn model_menu_focus_owner(
    app: AppHandle,
    window: WebviewWindow,
    session: String,
) -> Result<(), String> {
    owner(&app, &window, &session)?;
    window.set_focus().map_err(|e| e.to_string())?;
    window.as_ref().set_focus().map_err(|e| e.to_string())
}

pub fn owner_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label().starts_with("model-menu-") && matches!(event, tauri::WindowEvent::Destroyed) {
        #[cfg(windows)]
        crate::model_menu_material::disable(window.label());
        let app = window.app_handle();
        let ids = app
            .state::<MenuState>()
            .0
            .lock()
            .map(|s| {
                s.iter()
                    .filter(|(_, s)| s.hosts.values().any(|h| h.label == window.label()))
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for id in ids {
            log::info!("model menu owner event dismissal: {id}, {event:?}");
            close(app, &id, true);
        }
    }
    #[cfg(windows)]
    if window.label().starts_with("model-menu-") && matches!(event, tauri::WindowEvent::Focused(_))
    {
        if let Some(popup) = window.app_handle().get_webview_window(window.label()) {
            if let Err(error) = crate::model_menu_material::restore_clip(&popup) {
                log::error!("menu focus clip: {error}");
            }
        }
    }
    if matches!(
        event,
        tauri::WindowEvent::Moved(_)
            | tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. }
            | tauri::WindowEvent::CloseRequested { .. }
            | tauri::WindowEvent::Destroyed
    ) {
        let app = window.app_handle();
        let ids = app
            .state::<MenuState>()
            .0
            .lock()
            .map(|s| {
                s.iter()
                    .filter(|(_, s)| s.owner == window.label())
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for id in ids {
            close(app, &id, true);
        }
    }
}

pub fn owner_navigation(app: &AppHandle, label: &str) {
    let ids = app
        .state::<MenuState>()
        .0
        .lock()
        .map(|s| {
            s.iter()
                .filter(|(_, s)| s.owner == label)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for id in ids {
        log::info!("model menu navigation dismissal: {id}, {label}");
        close(app, &id, true);
    }
}

#[cfg(windows)]
mod win {
    use super::Rect;
    #[repr(C)]
    #[derive(Default)]
    pub struct NativeRect {
        pub left: i32,
        pub top: i32,
        pub right: i32,
        pub bottom: i32,
    }
    #[repr(C)]
    pub struct MonitorInfo {
        pub size: u32,
        pub monitor: NativeRect,
        pub work: NativeRect,
        pub flags: u32,
    }
    #[repr(C)]
    #[derive(Default)]
    pub struct Point {
        pub x: i32,
        pub y: i32,
    }
    #[link(name = "user32")]
    extern "system" {
        pub fn MonitorFromRect(rect: *const NativeRect, flags: u32) -> isize;
        pub fn GetMonitorInfoW(monitor: isize, info: *mut MonitorInfo) -> i32;
        pub fn GetForegroundWindow() -> isize;
        pub fn GetAncestor(window: isize, flags: u32) -> isize;
        pub fn GetAsyncKeyState(key: i32) -> i16;
        pub fn GetCursorPos(point: *mut Point) -> i32;
        pub fn GetWindowRect(window: isize, rect: *mut NativeRect) -> i32;
        pub fn IsIconic(window: isize) -> i32;
        pub fn IsWindowVisible(window: isize) -> i32;
    }
    #[link(name = "shcore")]
    extern "system" {
        pub fn GetDpiForMonitor(monitor: isize, kind: i32, x: *mut u32, y: *mut u32) -> i32;
    }
    impl From<NativeRect> for Rect {
        fn from(r: NativeRect) -> Self {
            Self {
                left: r.left as f64,
                top: r.top as f64,
                right: r.right as f64,
                bottom: r.bottom as f64,
            }
        }
    }
}
#[cfg(windows)]
fn work_area(anchor: Rect) -> Result<(Rect, f64), String> {
    use win::*;
    let rect = NativeRect {
        left: anchor.left.floor() as i32,
        top: anchor.top.floor() as i32,
        right: anchor.right.ceil() as i32,
        bottom: anchor.bottom.ceil() as i32,
    };
    let monitor = unsafe { MonitorFromRect(&rect, 2) };
    let mut info = MonitorInfo {
        size: std::mem::size_of::<MonitorInfo>() as u32,
        monitor: NativeRect::default(),
        work: NativeRect::default(),
        flags: 0,
    };
    if monitor == 0 || unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
        return Err(format!(
            "anchor monitor work area: {}",
            std::io::Error::last_os_error()
        ));
    }
    let (mut x, mut y) = (96, 96);
    let result = unsafe { GetDpiForMonitor(monitor, 0, &mut x, &mut y) };
    if result < 0 {
        return Err(format!("anchor monitor DPI: {result:#x}"));
    }
    Ok((info.work.into(), x as f64 / 96.))
}
#[cfg(windows)]
fn monitor_session(app: AppHandle, session: String) {
    std::thread::spawn(move || {
        use win::*;
        let mut previous_down = unsafe { GetAsyncKeyState(1) < 0 || GetAsyncKeyState(2) < 0 };
        let mut outside_since: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_millis(30));
            let (owner_label, open_depth, host_entries) = {
                let state = app.state::<MenuState>();
                let sessions = match state.0.lock() {
                    Ok(s) => s,
                    Err(_) => return,
                };
                let Some(entry) = sessions.get(&session) else {
                    return;
                };
                let mut hosts = entry
                    .hosts
                    .iter()
                    .map(|(kind, h)| (*kind, h.label.clone(), h.visible))
                    .collect::<Vec<_>>();
                hosts.sort_by_key(|(kind, _, _)| kind.rank());
                (entry.owner.clone(), entry.path.open_depth, hosts)
            };
            // Runtime Cascade Hierarchy watchdog: any visible native host whose
            // rank is outside `open_depth` (or whose visible native parent is
            // hidden at the OS level) is an orphan and must be hidden at once.
            let mut missing_native_parent = false;
            let mut orphan_labels = Vec::new();
            let mut labels = vec![owner_label];
            for (kind, label, expected_visible) in host_entries {
                let visible_os = app
                    .get_webview_window(&label)
                    .and_then(|w| w.hwnd().ok())
                    .is_some_and(|h| unsafe { IsWindowVisible(h.0 as isize) != 0 });
                let authorized = kind.rank() < open_depth;
                if authorized && expected_visible && !visible_os {
                    missing_native_parent = true;
                }
                if (!authorized || missing_native_parent) && visible_os {
                    log::warn!(
                        "model menu hierarchy watchdog hid orphan {kind:?} (open_depth={open_depth}, missing_native_parent={missing_native_parent}): {label}"
                    );
                    orphan_labels.push(label);
                } else if authorized {
                    labels.push(label);
                }
            }
            if !orphan_labels.is_empty() {
                if let Ok(mut sessions) = app.state::<MenuState>().0.lock() {
                    if let Some(entry) = sessions.get_mut(&session) {
                        for orphan in &orphan_labels {
                            if let Some((_, host)) =
                                entry.hosts.iter_mut().find(|(_, h)| h.label == *orphan)
                            {
                                host.visible = false;
                            }
                        }
                    }
                }
                let _ = hide_labels(&app, &session, orphan_labels);
            }
            let windows: Vec<isize> = labels
                .iter()
                .filter_map(|l| app.get_webview_window(l))
                .filter_map(|w| w.hwnd().ok().map(|h| h.0 as isize))
                .collect();
            let foreground = unsafe { GetAncestor(GetForegroundWindow(), 2) }; // GA_ROOT, no root-owner conflation.
                                                                               // Activation can briefly report zero or the previous popup while
                                                                               // Windows destroys/replaces a host. Only a stable foreign root is
                                                                               // application deactivation; zero is not evidence of another app.
            let foreign = foreground != 0 && !windows.contains(&foreground);
            if foreign {
                outside_since.get_or_insert_with(Instant::now);
            } else {
                outside_since = None;
            }
            let mut dismiss = windows
                .first()
                .is_none_or(|owner| unsafe { IsIconic(*owner) != 0 })
                || outside_since.is_some_and(|since| since.elapsed() >= Duration::from_millis(120));
            let down = unsafe { GetAsyncKeyState(1) < 0 || GetAsyncKeyState(2) < 0 };
            if down && !previous_down {
                let mut point = Point::default();
                if unsafe { GetCursorPos(&mut point) } != 0 {
                    let within = windows.iter().any(|hwnd| {
                        let mut r = NativeRect::default();
                        (unsafe {
                            IsWindowVisible(*hwnd) != 0 && GetWindowRect(*hwnd, &mut r) != 0
                        }) && point.x >= r.left
                            && point.x < r.right
                            && point.y >= r.top
                            && point.y < r.bottom
                    });
                    dismiss |= !within;
                }
            }
            previous_down = down;
            if dismiss {
                log::info!("model menu native dismissal: {session}, foreground={foreground:#x}, chain={windows:?}, foreign={foreign}, mouse_down={down}, previous_down={previous_down}");
                close(&app, &session, true);
                return;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn test_host(panel: Panel, visible: bool, revision: u64) -> Host {
        Host {
            label: format!("model-menu-test-{}-popup", panel.name()),
            payload: Payload {
                session: "test".into(),
                panel,
                revision,
                snapshot: Value::Null,
                focus: false,
            },
            painted: revision,
            visible,
            material_size: None,
            operation: Arc::new(Mutex::new(())),
            focus_token: None,
        }
    }
    #[test]
    fn delayed_requests_cannot_supersede_the_active_presentation() {
        let mut session = Session::new("main".into());
        assert!(session.reserve_presentation(Panel::Model, 2, Some(1)).is_ok());
        assert!(session.reserve_presentation(Panel::Model, 1, Some(1)).is_err());
        assert!(session.reserve_presentation(Panel::Model, 2, Some(1)).is_err());
        assert_eq!(session.path.presentations[Panel::Model.rank()], 2);
        assert!(session.reserve_presentation(Panel::Instructions, 3, Some(2)).is_ok());
        assert!(session.reserve_presentation(Panel::Model, 4, Some(2)).is_ok());
        assert_eq!(session.path.presentations[Panel::Model.rank()], 4);
    }
    #[test]
    fn hide_invalidates_uncreated_children_and_stale_hides_cannot_win() {
        let mut session = Session::new("main".into());
        session.reserve_presentation(Panel::Model, 1, Some(1)).unwrap();
        session.reserve_presentation(Panel::Instructions, 2, Some(2)).unwrap();
        session.reserve_presentation(Panel::View, 3, Some(3)).unwrap();
        assert!(session.hide_from(Panel::Instructions, 4).is_empty());
        assert_eq!(session.path.presentations[Panel::Model.rank()], 1);
        assert!(session.reserve_presentation(Panel::View, 3, Some(3)).is_err());
        assert!(session.reserve_presentation(Panel::Instructions, 2, Some(2)).is_err());
        session.reserve_presentation(Panel::Instructions, 5, Some(2)).unwrap();
        session.reserve_presentation(Panel::View, 6, Some(3)).unwrap();
        session.hide_from(Panel::Instructions, 4);
        assert_eq!(session.path.presentations[Panel::Instructions.rank()], 5);
        assert_eq!(session.path.presentations[Panel::View.rank()], 6);
    }
    #[test]
    fn hiding_parent_also_hides_a_newer_child_presentation() {
        let mut session = Session::new("main".into());
        for (panel, sequence, depth) in [
            (Panel::Model, 1, 1),
            (Panel::Instructions, 2, 2),
            (Panel::View, 5, 3),
        ] {
            session.reserve_presentation(panel, sequence, Some(depth)).unwrap();
            session.hosts.insert(panel, test_host(panel, true, 1));
        }
        // A child snapshot refresh arrived before an older parent-close IPC.
        let hidden = session.hide_from(Panel::Instructions, 4);
        assert_eq!(hidden.len(), 2);
        assert!(session.hosts[&Panel::Model].visible);
        assert!(!session.hosts[&Panel::Instructions].visible);
        assert!(!session.hosts[&Panel::View].visible, "View must never outlive Instructions");
        assert!(
            session.reserve_presentation(Panel::View, 6, Some(3)).is_err(),
            "a delayed child cannot reopen a closed branch"
        );
        session.reserve_presentation(Panel::Instructions, 7, Some(2)).unwrap();
        assert!(session.reserve_presentation(Panel::View, 8, Some(3)).is_ok());
    }
    #[test]
    fn pending_children_cannot_survive_parent_close_or_reopen_it() {
        let mut session = Session::new("main".into());
        assert!(session.reserve_presentation(Panel::View, 1, Some(3)).is_err());
        session.reserve_presentation(Panel::Model, 2, Some(1)).unwrap();
        session.reserve_presentation(Panel::Instructions, 3, Some(2)).unwrap();
        session.reserve_presentation(Panel::View, 6, Some(3)).unwrap();
        session.hide_from(Panel::Instructions, 5);
        assert_eq!(session.path.open_depth, 1);
        assert!(session.is_open(Panel::Model));
        assert!(!session.is_open(Panel::Instructions));
        assert!(!session.is_open(Panel::View));
        assert!(session.reserve_presentation(Panel::View, 7, Some(3)).is_err());
        session.reserve_presentation(Panel::Instructions, 8, Some(2)).unwrap();
        session.reserve_presentation(Panel::View, 9, Some(3)).unwrap();
        session.hide_from(Panel::Instructions, 5);
        assert_eq!(session.path.open_depth, 3, "a stale hide cannot close a reopened parent");
        session.hide_from(Panel::Model, 10);
        assert_eq!(session.path.open_depth, 0);
        assert!(session.reserve_presentation(Panel::Instructions, 11, Some(2)).is_err());
        assert!(session.reserve_presentation(Panel::View, 12, Some(3)).is_err());
    }
    #[test]
    fn reopen_parent_arriving_before_older_hide_still_hides_orphaned_view() {
        // Exact out-of-order IPC reproduction:
        // 1. Model (contained) -> Instructions (contained) -> View (native, visible)
        // 2. Owner trims Instructions (seq 7) and immediately reopens Instructions (seq 9, depth 2)
        // 3. Present(Instructions, seq 9, depth 2) arrives in Rust BEFORE hide(Instructions, seq 7).
        let mut session = Session::new("main".into());
        session.reserve_presentation(Panel::Model, 4, Some(3)).unwrap();
        session.reserve_presentation(Panel::Instructions, 5, Some(3)).unwrap();
        session.reserve_presentation(Panel::View, 6, Some(3)).unwrap();
        session.hosts.insert(Panel::View, test_host(Panel::View, true, 1));

        let hidden = session
            .reserve_presentation(Panel::Instructions, 9, Some(2))
            .unwrap();
        assert_eq!(
            hidden,
            vec!["model-menu-test-view-popup".to_string()],
            "shrinking active_depth must immediately hide View even before hide(seq 7) arrives"
        );
        assert_eq!(session.path.open_depth, 2);
        assert!(!session.is_open(Panel::View));
        assert!(!session.hosts[&Panel::View].visible);
        assert!(!session.can_show(Panel::View, 6, 1));

        // Now the older hide(Instructions, 7) arrives out of order: it must not close reopened Instructions.
        assert!(session.hide_from(Panel::Instructions, 7).is_empty());
        assert_eq!(session.path.open_depth, 2);
        assert!(session.is_open(Panel::Instructions));
        assert!(!session.is_open(Panel::View));
    }
    #[test]
    fn stale_shallower_parent_refresh_cannot_truncate_newer_child_branch() {
        let mut session = Session::new("main".into());
        session.reserve_presentation(Panel::Model, 1, Some(1)).unwrap();
        session.reserve_presentation(Panel::Instructions, 2, Some(2)).unwrap();
        session.reserve_presentation(Panel::View, 6, Some(3)).unwrap();
        session.hosts.insert(Panel::View, test_host(Panel::View, true, 1));

        // A delayed Model refresh (seq 4, active_depth 2) arrives after View (seq 6, active_depth 3).
        let hidden = session.reserve_presentation(Panel::Model, 4, Some(2)).unwrap();
        assert!(hidden.is_empty());
        assert_eq!(session.path.open_depth, 3);
        assert!(session.is_open(Panel::View));
        assert!(session.hosts[&Panel::View].visible);
    }
    #[test]
    fn can_show_rejects_in_flight_view_after_parent_hide_eliminating_show_race() {
        let mut session = Session::new("main".into());
        session.reserve_presentation(Panel::Model, 1, Some(1)).unwrap();
        session.reserve_presentation(Panel::Instructions, 2, Some(2)).unwrap();
        session.reserve_presentation(Panel::View, 3, Some(3)).unwrap();
        session.hosts.insert(Panel::View, test_host(Panel::View, false, 1));
        assert!(session.can_show(Panel::View, 3, 1));

        // Hide arrives while present_windows(View) is in prepare/show on the main thread.
        let labels = session.hide_from(Panel::Instructions, 4);
        assert_eq!(labels, vec!["model-menu-test-view-popup".to_string()]);
        assert!(!session.can_show(Panel::View, 3, 1));
        assert!(!session.is_open(Panel::View));
        assert_eq!(session.hosts[&Panel::View].payload.revision, 2);
    }
    #[test]
    fn caller_validation_requires_direct_open_parent() {
        let mut session = Session::new("main".into());
        session.reserve_presentation(Panel::Model, 1, Some(1)).unwrap();
        session.hosts.insert(Panel::Model, test_host(Panel::Model, true, 1));
        assert!(session.caller_allowed(Panel::Model, "main"));
        assert!(session.caller_allowed(Panel::Instructions, "model-menu-test-model-popup"));
        // View cannot open directly from Model or owner while Instructions is closed.
        assert!(!session.caller_allowed(Panel::View, "main"));
        assert!(!session.caller_allowed(Panel::View, "model-menu-test-model-popup"));

        // Contained Instructions opens -> owner is allowed caller for View, Model host is NOT.
        session.reserve_presentation(Panel::Instructions, 2, Some(2)).unwrap();
        assert!(session.caller_allowed(Panel::View, "main"));
        assert!(!session.caller_allowed(Panel::View, "model-menu-test-model-popup"));

        // Native Instructions opens -> only Instructions host is allowed caller for View.
        session
            .hosts
            .insert(Panel::Instructions, test_host(Panel::Instructions, true, 1));
        assert!(session.caller_allowed(Panel::View, "model-menu-test-instructions-popup"));
        assert!(!session.caller_allowed(Panel::View, "main"));
    }
    #[test]
    fn contained_switch_hides_previous_native_host() {
        let mut session = Session::new("main".into());
        session.reserve_presentation(Panel::Model, 1, Some(1)).unwrap();
        session.hosts.insert(Panel::Model, test_host(Panel::Model, true, 1));
        let hidden = session.hide_panel_host(Panel::Model);
        assert_eq!(hidden.as_deref(), Some("model-menu-test-model-popup"));
        assert!(!session.hosts[&Panel::Model].visible);
        assert_eq!(session.hosts[&Panel::Model].payload.revision, 2);
    }
    #[test]
    fn escape_is_decided_before_monitor_flip() {
        let a = Rect {
            left: 850.,
            top: 400.,
            right: 894.,
            bottom: 444.,
        };
        let p = desired(Panel::Instructions, a, 220., 104., 4., false, false);
        assert!(!Rect {
            left: 0.,
            top: 0.,
            right: 900.,
            bottom: 700.
        }
        .contains(p));
        assert!(Rect {
            left: 0.,
            top: 0.,
            right: 1920.,
            bottom: 1040.
        }
        .contains(p));
    }
    #[test]
    fn negative_monitor_flips_and_respects_taskbar_work_area() {
        let work = Rect {
            left: -1920.,
            top: -200.,
            right: 0.,
            bottom: 840.,
        };
        let a = Rect {
            left: -80.,
            top: 780.,
            right: -20.,
            bottom: 824.,
        };
        let p = fit_monitor(
            Panel::View,
            a,
            desired(Panel::View, a, 216., 260., 4., false, false),
            work,
            4.,
            false,
        );
        assert!(p.right < a.left);
        assert!(work.contains(p));
        assert_eq!(p.bottom, 832.);
    }
    #[test]
    fn oversized_panel_scrolls_only_at_monitor_limit() {
        let work = Rect {
            left: 0.,
            top: 0.,
            right: 800.,
            bottom: 600.,
        };
        let a = Rect {
            left: 20.,
            top: 500.,
            right: 60.,
            bottom: 544.,
        };
        let p = fit_monitor(
            Panel::Model,
            a,
            desired(Panel::Model, a, 248., 1000., 4., true, false),
            work,
            4.,
            true,
        );
        assert_eq!(p.bottom - p.top, 584.);
        assert!(work.contains(p));
    }
}
