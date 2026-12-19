"""Shared helpers for Neotoma Claude Code hooks.

Each hook reads the Claude Code hook payload from stdin, does a small
amount of work against the Neotoma API, and writes a JSON response (or
nothing) to stdout. All hooks are best-effort — a failure here must never
block the agent. We catch every exception and log to stderr so Claude
Code prints it in verbose mode but the turn still proceeds.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# Prefer the vendored copy bundled alongside this file so the hook works
# without any manual pip install, regardless of the system Python environment.
sys.path.insert(0, str(Path(__file__).parent))
try:
    from neotoma_client import NeotomaClient, NeotomaClientError  # type: ignore
except Exception as _import_exc:  # pragma: no cover
    NeotomaClient = None  # type: ignore[assignment]
    NeotomaClientError = Exception  # type: ignore[assignment]
    # Kept so the once-per-session notice can say why (an ImportError message
    # names a module, never a value).
    _CLIENT_IMPORT_ERROR: str | None = (
        str(_import_exc)[:120] if isinstance(_import_exc, ImportError) else type(_import_exc).__name__
    )
else:
    _CLIENT_IMPORT_ERROR = None


# Fallback address when nothing else names a server. It is only used for the
# instructions cache key: when no server is found, the hooks record nothing.
DEFAULT_BASE_URL = "http://127.0.0.1:3080"
# Default local API ports per env, probed when nothing names a server. Same
# ports as the CLI (src/cli/config.ts).
CANDIDATE_API_PORTS: dict[str, int] = {"dev": 3080, "prod": 3180}
_PROBE_TIMEOUT_S = 0.3
NEOTOMA_TOKEN = os.environ.get("NEOTOMA_TOKEN") or None
NEOTOMA_LOG_LEVEL = os.environ.get("NEOTOMA_LOG_LEVEL", "warn").lower()


def log_enabled(level: str) -> bool:
    """True when a message at ``level`` passes NEOTOMA_LOG_LEVEL."""
    order = {"debug": 0, "info": 1, "warn": 2, "error": 3, "silent": 4}
    return order.get(level, 3) >= order.get(NEOTOMA_LOG_LEVEL, 2)


def log(level: str, message: str) -> None:
    """Write a single-line log to stderr when level is enabled."""
    if log_enabled(level):
        sys.stderr.write(f"[neotoma-claude-code] {level}: {message}\n")


def read_hook_input() -> dict[str, Any]:
    """Parse the JSON payload Claude Code sends on stdin."""
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            return {}
        return json.loads(raw)
    except Exception as exc:
        log("warn", f"Failed to parse hook input: {exc}")
        return {}


def write_hook_output(payload: dict[str, Any]) -> None:
    """Write the JSON response Claude Code expects on stdout."""
    try:
        sys.stdout.write(json.dumps(payload))
        sys.stdout.flush()
    except Exception as exc:
        log("warn", f"Failed to write hook output: {exc}")


def _cli_config_path() -> Path:
    """The Neotoma CLI config written by ``neotoma init`` (read at call time)."""
    return Path.home() / ".config" / "neotoma" / "config.json"


def _read_cli_config() -> dict[str, Any]:
    """The CLI config as a dict; missing, unreadable or malformed reads as {}."""
    try:
        raw = json.loads(_cli_config_path().read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception:
        return {}


_HTTP_SCHEME_RE = re.compile(r"^(https?)://", re.IGNORECASE)


def _http_url(value: Any) -> str | None:
    """``value`` as an http(s) URL without a trailing slash, else None.

    The scheme is matched case-insensitively (``HTTP://`` and ``HTTPS://``
    count) and returned lowercased, so an explicit target is never skipped
    in favour of a lower-precedence one because of its scheme's case.
    """
    if not isinstance(value, str):
        return None
    text = value.strip()
    match = _HTTP_SCHEME_RE.match(text)
    if not match:
        return None
    scheme = match.group(1)
    return (scheme.lower() + text[len(scheme):]).rstrip("/")


def open_url(url: str, timeout: float, *, direct: bool = False) -> Any:
    """Open ``url`` with urllib, refusing redirects.

    A 3xx answer raises ``urllib.error.HTTPError`` instead of being followed,
    so a hook only ever reads from the address it chose. With ``direct`` the
    environment's proxy settings are ignored too, so the answer comes from
    that host and port itself and not from a proxy speaking for it.
    """
    from urllib import request as _request

    class _RefuseRedirects(_request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):  # urllib API
            return None

    handlers: list[Any] = [_RefuseRedirects()]
    if direct:
        handlers.append(_request.ProxyHandler({}))
    return _request.build_opener(*handlers).open(url, timeout=timeout)


def _serves_neotoma_health(port: int) -> bool:
    """True only when a local listener on ``port`` answers the Neotoma health
    check (``GET /health`` returning 200 with ``{"ok": true}``), as the CLI's
    probe does. Any other listener, or no listener, reads as False so the
    hooks never send conversation data to an unrelated local service.

    The answer must come from 127.0.0.1 on ``port`` itself: a redirect (for
    example to another local port that does serve Neotoma) is refused, no
    proxy is used, and the final URL must be the one requested.
    """
    url = f"http://127.0.0.1:{port}/health"
    try:
        with open_url(url, _PROBE_TIMEOUT_S, direct=True) as resp:  # fixed loopback URL
            if resp.status != 200 or resp.geturl() != url:
                return False
            body = json.loads(resp.read(4096).decode("utf-8", errors="replace"))
    except Exception:
        return False
    return isinstance(body, dict) and body.get("ok") is True


def _port_value(value: Any) -> int | None:
    """A TCP port from an env value, config entry or file line, else None."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        port = value
    elif isinstance(value, str) and value.strip().isdigit():
        port = int(value.strip())
    else:
        return None
    return port if 0 < port <= 65535 else None


def _normalize_env_name(value: Any) -> str | None:
    """``dev`` or ``prod`` from a session or config env name, else None."""
    if not isinstance(value, str):
        return None
    name = value.strip().lower()
    if name in ("dev", "development"):
        return "dev"
    if name in ("prod", "production"):
        return "prod"
    return None


def _loopback_url(port: int) -> str:
    return f"http://127.0.0.1:{port}"


def _session_port() -> int | None:
    """The server of the running ``neotoma`` session, as the CLI picks it.

    NEOTOMA_SESSION_API_PORT wins. Otherwise a single NEOTOMA_SESSION_DEV_PORT
    or NEOTOMA_SESSION_PROD_PORT is used; with both, NEOTOMA_SESSION_ENV
    (``dev`` or ``prod``) picks one and prod is the default.
    """
    active = _port_value(os.environ.get("NEOTOMA_SESSION_API_PORT"))
    if active is not None:
        return active
    dev = _port_value(os.environ.get("NEOTOMA_SESSION_DEV_PORT"))
    prod = _port_value(os.environ.get("NEOTOMA_SESSION_PROD_PORT"))
    if dev is not None and prod is not None:
        # Exact "dev", not normalized: the CLI compares the raw value here
        # (unlike its later preferred-env step), and the hooks match it.
        return dev if os.environ.get("NEOTOMA_SESSION_ENV") == "dev" else prod
    return dev if dev is not None else prod


def _local_port_file_port(config: dict[str, Any]) -> int | None:
    """The port in the project's ``.dev-serve`` port file, when opted in.

    Only read when NEOTOMA_MCP_USE_LOCAL_PORT_FILE is ``1``, ``true`` or
    ``yes``. The project root is NEOTOMA_PROJECT_ROOT, then the config's
    ``project_root`` or ``repo_root``, then the working directory. The profile
    is NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE, else ``prod`` when NEOTOMA_ENV is
    ``production``, else ``dev``: prod reads ``local_http_port_prod``; dev
    reads ``local_http_port_dev`` then the legacy ``local_http_port``.
    """
    flag = (os.environ.get("NEOTOMA_MCP_USE_LOCAL_PORT_FILE") or "").strip().lower()
    if flag not in ("1", "true", "yes"):
        return None
    root = (os.environ.get("NEOTOMA_PROJECT_ROOT") or "").strip()
    for key in ("project_root", "repo_root"):
        if not root and isinstance(config.get(key), str):
            root = config[key].strip()
    base = Path(root) if root else Path.cwd()
    explicit = (os.environ.get("NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE") or "").strip().lower()
    if explicit in ("dev", "prod"):
        profile = explicit
    else:
        profile = "prod" if os.environ.get("NEOTOMA_ENV") == "production" else "dev"
    names = ["local_http_port_prod"] if profile == "prod" else ["local_http_port_dev", "local_http_port"]
    for name in names:
        try:
            first_line = (base / ".dev-serve" / name).read_text(encoding="utf-8").splitlines()[0]
        except (OSError, IndexError, ValueError):
            continue
        port = _port_value(first_line)
        if port is not None:
            return port
    return None


def _discovery_ports(config: dict[str, Any]) -> list[int]:
    """Ports the CLI's multi-instance discovery probes, lowest first: the
    default dev and prod ports, the config's ``extra_api_ports`` and
    ``known_api_ports``, and NEOTOMA_API_PORTS (comma-separated)."""
    ports: set[int] = set(CANDIDATE_API_PORTS.values())
    for key in ("extra_api_ports", "known_api_ports"):
        values = config.get(key)
        if isinstance(values, list):
            ports.update(p for p in map(_port_value, values) if p is not None)
    for item in (os.environ.get("NEOTOMA_API_PORTS") or "").split(","):
        port = _port_value(item)
        if port is not None:
            ports.add(port)
    return sorted(ports)


_resolved_base_url: tuple[str, str] | None = None


def resolve_base_url() -> tuple[str, str]:
    """Pick the server the hooks talk to, as ``(url, source)``.

    Follows the CLI's order (``resolveBaseUrl`` in src/cli/config.ts):

    1. NEOTOMA_BASE_URL (``env``).
    2. The session server: NEOTOMA_SESSION_API_PORT, else
       NEOTOMA_SESSION_DEV_PORT / NEOTOMA_SESSION_PROD_PORT chosen by
       NEOTOMA_SESSION_ENV (``session``).
    3. The project's ``.dev-serve`` port file when
       NEOTOMA_MCP_USE_LOCAL_PORT_FILE is on and that port answers the health
       check (``port_file``).
    4. ``base_url`` in the CLI config ``~/.config/neotoma/config.json``
       (``config``).
    5. The default port of the preferred env (NEOTOMA_SESSION_ENV, else the
       config's ``preferred_env``) when it answers the health check, then
       discovery over the default, configured and NEOTOMA_API_PORTS ports:
       one healthy port is used; with several, the dev port if healthy, else
       the lowest (``detected``).

    Differences from the CLI, all toward recording nothing rather than
    sending data to the wrong place: a detected port counts only when it
    answers the Neotoma health check (the CLI's port-file step accepts any
    TCP listener); a detected address uses 127.0.0.1, not ``localhost``;
    NEOTOMA_FORCE_LOCAL_TRANSPORT is ignored because the hooks only speak
    HTTP. With no server found ``source`` is ``none`` and the hooks record
    nothing. The token is not read from the config. Resolved once per hook
    process.
    """
    global _resolved_base_url
    if _resolved_base_url is not None:
        return _resolved_base_url
    _resolved_base_url = _resolve_base_url_uncached()
    return _resolved_base_url


def _resolve_base_url_uncached() -> tuple[str, str]:
    env_url = _http_url(os.environ.get("NEOTOMA_BASE_URL"))
    if env_url:
        return (env_url, "env")
    session_port = _session_port()
    if session_port is not None:
        return (_loopback_url(session_port), "session")
    config = _read_cli_config()
    file_port = _local_port_file_port(config)
    if file_port is not None and _serves_neotoma_health(file_port):
        return (_loopback_url(file_port), "port_file")
    config_url = _http_url(config.get("base_url"))
    if config_url:
        return (config_url, "config")
    preferred = _normalize_env_name(os.environ.get("NEOTOMA_SESSION_ENV")) or _normalize_env_name(
        config.get("preferred_env")
    )
    if preferred is not None and _serves_neotoma_health(CANDIDATE_API_PORTS[preferred]):
        return (_loopback_url(CANDIDATE_API_PORTS[preferred]), "detected")
    healthy = [port for port in _discovery_ports(config) if _serves_neotoma_health(port)]
    if not healthy:
        return (DEFAULT_BASE_URL, "none")
    dev_port = CANDIDATE_API_PORTS["dev"]
    return (_loopback_url(dev_port if dev_port in healthy else healthy[0]), "detected")


def get_client() -> Any | None:
    """Construct a NeotomaClient, returning None if the package is missing or
    no server was found.

    We do not raise here because that would fail the hook and the user's
    agent turn. Instead we show a one-line notice once per session.
    """
    if NeotomaClient is None:
        import _visibility

        _visibility.note_client_unavailable(_CLIENT_IMPORT_ERROR)
        return None
    base_url, source = resolve_base_url()
    if source == "none":
        import _visibility

        _visibility.note_no_server()
        return None
    try:
        return NeotomaClient(base_url=base_url, token=NEOTOMA_TOKEN)
    except Exception as exc:
        log("warn", f"Failed to construct NeotomaClient: {exc}")
        return None


def make_idempotency_key(session_id: str, turn_id: str, suffix: str) -> str:
    safe_session = session_id or f"session-{uuid.uuid4()}"
    safe_turn = turn_id or str(int(time.time() * 1000))
    return f"conversation-{safe_session}-{safe_turn}-{suffix}"


def harness_provenance(extra: dict[str, Any] | None = None) -> dict[str, Any]:
    """Provenance fields every observation written by this plugin carries."""
    fields: dict[str, Any] = {
        "data_source": "claude-code-hook",
        "harness": "claude-code",
        "cwd": str(Path.cwd()),
    }
    if extra:
        fields.update(extra)
    return fields


def record_conversation_turn(
    client: Any | None,
    *,
    session_id: str,
    turn_id: str,
    hook_event: str | None = None,
    harness: str = "claude-code",
    harness_version: str | None = None,
    model: str | None = None,
    status: str | None = None,
    conversation_entity_id: str | None = None,
    missed_steps: list[str] | None = None,
    tool_invocation_count: int | None = None,
    store_structured_calls: int | None = None,
    retrieve_calls: int | None = None,
    neotoma_tool_failures: int | None = None,
    injected_context_chars: int | None = None,
    retrieved_entity_ids: list[str] | None = None,
    stored_entity_ids: list[str] | None = None,
    failure_hint_shown: bool | None = None,
    safety_net_used: bool | None = None,
    started_at: str | None = None,
    ended_at: str | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Append an observation to the per-turn ``conversation_turn`` entity.

    Best-effort and fail-open, but not silent: the write goes through
    ``_visibility.store_with_health``, so a failure is recorded and shown
    once per session like every other capture write.
    """
    if client is None or not session_id or not turn_id:
        return None
    turn_key = f"{session_id}:{turn_id}"
    entity: dict[str, Any] = {
        "entity_type": "conversation_turn",
        "session_id": session_id,
        "turn_id": turn_id,
        "turn_key": turn_key,
        "harness": harness,
        **harness_provenance({"hook_event": hook_event} if hook_event else None),
    }
    if conversation_entity_id:
        entity["conversation_id"] = conversation_entity_id
    if harness_version:
        entity["harness_version"] = harness_version
    if model:
        entity["model"] = model
    if status:
        entity["status"] = status
    if hook_event:
        entity["hook_events"] = [hook_event]
    if missed_steps:
        entity["missed_steps"] = list(missed_steps)
    if tool_invocation_count is not None:
        entity["tool_invocation_count"] = tool_invocation_count
    if store_structured_calls is not None:
        entity["store_structured_calls"] = store_structured_calls
    if retrieve_calls is not None:
        entity["retrieve_calls"] = retrieve_calls
    if neotoma_tool_failures is not None:
        entity["neotoma_tool_failures"] = neotoma_tool_failures
    if injected_context_chars is not None:
        entity["injected_context_chars"] = injected_context_chars
    if retrieved_entity_ids:
        entity["retrieved_entity_ids"] = list(retrieved_entity_ids)
    if stored_entity_ids:
        entity["stored_entity_ids"] = list(stored_entity_ids)
    if failure_hint_shown is not None:
        entity["failure_hint_shown"] = failure_hint_shown
    if safety_net_used is not None:
        entity["safety_net_used"] = safety_net_used
    if started_at:
        entity["started_at"] = started_at
    if ended_at:
        entity["ended_at"] = ended_at
    if extra:
        entity.update(extra)
    import _visibility

    ok, result = _visibility.store_with_health_result(
        client,
        {
            "entities": [entity],
            "idempotency_key": make_idempotency_key(session_id, turn_id, "turn"),
        },
    )
    if not ok:
        return None
    try:
        try:
            from neotoma_client.helpers import _extract_entities
            entities_list = _extract_entities(result)
        except Exception:
            # Fallback if helpers not available: tolerate both response shapes.
            entities_list = (result or {}).get("entities") or (result or {}).get("structured", {}).get("entities") or []
        return {"entity_id": entities_list[0].get("entity_id")} if entities_list else None
    except Exception as exc:
        # The write landed; only reading its entity id back failed.
        log("debug", f"record_conversation_turn response unreadable: {type(exc).__name__}")
        return None


# ---------------------------------------------------------------------------
# Feature A — failure-signal accumulator
# ---------------------------------------------------------------------------

_NEOTOMA_TOOL_NAMES = {
    "submit_issue",
    "get_issue_status",
    "store",
    "store_structured",
    "store_unstructured",
    "retrieve_entities",
    "retrieve_entity_by_identifier",
    "create_relationship",
    "list_entity_types",
    "list_timeline_events",
}


def is_neotoma_relevant_tool(tool_name: Any, tool_input: Any) -> bool:
    """True when the tool looks like an MCP/CLI/HTTP call into Neotoma."""
    if isinstance(tool_name, str):
        lower = tool_name.lower()
        if (
            "neotoma" in lower
            or lower.startswith("mcp_neotoma")
            or lower.startswith("mcp_user-neotoma")
            or lower in _NEOTOMA_TOOL_NAMES
        ):
            return True
    if isinstance(tool_input, dict):
        for key in ("command", "cmd", "url"):
            value = tool_input.get(key)
            if isinstance(value, str):
                lower = value.lower()
                if (
                    "neotoma " in lower
                    or lower.startswith("neotoma")
                    or "/neotoma/" in lower
                    or "neotoma.io" in lower
                ):
                    return True
    return False


_HOME_DIR = str(Path.home())
_HOME_PATTERN = re.compile(re.escape(_HOME_DIR)) if _HOME_DIR else None
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_TOKEN_RE = re.compile(r"\b(?:sk|pk|ghp|ghs|ntk|aa)_[A-Za-z0-9_-]{16,}\b")
_UUID_RE = re.compile(
    r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
)
_PHONE_RE = re.compile(r"\b(?:\+?\d[\s-]?){7,}\d\b")


def scrub_error_message(raw: Any) -> str:
    """Light PII scrub for short error messages persisted via hooks."""
    if raw is None:
        return ""
    text = raw if isinstance(raw, str) else str(raw)
    text = _EMAIL_RE.sub("<EMAIL>", text)
    text = _TOKEN_RE.sub("<TOKEN>", text)
    text = _UUID_RE.sub("<UUID>", text)
    text = _PHONE_RE.sub("<PHONE>", text)
    if _HOME_PATTERN is not None:
        text = _HOME_PATTERN.sub("<HOME>", text)
    if len(text) > 400:
        text = text[:397] + "..."
    return text


_ERR_RE = re.compile(r"ERR_[A-Z0-9_]+")
_CODE_RE = re.compile(
    r"\b(ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EACCES|EPIPE|EPERM|EEXIST|ENOENT)\b"
)
_HTTP_RE = re.compile(r"\bHTTP\s*(\d{3})\b", re.IGNORECASE)


def classify_error_message(raw: Any) -> str:
    if raw is None:
        return "unknown"
    text = raw if isinstance(raw, str) else str(raw)
    match = _ERR_RE.search(text)
    if match:
        return match.group(0)
    match = _CODE_RE.search(text)
    if match:
        return match.group(1)
    match = _HTTP_RE.search(text)
    if match:
        return f"HTTP_{match.group(1)}"
    if re.search(r"fetch failed", text, re.IGNORECASE):
        return "fetch_failed"
    if re.search(r"timeout", text, re.IGNORECASE):
        return "timeout"
    return "generic_error"


def extract_error_message(tool_output: Any) -> str:
    if not tool_output:
        return ""
    if isinstance(tool_output, str):
        return tool_output
    if not isinstance(tool_output, dict):
        return ""
    for key in ("error", "message", "error_message", "stderr"):
        candidate = tool_output.get(key)
        if isinstance(candidate, str):
            return candidate
        if isinstance(candidate, dict):
            nested = candidate.get("message")
            if isinstance(nested, str):
                return nested
            try:
                return json.dumps(candidate)
            except Exception:
                return ""
    return ""


def extract_invocation_shape(tool_input: Any) -> dict[str, Any]:
    if not isinstance(tool_input, dict):
        return {}
    shape: dict[str, Any] = {}
    for key in ("command", "cmd", "url", "method", "endpoint", "path", "operation"):
        value = tool_input.get(key)
        if isinstance(value, str):
            shape[key] = value if len(value) <= 120 else value[:117] + "..."
    entities = tool_input.get("entities")
    if isinstance(entities, list):
        shape["entity_count"] = len(entities)
    return shape


def _mcp_instructions_cache_path() -> Path:
    """Return the path for caching MCP interaction instructions."""
    import hashlib

    key = hashlib.md5(resolve_base_url()[0].encode()).hexdigest()[:8]
    return _hook_state_dir() / f"mcp-instructions-{key}.txt"


_MCP_INSTRUCTIONS_TTL_S = 3600  # 1 hour


def read_cached_mcp_instructions() -> str | None:
    """Return cached instructions if present and not expired."""
    path = _mcp_instructions_cache_path()
    if not path.exists():
        return None
    try:
        age = time.time() - path.stat().st_mtime
        if age > _MCP_INSTRUCTIONS_TTL_S:
            return None
        text = path.read_text(encoding="utf-8").strip()
        return text or None
    except Exception as exc:
        log("debug", f"read_cached_mcp_instructions failed: {exc}")
        return None


def write_cached_mcp_instructions(text: str) -> None:
    """Persist instructions to the cache file."""
    try:
        directory = _hook_state_dir()
        directory.mkdir(parents=True, exist_ok=True)
        _mcp_instructions_cache_path().write_text(text, encoding="utf-8")
    except Exception as exc:
        log("debug", f"write_cached_mcp_instructions failed: {exc}")


def _hook_state_dir() -> Path:
    override = os.environ.get("NEOTOMA_HOOK_STATE_DIR")
    if override:
        return Path(override)
    return Path.home() / ".neotoma" / "hook-state"


def _failure_state_path(session_id: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", session_id) or "unknown"
    return _hook_state_dir() / f"failures-{safe}.json"


def _read_failure_state(session_id: str) -> dict[str, Any]:
    path = _failure_state_path(session_id)
    if not path.exists():
        return {"session_id": session_id, "updated_at": "", "entries": {}}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return {
            "session_id": raw.get("session_id", session_id),
            "updated_at": raw.get("updated_at", ""),
            "entries": raw.get("entries", {}),
        }
    except Exception as exc:
        log("debug", f"failure state parse failed: {exc}")
        return {"session_id": session_id, "updated_at": "", "entries": {}}


def _write_failure_state(state: dict[str, Any]) -> None:
    try:
        directory = _hook_state_dir()
        directory.mkdir(parents=True, exist_ok=True)
        path = _failure_state_path(state["session_id"])
        path.write_text(json.dumps(state), encoding="utf-8")
    except Exception as exc:
        log("debug", f"failure state write failed: {exc}")


_FAILURE_TTL_S = 24 * 60 * 60


def _prune_expired(state: dict[str, Any]) -> dict[str, Any]:
    now = time.time()
    entries: dict[str, Any] = {}
    for key, entry in state.get("entries", {}).items():
        last_at = entry.get("last_at")
        try:
            ts = (
                datetime.fromisoformat(last_at.replace("Z", "+00:00"))
                if isinstance(last_at, str)
                else None
            )
        except Exception:
            ts = None
        if ts is None:
            continue
        age = now - ts.timestamp()
        if 0 <= age <= _FAILURE_TTL_S:
            entries[key] = entry
    return {**state, "entries": entries}


def failure_counter_key(tool_name: str, error_class: str) -> str:
    return f"{tool_name}::{error_class}"


def increment_failure_counter(
    session_id: str, tool_name: str, error_class: str
) -> dict[str, Any]:
    state = _prune_expired(_read_failure_state(session_id))
    key = failure_counter_key(tool_name, error_class)
    now_iso = datetime.now(timezone.utc).isoformat()
    prior = state["entries"].get(key)
    if prior:
        nxt = {
            "count": prior.get("count", 0) + 1,
            "first_at": prior.get("first_at", now_iso),
            "last_at": now_iso,
            "hinted": prior.get("hinted", False),
        }
    else:
        nxt = {"count": 1, "first_at": now_iso, "last_at": now_iso, "hinted": False}
    state["entries"][key] = nxt
    state["updated_at"] = now_iso
    _write_failure_state(state)
    return nxt


def read_failure_hint(session_id: str) -> dict[str, Any] | None:
    if os.environ.get("NEOTOMA_HOOK_FEEDBACK_HINT", "on").lower() == "off":
        return None
    try:
        threshold = int(os.environ.get("NEOTOMA_HOOK_FEEDBACK_HINT_THRESHOLD", "2"))
    except ValueError:
        threshold = 2
    threshold = max(1, threshold)
    state = _prune_expired(_read_failure_state(session_id))
    best_key: str | None = None
    best_entry: dict[str, Any] | None = None
    for key, entry in state["entries"].items():
        if entry.get("hinted"):
            continue
        if entry.get("count", 0) < threshold:
            continue
        if best_entry is None or entry.get("count", 0) > best_entry.get("count", 0):
            best_key = key
            best_entry = entry
    if best_key is None or best_entry is None:
        return None
    parts = best_key.split("::", 1)
    tool_name = parts[0] if parts else "unknown"
    error_class = parts[1] if len(parts) > 1 else "unknown"
    state["entries"][best_key] = {**best_entry, "hinted": True}
    state["updated_at"] = datetime.now(timezone.utc).isoformat()
    _write_failure_state(state)
    return {
        "tool_name": tool_name,
        "error_class": error_class,
        "count": best_entry.get("count", 0),
    }


def format_failure_hint(hint: dict[str, Any] | None) -> str:
    if not hint:
        return ""
    return (
        f"Neotoma hook note: {hint.get('count', 0)} recent failures this session "
        f"for tool `{hint.get('tool_name')}` with error class "
        f"`{hint.get('error_class')}`. If this is blocking your task, consider "
        "calling `submit_issue` with a PII-redacted title/body describing the friction. This "
        "is informational — do not auto-submit."
    )
