"""
remote_daemon.py — Standalone zero-Tauri headless Genie3D Remote Companion host.

Usage:
    python -m genie3d_api.remote_daemon [--port 8765] [--pair] [--trust-file PATH] [--no-api]

Starts `genie3d_api.server` if not already running on 127.0.0.1:<port>, then
launches the Node PeerDesktop bridge (`scripts/remote-peer-daemon.mjs`) using
the shared `%APPDATA%/com.genie3d.app/link-peer-v1.json` trust store so paired
phones connect headlessly with zero desktop GUI or WebView2 overhead.
"""

from __future__ import annotations

import argparse
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Optional


def _default_trust_path() -> Path:
    appdata = os.environ.get("APPDATA")
    if appdata:
        return Path(appdata) / "com.genie3d.app" / "link-peer-v1.json"
    return Path.home() / ".config" / "com.genie3d.app" / "link-peer-v1.json"


def _api_healthy(port: int) -> bool:
    url = f"http://127.0.0.1:{port}/health"
    try:
        with urllib.request.urlopen(url, timeout=1.5) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def _start_api_thread(port: int) -> None:
    import uvicorn
    from genie3d_api.server import app

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    server.run()


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Genie3D standalone headless remote daemon")
    parser.add_argument("--port", type=int, default=8765, help="Local genie3d_api port (default: 8765)")
    parser.add_argument("--pair", action="store_true", help="Print a fresh 8-char pairing code and wait for SAS approval")
    parser.add_argument("--auto-approve", action="store_true", help="Auto-approve incoming pairing requests in --pair mode (for trusted CLI use)")
    parser.add_argument("--trust-file", type=str, default=str(_default_trust_path()), help="Path to link-peer-v1.json")
    parser.add_argument("--no-api", action="store_true", help="Do not auto-start genie3d_api if port is offline")
    args = parser.parse_args(argv)

    repo_root = Path(__file__).resolve().parents[1]
    daemon_script = repo_root / "scripts" / "remote-peer-daemon.mjs"
    if not daemon_script.is_file():
        print(f"[remote_daemon] Missing {daemon_script}", file=sys.stderr)
        return 1

    node_bin = shutil.which("node")
    if not node_bin:
        print("[remote_daemon] Node.js is required to run PeerDesktop.", file=sys.stderr)
        return 1

    from genie3d_api.telemetry_hub import telemetry_hub

    telemetry_hub.set_headless_host(True)

    if not args.no_api and not _api_healthy(args.port):
        print(f"[remote_daemon] Starting headless genie3d_api on 127.0.0.1:{args.port}…", flush=True)
        api_thread = threading.Thread(target=_start_api_thread, args=(args.port,), daemon=True, name="genie-api-daemon")
        api_thread.start()
        deadline = time.monotonic() + 30.0
        while time.monotonic() < deadline:
            if _api_healthy(args.port):
                break
            time.sleep(0.25)
        else:
            print("[remote_daemon] Timed out waiting for genie3d_api /health.", file=sys.stderr)
            return 1
    else:
        print(f"[remote_daemon] Using genie3d_api on 127.0.0.1:{args.port}", flush=True)

    cmd = [
        node_bin,
        "--experimental-strip-types",
        str(daemon_script),
        "--api-port",
        str(args.port),
        "--trust-file",
        str(args.trust_file),
    ]
    if args.pair:
        cmd.append("--pair")
    if args.auto_approve:
        cmd.append("--auto-approve")

    proc = subprocess.Popen(cmd, cwd=str(repo_root))

    def _handle_sig(_signum, _frame):
        if proc.poll() is None:
            proc.terminate()

    signal.signal(signal.SIGINT, _handle_sig)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_sig)

    try:
        return proc.wait()
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


if __name__ == "__main__":
    raise SystemExit(main())
