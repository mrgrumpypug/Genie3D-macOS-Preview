//! Windows creative tools and watched game project folders. Never evaluate an asset path as code.
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::Manager;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Target {
    Blender,
    Maya,
    Max,
    Houdini,
    Cinema,
    Unity,
    Unreal,
    Godot,
    Folder,
}
use Target::*;
const TARGETS: [Target; 9] = [
    Blender, Maya, Max, Houdini, Cinema, Unity, Unreal, Godot, Folder,
];

fn unreal_project(root: &Path) -> bool {
    root.join("Content").is_dir()
        && fs::read_dir(root).is_ok_and(|mut entries| {
            entries.any(|entry| {
                entry.is_ok_and(|entry| {
                    let path = entry.path();
                    path.extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("uproject"))
                        && path.is_file()
                })
            })
        })
}

impl Target {
    // Program Files / Applications vendor folder, version/bundle prefix, executable relative to that entry.
    #[cfg(windows)]
    fn app(self) -> Option<(&'static str, &'static str, &'static str)> {
        Some(match self {
            Blender => ("Blender Foundation", "Blender ", "blender.exe"),
            Maya => ("Autodesk", "Maya", "bin/maya.exe"),
            Max => ("Autodesk", "3ds Max ", "3dsmax.exe"),
            Houdini => ("Side Effects Software", "Houdini ", "bin/houdini.exe"),
            Cinema => ("", "Maxon Cinema 4D", "Cinema 4D.exe"),
            _ => return None,
        })
    }

    #[cfg(target_os = "macos")]
    fn app(self) -> Option<(&'static str, &'static str, &'static str)> {
        Some(match self {
            Blender => ("", "Blender.app", "Contents/MacOS/Blender"),
            Maya => ("Autodesk", "maya", "Maya.app/Contents/MacOS/Maya"),
            Houdini => ("Houdini", "Houdini", "Houdini.app/Contents/MacOS/houdini"),
            Cinema => ("", "Maxon Cinema 4D", "Cinema 4D.app/Contents/MacOS/Cinema 4D"),
            _ => return None,
        })
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    fn app(self) -> Option<(&'static str, &'static str, &'static str)> {
        None
    }

    fn destination(self, p: &Path) -> Result<PathBuf, String> {
        if !p.is_absolute() {
            return Err("Choose an absolute path.".into());
        }
        if let Some((_, _, relative)) = self.app() {
            let name = Path::new(relative).file_name().unwrap().to_string_lossy();
            if p.is_file()
                && p.file_name()
                    .is_some_and(|n| n.eq_ignore_ascii_case(name.as_ref()))
            {
                return Ok(p.to_owned());
            }
            #[cfg(target_os = "macos")]
            if p.is_dir()
                && p.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
            {
                let inner = if let Some((_, rest)) = relative.split_once(".app/") {
                    p.join(rest)
                } else {
                    p.join(relative)
                };
                if inner.is_file() {
                    return Ok(inner);
                }
            }
            return Err(format!(
                "Locate {name} in the application installation folder."
            ));
        }
        let folder = match self {
            Unity if p.join("ProjectSettings/ProjectVersion.txt").is_file() && p.join("Assets").is_dir() => p.join("Assets/Genie3D"),
            Unreal if unreal_project(p) => p.join("Content/Genie3D"),
            Godot if p.join("project.godot").is_file() => p.join("Genie3D"),
            Folder if p.is_dir() => p.to_owned(),
            Unity => return Err("Choose a Unity project root containing Assets and ProjectSettings/ProjectVersion.txt.".into()),
            Unreal => return Err("Choose an Unreal project root containing Content and a .uproject file.".into()),
            Godot => return Err("Choose the folder containing project.godot.".into()),
            _ => return Err("Choose an existing folder.".into()),
        };
        Ok(folder)
    }

    fn detect(self, root: &Path) -> Option<PathBuf> {
        let (vendor, prefix, relative) = self.app()?;
        fs::read_dir(root.join(vendor))
            .ok()?
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(prefix))
            .map(|e| e.path().join(relative))
            .filter(|p| p.is_file())
            .max_by_key(|p| {
                p.to_string_lossy()
                    .split(|c: char| !c.is_ascii_digit())
                    .filter_map(|s| s.parse::<u32>().ok())
                    .collect::<Vec<_>>()
            })
    }

    fn preference(self, app: &tauri::AppHandle) -> Result<PathBuf, String> {
        Ok(app
            .path()
            .app_config_dir()
            .map_err(|e| e.to_string())?
            .join(format!("creative-{self:?}.json")))
    }

    fn resolve(self, app: &tauri::AppHandle) -> Option<PathBuf> {
        let saved = fs::read(self.preference(app).ok()?)
            .ok()
            .and_then(|v| serde_json::from_slice::<PathBuf>(&v).ok());
        if let Some(p) = saved {
            return self.destination(&p).ok();
        }
        #[cfg(windows)]
        {
            return self.detect(&PathBuf::from(std::env::var_os("ProgramFiles")?));
        }
        #[cfg(target_os = "macos")]
        {
            if let Some(found) = self.detect(Path::new("/Applications")) {
                return Some(found);
            }
            if let Some(home) = std::env::var_os("HOME") {
                return self.detect(&PathBuf::from(home).join("Applications"));
            }
            return None;
        }
        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            None
        }
    }
}

#[tauri::command]
pub async fn creative_destinations(
    app: tauri::AppHandle,
) -> Result<Vec<(Target, PathBuf)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        TARGETS
            .into_iter()
            .filter_map(|id| id.resolve(&app).map(|p| (id, p)))
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn choose_creative_destination(
    app: tauri::AppHandle,
    target: Target,
) -> Result<Option<PathBuf>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = rfd::FileDialog::new();
        let choice = if target.app().is_some() {
            let dialog = dialog.set_title("Locate the installed application");
            #[cfg(windows)]
            let picked = dialog.add_filter("Windows application", &["exe"]).pick_file();
            #[cfg(target_os = "macos")]
            let picked = dialog.add_filter("macOS application", &["app"]).pick_file();
            #[cfg(all(not(windows), not(target_os = "macos")))]
            let picked = dialog.pick_file();
            picked
        } else {
            dialog
                .set_title(if target == Folder {
                    "Choose an asset folder"
                } else {
                    "Choose the game project root"
                })
                .pick_folder()
        };
        let Some(p) = choice else { return Ok(None) };
        let dest = target.destination(&p)?;
        let pref = target.preference(&app)?;
        fs::create_dir_all(pref.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(pref, serde_json::to_vec(&p).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        Ok(Some(dest))
    })
    .await
    .map_err(|e| e.to_string())?
}

// Publish the completed file in one operation. Unlike rename, never replace an existing asset.
#[cfg(windows)]
fn move_new(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    let wide = |p: &Path| {
        p.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let (a, b) = (wide(from), wide(to));
    // Both buffers are NUL-terminated and live for the duration of this call.
    if unsafe { windows_sys::Win32::Storage::FileSystem::MoveFileW(a.as_ptr(), b.as_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_new(from: &Path, to: &Path) -> io::Result<()> {
    fs::hard_link(from, to)?;
    let _ = fs::remove_file(from);
    Ok(())
}

pub(super) fn publish_new(temp: &Path, desired: &Path) -> Result<PathBuf, String> {
    let stem = desired
        .file_stem()
        .ok_or("Missing FBX name")?
        .to_string_lossy();
    for index in 1u64.. {
        let dest = if index == 1 {
            desired.to_owned()
        } else {
            desired.with_file_name(format!("{stem}_{index}.fbx"))
        };
        // Do not accidentally attach to an existing engine asset or orphaned import settings.
        if ["uasset", "fbx.meta", "fbx.import"]
            .iter()
            .any(|ext| dest.with_extension(ext).exists())
        {
            continue;
        }
        match move_new(temp, &dest) {
            Ok(()) => return Ok(dest),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    unreachable!()
}

fn validate_asset(path: &Path) -> Result<(), String> {
    let mut magic = [0; 18];
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("fbx"))
        || !path.is_file()
        || File::open(path)
            .and_then(|mut f| f.read_exact(&mut magic))
            .is_err()
        || &magic != b"Kaydara FBX Binary"
    {
        return Err("The exported binary FBX is missing or invalid. Export again.".into());
    }
    Ok(())
}

fn deliver_file(source: &Path, dir: &Path, target: Target) -> Result<PathBuf, String> {
    let stem = source
        .file_stem()
        .ok_or("Missing asset name")?
        .to_string_lossy();
    let name = if target == Folder {
        stem.into_owned()
    } else {
        stem.replace(|c: char| !c.is_ascii_alphanumeric() && c != '_', "_")
    };
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|e| e.to_string())?;
    let temp = dir.join(format!(".genie-{:032x}.tmp", u128::from_le_bytes(random)));
    let mut out = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    let copy = File::open(source)
        .and_then(|mut file| io::copy(&mut file, &mut out))
        .and_then(|_| out.sync_all());
    drop(out);
    let result = copy
        .map_err(|e| e.to_string())
        .and_then(|_| publish_new(&temp, &dir.join(format!("{name}.fbx"))));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

const BLENDER_IMPORT: &str = "import bpy,os; bpy.ops.wm.read_factory_settings(use_empty=True); bpy.ops.import_scene.fbx(filepath=os.environ['GENIE_FBX_PATH'])";

fn import_command(
    target: Target,
    exe: &Path,
    source: &Path,
    resources: &Path,
) -> Result<Command, String> {
    let mut cmd = Command::new(exe);
    cmd.current_dir(exe.parent().ok_or("Missing application directory")?);
    cmd.env("GENIE_FBX_PATH", source);
    match target {
        Blender => {
            cmd.args(["--factory-startup", "--python-expr", BLENDER_IMPORT]);
        }
        Maya => {
            cmd.args(["-command", r#"loadPlugin -quiet "fbxmaya"; file -import -type "FBX" (getenv "GENIE_FBX_PATH"); viewFit;"#]);
        }
        Max => {
            cmd.args(["-mxs", r#"importFile (systemTools.getEnvVariable "GENIE_FBX_PATH") #noPrompt using:FBXIMP; max zoomext sel all"#]);
        }
        Houdini => {
            let script = resources.join("resources/genie_import_fbx.py");
            if !script.is_file() {
                return Err("The Houdini import script is missing. Reinstall Genie 3D.".into());
            }
            cmd.arg(script);
        }
        Cinema => {
            cmd.arg(source);
        }
        _ => return Err("Choose a 3D application.".into()),
    }
    Ok(cmd)
}

#[tauri::command]
pub async fn send_creative_asset(
    app: tauri::AppHandle,
    target: Target,
    destination: PathBuf,
    file_path: PathBuf,
) -> Result<PathBuf, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_asset(&file_path)?;
        // The webview can only confirm a discovered or native-picker-approved path.
        if target.resolve(&app).as_ref() != Some(&destination) {
            return Err("Destination changed or unavailable. Rescan or choose it again.".into());
        }
        if target.app().is_none() {
            return deliver_file(&file_path, &destination, target);
        }
        let resources = app.path().resource_dir().map_err(|e| e.to_string())?;
        import_command(target, &destination, &file_path, &resources)?
            .spawn()
            .map_err(|e| format!("Could not launch the application. {e}"))?;
        Ok(file_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "genie creative-{}-{}",
            std::process::id(),
            getrandom::u64().unwrap()
        ));
        fs::create_dir(&root).unwrap();
        root
    }

    #[test]
    fn versioned_installations_and_file_validation() {
        let root = fixture();
        for v in ["4.9", "4.10"] {
            let folder = root.join(format!("Blender Foundation/Blender {v}"));
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join("blender.exe"), b"fixture").unwrap();
        }
        let exe = Blender.detect(&root).unwrap();
        assert_eq!(
            exe,
            root.join("Blender Foundation/Blender 4.10/blender.exe")
        );
        assert!(Blender.destination(&exe).is_ok());
        assert!(Maya.destination(&exe).is_err());
        assert!(validate_asset(&exe).is_err());
        let bad = root.join("empty.fbx");
        fs::write(&bad, b"wrong format").unwrap();
        assert!(validate_asset(&bad).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn copies_to_verified_project_roots_and_preserves_existing_assets() {
        let root = fixture();
        let source = root.join("hero asset.fbx");
        fs::write(&source, b"Kaydara FBX Binary  test").unwrap();
        validate_asset(&source).unwrap();
        for (engine, marker, folder, dest) in [
            (
                Unity,
                "ProjectSettings/ProjectVersion.txt",
                "Assets",
                "Assets/Genie3D",
            ),
            (Unreal, "Studio.uproject", "Content", "Content/Genie3D"),
            (Godot, "project.godot", "", "Genie3D"),
        ] {
            let project = root.join(format!("{engine:?}"));
            fs::create_dir_all(project.join(folder)).unwrap();
            assert!(engine.destination(&project).is_err());
            fs::create_dir_all(project.join(marker).parent().unwrap()).unwrap();
            fs::write(project.join(marker), b"fixture").unwrap();
            let dir = engine.destination(&project).unwrap();
            assert_eq!(dir, project.join(dest));
            let out = deliver_file(&source, &dir, engine).unwrap();
            assert_eq!(out, dir.join("hero_asset.fbx"));
            assert_eq!(fs::read(&out).unwrap(), fs::read(&source).unwrap());
            fs::write(&out, b"user asset").unwrap();
            fs::write(dir.join("hero_asset_2.uasset"), b"existing").unwrap();
            assert_eq!(
                deliver_file(&source, &dir, engine).unwrap(),
                dir.join("hero_asset_3.fbx")
            );
            assert_eq!(fs::read(&out).unwrap(), b"user asset");
            assert_eq!(fs::read_dir(dir).unwrap().count(), 3);
        }
        assert_eq!(
            deliver_file(&source, &root, Folder).unwrap(),
            root.join("hero asset_2.fbx")
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn import_commands_keep_asset_paths_out_of_script_text() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let asset = root.join("d'Art & (test) $file.fbx");
        for app in [Blender, Maya, Max, Houdini, Cinema] {
            let exe = root.join(app.app().unwrap().2);
            let cmd = import_command(app, &exe, &asset, root).unwrap();
            assert_eq!(cmd.get_program(), exe);
            if app == Cinema {
                assert_eq!(cmd.get_args().collect::<Vec<_>>(), vec![asset.as_os_str()]);
            } else {
                assert!(cmd.get_envs().any(
                    |(key, value)| key == "GENIE_FBX_PATH" && value == Some(asset.as_os_str())
                ));
                assert!(cmd
                    .get_args()
                    .all(|arg| !arg.to_string_lossy().contains("$file")));
            }
        }
        assert!(import_command(Unity, root, &asset, root).is_err());
    }
}
