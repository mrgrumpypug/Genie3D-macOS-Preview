"""Sample local process-tree memory without retaining model references."""
import os
import subprocess
import threading
import time

import psutil


def memory_snapshot():
    """Attribute stage-boundary memory without importing models or retaining owners."""
    snapshot = {"time": time.time(), "system_available_bytes": None,
                "desktop_observed": False, "processes": [], "incomplete": False}
    try:
        snapshot["system_available_bytes"] = psutil.virtual_memory().available
        root = psutil.Process(os.getpid())
        family = [root, *root.children(recursive=True)]
        worker_ids = {p.pid for p in family if p.pid != root.pid}
        for parent in root.parents():
            if parent.name().lower() == 'app.exe':
                family = [parent, *parent.children(recursive=True)]
                snapshot['desktop_observed'] = True
                break
        for process in family:
            try:
                name = process.name()
                memory = process.memory_info()
                role = ('coordinator' if process.pid == root.pid else
                        'worker' if process.pid in worker_ids else
                        'webview' if name.lower() == 'msedgewebview2.exe' else 'desktop_or_backend')
                snapshot['processes'].append(dict(pid=process.pid, name=name, role=role,
                    rss_bytes=memory.rss, private_bytes=getattr(memory, 'private', None)))
            except (psutil.Error, OSError):
                snapshot['incomplete'] = True
    except (psutil.Error, OSError):
        snapshot['incomplete'] = True
    return snapshot


class ResourceMonitor:
    """RSS is a conservative sum (shared pages may be counted repeatedly).

    Device memory is total NVIDIA device usage, including other applications.
    Samples are not allocator-exact peaks and are labelled accordingly.
    """
    def __init__(self, interval=1.0):
        self.interval = interval
        self.stop_event = threading.Event()
        self.report = {"sampling_seconds": interval, "samples": 0,
                       "peak_tree_rss_bytes": 0, "minimum_system_available_bytes": None,
                       "peak_device_used_mib": None, "device_samples": 0,
                       "measurement": "sampled process-tree RSS; device-wide NVIDIA usage"}
        self.thread = threading.Thread(target=self._run, daemon=True, name="fusion-memory-sampler")

    def start(self):
        self.thread.start()
        return self

    def _run(self):
        root = psutil.Process(os.getpid())
        while not self.stop_event.is_set():
            try:
                rss = 0
                for process in [root, *root.children(recursive=True)]:
                    try:
                        rss += process.memory_info().rss
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        pass
                self.report["peak_tree_rss_bytes"] = max(self.report["peak_tree_rss_bytes"], rss)
                available = psutil.virtual_memory().available
                self.report["minimum_system_available_bytes"] = min(self.report["minimum_system_available_bytes"] or available, available)
                self.report["samples"] += 1
                if self.report["samples"] % 2 == 1:
                    sample = subprocess.run(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                        capture_output=True, text=True, timeout=2,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    if sample.returncode == 0:
                        used = max(int(line.strip()) for line in sample.stdout.splitlines())
                        self.report["peak_device_used_mib"] = max(self.report["peak_device_used_mib"] or 0, used)
                        self.report["device_samples"] += 1
            except (OSError, ValueError, psutil.Error, subprocess.TimeoutExpired):
                pass
            self.stop_event.wait(self.interval)

    def finish(self):
        self.stop_event.set()
        self.thread.join(timeout=4)
        return dict(self.report)
