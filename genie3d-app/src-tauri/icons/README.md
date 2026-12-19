# Desktop icon source

`app-icon.svg` is the user's final supplied SVG, preserved byte for byte. It is the authoritative desktop artwork. The earlier Affinity file is superseded; its embedded preview is no longer used.

Regenerate with the project's installed Tauri CLI:

```powershell
& genie3d-app/node_modules/.bin/tauri.cmd icon genie3d-app/src-tauri/icons/app-icon.svg --output <temporary-directory>
```

Copy only the generated top-level desktop PNG, ICO, ICNS and Appx files into this directory. `app-icon.png` is a convenience copy of generated `icon.png`. Mobile outputs are outside this task.

`tauri.conf.json` uses `icon.ico` for installer and uninstaller, and bundle icons supply the native application/window icon. Running processes retain their compiled icon until their next normal rebuild/restart. Genie3D Link has separate companion branding in `../link-web/`.
