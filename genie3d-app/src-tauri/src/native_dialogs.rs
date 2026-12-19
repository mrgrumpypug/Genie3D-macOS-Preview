use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DefaultPaths {
    pub projects_dir: String,
    pub exports_dir: String,
}

fn resolve_user_documents() -> PathBuf {
    #[cfg(windows)]
    if let Ok(userprofile) = std::env::var("USERPROFILE") {
        let docs = PathBuf::from(userprofile).join("Documents");
        if docs.exists() {
            return docs;
        }
    }
    #[cfg(not(windows))]
    if let Ok(home) = std::env::var("HOME") {
        let docs = PathBuf::from(home).join("Documents");
        if docs.exists() {
            return docs;
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

#[tauri::command]
pub fn get_default_paths() -> DefaultPaths {
    let docs = resolve_user_documents();
    let base = docs.join("Genie 3D");
    let projects = base.join("Projects");
    let exports = base.join("Exports");

    let _ = fs::create_dir_all(&projects);
    let _ = fs::create_dir_all(&exports);

    DefaultPaths {
        projects_dir: projects.to_string_lossy().into_owned(),
        exports_dir: exports.to_string_lossy().into_owned(),
    }
}

#[tauri::command]
pub fn pick_folder(default_path: Option<String>) -> Result<Option<String>, String> {
    let mut dialog = rfd::FileDialog::new().set_title("Select Folder");
    if let Some(ref p) = default_path {
        dialog = dialog.set_directory(p);
    } else {
        let defs = get_default_paths();
        dialog = dialog.set_directory(&defs.projects_dir);
    }

    let res = dialog.pick_folder();
    Ok(res.map(|p| p.to_string_lossy().into_owned()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderImageFile {
    pub name: String,
    pub path: String,
    pub mime_type: String,
    pub bytes_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderImagesResult {
    pub folder_path: String,
    pub files: Vec<FolderImageFile>,
}

fn image_mime_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

#[tauri::command]
pub fn pick_folder_images(default_path: Option<String>) -> Result<Option<FolderImagesResult>, String> {
    let mut dialog = rfd::FileDialog::new().set_title("Select Folder");
    if let Some(ref p) = default_path {
        if Path::new(p).exists() {
            dialog = dialog.set_directory(p);
        }
    }

    let Some(folder) = dialog.pick_folder() else {
        return Ok(None);
    };

    let mut entries: Vec<(String, PathBuf, &'static str)> = Vec::new();
    let read_dir = fs::read_dir(&folder)
        .map_err(|e| format!("Failed to read selected folder: {e}"))?;

    for entry_res in read_dir {
        let Ok(entry) = entry_res else { continue };
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(mime) = image_mime_for_path(&path) else {
            continue;
        };
        let Some(name) = path.file_name().and_then(|s| s.to_str()).map(str::to_string) else {
            continue;
        };
        entries.push((name, path, mime));
    }

    entries.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));

    let mut files = Vec::with_capacity(entries.len());
    for (name, path, mime_type) in entries {
        let bytes = fs::read(&path)
            .map_err(|e| format!("Failed to read image '{}': {e}", path.display()))?;
        files.push(FolderImageFile {
            name,
            path: path.to_string_lossy().into_owned(),
            mime_type: mime_type.to_string(),
            bytes_base64: BASE64_STANDARD.encode(&bytes),
        });
    }

    Ok(Some(FolderImagesResult {
        folder_path: folder.to_string_lossy().into_owned(),
        files,
    }))
}

#[tauri::command]
pub fn pick_save_path(
    default_name: String,
    extension: String,
    filter_name: String,
    default_folder: Option<String>,
) -> Result<Option<String>, String> {
    let mut dialog = rfd::FileDialog::new()
        .set_title("Save As")
        .set_file_name(&format!("{}.{}", default_name, extension))
        .add_filter(&filter_name, &[&extension]);

    if let Some(ref p) = default_folder {
        dialog = dialog.set_directory(p);
    } else {
        let defs = get_default_paths();
        dialog = dialog.set_directory(&defs.exports_dir);
    }

    let res = dialog.save_file();
    Ok(res.map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn pick_setup_file() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Select Genie 3D Setup Package or Model File")
        .add_filter("Setup / Model Files", &["safetensors", "ckpt", "whl", "zip"])
        .pick_file()
        .await
        .map(|file| file.path().to_string_lossy().into_owned())
}

#[tauri::command]
pub fn check_file_exists(path: String) -> bool {
    Path::new(&path).exists()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollisionResult {
    pub exists: bool,
    pub suggested_name: String,
    pub path: String,
}

#[tauri::command]
pub fn check_project_collision(folder: String, name: String, extension: String) -> CollisionResult {
    let clean_ext = extension.trim_start_matches('.');
    let base_path = Path::new(&folder).join(format!("{}.{}", name, clean_ext));
    if !base_path.exists() {
        return CollisionResult {
            exists: false,
            suggested_name: name,
            path: base_path.to_string_lossy().into_owned(),
        };
    }

    let mut counter = 2;
    loop {
        let candidate_name = format!("{} ({})", name, counter);
        let candidate_path = Path::new(&folder).join(format!("{}.{}", candidate_name, clean_ext));
        if !candidate_path.exists() {
            return CollisionResult {
                exists: true,
                suggested_name: candidate_name,
                path: base_path.to_string_lossy().into_owned(),
            };
        }
        counter += 1;
        if counter > 999 {
            break;
        }
    }

    CollisionResult {
        exists: true,
        suggested_name: format!("{} (new)", name),
        path: base_path.to_string_lossy().into_owned(),
    }
}

/// Atomically writes data to `path` using a temporary file in the same directory,
/// ensuring that a failed write never corrupts an existing valid file.
#[tauri::command]
pub fn atomic_write_file(path: String, data: Vec<u8>) -> Result<String, String> {
    let target = Path::new(&path);
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create parent directory: {}", e))?;
    }

    let temp_name = format!(
        ".{}.tmp-{}",
        target.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    );

    let temp_path = match target.parent() {
        Some(p) => p.join(temp_name),
        None => PathBuf::from(temp_name),
    };

    // 1. Write to temporary file
    fs::write(&temp_path, &data).map_err(|e| {
        let _ = fs::remove_file(&temp_path);
        format!("Write error: {}", e)
    })?;

    // 2. Atomic rename over destination
    fs::rename(&temp_path, target).map_err(|e| {
        let _ = fs::remove_file(&temp_path);
        format!("Atomic rename error: {}", e)
    })?;

    Ok(target.to_string_lossy().into_owned())
}
