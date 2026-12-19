#[cfg(target_os = "windows")]
mod imp {
    use std::path::PathBuf;
    use std::sync::Once;
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_DWORD, REG_SZ,
    };
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
    use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

    pub(crate) const APP_USER_MODEL_ID: &str = "com.genie3d.app";
    const APP_DISPLAY_NAME: &str = "Genie3D Preview Alpha";
    const ICON_BG_COLOR: &str = "FF07070E";

    static INIT_AUMID: Once = Once::new();

    fn resolve_icon_uri() -> Option<String> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                candidates.push(dir.join("icons").join("app-icon.png"));
                candidates.push(dir.join("icons").join("icon.png"));
                candidates.push(dir.join("icons").join("icon.ico"));
                candidates.push(dir.join("app-icon.png"));
                candidates.push(dir.join("icon.ico"));
            }
        }
        let manifest_icons = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("icons");
        candidates.push(manifest_icons.join("app-icon.png"));
        candidates.push(manifest_icons.join("icon.png"));
        candidates.push(manifest_icons.join("icon.ico"));

        candidates
            .into_iter()
            .find(|p| p.is_file())
            .map(|p| p.to_string_lossy().into_owned())
    }

    fn write_reg_sz(hkey: HKEY, name: &str, value: &str) {
        let value_name = HSTRING::from(name);
        let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let bytes = std::slice::from_raw_parts(
                wide.as_ptr() as *const u8,
                wide.len() * std::mem::size_of::<u16>(),
            );
            let _ = RegSetValueExW(hkey, &value_name, Some(0), REG_SZ, Some(bytes));
        }
    }

    fn write_reg_dword(hkey: HKEY, name: &str, value: u32) {
        let value_name = HSTRING::from(name);
        let bytes = value.to_le_bytes();
        unsafe {
            let _ = RegSetValueExW(hkey, &value_name, Some(0), REG_DWORD, Some(&bytes));
        }
    }

    pub fn init_aumid() {
        INIT_AUMID.call_once(|| {
            unsafe {
                let _ = SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(APP_USER_MODEL_ID));
            }

            let subkey = HSTRING::from(format!(
                "Software\\Classes\\AppUserModelId\\{}",
                APP_USER_MODEL_ID
            ));

            unsafe {
                let mut hkey = HKEY::default();
                let status = RegCreateKeyW(HKEY_CURRENT_USER, &subkey, &mut hkey);
                if status.is_ok() {
                    write_reg_sz(hkey, "DisplayName", APP_DISPLAY_NAME);
                    write_reg_sz(hkey, "IconBackgroundColor", ICON_BG_COLOR);
                    write_reg_dword(hkey, "ShowInSettings", 1);
                    if let Some(icon_uri) = resolve_icon_uri() {
                        write_reg_sz(hkey, "IconUri", &icon_uri);
                    }
                    let _ = RegCloseKey(hkey);
                }
            }
        });
    }

    fn escape_xml(input: &str) -> String {
        let mut out = String::with_capacity(input.len());
        for ch in input.chars() {
            match ch {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\'' => out.push_str("&apos;"),
                _ => out.push(ch),
            }
        }
        out
    }

    pub(crate) fn build_toast_xml(title: &str, body: &str) -> String {
        let safe_title = escape_xml(title.trim());
        let safe_body = escape_xml(body.trim());
        if safe_body.is_empty() {
            format!(
                "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text></binding></visual><audio silent=\"true\"/></toast>",
                safe_title
            )
        } else {
            format!(
                "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual><audio silent=\"true\"/></toast>",
                safe_title, safe_body
            )
        }
    }

    pub fn send(title: String, body: String, tag: Option<String>) -> Result<(), String> {
        init_aumid();

        unsafe {
            if let Err(err) = RoInitialize(RO_INIT_MULTITHREADED) {
                if err.code() != RPC_E_CHANGED_MODE {
                    return Err(format!("WinRT initialization failed: {err}"));
                }
            }
        }

        let xml = build_toast_xml(&title, &body);
        let doc = XmlDocument::new().map_err(|e| format!("Failed to create toast XML: {e}"))?;
        doc.LoadXml(&HSTRING::from(xml))
            .map_err(|e| format!("Failed to parse toast XML: {e}"))?;

        let toast = ToastNotification::CreateToastNotification(&doc)
            .map_err(|e| format!("Failed to create ToastNotification: {e}"))?;

        if let Some(raw_tag) = tag {
            let trimmed: String = raw_tag.trim().chars().take(64).collect();
            if !trimmed.is_empty() {
                let _ = toast.SetTag(&HSTRING::from(trimmed));
            }
        }

        let notifier =
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_USER_MODEL_ID))
                .map_err(|e| format!("Failed to create ToastNotifier: {e}"))?;

        notifier
            .Show(&toast)
            .map_err(|e| format!("Failed to show ToastNotification: {e}"))?;

        Ok(())
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    pub fn init_aumid() {}

    pub fn send(_title: String, _body: String, _tag: Option<String>) -> Result<(), String> {
        Ok(())
    }
}

pub fn init_app_user_model_id() {
    imp::init_aumid();
}

#[tauri::command]
pub async fn send_desktop_notification(
    title: String,
    body: String,
    tag: Option<String>,
) -> Result<(), String> {
    if title.trim().is_empty() {
        return Ok(());
    }
    tokio::task::spawn_blocking(move || imp::send(title, body, tag))
        .await
        .map_err(|e| format!("Notification task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "windows")]
    #[test]
    fn windows_toast_xml_and_send_smoke_test() {
        let xml = super::imp::build_toast_xml("Model <Ready> & Done", "Body \"text\"");
        assert!(xml.contains("&lt;Ready&gt; &amp; Done"));
        assert!(xml.contains("<audio silent=\"true\"/>"));

        let res = super::imp::send(
            "Genie3D Preview Alpha".to_string(),
            "Windows Toast smoke test".to_string(),
            Some("smoke-test".to_string()),
        );
        assert!(res.is_ok(), "Expected Windows Toast send to succeed: {res:?}");
    }
}
