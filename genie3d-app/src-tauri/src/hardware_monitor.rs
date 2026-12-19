use serde::{Deserialize, Serialize};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareStats {
    pub cpu_usage_percent: f32,
    pub ram_used_bytes: u64,
    pub ram_total_bytes: u64,
    pub gpu_usage_percent: Option<f32>,
    pub vram_used_bytes: Option<u64>,
    pub vram_total_bytes: Option<u64>,
    pub gpu_available: bool,
    pub gpu_name: Option<String>,
}

impl Default for HardwareStats {
    fn default() -> Self {
        Self {
            cpu_usage_percent: 0.0,
            ram_used_bytes: 0,
            ram_total_bytes: 0,
            gpu_usage_percent: None,
            vram_used_bytes: None,
            vram_total_bytes: None,
            gpu_available: false,
            gpu_name: None,
        }
    }
}

pub struct HardwareMonitorState {
    stats: Arc<RwLock<HardwareStats>>,
}

impl HardwareMonitorState {
    pub fn new() -> Self {
        Self {
            stats: Arc::new(RwLock::new(HardwareStats::default())),
        }
    }

    pub fn stats_arc(&self) -> Arc<RwLock<HardwareStats>> {
        Arc::clone(&self.stats)
    }

    pub fn get_stats(&self) -> HardwareStats {
        self.stats.read().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[cfg(windows)]
#[repr(C)]
struct NvmlUtilization {
    gpu: u32,
    memory: u32,
}

#[cfg(windows)]
#[repr(C)]
struct NvmlMemory {
    total: u64,
    free: u64,
    used: u64,
}

#[cfg(windows)]
type NvmlInitFn = unsafe extern "system" fn() -> i32;
#[cfg(windows)]
type NvmlShutdownFn = unsafe extern "system" fn() -> i32;
#[cfg(windows)]
type NvmlDeviceGetHandleByIndexFn = unsafe extern "system" fn(u32, *mut *mut core::ffi::c_void) -> i32;
#[cfg(windows)]
type NvmlDeviceGetNameFn = unsafe extern "system" fn(*mut core::ffi::c_void, *mut u8, u32) -> i32;
#[cfg(windows)]
type NvmlDeviceGetUtilizationRatesFn = unsafe extern "system" fn(*mut core::ffi::c_void, *mut NvmlUtilization) -> i32;
#[cfg(windows)]
type NvmlDeviceGetMemoryInfoFn = unsafe extern "system" fn(*mut core::ffi::c_void, *mut NvmlMemory) -> i32;

#[cfg(windows)]
struct NvmlApi {
    dll: *mut core::ffi::c_void,
    device: *mut core::ffi::c_void,
    device_name: String,
    fn_shutdown: NvmlShutdownFn,
    fn_get_utilization: NvmlDeviceGetUtilizationRatesFn,
    fn_get_memory_info: NvmlDeviceGetMemoryInfoFn,
}

#[cfg(windows)]
unsafe impl Send for NvmlApi {}
#[cfg(windows)]
unsafe impl Sync for NvmlApi {}

#[cfg(windows)]
impl NvmlApi {
    fn try_load() -> Option<Self> {
        #[link(name = "kernel32")]
        extern "system" {
            fn LoadLibraryA(lpLibFileName: *const u8) -> *mut core::ffi::c_void;
            fn GetProcAddress(hModule: *mut core::ffi::c_void, lpProcName: *const u8) -> *mut core::ffi::c_void;
            fn FreeLibrary(hLibModule: *mut core::ffi::c_void) -> i32;
        }

        unsafe {
            let dll = LoadLibraryA(b"nvml.dll\0".as_ptr());
            if dll.is_null() {
                return None;
            }

            macro_rules! get_proc {
                ($name:expr, $type:ty) => {{
                    let addr = GetProcAddress(dll, $name.as_ptr());
                    if addr.is_null() {
                        FreeLibrary(dll);
                        return None;
                    }
                    std::mem::transmute::<_, $type>(addr)
                }};
            }

            let fn_init: NvmlInitFn = get_proc!(b"nvmlInit_v2\0", NvmlInitFn);
            let fn_shutdown: NvmlShutdownFn = get_proc!(b"nvmlShutdown\0", NvmlShutdownFn);
            let fn_get_handle: NvmlDeviceGetHandleByIndexFn = get_proc!(b"nvmlDeviceGetHandleByIndex_v2\0", NvmlDeviceGetHandleByIndexFn);
            let fn_get_name: NvmlDeviceGetNameFn = get_proc!(b"nvmlDeviceGetName\0", NvmlDeviceGetNameFn);
            let fn_get_utilization: NvmlDeviceGetUtilizationRatesFn = get_proc!(b"nvmlDeviceGetUtilizationRates\0", NvmlDeviceGetUtilizationRatesFn);
            let fn_get_memory_info: NvmlDeviceGetMemoryInfoFn = get_proc!(b"nvmlDeviceGetMemoryInfo\0", NvmlDeviceGetMemoryInfoFn);

            if fn_init() != 0 {
                FreeLibrary(dll);
                return None;
            }

            let mut device: *mut core::ffi::c_void = std::ptr::null_mut();
            if fn_get_handle(0, &mut device) != 0 || device.is_null() {
                fn_shutdown();
                FreeLibrary(dll);
                return None;
            }

            let mut name_buf = [0u8; 128];
            let device_name = if fn_get_name(device, name_buf.as_mut_ptr(), name_buf.len() as u32) == 0 {
                let len = name_buf.iter().position(|&b| b == 0).unwrap_or(name_buf.len());
                String::from_utf8_lossy(&name_buf[..len]).to_string()
            } else {
                "NVIDIA GPU".to_string()
            };

            Some(Self {
                dll,
                device,
                device_name,
                fn_shutdown,
                fn_get_utilization,
                fn_get_memory_info,
            })
        }
    }

    fn sample(&self) -> (Option<f32>, Option<u64>, Option<u64>) {
        unsafe {
            let mut util = NvmlUtilization { gpu: 0, memory: 0 };
            let gpu_util = if (self.fn_get_utilization)(self.device, &mut util) == 0 {
                Some(util.gpu as f32)
            } else {
                None
            };

            let mut mem = NvmlMemory { total: 0, free: 0, used: 0 };
            let (vram_used, vram_total) = if (self.fn_get_memory_info)(self.device, &mut mem) == 0 {
                (Some(mem.used), Some(mem.total))
            } else {
                (None, None)
            };

            (gpu_util, vram_used, vram_total)
        }
    }
}

#[cfg(windows)]
impl Drop for NvmlApi {
    fn drop(&mut self) {
        #[link(name = "kernel32")]
        extern "system" {
            fn FreeLibrary(hLibModule: *mut core::ffi::c_void) -> i32;
        }
        unsafe {
            (self.fn_shutdown)();
            FreeLibrary(self.dll);
        }
    }
}

#[cfg(windows)]
#[repr(C)]
struct FileTime {
    dw_low_date_time: u32,
    dw_high_date_time: u32,
}

#[cfg(windows)]
fn file_time_to_u64(ft: &FileTime) -> u64 {
    ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64)
}

#[cfg(windows)]
#[repr(C)]
struct MemoryStatusEx {
    dw_length: u32,
    dw_memory_load: u32,
    ull_total_phys: u64,
    ull_avail_phys: u64,
    ull_total_page_file: u64,
    ull_avail_page_file: u64,
    ull_total_virtual: u64,
    ull_avail_virtual: u64,
    ull_avail_extended_virtual: u64,
}

#[cfg(windows)]
fn sample_ram() -> (u64, u64) {
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(lpBuffer: *mut MemoryStatusEx) -> i32;
    }
    unsafe {
        let mut status = MemoryStatusEx {
            dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
            dw_memory_load: 0,
            ull_total_phys: 0,
            ull_avail_phys: 0,
            ull_total_page_file: 0,
            ull_avail_page_file: 0,
            ull_total_virtual: 0,
            ull_avail_virtual: 0,
            ull_avail_extended_virtual: 0,
        };
        if GlobalMemoryStatusEx(&mut status) != 0 {
            let used = status.ull_total_phys.saturating_sub(status.ull_avail_phys);
            (used, status.ull_total_phys)
        } else {
            (0, 0)
        }
    }
}

#[cfg(windows)]
fn get_system_times_raw() -> (u64, u64, u64) {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetSystemTimes(lpIdleTime: *mut FileTime, lpKernelTime: *mut FileTime, lpUserTime: *mut FileTime) -> i32;
    }
    unsafe {
        let mut idle = FileTime { dw_low_date_time: 0, dw_high_date_time: 0 };
        let mut kernel = FileTime { dw_low_date_time: 0, dw_high_date_time: 0 };
        let mut user = FileTime { dw_low_date_time: 0, dw_high_date_time: 0 };
        if GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0 {
            (file_time_to_u64(&idle), file_time_to_u64(&kernel), file_time_to_u64(&user))
        } else {
            (0, 0, 0)
        }
    }
}

pub fn start_monitoring(app: AppHandle, state: Arc<RwLock<HardwareStats>>) {
    std::thread::spawn(move || {
        #[cfg(windows)]
        let nvml = NvmlApi::try_load();
        #[cfg(windows)]
        let (mut prev_idle, mut prev_kernel, mut prev_user) = get_system_times_raw();

        loop {
            std::thread::sleep(Duration::from_millis(1000));
            if app.state::<crate::backend_manager::BackendManager>().is_shutting_down() {
                break;
            }

            #[cfg(windows)]
            {
                let (idle, kernel, user) = get_system_times_raw();
                let delta_idle = idle.saturating_sub(prev_idle);
                let delta_kernel = kernel.saturating_sub(prev_kernel);
                let delta_user = user.saturating_sub(prev_user);
                let total = delta_kernel + delta_user;
                prev_idle = idle;
                prev_kernel = kernel;
                prev_user = user;

                let cpu_pct = if total > 0 {
                    (100.0 * (1.0 - (delta_idle as f64 / total as f64))).clamp(0.0, 100.0) as f32
                } else {
                    0.0
                };

                let (ram_used, ram_total) = sample_ram();

                let (gpu_util, vram_used, vram_total, gpu_name, gpu_available) = if let Some(ref api) = nvml {
                    let (u, vu, vt) = api.sample();
                    (u, vu, vt, Some(api.device_name.clone()), true)
                } else {
                    (None, None, None, None, false)
                };

                let updated = HardwareStats {
                    cpu_usage_percent: (cpu_pct * 10.0).round() / 10.0,
                    ram_used_bytes: ram_used,
                    ram_total_bytes: ram_total,
                    gpu_usage_percent: gpu_util.map(|u| (u * 10.0).round() / 10.0),
                    vram_used_bytes: vram_used,
                    vram_total_bytes: vram_total,
                    gpu_available,
                    gpu_name,
                };

                if let Ok(mut lock) = state.write() {
                    *lock = updated.clone();
                }

                let _ = app.emit("hardware-stats", updated);
            }

            #[cfg(target_os = "macos")]
            {
                let updated = sample_macos();
                if let Ok(mut lock) = state.write() {
                    *lock = updated.clone();
                }
                let _ = app.emit("hardware-stats", updated);
            }

            #[cfg(all(not(windows), not(target_os = "macos")))]
            {
                let dummy = HardwareStats::default();
                let _ = app.emit("hardware-stats", dummy);
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn sysctl_string(key: &str) -> Option<String> {
    let output = std::process::Command::new("sysctl")
        .args(["-n", key])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

#[cfg(target_os = "macos")]
fn sample_macos_ram_used(page_size: u64) -> u64 {
    let Ok(output) = std::process::Command::new("vm_stat").output() else {
        return 0;
    };
    if !output.status.success() {
        return 0;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut pages_used: u64 = 0;
    for line in text.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("pages active:")
            || lower.starts_with("pages wired down:")
            || lower.starts_with("pages occupied by compressor:")
        {
            if let Some(val) = line
                .split(':')
                .nth(1)
                .map(|s| s.trim().trim_end_matches('.'))
                .and_then(|s| s.parse::<u64>().ok())
            {
                pages_used = pages_used.saturating_add(val);
            }
        }
    }
    pages_used.saturating_mul(page_size)
}

#[cfg(target_os = "macos")]
fn sample_macos() -> HardwareStats {
    let ram_total_bytes = sysctl_string("hw.memsize")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let page_size = sysctl_string("hw.pagesize")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(16384);
    let ram_used_bytes = sample_macos_ram_used(page_size);
    let cpu_brand = sysctl_string("machdep.cpu.brand_string");
    let apple_silicon = cfg!(target_arch = "aarch64");
    let gpu_name = if apple_silicon {
        Some(match cpu_brand {
            Some(brand) => format!("{brand} (Metal)"),
            None => "Apple Silicon (Metal)".to_string(),
        })
    } else {
        cpu_brand
    };

    HardwareStats {
        cpu_usage_percent: 0.0,
        ram_used_bytes,
        ram_total_bytes,
        gpu_usage_percent: None,
        vram_used_bytes: None,
        vram_total_bytes: if apple_silicon && ram_total_bytes > 0 {
            Some(ram_total_bytes)
        } else {
            None
        },
        gpu_available: apple_silicon,
        gpu_name,
    }
}

#[tauri::command]
pub fn get_hardware_stats(state: State<'_, HardwareMonitorState>) -> HardwareStats {
    state.get_stats()
}
