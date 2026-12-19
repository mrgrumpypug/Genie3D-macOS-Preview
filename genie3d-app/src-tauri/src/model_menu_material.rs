//! Windows-only menu material. Composition and CSS own antialiased 16px curves.
use std::{cell::RefCell, collections::HashMap};
use windows::{
    core::Interface,
    System::DispatcherQueueController,
    Win32::{
        Foundation::HWND,
        System::WinRT::{
            Composition::ICompositorDesktopInterop, CreateDispatcherQueueController,
            DispatcherQueueOptions, DQTAT_COM_STA, DQTYPE_THREAD_CURRENT,
        },
    },
    UI::Composition::{Compositor, Desktop::DesktopWindowTarget},
};
use windows_numerics::Vector2;

#[link(name = "dwmapi")]
extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: *mut std::ffi::c_void,
        attribute: u32,
        value: *const i32,
        size: u32,
    ) -> i32;
}

struct Material {
    hwnd: *mut std::ffi::c_void,
    _compositor: Compositor,
    _target: DesktopWindowTarget,
}
impl Drop for Material {
    fn drop(&mut self) {
        if let Err(error) = self._target.Close() {
            eprintln!("composition target close: {error}");
        }
        if let Err(error) = self._compositor.Close() {
            eprintln!("menu compositor close: {error}");
        }
        let disabled = 0i32;
        let result = unsafe { DwmSetWindowAttribute(self.hwnd, 17, &disabled, 4) };
        if result < 0 {
            eprintln!("disable host-backdrop brush: {result:#x}");
        }
    }
}
thread_local! {
    static MATERIALS:RefCell<HashMap<String,Material>>=RefCell::new(HashMap::new());
    // One dispatcher lives on the application UI thread, shared by all hosts.
    static DISPATCHER:RefCell<Option<DispatcherQueueController>>=const {RefCell::new(None)};
}

pub fn enable(
    key: &str,
    hwnd: *mut std::ffi::c_void,
    width: f32,
    height: f32,
    radius: f32,
) -> Result<(), String> {
    let create = || -> windows::core::Result<Material> {
        if windows::System::DispatcherQueue::GetForCurrentThread().is_err() {
            let controller = unsafe {
                CreateDispatcherQueueController(DispatcherQueueOptions {
                    dwSize: std::mem::size_of::<DispatcherQueueOptions>() as u32,
                    threadType: DQTYPE_THREAD_CURRENT,
                    apartmentType: DQTAT_COM_STA,
                })?
            };
            DISPATCHER.with(|slot| *slot.borrow_mut() = Some(controller));
        }
        let compositor = Compositor::new()?;
        let interop: ICompositorDesktopInterop = compositor.cast()?;
        let target = unsafe { interop.CreateDesktopWindowTarget(HWND(hwnd), false)? };
        let root = compositor.CreateSpriteVisual()?;
        root.SetSize(Vector2 {
            X: width,
            Y: height,
        })?;
        root.SetBrush(&compositor.CreateHostBackdropBrush()?)?;
        let geometry = compositor.CreateRoundedRectangleGeometry()?;
        geometry.SetSize(Vector2 {
            X: width,
            Y: height,
        })?;
        geometry.SetCornerRadius(Vector2 {
            X: radius,
            Y: radius,
        })?;
        root.SetClip(&compositor.CreateGeometricClipWithGeometry(&geometry)?)?;
        target.SetRoot(&root)?;
        Ok(Material {
            hwnd,
            _compositor: compositor,
            _target: target,
        })
    };
    disable(key);
    let enabled = 1i32;
    let result = unsafe { DwmSetWindowAttribute(hwnd, 17, &enabled, 4) };
    if result < 0 {
        return Err(format!("enable host-backdrop brush: {result:#x}"));
    }
    let material = create().map_err(|e| format!("clipped composition material: {e}"))?;
    MATERIALS.with(|slot| slot.borrow_mut().insert(key.into(), material));
    eprintln!("composition backdrop visual: {width}x{height}, rounded clip radius={radius}");
    Ok(())
}

pub fn disable(key: &str) {
    MATERIALS.with(|slot| slot.borrow_mut().remove(key));
}

#[link(name = "comctl32")]
extern "system" {
    fn SetWindowSubclass(
        hwnd: *mut std::ffi::c_void,
        callback: unsafe extern "system" fn(
            *mut std::ffi::c_void,
            u32,
            usize,
            isize,
            usize,
            usize,
        ) -> isize,
        id: usize,
        data: usize,
    ) -> i32;
    fn RemoveWindowSubclass(
        hwnd: *mut std::ffi::c_void,
        callback: unsafe extern "system" fn(
            *mut std::ffi::c_void,
            u32,
            usize,
            isize,
            usize,
            usize,
        ) -> isize,
        id: usize,
    ) -> i32;
    fn DefSubclassProc(
        hwnd: *mut std::ffi::c_void,
        message: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize;
}

unsafe extern "system" fn popup_nonclient(
    hwnd: *mut std::ffi::c_void,
    message: u32,
    wparam: usize,
    lparam: isize,
    id: usize,
    _data: usize,
) -> isize {
    // React draws the entire frame. Suppress legacy non-client painting so
    // activation never introduces a square caption over the alpha corners.
    if message == 0x0085 {
        return 0;
    } // WM_NCPAINT
    if message == 0x0086 {
        return 1;
    } // WM_NCACTIVATE: allow activation, skip frame painting
    if message == 0x0082 {
        RemoveWindowSubclass(hwnd, popup_nonclient, id);
    } // WM_NCDESTROY
    DefSubclassProc(hwnd, message, wparam, lparam)
}

#[link(name = "user32")]
extern "system" {
    fn SetWindowRgn(hwnd: *mut std::ffi::c_void, region: *mut std::ffi::c_void, redraw: i32)
        -> i32;
    fn SetWindowPos(
        hwnd: *mut std::ffi::c_void,
        after: *mut std::ffi::c_void,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        flags: u32,
    ) -> i32;
    fn GetWindowLongPtrW(hwnd: *mut std::ffi::c_void, index: i32) -> isize;
    fn SetWindowLongPtrW(hwnd: *mut std::ffi::c_void, index: i32, value: isize) -> isize;
}
// Tao keeps caption style bits even with decorations(false), hiding the frame
// through non-client layout. Native activation can expose that caption.
// This fixed-size popup needs no system caption, sizing or system-menu styles.
fn strip_popup_frame(popup: &tauri::WebviewWindow) -> Result<(), String> {
    let hwnd = popup.hwnd().map_err(|e| e.to_string())?;
    unsafe {
        let style = GetWindowLongPtrW(hwnd.0, -16);
        let clean = style & !(0x00C00000isize | 0x00040000 | 0x00080000 | 0x00020000 | 0x00010000);
        SetWindowLongPtrW(hwnd.0, -16, clean);
        let extended = GetWindowLongPtrW(hwnd.0, -20);
        let clean_extended = extended & !(0x00000100isize | 0x00000200 | 0x00000001);
        SetWindowLongPtrW(hwnd.0, -20, clean_extended);
        if GetWindowLongPtrW(hwnd.0, -16) != clean
            || GetWindowLongPtrW(hwnd.0, -20) != clean_extended
        {
            return Err(format!(
                "strip popup frame: {}",
                std::io::Error::last_os_error()
            ));
        }
        if SetWindowPos(hwnd.0, std::ptr::null_mut(), 0, 0, 0, 0, 0x0037) == 0 {
            return Err(format!(
                "refresh popup frame: {}",
                std::io::Error::last_os_error()
            ));
        }
        eprintln!("popup frame: style={clean:#x}; caption=false; sizing=false");
    }
    Ok(())
}
fn clip_popup(popup: &tauri::WebviewWindow) -> Result<(), String> {
    let hwnd = popup.hwnd().map_err(|e| e.to_string())?;
    // An integer HRGN is a binary pixel cutout: it clips the smooth CSS and
    // composition edges a second time. Both visible layers already own the
    // same rounded geometry; retain their per-pixel alpha at the boundary.
    if unsafe { SetWindowRgn(hwnd.0, std::ptr::null_mut(), 1) } == 0 {
        return Err(format!("clear hard menu region: {}", std::io::Error::last_os_error()));
    }
    Ok(())
}
pub fn prepare(window: &tauri::WebviewWindow) -> Result<(), String> {
    let hwnd = window
        .hwnd()
        .map_err(|e| format!("menu HWND lookup: {e}"))?;
    if unsafe { SetWindowSubclass(hwnd.0, popup_nonclient, 0x47e4, 0) } == 0 {
        return Err(format!(
            "menu non-client subclass: {}",
            std::io::Error::last_os_error()
        ));
    }
    strip_popup_frame(window)?;
    let _ = window_vibrancy::clear_acrylic(window);
    let _ = window_vibrancy::clear_blur(window);
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    enable(
        window.label(),
        hwnd.0,
        size.width as f32,
        size.height as f32,
        16. * scale as f32,
    )?;
    Ok(())
}
#[link(name = "user32")]
extern "system" {
    fn ShowWindow(hwnd: *mut std::ffi::c_void, command: i32) -> i32;
}
pub fn show(window: &tauri::WebviewWindow) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    unsafe {
        ShowWindow(hwnd.0, 4); // SW_SHOWNOACTIVATE, hover must not steal focus.
        if SetWindowPos(hwnd.0, std::ptr::null_mut(), 0, 0, 0, 0, 0x0013) == 0 {
            return Err(format!("menu z-order: {}", std::io::Error::last_os_error()));
        }
    }
    restore_clip(window)
}
pub fn restore_clip(window: &tauri::WebviewWindow) -> Result<(), String> {
    strip_popup_frame(window)?;
    clip_popup(window)
}

pub fn raise(window: &tauri::WebviewWindow) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    if unsafe { SetWindowPos(hwnd.0, std::ptr::null_mut(), 0, 0, 0, 0, 0x0013) } == 0 {
        return Err(format!(
            "menu stacking: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}
