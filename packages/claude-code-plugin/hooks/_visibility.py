"""Write-health visibility for the Neotoma Claude Code hooks.

Hooks are fail-open: a failed write must never block the agent. The cost of
that was that a failed write was logged only at debug level, so recording
could stop and nobody would see it. This module keeps the hooks fail-open and
makes the failure visible, with three small pieces:

1. ``store_with_health`` wraps one ``client.store`` call. It never raises,
   never retries and never loops (issue #2430). It records the outcome in a
   small local state file and, on a failure, raises ONE warning per session.
2. ``warn_once`` shows a plain warning at most once per session per kind
   (write failed, server address or token not configured, bundled client
   cannot import, recent writes failing). The text names the failure class
   and HTTP status only. It never contains the payload, the server address
   or the token.
3. ``recent_failure_warning`` reads the state file at session start and warns
   when recent writes have been failing, with the time of the last success.

Warnings reach the user two ways: a one-line message on stderr at the default
log level, and the hook JSON ``systemMessage`` field (collected here and
returned by ``hook_output``) which Claude Code shows to the user.

State lives in the existing hook state directory (``NEOTOMA_HOOK_STATE_DIR``,
default ``~/.neotoma/hook-state``). No credentials are read from any new
place: configuration is judged only from the two environment variables the
plugin already reads.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

HEALTH_FILE = "write-health.json"
# A warn-once marker older than this no longer counts, so a long-lived or
# reused session id cannot silence a warning forever.
MARKER_TTL_S = 24 * 60 * 60
# Consecutive failed writes before session start says recording is failing.
FAILING_THRESHOLD = 3
# Failures older than this are not "recent".
RECENT_FAILURE_WINDOW_S = 24 * 60 * 60

_PREFIX = "[neotoma-claude-code]"

# Warnings raised during this hook invocation, returned by ``hook_output``.
_pending: list[str] = []
# Session the hook is running for; set by the hook right after reading input.
_session_id = "claude-code-unknown"


def set_session(session_id: str | None) -> None:
    """Tell this module which session the running hook belongs to."""
    global _session_id
    _session_id = session_id or "claude-code-unknown"


def reset_pending() -> None:
    """Clear collected warnings (each hook process starts clean; tests call this)."""
    _pending.clear()


def now_utc_iso() -> str:
    """Full UTC timestamp with microsecond precision, e.g. 2026-01-02T03:04:05.123456Z."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


# ---------------------------------------------------------------------------
# State directory + atomic file helpers
# ---------------------------------------------------------------------------


def _state_dir() -> Path:
    # Reuse the one definition of the hook state directory.
    from _common import _hook_state_dir

    return _hook_state_dir()


def _safe(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]", "_", text) or "unknown"


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _read_health() -> dict[str, Any]:
    try:
        raw = json.loads((_state_dir() / HEALTH_FILE).read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return raw
    except Exception:
        pass
    return {}


def _write_health(state: dict[str, Any]) -> None:
    try:
        _atomic_write(_state_dir() / HEALTH_FILE, json.dumps(state))
    except Exception:
        # Visibility must never become a new way for a hook to fail.
        pass


# ---------------------------------------------------------------------------
# Failure classification (class + status only, never message text)
# ---------------------------------------------------------------------------


def classify_failure(exc: BaseException) -> str:
    """Name a failed write by class and HTTP status only.

    The exception message is deliberately not used: a transport error message
    can carry the request address, and an HTTP error body can echo the payload.
    """
    status = getattr(exc, "status", None)
    if isinstance(status, int) and not isinstance(status, bool):
        return f"HTTP {status}"
    name = type(exc).__name__
    lowered = name.lower()
    if "timeout" in lowered:
        return "timeout"
    if "connect" in lowered or str(exc).startswith("Network error"):
        return "network error"
    return name


# ---------------------------------------------------------------------------
# Warn once per session
# ---------------------------------------------------------------------------


def _claim_marker(kind: str) -> bool:
    """True if this is the first claim of ``kind`` for the session (atomic)."""
    try:
        path = _state_dir() / f"warned-{_safe(_session_id)}-{kind}"
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            if time.time() - path.stat().st_mtime > MARKER_TTL_S:
                path.unlink()
        except FileNotFoundError:
            pass
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        return True
    except FileExistsError:
        return False
    except Exception:
        # State directory unusable: say it rather than stay silent.
        return True


def warn_once(kind: str, text: str) -> bool:
    """Show ``text`` at the default log level, at most once per session per kind."""
    if not _claim_marker(kind):
        return False
    _pending.append(text)
    from _common import log

    log("warn", text)
    return True


def hook_output() -> dict[str, Any]:
    """Hook JSON response: a ``systemMessage`` carrying any new warnings."""
    if not _pending:
        return {}
    return {"systemMessage": f"{_PREFIX} " + " ".join(_pending)}


# ---------------------------------------------------------------------------
# Configuration and client availability
# ---------------------------------------------------------------------------


def note_client_unavailable(reason: str | None) -> None:
    """Say, once per session, that the bundled client could not be imported."""
    detail = f" ({reason})" if reason else ""
    warn_once(
        "client_unavailable",
        "Neotoma recording is off: the bundled client could not be imported"
        f"{detail}. Install the HTTP library it needs (httpx) for the Python "
        "that runs the hooks.",
    )


def note_configuration() -> None:
    """Say, once per session, when the server address or token is not set.

    Judged only from the two environment variables the plugin already reads;
    no new credential source is consulted and no value is ever printed.
    """
    missing = [
        name
        for name in ("NEOTOMA_BASE_URL", "NEOTOMA_TOKEN")
        if not (os.environ.get(name) or "").strip()
    ]
    if not missing:
        return
    warn_once(
        "not_configured",
        "Neotoma recording may not work: "
        + " and ".join(missing)
        + (" is" if len(missing) == 1 else " are")
        + " not set, so the hooks fall back to defaults.",
    )


# ---------------------------------------------------------------------------
# Write outcomes
# ---------------------------------------------------------------------------


def record_success() -> None:
    state = _read_health()
    state["last_success_at"] = now_utc_iso()
    state["consecutive_failures"] = 0
    _write_health(state)


def record_failure(failure_class: str) -> None:
    state = _read_health()
    state["consecutive_failures"] = int(state.get("consecutive_failures") or 0) + 1
    state["last_failure_at"] = now_utc_iso()
    state["last_failure_class"] = failure_class
    _write_health(state)


def store_with_health(client: Any, payload: dict[str, Any]) -> bool:
    """One ``client.store(payload)``: record the outcome, warn once on failure.

    Never raises, never retries. Returns True when the write succeeded.
    """
    try:
        client.store(payload)
    except Exception as exc:
        failure_class = classify_failure(exc)
        record_failure(failure_class)
        warn_once(
            "write_failed",
            f"Neotoma write failed ({failure_class}); recording may not be working. "
            "Further failures this session are not shown.",
        )
        from _common import log

        log("debug", f"store failed: {failure_class}")
        return False
    record_success()
    return True


# ---------------------------------------------------------------------------
# Session-start check
# ---------------------------------------------------------------------------


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except Exception:
        return None


def recent_failure_warning() -> str | None:
    """Text for a session-start warning if recent writes have been failing."""
    state = _read_health()
    failures = int(state.get("consecutive_failures") or 0)
    if failures < FAILING_THRESHOLD:
        return None
    last_failure = _parse_iso(state.get("last_failure_at"))
    if last_failure is None:
        return None
    if time.time() - last_failure.timestamp() > RECENT_FAILURE_WINDOW_S:
        return None
    last_success = state.get("last_success_at")
    since = f"last successful write: {last_success}" if last_success else "no successful write recorded"
    failure_class = state.get("last_failure_class") or "unknown"
    return (
        f"Neotoma recording has failed {failure_class} for the last {failures} writes "
        f"({since})."
    )


def warn_if_recently_failing() -> bool:
    text = recent_failure_warning()
    return bool(text) and warn_once("recent_failures", text or "")


__all__ = [
    "classify_failure",
    "hook_output",
    "note_client_unavailable",
    "note_configuration",
    "now_utc_iso",
    "recent_failure_warning",
    "record_failure",
    "record_success",
    "reset_pending",
    "set_session",
    "store_with_health",
    "warn_if_recently_failing",
    "warn_once",
]
