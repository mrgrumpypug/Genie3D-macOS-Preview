import os
import io
import time
import json
import base64
import ctypes
import threading
import subprocess
import socket
import requests
import gc
from typing import Optional, Dict, Any

try:
    import torch
except ImportError:
    torch = None

from .base_adapter import BaseRuntimeAdapter, RuntimeState

# --- Windows Job Object setup ---
class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", ctypes.wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", ctypes.wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", ctypes.wintypes.DWORD),
        ("SchedulingClass", ctypes.wintypes.DWORD),
    ]

class IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_uint64),
        ("WriteOperationCount", ctypes.c_uint64),
        ("OtherOperationCount", ctypes.c_uint64),
        ("ReadTransferCount", ctypes.c_uint64),
        ("WriteTransferCount", ctypes.c_uint64),
        ("OtherTransferCount", ctypes.c_uint64),
    ]

class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]

def _create_job_object():
    if os.name != 'nt':
        return None
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        return None
    info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
    JobObjectExtendedLimitInformation = 9
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not kernel32.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info)):
        return None
    return job

def _assign_process_to_job(job, pid):
    if os.name != 'nt' or not job:
        return
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    PROCESS_ALL_ACCESS = 0x1F0FFF
    h_process = kernel32.OpenProcess(PROCESS_ALL_ACCESS, False, pid)
    if h_process:
        kernel32.AssignProcessToJobObject(job, h_process)
        kernel32.CloseHandle(h_process)

# --- Process Manager ---
class SdcppProcessManager:
    def __init__(self, cmd: list[str]):
        self.cmd = cmd
        self.process = None
        self.job = _create_job_object()
        self._stdout_thread = None
        self._stderr_thread = None

    def start(self):
        self.process = subprocess.Popen(
            self.cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
            text=True,
            bufsize=1
        )
        if os.name == 'nt' and self.job:
            _assign_process_to_job(self.job, self.process.pid)
            
        self._stdout_thread = threading.Thread(target=self._log_stream, args=(self.process.stdout, "STDOUT"), daemon=True)
        self._stderr_thread = threading.Thread(target=self._log_stream, args=(self.process.stderr, "STDERR"), daemon=True)
        self._stdout_thread.start()
        self._stderr_thread.start()

    def _log_stream(self, stream, prefix):
        for line in iter(stream.readline, ''):
            if line:
                print(f"[sd-server {prefix}] {line.strip()}")

    def is_running(self):
        if self.process is None:
            return False
        return self.process.poll() is None

    def terminate(self):
        if self.process:
            if self.is_running():
                self.process.terminate()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
            self.process = None

class SdcppAdapter(BaseRuntimeAdapter):
    def __init__(self, model_id: str, manifest: dict):
        super().__init__(model_id, manifest)
        self.process_manager: Optional[SdcppProcessManager] = None
        self.port: int = 0
        self.host: str = "127.0.0.1"
        self._current_job_id: Optional[int] = None
        
    def _find_free_port(self) -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind((self.host, 0))
            return s.getsockname()[1]

    def _wait_for_readiness(self, timeout=180):
        start_time = time.time()
        url = f"http://{self.host}:{self.port}/sdcpp/v1/capabilities"
        while time.time() - start_time < timeout:
            if self.process_manager and not self.process_manager.is_running():
                raise RuntimeError("sd-server process exited prematurely during startup.")
            try:
                response = requests.get(url, timeout=2)
                if response.status_code == 200:
                    caps = response.json()
                    if "img_gen" in caps.get("supported_modes", []):
                        return True
            except requests.exceptions.RequestException:
                pass
            time.sleep(1)
        raise TimeoutError("sd-server did not become ready within timeout.")

    def load(self):
        self._set_state(RuntimeState.STARTING)
        try:
            sdcpp_config = self.manifest.get("sdcpp_config")
            if not sdcpp_config:
                raise ValueError("Manifest missing 'sdcpp_config' declarative configuration.")

            binary = sdcpp_config.get("binary", r"bin\sd-cli\sd-server.exe")
            base_dir = os.path.join(os.path.dirname(__file__), "..", "..")
            binary_path = os.path.normpath(os.path.join(base_dir, binary))

            if not os.path.exists(binary_path):
                raise FileNotFoundError(f"sd-server binary not found at {binary_path}")

            self.port = self._find_free_port()

            cmd = [
                binary_path,
                "--listen-ip", self.host,
                "--listen-port", str(self.port)
            ]
            
            # Map configuration fields to CLI args
            arg_map = {
                "diffusion_model": "--diffusion-model",
                "llm": "--llm",
                "tokenizer": "--tokenizer",
                "vae": "--vae",
                "embeddings_connectors": "--embeddings-connectors",
            }
            
            for config_key, arg_flag in arg_map.items():
                if config_key in sdcpp_config:
                    path = os.path.normpath(os.path.join(base_dir, sdcpp_config[config_key]))
                    cmd.extend([arg_flag, path])

            self.process_manager = SdcppProcessManager(cmd)
            self.process_manager.start()

            self._wait_for_readiness()
            self._set_state(RuntimeState.READY)
        except Exception as e:
            self._set_state(RuntimeState.FAILED, str(e))
            self.purge()
            raise

    def generate(self, request: Dict[str, Any]) -> bytes:
        if self.state != RuntimeState.READY:
            if self.state == RuntimeState.RESTART_REQUIRED:
                print("[SdcppAdapter] Restart required detected. Purging and reloading...")
                self.purge()
                self.load()
            else:
                raise RuntimeError(f"Cannot generate in state: {self.state}")

        if not self.process_manager or not self.process_manager.is_running():
            print("[SdcppAdapter] Process died unexpectedly. Purging and reloading...")
            self.purge()
            self.load()

        self._set_state(RuntimeState.GENERATING)
        try:
            url = f"http://{self.host}:{self.port}/sdcpp/v1/img_gen"
            payload = {
                "prompt": request["prompt"],
                "width": request.get("width", 512),
                "height": request.get("height", 512),
                "steps": request.get("steps", 4),
                "sample_steps": request.get("steps", 4),
                "cfg_scale": request.get("guidance_scale", 4.0),
                "seed": request.get("seed", 42),
                "batch_count": 1
            }
            if request.get("negative_prompt"):
                payload["negative_prompt"] = request["negative_prompt"]

            response = requests.post(url, json=payload)
            response.raise_for_status()
            job_data = response.json()
            
            images = job_data.get("images", [])
            # Some versions might return it in data
            if not images and "data" in job_data:
                images = job_data["data"]
                
            if not images or not (images[0].get("b64_json") or images[0].get("url")):
                raise RuntimeError("Generation completed but no image data returned.")
            
            b64_data = images[0].get("b64_json")
            if not b64_data:
                # If there's an image string directly, some sd-server return it as base64 in data directly?
                pass
            
            png_bytes = base64.b64decode(b64_data)
            self._set_state(RuntimeState.READY)
            self._current_job_id = None
            return png_bytes

        except Exception as e:
            if self.state != RuntimeState.RESTART_REQUIRED:
                self._set_state(RuntimeState.FAILED, str(e))
            raise

    def cancel(self):
        if self.state != RuntimeState.GENERATING or not self._current_job_id:
            return

        try:
            # Note: stable-diffusion.cpp pinned commit c678dfe advertises:
            # cancel_queued = true, cancel_generating = false
            # Attempt to cancel via API first. If it's queued, this will work.
            cancel_url = f"http://{self.host}:{self.port}/sdcpp/v1/jobs/{self._current_job_id}/cancel"
            res = requests.post(cancel_url)
            
            if res.status_code == 409:
                # 409 means job is already generating. Graceful cancellation unsupported.
                print("[SdcppAdapter] Job is generating. Terminating process to cancel.")
                self.process_manager.terminate()
                self._set_state(RuntimeState.RESTART_REQUIRED, "Forced termination due to active cancellation.")
                self._current_job_id = None
            else:
                # Cancelled successfully (was queued)
                pass
        except Exception as e:
            print(f"[SdcppAdapter] Error during cancellation: {e}")
            self.process_manager.terminate()
            self._set_state(RuntimeState.RESTART_REQUIRED, "Forced termination due to cancellation error.")
            self._current_job_id = None

    def purge(self):
        print("[SdcppAdapter] Purging sd-server process...")
        if self.process_manager:
            self.process_manager.terminate()
            self.process_manager = None
            
        # Reclaim local Python-side VRAM if anything leaked
        gc.collect()
        if torch is not None and torch.cuda.is_available():
            torch.cuda.empty_cache()
            torch.cuda.ipc_collect()
            
        self._current_job_id = None
        self._set_state(RuntimeState.STOPPED)
