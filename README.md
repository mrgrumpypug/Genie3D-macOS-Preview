# Genie3D Preview Alpha

Local image-to-mesh desktop application with a React/TypeScript UI, Tauri shell, and Python FastAPI backend. Normal generation uses Hunyuan3D 2.1 for one photo and Genie Fusion 2.5 for multiple photos.

Private source repository: [Genie3D-Preview-Alpha](https://github.com/mrgrumpypug/Genie3D-Preview-Alpha), branch `main`. See [repository, dependency and storage guide](docs/agent/PREVIEW_ALPHA.md) for what Git contains, where weights live, fresh-clone requirements and cleanup gates. Weights, local environments and personal projects need separate downloads/backups; they are not part of a Git clone.

[Installer experiment status](docs/agent/INSTALLER_STATUS_2026-10-18.md): independent runtime inference passed; final native installer qualification remains open.

Start with [AGENTS.md](AGENTS.md) for development work and [current state](docs/agent/STATE.md) to resume. [Architecture](docs/agent/ARCHITECTURE.md), [operations](docs/agent/OPERATIONS.md), and the [context index](docs/agent/INDEX.md) describe the inspected implementation.

From the workspace root, use `python scripts/agent_context.py packet --topic overview` for a compact handoff and `python scripts/agent_context.py check` for documentation drift checks. No model/API dependency is needed for these commands.

See the operations guide before launching the application: existing launchers perform process cleanup. This documentation audit did not certify a fresh installation or GPU runtime.

[Audit findings](docs/agent/AUDIT.md), [proposed goals](docs/agent/GOALS.md), and [changelog](CHANGELOG.md) distinguish delivered work from follow-ups. The [original handoff](_CODEX_HANDOFF/README.md) remains historical reference; its provider architecture is a proposal. The [old BrickGenius README](docs/agent/archive/README.brickgenius.md) is preserved for history.
