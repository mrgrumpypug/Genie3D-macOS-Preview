"""Owned desktop worker: private stdin shutdown channel, no public kill API."""
import sys
import threading
import os

import uvicorn


def watch_parent(server, stream):
    # Do not block in a Windows CRT stdin read: NumPy/OpenBLAS initialization
    # can wait on the same CRT locks, deadlocking engine imports at startup.
    # The private pipe needs only a byte or EOF to request shutdown.
    if sys.platform == "win32":
        import ctypes
        import msvcrt
        import time
        from ctypes import wintypes
        peek = ctypes.WinDLL("kernel32", use_last_error=True).PeekNamedPipe
        peek.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
                         ctypes.c_void_p, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
        peek.restype = wintypes.BOOL
        handle = msvcrt.get_osfhandle(stream.fileno())
        available = wintypes.DWORD()
        while peek(handle, None, 0, None, ctypes.byref(available), None):
            if available.value:
                break
            time.sleep(0.05)
    else:
        import select
        select.select([stream], [], [])
    server.should_exit = True


def main():
    if os.environ.get('GENIE_DATA_DIR'):
        from pathlib import Path
        data = Path(os.environ['GENIE_DATA_DIR']).resolve()
        data.mkdir(parents=True, exist_ok=True)
        os.chdir(data)
        for variable, folder in [('TEMP', 'temp'), ('TMP', 'temp'),
                ('TORCHINDUCTOR_CACHE_DIR', 'caches/torchinductor'), ('NUMBA_CACHE_DIR', 'caches/numba'),
                ('MPLCONFIGDIR', 'caches/matplotlib'), ('HF_HOME', 'caches/huggingface')]:
            path = data / folder
            path.mkdir(parents=True, exist_ok=True)
            os.environ[variable] = str(path)
    server = uvicorn.Server(uvicorn.Config(
        "genie3d_api.installer_setup:app" if os.environ.get('GENIE_DATA_DIR') else "genie3d_api.server:app",
        host="127.0.0.1", port=8765,
        log_level="info", timeout_graceful_shutdown=1,
    ))
    threading.Thread(target=watch_parent, args=(server, sys.stdin), daemon=True).start()
    server.run()


if __name__ == "__main__":
    main()
