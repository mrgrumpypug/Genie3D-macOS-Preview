import os
import sys
import time
import logging
import threading
import psutil
from pathlib import Path

_logger_instance = None
_monitor_thread = None

def setup_logger(log_dir: str | None = None) -> logging.Logger:
    global _logger_instance
    if _logger_instance is not None:
        return _logger_instance

    if log_dir is None:
        from genie3d_api.runtime_paths import DATA, PACKAGED
        log_dir = str(DATA / 'logs') if PACKAGED else 'logs'
    os.makedirs(log_dir, exist_ok=True)
    log_file = os.path.join(log_dir, "detailed_system.log")

    logger = logging.getLogger("genie3d_system")
    logger.setLevel(logging.DEBUG)

    # Rotating file handler capped at 10MB with 3 backups to prevent disk & memory explosion
    from logging.handlers import RotatingFileHandler
    fh = RotatingFileHandler(log_file, maxBytes=10*1024*1024, backupCount=3, encoding='utf-8')
    fh.setLevel(logging.DEBUG)
    formatter = logging.Formatter(
        '%(asctime)s | %(levelname)-7s | [%(threadName)s] %(message)s',
        datefmt='%Y-%m-%d %H:%M:%S'
    )
    fh.setFormatter(formatter)
    logger.addHandler(fh)

    _logger_instance = logger
    return logger

def start_resource_monitor(logger: logging.Logger, interval_sec: float = 3.0):
    global _monitor_thread
    if _monitor_thread is not None and _monitor_thread.is_alive():
        return

    def monitor_loop():
        try:
            import torch
            has_torch = True
        except ImportError:
            has_torch = False

        while True:
            try:
                # System RAM
                ram = psutil.virtual_memory()
                ram_msg = f"RAM: {ram.percent}% ({ram.used / (1024**3):.1f}GB / {ram.total / (1024**3):.1f}GB)"
                
                # GPU VRAM
                vram_msg = ""
                if has_torch and torch.cuda.is_available():
                    alloc = torch.cuda.memory_allocated() / (1024**3)
                    resrv = torch.cuda.memory_reserved() / (1024**3)
                    vram_msg = f" | VRAM (Alloc: {alloc:.2f}GB, Reserv: {resrv:.2f}GB)"
                
                logger.info(f"[MONITOR] {ram_msg}{vram_msg}")
            except Exception as e:
                logger.error(f"[MONITOR] Error fetching stats: {e}")
            
            time.sleep(interval_sec)

    _monitor_thread = threading.Thread(target=monitor_loop, daemon=True, name="ResourceMonitor")
    _monitor_thread.start()
    logger.info("Started background resource monitor.")

def _trace_calls_and_returns(frame, event, arg):
    """
    A sys.settrace callback that logs line executions ONLY inside genie3d_api.
    """
    co = frame.f_code
    filename = co.co_filename
    
    # Only trace our own code to prevent massive slowdowns
    # Skip the logger itself to avoid recursion/spam
    if "genie3d_api" not in filename or "system_logger.py" in filename:
        return None
        
    line_no = frame.f_lineno
    func_name = co.co_name

    logger = logging.getLogger("genie3d_system")
    
    if event == "call":
        logger.debug(f"[TRACE] CALL  -> {filename}:{line_no} func: {func_name}()")
        return _trace_calls_and_returns
    elif event == "line":
        logger.debug(f"[TRACE] LINE  -> {filename}:{line_no} func: {func_name}()")
        return _trace_calls_and_returns
    elif event == "return":
        logger.debug(f"[TRACE] RET   <- {filename}:{line_no} func: {func_name}()")
    
    return None

def start_execution_trace():
    """
    Tracing is disabled by default to prevent extreme CPU/RAM degradation and crash.
    """
    pass

def stop_execution_trace():
    pass
