//! Renderer recovery lives outside React so it survives a dead JavaScript VM.
use std::sync::{Arc, atomic::{AtomicU32, Ordering}};
use webview2_com::{ProcessFailedEventHandler, Microsoft::Web::WebView2::Win32::*};
use windows::core::HSTRING;
use tauri::Manager;

#[derive(Debug, PartialEq)]
enum Action { Ignore, RecoveryPage, RestartNotice }

fn action(kind: COREWEBVIEW2_PROCESS_FAILED_KIND, attempts: u32) -> Action {
    if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
        return Action::RestartNotice;
    }
    if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
        || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE {
        return if attempts < 2 { Action::RecoveryPage } else { Action::RestartNotice };
    }
    // WebView2 recovers GPU/utility/subframe processes itself. Reloading the
    // whole editor for those events would unnecessarily lose live state.
    Action::Ignore
}

fn recovery_html(url: &str) -> String {
    let target = serde_json::to_string(url).unwrap().replace('<', "\\u003c");
    format!(r##"<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Genie 3D — Reopen editor</title>
<style>
*{{box-sizing:border-box}}body{{margin:0;min-height:100vh;display:grid;place-items:center;background:#101019;color:#eeeef4;font:16px/1.6 system-ui,sans-serif}}
main{{max-width:560px;padding:40px}}.brand{{color:#a694ff;font-weight:650;letter-spacing:.08em;font-size:13px}}h1{{font-size:28px;line-height:1.3;font-weight:600}}p{{color:#bbb9ca}}button{{margin-top:16px;background:#7551ed;border:0;border-radius:9px;padding:13px 22px;color:white;font:600 15px system-ui;cursor:pointer}}button:focus-visible{{outline:2px solid white;outline-offset:4px}}small{{display:block;margin-top:24px;color:#9996ad}}
</style><main><div class="brand">GENIE 3D</div><h1>The editor needs to reopen</h1>
<p>The display stopped unexpectedly. Saved projects and generated model files remain on disk.</p>
<p>Reopen the editor to continue. Unsaved changes may be unavailable.</p>
<button id="reopen" type="button">Reopen editor</button>
<small>Any active generation continues while you reopen the editor.</small></main>
<script>const target={target};document.getElementById('reopen').onclick=()=>location.replace(target);</script></html>"##)
}

fn restart_notice() {
    // A dead browser process cannot render HTML. Use an OS dialog outside the
    // WebView, without forcibly closing the app or terminating a generation.
    std::thread::spawn(|| {
        rfd::MessageDialog::new().set_title("Genie 3D — Editor unavailable")
            .set_description("The editor could not recover its display. Saved projects and generated model files remain on disk. Please close and reopen Genie 3D. Unsaved changes may be unavailable.")
            .set_level(rfd::MessageLevel::Error).show();
    });
}

pub fn attach(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let url = window.url()?.to_string();
    let app = window.app_handle().clone();
    let attempts = Arc::new(AtomicU32::new(0));
    window.with_webview(move |platform| unsafe {
        let result = (|| -> windows::core::Result<()> {
            let core = platform.controller().CoreWebView2()?;
            let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()); };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED;
                args.ProcessFailedKind(&mut kind)?;
                let selected = action(kind, attempts.load(Ordering::Relaxed));
                if selected == Action::Ignore { return Ok(()); }
                app.state::<crate::window_manager::RendererRecoveryState>().failed.store(true, Ordering::Relaxed);
                log::error!("Editor WebView process failure: kind={}, recovery={selected:?}", kind.0);
                if selected == Action::RecoveryPage {
                    attempts.fetch_add(1, Ordering::Relaxed);
                    if let Some(sender) = sender {
                        if sender.NavigateToString(&HSTRING::from(recovery_html(&url))).is_ok() {
                            return Ok(());
                        }
                    }
                }
                // Bound recovery attempts; do not enter an automatic reload loop.
                if attempts.swap(3, Ordering::Relaxed) < 3 { restart_notice(); }
                Ok(())
            }));
            let mut token = 0;
            core.add_ProcessFailed(&handler, &mut token)?;
            Ok(()) // WebView2 owns the registered handler until the view closes.
        })();
        if let Err(error) = result { log::error!("Native editor recovery registration failed: {error}"); }
    })
}

/// A dead renderer cannot answer the normal React close/save dialog.
pub fn request_close(app: &tauri::AppHandle) -> bool {
    let state = app.state::<crate::window_manager::RendererRecoveryState>();
    if !state.failed.load(Ordering::Relaxed) { return false; }
    if state.close_prompt.swap(true, Ordering::Relaxed) { return true; }
    let app = app.clone();
    std::thread::spawn(move || {
        let confirmed = rfd::MessageDialog::new().set_title("Close Genie 3D?")
            .set_description("The editor is unavailable. Closing will stop any active generation. Saved files remain on disk; unsaved changes may be lost.")
            .set_buttons(rfd::MessageButtons::OkCancel).show();
        app.state::<crate::window_manager::RendererRecoveryState>().close_prompt.store(false, Ordering::Relaxed);
        if confirmed == rfd::MessageDialogResult::Ok {
            app.state::<crate::backend_manager::BackendManager>().request_exit(app.clone());
        }
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn renderer_recovery_is_bounded_and_browser_exit_uses_native_notice() {
        assert_eq!(action(COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED, 0), Action::RecoveryPage);
        assert_eq!(action(COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED, 2), Action::RestartNotice);
        assert_eq!(action(COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED, 0), Action::RestartNotice);
    }
    #[test]
    fn recoverable_auxiliary_processes_do_not_replace_live_editor() {
        assert_eq!(action(COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED, 0), Action::Ignore);
        assert_eq!(action(COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED, 0), Action::Ignore);
    }
    #[test]
    fn recovery_navigation_cannot_inject_script() {
        let html = recovery_html("http://localhost/</script><script>alert(1)</script>");
        assert!(!html.contains("<script>alert(1)"));
        assert!(html.contains("\\u003c/script>"));
        assert!(html.contains("Unsaved changes may be unavailable"));
    }
}
