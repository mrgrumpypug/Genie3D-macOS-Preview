use tauri::{State, Window};

#[derive(Default)]
pub struct ProjectDirtyState(pub std::sync::atomic::AtomicBool);

#[derive(Default)]
pub struct RendererRecoveryState {
    pub failed: std::sync::atomic::AtomicBool,
    pub close_prompt: std::sync::atomic::AtomicBool,
}

pub fn activate_window(window: &Window) {
    #[cfg(windows)]
    if let Ok(hwnd_obj) = window.hwnd() {
        let hwnd = hwnd_obj.0 as windows_sys::Win32::Foundation::HWND;
        unsafe {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow,
                BringWindowToTop, ShowWindow, IsIconic, SW_RESTORE, SW_SHOW,
            };
            use windows_sys::Win32::System::Threading::{GetCurrentThreadId, AttachThreadInput};

            let fg_hwnd = GetForegroundWindow();
            let fg_thread = GetWindowThreadProcessId(fg_hwnd, std::ptr::null_mut());
            let cur_thread = GetCurrentThreadId();

            if fg_thread != 0 && fg_thread != cur_thread {
                AttachThreadInput(cur_thread, fg_thread, 1);
            }

            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            } else {
                ShowWindow(hwnd, SW_SHOW);
            }

            SetForegroundWindow(hwnd);
            BringWindowToTop(hwnd);

            if fg_thread != 0 && fg_thread != cur_thread {
                AttachThreadInput(cur_thread, fg_thread, 0);
            }
        }
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

#[tauri::command]
pub fn set_project_dirty(dirty: bool, state: State<'_, ProjectDirtyState>) {
    state.0.store(dirty, std::sync::atomic::Ordering::Relaxed);
}

#[tauri::command]
pub fn restore_and_focus_window(window: Window) {
    activate_window(&window);
}
