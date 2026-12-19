use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Emitter};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnchorRect {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmenuPayload {
    pub menu_type: String,
    pub view_mode: Option<String>,
}

fn window_label_for_type(menu_type: &str) -> &'static str {
    match menu_type {
        "tooltip" => "model-tooltip-popup",
        "view" => "model-view-popup",
        _ => "model-instructions-popup",
    }
}

pub fn get_or_create_popup(app: &AppHandle, menu_type: &str) -> Result<WebviewWindow, String> {
    if app.state::<crate::backend_manager::BackendManager>().is_shutting_down() {
        return Err("Application is shutting down".into());
    }
    let label = window_label_for_type(menu_type);
    if let Some(window) = app.get_webview_window(label) {
        return Ok(window);
    }

    let url = WebviewUrl::default();
    let default_width = if menu_type == "view" { 165.0 } else { 175.0 };
    let default_height = if menu_type == "view" { 182.0 } else { 76.0 };

    let builder = WebviewWindowBuilder::new(app, label, url)
        .title(if menu_type == "view" { "Genie 3D View" } else { "Genie 3D Instructions" })
        .inner_size(default_width, default_height)
        .decorations(false)
        .resizable(false)
        .shadow(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .visible(false);

    #[cfg(not(target_os = "macos"))]
    let builder = builder.transparent(true);
    let builder = if menu_type == "tooltip" { builder.focused(false).focusable(false) } else { builder };
    let window = builder.build().map_err(|e| format!("Failed to create popup window ({label}): {e}"))?;

    if menu_type == "tooltip" { let _ = window.set_ignore_cursor_events(true); }
    Ok(window)
}

#[tauri::command]
pub async fn show_desktop_submenu(
    app: AppHandle,
    anchor: AnchorRect,
    menu_type: String,
    view_mode: Option<String>,
    caller_window: Option<String>,
    content_width: Option<f64>,
    content_height: Option<f64>,
) -> Result<(), String> {
    let caller_label = caller_window.as_deref().unwrap_or("main");
    let caller_window_obj = app
        .get_webview_window(caller_label)
        .or_else(|| app.get_webview_window("main"))
        .or_else(|| app.webview_windows().into_values().next())
        .ok_or_else(|| format!("Caller window '{caller_label}' and any active window not found"))?;

    let popup = get_or_create_popup(&app, &menu_type)?;

    let scale_factor = caller_window_obj.scale_factor().unwrap_or(1.0);
    let caller_pos = caller_window_obj.outer_position().unwrap_or_default();

    let logical_w = content_width.unwrap_or(if menu_type == "view" { 165.0 } else { 175.0 });
    let logical_h = content_height.unwrap_or(if menu_type == "view" { 182.0 } else { 76.0 });

    let popup_phys_w = (logical_w * scale_factor).round() as u32;
    let popup_phys_h = (logical_h * scale_factor).round() as u32;

    let gap = (4.0 * scale_factor).round() as i32;

    // Anchor coordinates in physical screen space
    let anchor_phys_left = caller_pos.x + (anchor.left * scale_factor).round() as i32;
    let anchor_phys_right = caller_pos.x + (anchor.right * scale_factor).round() as i32;
    let anchor_phys_top = caller_pos.y + (anchor.top * scale_factor).round() as i32;
    let anchor_phys_bottom = caller_pos.y + (anchor.bottom * scale_factor).round() as i32;

    let (normal_x, normal_y) = if menu_type == "tooltip" {
        if anchor.left < 70.0 {
            // Left tool rail: place tooltip to the right, centered vertically
            let x = anchor_phys_right + gap;
            let y = anchor_phys_top + ((anchor_phys_bottom - anchor_phys_top - popup_phys_h as i32) / 2);
            (x, y)
        } else {
            // Top bars and general content: place tooltip centered below anchor
            let anchor_center_x = (anchor_phys_left + anchor_phys_right) / 2;
            let x = anchor_center_x - (popup_phys_w as i32 / 2);
            let y = anchor_phys_bottom + gap;
            (x, y)
        }
    } else {
        // Default: cascade to the right
        let x = anchor_phys_right + gap;
        let y = anchor_phys_top - (2.0 * scale_factor).round() as i32;
        (x, y)
    };

    // Determine monitor work area (available screen area excluding taskbar)
    let (mut target_x, mut target_y) = (normal_x, normal_y);

    if let Ok(Some(monitor)) = caller_window_obj.current_monitor() {
        let work_pos = monitor.position();
        let work_size = monitor.size();
        let work_right = work_pos.x + work_size.width as i32;
        let work_bottom = work_pos.y + work_size.height as i32;

        // Only flip left when crossing the monitor's usable right work area boundary
        if normal_x + popup_phys_w as i32 > work_right {
            target_x = anchor_phys_left - popup_phys_w as i32 - gap;
        }

        // Clamp horizontally so it doesn't fall off the left edge
        if target_x < work_pos.x {
            target_x = work_pos.x + (4.0 * scale_factor).round() as i32;
        }

        // Clamp vertically to stay within monitor work area
        if target_y + popup_phys_h as i32 > work_bottom {
            target_y = work_bottom - popup_phys_h as i32 - (8.0 * scale_factor).round() as i32;
        }
        if target_y < work_pos.y {
            target_y = work_pos.y + (8.0 * scale_factor).round() as i32;
        }
    }

    popup.set_size(PhysicalSize::new(popup_phys_w, popup_phys_h))
        .map_err(|e| e.to_string())?;
    popup.set_position(PhysicalPosition::new(target_x, target_y))
        .map_err(|e| e.to_string())?;

    // Send payload to popup webview
    let payload = SubmenuPayload { menu_type, view_mode };
    if payload.menu_type == "tooltip" {
        *app.state::<TooltipState>().0.lock().unwrap() = payload.view_mode.clone();
    }
    let _ = popup.emit("desktop-submenu:update", payload);

    popup.show().map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
pub fn hide_desktop_submenu(app: AppHandle, menu_type: Option<String>) -> Result<(), String> {
    match menu_type.as_deref() {
        Some("tooltip") => {
            *app.state::<TooltipState>().0.lock().unwrap() = None;
            if let Some(popup) = app.get_webview_window("model-tooltip-popup") { let _ = popup.hide(); }
        }
        Some("view") => {
            if let Some(popup) = app.get_webview_window("model-view-popup") {
                let _ = popup.hide();
            }
        }
        Some("instructions") => {
            if let Some(popup) = app.get_webview_window("model-instructions-popup") {
                let _ = popup.hide();
            }
            if let Some(popup) = app.get_webview_window("model-view-popup") {
                let _ = popup.hide();
            }
        }
        _ => {
            if let Some(popup) = app.get_webview_window("model-instructions-popup") {
                let _ = popup.hide();
            }
            if let Some(popup) = app.get_webview_window("model-view-popup") {
                let _ = popup.hide();
            }
            if let Some(popup) = app.get_webview_window("model-submenu-popup") {
                let _ = popup.hide();
            }
        }
    }
    Ok(())
}

#[derive(Default)]
pub struct TooltipState(pub std::sync::Mutex<Option<String>>);

#[tauri::command]
pub fn desktop_tooltip_text(app: AppHandle) -> Option<String> {
    app.state::<TooltipState>().0.lock().unwrap().clone()
}
