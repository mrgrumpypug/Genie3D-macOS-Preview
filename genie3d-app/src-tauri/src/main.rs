// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Force standard sRGB color profile in WebView2 so HDR monitors do not
    // promote the DirectComposition swapchain to unbounded scRGB, which blows
    // out window luminance during screen captures and Snipping Tool overlays.
    #[cfg(target_os = "windows")]
    {
        let current_args = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        if !current_args.contains("--force-color-profile=srgb") {
            let combined = if current_args.is_empty() {
                "--force-color-profile=srgb".to_string()
            } else {
                format!("{} --force-color-profile=srgb", current_args)
            };
            std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", combined);
        }
    }

    app_lib::run();
}
