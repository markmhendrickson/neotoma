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
place. The server address comes from ``_routing``, which follows the CLI's
config order and fails closed; a failed route is shown by ``note_route_failed``.
"""

from __future__ import annotations

import hashlib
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

# Longest text read back from the state file that is shown to the user.
MAX_SHOWN_CHARS = 40
# Longest session id used verbatim in a marker file name.
MAX_SESSION_CHARS = 100

# Warnings raised during this hook invocation, returned by ``hook_output``.
_pending: list[str] = []
# Kinds already shown by this process when the state directory cannot hold a
# marker, and whether the "state directory is not writable" note was shown.
_unpersisted_kinds: set[str] = set()
_state_dir_note_shown = False
# Session the hook is running for; set by the hook right after reading input.
_session_id = "claude-code-unknown"


def set_session(session_id: str | None) -> None:
    """Tell this module which session the running hook belongs to."""
    global _session_id
    # A non-string id (a number from a malformed payload) must not break marker names.
    _session_id = str(session_id) if session_id not in (None, "") else "claude-code-unknown"


def reset_pending() -> None:
    """Clear collected warnings (each hook process starts clean; tests call this)."""
    global _state_dir_note_shown
    _pending.clear()
    _unpersisted_kinds.clear()
    _state_dir_note_shown = False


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


def _safe(text: Any) -> str:
    """A file-name-safe form of a session id; long ids keep a short hash so
    two different long ids still get different markers."""
    raw = str(text)
    cleaned = re.sub(r"[^A-Za-z0-9_.-]", "_", raw) or "unknown"
    if len(cleaned) > MAX_SESSION_CHARS:
        digest = hashlib.sha256(raw.encode("utf-8", "replace")).hexdigest()[:12]
        cleaned = f"{cleaned[:60]}-{digest}"
    return cleaned


def _int(value: Any) -> int:
    """A count read back from the state file; anything unusable is 0."""
    try:
        if isinstance(value, bool):
            return 0
        return max(0, min(int(value), 1_000_000))
    except Exception:
        return 0


def _one_line(value: Any, limit: int = MAX_SHOWN_CHARS) -> str:
    """Text read back from the state file, as one short printable line."""
    try:
        text = value if isinstance(value, str) else ""
        text = "".join(ch if ch.isprintable() else " " for ch in text)
        text = " ".join(text.split())
        return text[:limit]
    except Exception:
        return ""


def _readable_time(value: Any) -> str | None:
    """``2026-01-02 03:04 UTC`` for an ISO timestamp, else None."""
    parsed = _parse_iso(value)
    if parsed is None:
        return None
    try:
        return parsed.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    except Exception:
        return None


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


class UnexpectedStoreResponse(Exception):
    """The store call returned without raising but without the expected body."""


def classify_failure(exc: BaseException) -> str:
    """Name a failed write by class and HTTP status only.

    The exception message is deliberately not used: a transport error message
    can carry the request address, and an HTTP error body can echo the payload.
    """
    if isinstance(exc, UnexpectedStoreResponse):
        return "unexpected response"
    status = getattr(exc, "status", None)
    if isinstance(status, int) and not isinstance(status, bool):
        if 200 <= status < 300:
            return f"HTTP {status} without a JSON body"
        return f"HTTP {status}"
    name = type(exc).__name__
    lowered = name.lower()
    if "timeout" in lowered:
        return "timeout"
    if "connect" in lowered or str(exc).startswith("Network error"):
        return "network error"
    return name


def next_step_hint(failure_class: str) -> str:
    """A short next step chosen by failure class alone."""
    match = re.match(r"HTTP (\d{3})", failure_class)
    if match:
        if match.group(1) in ("401", "403"):
            return "Check the token."
        return "Check the server."
    if failure_class in ("network error", "timeout"):
        return "Check that the server is running."
    if failure_class == "unexpected response":
        return "Check the server."
    return ""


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
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            return False  # already shown this session
        os.close(fd)
        return True
    except Exception:
        # The state directory cannot hold a marker, so "once per session" cannot
        # be remembered. Say each kind once per process rather than staying
        # silent or repeating it on every call.
        if kind in _unpersisted_kinds:
            return False
        _unpersisted_kinds.add(kind)
        return True


def _marker_exists(kind: str) -> bool:
    try:
        return (_state_dir() / f"warned-{_safe(_session_id)}-{kind}").exists()
    except Exception:
        return False


def _emit(text: str) -> None:
    from _common import log

    _pending.append(text)
    log("warn", text)


def warn_once(kind: str, text: str) -> bool:
    """Show ``text`` at the default log level, at most once per session per kind.

    Respects NEOTOMA_LOG_LEVEL: at a level that hides warnings (``silent``,
    ``error``) nothing is printed or returned as a hook message.
    """
    global _state_dir_note_shown
    from _common import log_enabled

    if not log_enabled("warn"):
        return False
    if not _claim_marker(kind):
        return False
    _emit(text)
    if kind in _unpersisted_kinds and not _state_dir_note_shown:
        _state_dir_note_shown = True
        _emit("The hook state directory is not writable, so these notices may repeat.")
    return True


def hook_output() -> dict[str, Any]:
    """Hook JSON response: a ``systemMessage`` carrying any new warnings."""
    from _common import log_enabled

    if not _pending or not log_enabled("warn"):
        return {}
    return {"systemMessage": "\n".join(f"{_PREFIX} {text}" for text in _pending)}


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


def note_route_failed(reason: str | None) -> None:
    """Say, once per session, that capture is skipped because routing failed closed.

    ``reason`` comes from ``_routing`` and names a source and a failure kind
    only, never an address, a path or a token.
    """
    detail = f" ({_one_line(reason, 120)})" if reason else ""
    warn_once(
        "route_failed",
        "Neotoma recording is off for this session: the selected Neotoma address "
        f"could not be used{detail}, so nothing was sent to any other instance. "
        "Fix NEOTOMA_BASE_URL or the base_url in your Neotoma config, or start the "
        "session's Neotoma server.",
    )


def note_untrusted_project_config() -> None:
    """Say, once per session, that a project-local config was ignored."""
    warn_once(
        "untrusted_project_config",
        "Note: the project-local .neotoma/config.json is ignored because its "
        "directory is owned by another user (the same rule the neotoma CLI applies).",
    )


def note_configuration() -> None:
    """Say, once per session, when the server address or token is not set.

    The address counts as set when the routing resolver found it anywhere
    (environment, project-local or user config, session port). No new
    credential source is consulted and no value is ever printed.
    """
    import _common
    import _routing

    if _routing.project_local_untrusted():
        note_untrusted_project_config()
    parts: list[str] = []
    address_unset = _common.capture_route().source == "default"
    token_unset = not (os.environ.get("NEOTOMA_TOKEN") or "").strip()
    if address_unset:
        parts.append(
            "NEOTOMA_BASE_URL is not set, so the hooks use the default local server address"
        )
    if token_unset:
        parts.append("NEOTOMA_TOKEN is not set, so requests go out without a token")
    if not parts:
        return
    text = "Note: " + "; ".join(parts) + "."
    if address_unset:
        text += " Nothing to do if you run a local server that needs no token."
    warn_once("not_configured", text)


# ---------------------------------------------------------------------------
# Write outcomes
# ---------------------------------------------------------------------------


def record_success() -> None:
    state = _read_health()
    had_failures = _int(state.get("consecutive_failures")) > 0
    state["last_success_at"] = now_utc_iso()
    state["consecutive_failures"] = 0
    _write_health(state)
    # Only a session that itself showed a failed-write warning gets the
    # follow-up, and only once.
    if had_failures and _marker_exists("write_failed"):
        warn_once("recovered", "Neotoma recording is working again.")


def record_failure(failure_class: str) -> None:
    state = _read_health()
    state["consecutive_failures"] = _int(state.get("consecutive_failures")) + 1
    state["last_failure_at"] = now_utc_iso()
    state["last_failure_class"] = _one_line(failure_class)
    _write_health(state)


def store_with_health(client: Any, payload: dict[str, Any]) -> bool:
    """One ``client.store(payload)``: record the outcome, warn once on failure.

    Never raises, never retries. Returns True when the write succeeded.
    """
    ok, _result = store_with_health_result(client, payload)
    return ok


def store_with_health_result(client: Any, payload: dict[str, Any]) -> tuple[bool, Any]:
    """``store_with_health`` that also returns the server response on success.

    A write counts as done only when the store returned the expected body, a
    JSON object. Anything else (an exception, including the client's error
    for a redirect, an empty or unparseable body or a non-2xx status, or an
    unexpected result) is a failed write: it is recorded, warned about once
    and never resets write health.
    """
    try:
        result = client.store(payload)
        if not isinstance(result, dict):
            raise UnexpectedStoreResponse()
    except Exception as exc:
        failure_class = classify_failure(exc)
        record_failure(failure_class)
        hint = next_step_hint(failure_class)
        warn_once(
            "write_failed",
            f"Neotoma write failed ({failure_class}); recording may not be working. "
            + (f"{hint} " if hint else "")
            + "Further failures this session are not shown.",
        )
        from _common import log

        log("debug", f"store failed: {failure_class}")
        return False, None
    record_success()
    return True, result


# ---------------------------------------------------------------------------
# Session-start check
# ---------------------------------------------------------------------------


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def recent_failure_warning() -> str | None:
    """Text for a session-start warning if recent writes have been failing.

    Never raises: a corrupt state file reads as "no failures".
    """
    try:
        state = _read_health()
        failures = _int(state.get("consecutive_failures"))
        if failures < FAILING_THRESHOLD:
            return None
        last_failure = _parse_iso(state.get("last_failure_at"))
        if last_failure is None:
            return None
        if time.time() - last_failure.timestamp() > RECENT_FAILURE_WINDOW_S:
            return None
        failure_class = _one_line(state.get("last_failure_class")) or "unknown error"
        when = _readable_time(state.get("last_success_at"))
        since = (
            f"last successful write: {when}"
            if when
            else "no successful write recorded"
        )
        hint = next_step_hint(failure_class)
        return (
            f"The last {failures} Neotoma writes failed ({failure_class}); {since}."
            + (f" {hint}" if hint else "")
        )
    except Exception:
        return None


def warn_if_recently_failing() -> bool:
    text = recent_failure_warning()
    return bool(text) and warn_once("recent_failures", text or "")


__all__ = [
    "classify_failure",
    "hook_output",
    "note_client_unavailable",
    "note_configuration",
    "note_route_failed",
    "note_untrusted_project_config",
    "now_utc_iso",
    "recent_failure_warning",
    "record_failure",
    "record_success",
    "reset_pending",
    "set_session",
    "store_with_health",
    "store_with_health_result",
    "warn_if_recently_failing",
    "warn_once",
]
