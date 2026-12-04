"""Bounded execution lanes and cooperative cancellation primitives."""
from contextvars import ContextVar

current_run_id: ContextVar[str | None] = ContextVar('active_agent_run_id', default=None)


class RunInterrupted(Exception):
    """Raised only at a safe stopping point for an active run."""
