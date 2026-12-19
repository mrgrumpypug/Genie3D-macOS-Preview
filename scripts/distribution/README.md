# Windows split installer

This is a private test release. Normal 3D generation has two paths: Hunyuan3D2.1
for one image and Fusion2.5 for multiple images. Legacy generation and candidate
inspection are session-only Developer Tools options. The photo path automatically
exports one canonical GLB; a successful job does not establish dimensional accuracy.

## Layout

- Installer: Tauri frontend, reviewed inference source, embedded Python and small bootstrap dependencies.
- Installed application: read-only `payload/` and `python/` resources beside the executable.
- User app data: private `runtime/python`, `downloads`, `caches`, `models/weights`,
  `Hunyuan3D-weights` and `output`. Uninstalling the program preserves this directory.
- Existing model-folder reuse verifies pinned files and the qualified converted shape;
  it never writes to that original folder. Missing/incompatible files stop with a retry option.
- Development checkout, original models and outputs are not reorganized or deleted.

The test identity is `com.genie3d.installertest`, separate from `com.genie3d.app`,
with a distinct `genie3d-installer-test.exe`. Setup/uninstall refuse to terminate
a running test app. The earlier generic-name diagnostic installer is superseded.
The current desktop API uses8765; close other Genie3D instances before testing its
owned installed backend. Do not kill an unrelated port owner or report attachment
to a development backend as an independent installed launch.

## Downloads and qualification

`runtime-lock.json` pins97 Windows wheels with SHA256 and lengths (2,960,126,438bytes).
Two locally compiled native distributions are included as small wheels with their
licenses and RECORD-verified provenance. The runtime requires no recipient compiler.
`model-lock.json` pins official Hugging Face revisions and SHA256 or Git-blob hashes.
Mandatory payloads are Hunyuan2.1, DA3, BiRefNet and SAM2; FLUX is optional.
Hunyuan's official checkpoint is converted in a disposable mmap CPU process to the
exact safetensors payload used by the qualified memory-efficient loader.

Downloads retain partials, validate resume ranges, check complete digests and promote
files atomically. Verified files work offline. Retry uses the same official pinned
URL and Hugging Face download endpoint; an independent hosted mirror is not configured.
The UI offers retry or verified existing-folder reuse. It reports actual per-file
bytes, runtime-install activity and errors. Setup readiness includes CUDA/native-import
checks; actual inference/export is a separate release acceptance gate.

Requirements: Windows x64, NVIDIA CUDA GPU with at least 8 GB VRAM, current NVIDIA
driver, and at least 26 GiB free disk (more for optional models).
The fresh Lancia47.4min job produced a plausible GLB, but failed memory acceptance
under the busy laptop's paging pressure. Do not label this a completed optimization.

## Build

Create a fresh allowlisted stage; never reuse a dirty payload directory:

```powershell
.\venv\Scripts\python.exe scripts/distribution/stage.py --output distribution/stage-release-20261017-f
```

`--bootstrap-from` only copies files listed in the prior bootstrap inventory after
digest verification. Omit it for a new bootstrap. The distribution overlay points
to a specific reviewed stage; update that path for the next version. Then from
`genie3d-app/`:

```powershell
npx tauri build --config src-tauri/tauri.installer-test.conf.json
```

Tauri produces a current-user NSIS setupEXE and an MSI. Prefer the setupEXE for
the private test. MSIX requires separate packaging and trusted signing; none is
claimed here. No certificate trust or system security settings are changed.

Release evidence and outstanding checks live in
`docs/agent/tasks/2026-10-17-two-mode-release.md`. A build alone is not install,
inference, export, uninstall or other-computer acceptance.
