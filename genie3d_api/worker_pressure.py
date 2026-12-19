"""Passive host-memory telemetry; only actual allocation failures stop work."""
import os
import time
import ctypes


def available_commit():
    if os.name != 'nt':
        return None
    class Status(ctypes.Structure):
        _fields_ = [('length', ctypes.c_ulong), ('load', ctypes.c_ulong)] + [
            (name, ctypes.c_ulonglong) for name in
            ('total_physical', 'available_physical', 'total_commit', 'available_commit',
             'total_virtual', 'available_virtual', 'extended_virtual')]
    status = Status()
    status.length = ctypes.sizeof(status)
    return int(status.available_commit) if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)) else None


class MemoryPressure:
    def __init__(self, grace_seconds=10., clock=time.monotonic):
        self.since = None
        self.warned = False
        self.clock = clock
        self.grace_seconds = grace_seconds

    def check(self, available, commit, log):
        if not self.warned:
            log(f'Host memory telemetry: available={available} bytes, commit={commit}; '
                'no predictive RAM cutoff, OS paging manages allocations.')
            self.warned = True
