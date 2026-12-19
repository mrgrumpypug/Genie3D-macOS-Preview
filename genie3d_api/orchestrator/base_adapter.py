import enum
from typing import Optional, Dict, Any

class RuntimeState(enum.Enum):
    STOPPED = "STOPPED"
    STARTING = "STARTING"
    READY = "READY"
    GENERATING = "GENERATING"
    FAILED = "FAILED"
    RESTART_REQUIRED = "RESTART_REQUIRED"

class BaseRuntimeAdapter:
    """Generic interface for reference-generation runtimes."""

    def __init__(self, model_id: str, manifest: dict):
        self.model_id = model_id
        self.manifest = manifest
        self._state = RuntimeState.STOPPED
        self._last_error: Optional[str] = None

    @property
    def state(self) -> RuntimeState:
        return self._state

    @property
    def last_error(self) -> Optional[str]:
        return self._last_error

    def load(self):
        """Loads the model and transitions to READY."""
        raise NotImplementedError

    def generate(self, request: Dict[str, Any]) -> bytes:
        """
        Executes generation and returns the raw PNG bytes.
        Request structure: { 'prompt': str, 'negative_prompt': str, 'seed': int, 'steps': int, 'guidance_scale': float, 'width': int, 'height': int }
        """
        raise NotImplementedError

    def cancel(self):
        """
        Requests cancellation of the current generation.
        May transition state to RESTART_REQUIRED if graceful cancellation is unsupported.
        """
        raise NotImplementedError

    def purge(self):
        """
        Terminates the runtime, reaps any processes, and reclaims VRAM.
        Transitions state to STOPPED.
        """
        raise NotImplementedError

    def _set_state(self, state: RuntimeState, error: Optional[str] = None):
        self._state = state
        if error is not None:
            self._last_error = error
