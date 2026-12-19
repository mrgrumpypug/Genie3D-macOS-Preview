use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::collections::HashMap;

#[cfg(windows)]
fn executable_names(id: &str) -> &'static [&'static str] {
    match id {
        "bambu_studio" => &["bambu-studio.exe"],
        "prusa_slicer" => &["prusa-slicer.exe"],
        "creality_print" => &["CrealityPrint.exe", "Creality_Print.exe"],
        "orca_slicer" => &["orca-slicer.exe"],
        _ => &[],
    }
}

#[cfg(target_os = "macos")]
fn executable_names(id: &str) -> &'static [&'static str] {
    match id {
        "bambu_studio" => &["BambuStudio.app", "Bambu Studio.app"],
        "prusa_slicer" => &["PrusaSlicer.app"],
        "creality_print" => &["Creality Print.app", "CrealityPrint.app"],
        "orca_slicer" => &["OrcaSlicer.app", "Orca Slicer.app"],
        _ => &[],
    }
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn executable_names(id: &str) -> &'static [&'static str] {
    match id {
        "bambu_studio" => &["bambu-studio"],
        "prusa_slicer" => &["prusa-slicer"],
        "creality_print" => &["CrealityPrint"],
        "orca_slicer" => &["orca-slicer"],
        _ => &[],
    }
}

fn valid_executable(id: &str, path: &Path) -> bool {
    let exists = if cfg!(target_os = "macos") {
        path.is_dir()
    } else {
        path.is_file()
    };
    path.is_absolute()
        && exists
        && path
            .file_name()
            .and_then(|s| s.to_str())
            .map(|name| executable_names(id).iter().any(|expected| name.eq_ignore_ascii_case(expected)))
            .unwrap_or(false)
}

fn brand_matches(id: &str, name: &str) -> bool {
    let normalized = name.to_lowercase().replace([' ', '_', '-'], "");
    normalized.contains(match id {
        "bambu_studio" => "bambu", "prusa_slicer" => "prusa",
        "creality_print" => "creality", "orca_slicer" => "orca", _ => return false,
    })
}

#[derive(Deserialize)]
struct Installation { name: String, location: String, icon: String }

fn icon_path(value: &str) -> PathBuf {
    let value = value.trim();
    let path = if let Some(quoted) = value.strip_prefix('"') {
        quoted.split('"').next().unwrap_or("")
    } else {
        value.rsplit_once(',').filter(|(_, index)| index.trim().parse::<i32>().is_ok()).map(|(path, _)| path).unwrap_or(value)
    };
    PathBuf::from(path.trim())
}

fn registered_installations() -> Vec<Installation> {
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        // Fixed read-only script: no paths or user input are interpolated into code.
        let script = r#"[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); $roots = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall','HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'); $items = @(Get-ChildItem $roots -ErrorAction SilentlyContinue | Get-ItemProperty | Where-Object { $_.DisplayName -match 'Creality|Prusa|Orca|Bambu' } | ForEach-Object { @{name=[string]$_.DisplayName;location=[string]$_.InstallLocation;icon=[string]$_.DisplayIcon} }); ConvertTo-Json -InputObject $items -Compress"#;
        let shell = PathBuf::from(std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()))
            .join("System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        if let Ok(output) = Command::new(shell).args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(0x08000000).output() {
            if output.status.success() { return serde_json::from_slice(&output.stdout).unwrap_or_default(); }
        }
    }
    Vec::new()
}

fn versioned_candidates(root: &Path, id: &str) -> Vec<PathBuf> {
    let mut result = Vec::new();
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() || !brand_matches(id, &entry.file_name().to_string_lossy()) { continue; }
            for name in executable_names(id) { result.push(path.join(name)); }
            // One additional level covers vendor/version folders; never scan entire drives.
            if let Ok(children) = std::fs::read_dir(&path) {
                for child in children.flatten() {
                    if child.path().is_dir() && brand_matches(id, &child.file_name().to_string_lossy()) {
                        for name in executable_names(id) { result.push(child.path().join(name)); }
                    }
                }
            }
        }
    }
    result.sort();
    result.reverse();
    result
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlicerInfo {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub path: Option<String>,
    pub preferred_format: String,
    pub description: String,
}

#[cfg(windows)]
fn candidate_paths(id: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    let prog_files = std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
    let prog_files_x86 = std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| "C:\\Program Files (x86)".into());
    let local_app_data = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let app_data = std::env::var("APPDATA").unwrap_or_default();

    match id {
        "bambu_studio" => {
            candidates.push(PathBuf::from(&prog_files).join("Bambu Studio\\bambu-studio.exe"));
            candidates.push(PathBuf::from(&prog_files).join("BambuStudio\\bambu-studio.exe"));
            if !local_app_data.is_empty() {
                candidates.push(PathBuf::from(&local_app_data).join("Programs\\BambuStudio\\bambu-studio.exe"));
                candidates.push(PathBuf::from(&local_app_data).join("Bambu Studio\\bambu-studio.exe"));
            }
        }
        "prusa_slicer" => {
            candidates.push(PathBuf::from(&prog_files).join("Prusa3D\\PrusaSlicer\\prusa-slicer.exe"));
            candidates.push(PathBuf::from(&prog_files_x86).join("Prusa3D\\PrusaSlicer\\prusa-slicer.exe"));
            if !local_app_data.is_empty() {
                candidates.push(PathBuf::from(&local_app_data).join("Programs\\PrusaSlicer\\prusa-slicer.exe"));
            }
        }
        "creality_print" => {
            candidates.push(PathBuf::from(&prog_files).join("Creality\\Creality Print\\CrealityPrint.exe"));
            candidates.push(PathBuf::from(&prog_files_x86).join("Creality\\Creality Print\\CrealityPrint.exe"));
            candidates.push(PathBuf::from(&prog_files).join("CrealityPrint\\CrealityPrint.exe"));
            candidates.push(PathBuf::from(&prog_files).join("Creality\\Creality Print 5.0\\CrealityPrint.exe"));
            if !local_app_data.is_empty() {
                candidates.push(PathBuf::from(&local_app_data).join("Programs\\Creality Print\\CrealityPrint.exe"));
            }
        }
        "orca_slicer" => {
            candidates.push(PathBuf::from(&prog_files).join("OrcaSlicer\\orca-slicer.exe"));
            candidates.push(PathBuf::from(&prog_files).join("Orca Slicer\\orca-slicer.exe"));
            if !local_app_data.is_empty() {
                candidates.push(PathBuf::from(&local_app_data).join("Programs\\OrcaSlicer\\orca-slicer.exe"));
                candidates.push(PathBuf::from(&local_app_data).join("OrcaSlicer\\orca-slicer.exe"));
            }
            if !app_data.is_empty() {
                candidates.push(PathBuf::from(&app_data).join("OrcaSlicer\\orca-slicer.exe"));
            }
        }
        _ => {}
    }

    candidates
}

#[cfg(target_os = "macos")]
fn candidate_paths(id: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for name in executable_names(id) {
        candidates.push(PathBuf::from("/Applications").join(name));
    }
    if let Ok(home) = std::env::var("HOME") {
        let user_apps = PathBuf::from(home).join("Applications");
        for name in executable_names(id) {
            candidates.push(user_apps.join(name));
        }
    }
    candidates
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn candidate_paths(_id: &str) -> Vec<PathBuf> {
    Vec::new()
}

fn check_installed(id: &str, custom: Option<&String>, installations: &[Installation]) -> Option<String> {
    let mut candidates = Vec::new();
    if let Some(path) = custom { candidates.push(PathBuf::from(path)); }
    for entry in installations.iter().filter(|entry| brand_matches(id, &entry.name)) {
        candidates.push(icon_path(&entry.icon));
        for name in executable_names(id) { candidates.push(PathBuf::from(&entry.location).join(name)); }
    }
    candidates.extend(candidate_paths(id));
    #[cfg(windows)]
    for key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Ok(root) = std::env::var(key) {
            candidates.extend(versioned_candidates(Path::new(&root), id));
            if key == "LOCALAPPDATA" { candidates.extend(versioned_candidates(&PathBuf::from(root).join("Programs"), id)); }
        }
    }
    for candidate in candidates {
        if valid_executable(id, &candidate) {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

#[tauri::command]
pub async fn detect_slicers(custom_paths: Option<HashMap<String, String>>) -> Result<Vec<SlicerInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || discover_slicers(custom_paths.unwrap_or_default()))
        .await.map_err(|error| error.to_string())
}

fn discover_slicers(custom_paths: HashMap<String, String>) -> Vec<SlicerInfo> {
    let installations = registered_installations();
    let definitions = [
        ("bambu_studio", "Bambu Studio", "3mf", "Optimized for Bambu Lab 3D printers"),
        ("prusa_slicer", "PrusaSlicer", "3mf", "Feature-rich slicer from Prusa Research"),
        ("creality_print", "Creality Print", "stl", "Dedicated slicer for Creality 3D printers"),
        ("orca_slicer", "OrcaSlicer", "3mf", "High-performance open-source slicer"),
    ];

    definitions
        .iter()
        .map(|(id, name, pref_fmt, desc)| {
            let found_path = check_installed(id, custom_paths.get(*id), &installations);
            let installed = found_path.is_some();
            SlicerInfo {
                id: id.to_string(),
                name: name.to_string(),
                installed,
                path: found_path,
                preferred_format: pref_fmt.to_string(),
                description: desc.to_string(),
            }
        })
        .collect()
}

fn slicer_in_folder(id: &str, folder: &Path) -> Option<PathBuf> {
    executable_names(id).iter().map(|name| folder.join(name))
        .chain(versioned_candidates(folder, id))
        .find(|path| valid_executable(id, path))
}

fn download_page(id: &str) -> Result<&'static str, String> {
    match id {
        "bambu_studio" => Ok("https://github.com/bambulab/BambuStudio/releases/latest"),
        "prusa_slicer" => Ok("https://www.prusa3d.com/p/prusaslicer/"),
        "creality_print" => Ok("https://www.creality.com/download"),
        "orca_slicer" => Ok("https://github.com/OrcaSlicer/OrcaSlicer/releases/latest"),
        _ => Err("Unknown slicer".into()),
    }
}

#[tauri::command]
pub fn open_slicer_download(slicer_id: String) -> Result<(), String> {
    let url = download_page(&slicer_id)?;
    #[cfg(windows)]
    {
        let windows = std::env::var_os("SystemRoot").ok_or("Download links require Windows")?;
        Command::new(PathBuf::from(windows).join("explorer.exe")).arg(url).spawn()
            .map_err(|error| format!("Could not open the download page: {error}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(url).spawn()
            .map_err(|error| format!("Could not open the download page: {error}"))?;
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(url).spawn()
            .map_err(|error| format!("Could not open the download page: {error}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn browse_slicer(slicer_id: String, folder: Option<bool>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if executable_names(&slicer_id).is_empty() { return Err("Unknown slicer".into()); }
        if folder.unwrap_or(false) {
            let Some(dir) = rfd::FileDialog::new().set_title("Choose the slicer installation folder").pick_folder()
                else { return Ok(None); };
            return slicer_in_folder(&slicer_id, &dir)
                .map(|path| Some(path.to_string_lossy().into_owned()))
                .ok_or_else(|| format!("No {} in that folder. Choose the installation folder or install the slicer first.",
                                       executable_names(&slicer_id).join(" or ")));
        }
        let dialog = rfd::FileDialog::new().set_title("Locate slicer application");
        #[cfg(windows)]
        let selected = dialog.add_filter("Windows application", &["exe"]).pick_file();
        #[cfg(target_os = "macos")]
        let selected = dialog.add_filter("macOS application", &["app"]).pick_file();
        #[cfg(all(not(windows), not(target_os = "macos")))]
        let selected = dialog.pick_file();
        match selected {
            Some(path) if valid_executable(&slicer_id, &path) => Ok(Some(path.to_string_lossy().into_owned())),
            Some(_) => Err(format!("Choose the slicer application: {}", executable_names(&slicer_id).join(" or "))),
            None => Ok(None),
        }
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn launch_slicer(executable_path: String, file_path: String) -> Result<(), String> {
    let exe = Path::new(&executable_path);
    if !["bambu_studio", "prusa_slicer", "creality_print", "orca_slicer"].iter().any(|id| valid_executable(id, exe)) {
        return Err(format!("Slicer executable not found at: {}", executable_path));
    }

    let file = Path::new(&file_path);
    if !file.is_absolute() || !file.is_file() {
        return Err(format!("Exported 3D file not found at: {}", file_path));
    }

    #[cfg(windows)]
    Command::new(&executable_path)
        .arg(&file_path)
        .current_dir(exe.parent().ok_or("Slicer folder is unavailable")?)
        .spawn()
        .map_err(|e| format!("Failed to launch slicer '{}': {}", executable_path, e))?;

    #[cfg(target_os = "macos")]
    Command::new("open")
        .args(["-a", &executable_path, &file_path])
        .spawn()
        .map_err(|e| format!("Failed to launch slicer '{}': {}", executable_path, e))?;

    #[cfg(all(not(windows), not(target_os = "macos")))]
    Command::new(&executable_path)
        .arg(&file_path)
        .spawn()
        .map_err(|e| format!("Failed to launch slicer '{}': {}", executable_path, e))?;

    Ok(())
}

#[tauri::command]
pub fn open_in_explorer(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(format!("Path does not exist: {}", path));
    }

    #[cfg(windows)]
    {
        // If it's a file, select it in Windows Explorer. If it's a directory, open that directory.
        if p.is_file() {
            Command::new("explorer")
                .arg(format!("/select,{}", path))
                .spawn()
                .map_err(|e| format!("Failed to open Windows Explorer: {}", e))?;
        } else {
            Command::new("explorer")
                .arg(&path)
                .spawn()
                .map_err(|e| format!("Failed to open folder: {}", e))?;
        }
    }

    #[cfg(target_os = "macos")]
    {
        if p.is_file() {
            Command::new("open")
                .args(["-R", &path])
                .spawn()
                .map_err(|e| format!("Failed to reveal in Finder: {}", e))?;
        } else {
            Command::new("open")
                .arg(&path)
                .spawn()
                .map_err(|e| format!("Failed to open folder: {}", e))?;
        }
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let target = if p.is_file() { p.parent().unwrap_or(p) } else { p };
        Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("Failed to open folder: {}", e))?;
    }

    Ok(())
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_pages_accept_only_known_slicers() {
        for id in ["prusa_slicer", "creality_print", "bambu_studio", "orca_slicer"] {
            assert!(download_page(id).unwrap().starts_with("https://"));
        }
        assert!(download_page("https://example.com").is_err());
        assert!(download_page("").is_err());
    }

    #[test]
    fn registry_icons_handle_quotes_spaces_and_icon_indexes() {
        assert_eq!(icon_path(r#""C:\Program Files\Creality\CrealityPrint.exe",0"#), PathBuf::from(r"C:\Program Files\Creality\CrealityPrint.exe"));
        assert_eq!(icon_path("C:/Applications/CrealityPrint.exe,-1"), PathBuf::from("C:/Applications/CrealityPrint.exe"));
        assert!(brand_matches("creality_print", "Creality Print 7.0"));
        assert!(!brand_matches("creality_print", "PrusaSlicer"));
    }

    #[test]
    fn versioned_and_custom_installations_require_the_actual_gui_executable() {
        let root = std::env::temp_dir().join(format!("genie-slicer-test-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let folder = root.join("Creality").join("Creality Print 7.0");
        std::fs::create_dir_all(&folder).unwrap();
        let exe = folder.join("CrealityPrint.exe");
        std::fs::write(&exe, b"test fixture, never executed").unwrap();
        assert!(versioned_candidates(&root, "creality_print").contains(&exe));
        assert_eq!(slicer_in_folder("creality_print", &root).as_ref(), Some(&exe));
        assert_eq!(slicer_in_folder("creality_print", &folder).as_ref(), Some(&exe));
        assert_eq!(slicer_in_folder("prusa_slicer", &folder), None);
        assert!(valid_executable("creality_print", &exe));
        assert!(!valid_executable("prusa_slicer", &exe));
        assert!(!valid_executable("creality_print", &folder));
        let path = exe.to_string_lossy().to_string();
        assert_eq!(check_installed("creality_print", Some(&path), &[]), Some(path));
        std::fs::remove_file(exe).unwrap();
        assert_eq!(slicer_in_folder("creality_print", &folder), None);
        std::fs::remove_dir(folder).unwrap();
        std::fs::remove_dir(root.join("Creality")).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    #[ignore = "read-only inspection of this machine's registered slicers"]
    fn local_detection() {
        let detected = discover_slicers(HashMap::new());
        for slicer in &detected { println!("{}: installed={}, path={:?}", slicer.name, slicer.installed, slicer.path); }
        assert!(detected.iter().any(|s| s.id == "creality_print" && s.installed));
    }
}
