"""Interactive scheduling capability; passive ownership check, no RAM floors."""
from __future__ import annotations

import sys


def generation_availability(*, lifecycle_busy: bool = False, submission_busy: bool = False) -> dict:
    from genie3d_api.hardware_arbiter import arbiter

    runner = sys.modules.get('genie3d_api.gen_runner')
    orchestrator_module = sys.modules.get('genie3d_api.orchestrator.model_orchestrator')
    orchestrator = getattr(orchestrator_module, '_global_orchestrator', None)
    batch_module = sys.modules.get('genie3d_api.batch_scheduler')
    batch = getattr(batch_module, '_manager', None)
    busy = (lifecycle_busy or submission_busy or arbiter.locked()
            or bool(runner and runner.is_busy())
            or bool(orchestrator and orchestrator.is_busy())
            or bool(batch and batch.has_pending_work()))
    return {
        'available': not busy,
        # Interactive model ownership is exclusive even on a multi-GPU host.
        # Batch parallel qualification is not an interactive concurrency contract.
        'simultaneous': False,
        'simultaneous_reason': 'Simultaneous generation is not supported by the current generation pipeline. New work will queue.',
        'reason': 'Waiting for current generations to finish.' if busy else '',
    }
