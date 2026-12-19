use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, State,
};

pub mod backend_manager;
pub mod lifecycle_trace;
pub mod desktop_popup;
mod model_menu;
#[cfg(windows)]
mod model_menu_material;
pub mod mesh_ops;
pub mod modeling_sdf;
pub mod modeling_geom;
pub mod native_dialogs;
pub mod slicer_manager;
pub mod window_manager;
pub mod hardware_monitor;
pub mod genie_link;
pub mod companion_direct;
pub mod companion_network;
pub mod companion_identity;
mod frontend_startup;
mod native_clipboard;
mod windows_notifications;
#[cfg(target_os = "windows")]
mod renderer_recovery;
mod fbx_export;
mod creative_handoff;

struct HeadlessBackgroundState {
    enabled: AtomicBool,
}

impl Default for HeadlessBackgroundState {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(true),
        }
    }
}

#[tauri::command]
fn set_headless_background_enabled(state: State<'_, HeadlessBackgroundState>, enabled: bool) {
    state.enabled.store(enabled, Ordering::Relaxed);
}

#[cfg(all(target_os = "macos", feature = "mac-remote-client"))]
#[tauri::command]
async fn save_remote_glb(request: tauri::ipc::Request<'_>) -> Result<bool, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("The received file is not a binary GLB.".into());
    };
    if bytes.len() < 12 || bytes.len() > 32 * 1024 * 1024 || !bytes.starts_with(b"glTF") {
        return Err("The received file is not a valid GLB.".into());
    }
    let name = request.headers().get("x-genie-filename")
        .and_then(|header| header.to_str().ok())
        .filter(|value| value.ends_with(".glb") && value.len() <= 80
            && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')))
        .unwrap_or("model.glb");
    let target = rfd::AsyncFileDialog::new()
        .set_file_name(name)
        .add_filter("GLB", &["glb"])
        .save_file()
        .await;
    if let Some(target) = target {
        target.write(bytes).await.map_err(|error| error.to_string())?;
        return Ok(true);
    }
    Ok(false)
}

#[cfg(all(target_os = "macos", feature = "mac-remote-client"))]
fn checking_remote_window() -> bool {
    std::env::args().any(|arg| arg == "--verify-remote-window")
}

#[cfg(all(target_os = "macos", feature = "mac-remote-client"))]
#[tauri::command]
fn report_remote_window(ready: bool, app: tauri::AppHandle) {
    if checking_remote_window() {
        println!("Remote workspace WebView, Web Crypto and bundled Inter ready: {ready}");
        app.exit(if ready { 0 } else { 1 });
    }
}

#[cfg(all(target_os = "macos", feature = "mac-remote-client"))]
pub fn run() {
    tauri::Builder::default()
        .on_page_load(|view, payload| {
            if checking_remote_window()
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
            {
                let _ = view.eval(r#"
                    const started = performance.now();
                    let bundledFontReady = false;
                    void document.fonts.load('650 21px Inter', 'Connect to Genie 3D').then(faces => {
                      bundledFontReady = faces.some(face => face.family === 'Inter' && face.status === 'loaded');
                    }).catch(() => {});
                    const probe = setInterval(() => {
                      const ready = !!document.querySelector('.mac-remote') && !!window.crypto?.subtle && bundledFontReady;
                      if (ready || performance.now() - started > 12000) {
                        clearInterval(probe);
                        void window.__TAURI_INTERNALS__.invoke('report_remote_window', {ready});
                      }
                    }, 100);
                "#);
            }
        })
        .invoke_handler(tauri::generate_handler![save_remote_glb, report_remote_window])
        .run(tauri::generate_context!())
        .expect("error while running the Genie 3D remote workspace");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[cfg(not(all(target_os = "macos", feature = "mac-remote-client")))]
pub fn run() {
    #[cfg(target_os = "windows")]
    {
        windows_notifications::init_app_user_model_id();
        let mut args_list = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        for flag in [
            "--force-color-profile=srgb",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
        ] {
            if !args_list.contains(flag) {
                args_list = if args_list.is_empty() {
                    flag.to_string()
                } else {
                    format!("{args_list} {flag}")
                };
            }
        }
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", args_list);
    }
    lifecycle_trace::record("process-entry");
    let context = tauri::generate_context!();
    if !frontend_startup::ensure_frontend(tauri::is_dev(), context.config().build.dev_url.as_ref()) {
        return;
    }
    let backend_manager = backend_manager::BackendManager::new();
    let shutdown_manager = backend_manager.clone();
    let window_shutdown_manager = backend_manager.clone();
    let hardware_monitor = hardware_monitor::HardwareMonitorState::new();
    let hardware_stats_arc = hardware_monitor.stats_arc();

    let builder = tauri::Builder::default();
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(
        tauri_plugin_snap_layout::init()
            .button_id("titlebar-maximize-btn")
            .build(),
    );
    builder
        .manage(backend_manager.clone())
        .manage(desktop_popup::TooltipState::default())
        .manage(model_menu::MenuState::default())
        .manage(window_manager::ProjectDirtyState::default())
        .manage(window_manager::RendererRecoveryState::default())
        .manage(hardware_monitor)
        .manage(genie_link::GenieLinkState::default())
        .manage(companion_direct::DirectState::default())
        .manage(HeadlessBackgroundState::default())
        .on_page_load(|webview,payload| {
            if matches!(payload.event(),tauri::webview::PageLoadEvent::Started) {
                model_menu::owner_navigation(webview.app_handle(),webview.label());
            }
        })
        .on_window_event(move |window, event| {
            model_menu::owner_event(window,event);
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if window_shutdown_manager.is_shutting_down() {
                        return;
                    }
                    if let Some(bg) = window.try_state::<HeadlessBackgroundState>() {
                        if bg.enabled.load(Ordering::Relaxed) {
                            let _ = window.hide();
                            let _ = window.emit("window-hidden-headless", ());
                            return;
                        }
                    }
                    #[cfg(target_os = "windows")]
                    if renderer_recovery::request_close(window.app_handle()) { return; }
                    if let Some(dirty_state) = window.try_state::<window_manager::ProjectDirtyState>() {
                        if dirty_state.0.load(std::sync::atomic::Ordering::Relaxed) {
                            window_manager::activate_window(window);
                        }
                    } else {
                        window_manager::activate_window(window);
                    }
                    let _ = window.emit("window-close-requested", ());
                }
            }
        })
        .setup(move |app| {
            if cfg!(debug_assertions) || std::env::var_os("GENIE_LIFECYCLE_TRACE").is_some() {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            lifecycle_trace::record("tauri-setup-window-created");
            #[cfg(target_os = "windows")]
            {
                if let Some(main_window) = app.get_webview_window("main") {
                    if let Err(error) = renderer_recovery::attach(&main_window) {
                        log::error!("Could not attach native editor recovery: {error}");
                    }
                    if let Ok(hwnd_obj) = main_window.hwnd() {
                        let hwnd = hwnd_obj.0 as windows_sys::Win32::Foundation::HWND;
                        unsafe {
                            let dark_mode: i32 = 1;
                            windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute(
                                hwnd,
                                windows_sys::Win32::Graphics::Dwm::DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                                &dark_mode as *const _ as *const _,
                                std::mem::size_of::<i32>() as u32,
                            );
                        }
                    }
                    let _ = window_vibrancy::clear_blur(&main_window);
                    let _ = window_vibrancy::apply_acrylic(&main_window, None);


                }
            }
            #[cfg(target_os = "macos")]
            {
                if let Some(main_window) = app.get_webview_window("main") {
                    let _ = window_vibrancy::apply_vibrancy(
                        &main_window,
                        window_vibrancy::NSVisualEffectMaterial::HudWindow,
                        None,
                        None,
                    );
                }
            }
            backend_manager.start(app.handle().clone());
            hardware_monitor::start_monitoring(app.handle().clone(), hardware_stats_arc);
            if std::env::args().any(|arg| arg == "--headless") {
                if let Some(main_window) = app.get_webview_window("main") {
                    let _ = main_window.hide();
                    let _ = main_window.emit("window-hidden-headless", ());
                }
            }
            if let (Ok(show_item), Ok(quit_item)) = (
                MenuItem::with_id(app, "tray_show", "Open Genie 3D", true, None::<&str>),
                MenuItem::with_id(app, "tray_quit", "Quit Genie 3D", true, None::<&str>),
            ) {
                if let Ok(menu) = Menu::with_items(app, &[&show_item, &quit_item]) {
                    let mut tray_builder = TrayIconBuilder::new()
                        .menu(&menu)
                        .tooltip("Genie 3D (Remote Companion Active)")
                        .on_menu_event(|app, event| {
                            if event.id.as_ref() == "tray_show" {
                                if let Some(win) = app.get_webview_window("main") {
                                    let _ = win.show();
                                    let _ = win.unminimize();
                                    let _ = win.set_focus();
                                    let _ = win.emit("window-restored-from-tray", ());
                                }
                            } else if event.id.as_ref() == "tray_quit" {
                                if let Some(win) = app.get_webview_window("main") {
                                    let _ = win.show();
                                    let _ = win.unminimize();
                                    let _ = win.set_focus();
                                    let _ = win.emit("window-restored-from-tray", ());
                                    let _ = win.emit("window-close-requested", ());
                                }
                            }
                        })
                        .on_tray_icon_event(|tray, event| {
                            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                                let app = tray.app_handle();
                                if let Some(win) = app.get_webview_window("main") {
                                    let _ = win.show();
                                    let _ = win.unminimize();
                                    let _ = win.set_focus();
                                    let _ = win.emit("window-restored-from-tray", ());
                                }
                            }
                        });
                    if let Some(icon) = app.default_window_icon().cloned() {
                        tray_builder = tray_builder.icon(icon);
                    }
                    let _ = tray_builder.build(app);
                }
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(1500));
                if handle.state::<backend_manager::BackendManager>().is_shutting_down() { return; }
                let _ = desktop_popup::get_or_create_popup(&handle, "tooltip");
            });
            Ok(())
        })
        .manage(mesh_ops::AppState {
            mesh: std::sync::Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            native_clipboard::read_native_clipboard,
            fbx_export::export_fbx,
            creative_handoff::creative_destinations,
            creative_handoff::choose_creative_destination,
            creative_handoff::send_creative_asset,
            lifecycle_trace::frontend_milestone,
            backend_manager::exit_app,
            window_manager::set_project_dirty,
            window_manager::restore_and_focus_window,
            hardware_monitor::get_hardware_stats,
            mesh_ops::init_mesh,
            mesh_ops::set_indices,
            mesh_ops::erase,
            mesh_ops::save_mesh,
            modeling_sdf::sdf_evaluate_mesh,
            modeling_sdf::sdf_preview_combine,
            modeling_geom::geom_boolean_op,
            modeling_geom::geom_plane_cut,
            modeling_geom::geom_validate_mesh,
            modeling_geom::geom_repair_mesh,
            backend_manager::backend_status,
            slicer_manager::detect_slicers,
            slicer_manager::browse_slicer,
            slicer_manager::open_slicer_download,
            slicer_manager::launch_slicer,
            slicer_manager::open_in_explorer,
            native_dialogs::get_default_paths,
            native_dialogs::pick_folder,
            native_dialogs::pick_folder_images,
            native_dialogs::pick_save_path,
            native_dialogs::pick_setup_file,
            native_dialogs::check_file_exists,
            native_dialogs::check_project_collision,
            native_dialogs::atomic_write_file,
            windows_notifications::send_desktop_notification,
            model_menu::model_menu_begin,
            model_menu::model_menu_end,
            model_menu::model_menu_present,
            model_menu::model_menu_hide,
            model_menu::model_menu_ready,
            model_menu::model_menu_painted,
            model_menu::model_menu_action,
            model_menu::model_menu_focus,
            model_menu::model_menu_focus_owner,
            desktop_popup::desktop_tooltip_text,
            desktop_popup::show_desktop_submenu,
            desktop_popup::hide_desktop_submenu,
            genie_link::genie_link_start,
            genie_link::genie_link_resume,
            genie_link::genie_link_stop,
            genie_link::genie_link_claim_image,
            companion_direct::companion_direct_start,
            companion_direct::companion_direct_stop,
            companion_direct::companion_direct_reply,
            genie_link::genie_link_remote_load,
            genie_link::genie_link_remote_save,
            genie_link::genie_link_remote_qr,
            genie_link::genie_link_remote_validate,
            genie_link::genie_link_remote_receive,
            set_headless_background_enabled
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(move |app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                if !shutdown_manager.is_finished() {
                    api.prevent_exit();
                    shutdown_manager.request_exit(app.clone());
                }
            }
        });
}
