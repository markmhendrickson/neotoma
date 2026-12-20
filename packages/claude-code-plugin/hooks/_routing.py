"""Which Neotoma instance the hooks send captured content to.

The hooks capture conversation content (user prompts, assistant replies), so
the target must be the instance the user chose, not whatever happens to
answer on a port. Resolution follows the CLI's ``readEffectiveConfig`` /
``resolveBaseUrl`` order (``src/cli/config.ts``):

1. ``NEOTOMA_BASE_URL`` in the environment.
2. ``<cwd>/.neotoma/config.json`` ``base_url``, only when the directory that
   holds ``.neotoma/`` is owned by the current user (the CLI's trust check).
   A trusted project-local file replaces the user-level file entirely, as in
   the CLI.
3. ``~/.config/neotoma/config.json`` ``base_url``.
4. The session-selected port (``NEOTOMA_SESSION_API_PORT``, else
   ``NEOTOMA_SESSION_DEV_PORT`` / ``NEOTOMA_SESSION_PROD_PORT``). A session
   port can outlive its server, so it is used only after ``/health`` on that
   exact host and port answers as Neotoma, without following a redirect.
5. The default local address.

Fail closed: when a route the user selected (environment, project-local or
user config) cannot be read, parsed or validated, or a session port no longer
serves Neotoma, the result carries an ``error`` and no URL. The hooks then
skip capture and show a notice. They never fall through to another instance.

The error text names the source and the failure kind only. It never contains
a URL, a path or a token.
"""

from __future__ import annotations

import http.client
import json
import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_BASE_URL = "http://127.0.0.1:3080"
SESSION_HOST = "localhost"
HEALTH_TIMEOUT_S = 1.0


@dataclass(frozen=True)
class Route:
    """Resolved target. Exactly one of ``base_url`` / ``error`` is set."""

    source: str
    base_url: str | None = None
    error: str | None = None


def _validate_url(value: object) -> str | None:
    """The URL without a trailing slash, or None when it is not an http(s) URL."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    try:
        parts = urlsplit(text)
        port = parts.port  # raises ValueError on a bad port
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    if port is not None and not 0 < port <= 65535:
        return None
    return text.rstrip("/")


def _read_config(path: Path) -> tuple[bool, dict | None, str | None]:
    """(present, config, error). Missing file: (False, None, None)."""
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return False, None, None
    except Exception:
        return True, None, "cannot be read"
    try:
        parsed = json.loads(raw)
    except Exception:
        return True, None, "is not valid JSON"
    if not isinstance(parsed, dict):
        return True, None, "is not a JSON object"
    return True, parsed, None


def _route_from_config(source: str, config: dict) -> Route | None:
    """Route for a config's ``base_url``; None when the config sets none."""
    if "base_url" not in config or config.get("base_url") in (None, ""):
        return None
    url = _validate_url(config.get("base_url"))
    if url is None:
        return Route(source, error=f"{source} config has an invalid base_url")
    return Route(source, base_url=url)


def project_local_trusted(directory: Path) -> bool:
    """The CLI's trust check: the directory holding ``.neotoma/`` is ours."""
    getuid = getattr(os, "getuid", None)
    if getuid is None:
        return True
    try:
        return directory.stat().st_uid == getuid()
    except Exception:
        return False


def _session_port() -> int | None:
    """The session-selected port, following ``resolveBaseUrl``; None if unset."""

    def parse(name: str) -> int | None:
        value = (os.environ.get(name) or "").strip()
        if not value.isdigit():
            return None
        port = int(value)
        return port if 0 < port <= 65535 else None

    active = parse("NEOTOMA_SESSION_API_PORT")
    if active is not None:
        return active
    dev = parse("NEOTOMA_SESSION_DEV_PORT")
    prod = parse("NEOTOMA_SESSION_PROD_PORT")
    if dev is not None and prod is not None:
        return dev if os.environ.get("NEOTOMA_SESSION_ENV") == "dev" else prod
    return dev if dev is not None else prod


def _serves_neotoma_health(base_url: str, timeout: float = HEALTH_TIMEOUT_S) -> bool:
    """True only when ``GET /health`` on this exact host and port is Neotoma's.

    Uses one plain connection, so a redirect is never followed: a 3xx (or any
    non-200) is a refusal. The peer port must be the selected port, and the
    body must be the Neotoma health shape ``{"ok": true, "version": "..."}``.
    """
    try:
        parts = urlsplit(base_url)
        host = parts.hostname
        if not host:
            return False
        if parts.scheme == "https":
            port = parts.port or 443
            conn: http.client.HTTPConnection = http.client.HTTPSConnection(
                host, port, timeout=timeout
            )
        elif parts.scheme == "http":
            port = parts.port or 80
            conn = http.client.HTTPConnection(host, port, timeout=timeout)
        else:
            return False
        try:
            conn.request("GET", "/health", headers={"Accept": "application/json"})
            sock = conn.sock
            peer = sock.getpeername() if sock is not None else None
            response = conn.getresponse()
            if response.status != 200:
                return False
            if not peer or peer[1] != port:
                return False
            body = json.loads(response.read(4096).decode("utf-8", errors="replace"))
        finally:
            conn.close()
    except Exception:
        return False
    return (
        isinstance(body, dict)
        and body.get("ok") is True
        and isinstance(body.get("version"), str)
    )


def resolve_route(cwd: Path | None = None, home: Path | None = None) -> Route:
    """Resolve the capture target. Never raises."""
    try:
        return _resolve(cwd or Path.cwd(), home or Path.home())
    except Exception:
        return Route("unknown", error="the Neotoma address could not be resolved")


def _resolve(cwd: Path, home: Path) -> Route:
    env_value = os.environ.get("NEOTOMA_BASE_URL")
    if env_value is not None and env_value.strip():
        url = _validate_url(env_value)
        if url is None:
            return Route("environment", error="NEOTOMA_BASE_URL is not a valid http(s) URL")
        return Route("environment", base_url=url)

    use_user_config = True
    local_path = cwd / ".neotoma" / "config.json"
    if local_path.exists() or local_path.is_symlink():
        if project_local_trusted(cwd):
            present, config, error = _read_config(local_path)
            if error:
                return Route("project-local", error=f"project-local config {error}")
            if present and config is not None:
                route = _route_from_config("project-local", config)
                if route is not None:
                    return route
                # As in the CLI, a trusted project-local config replaces the
                # user-level one even when it sets no base_url.
                use_user_config = False
        # Untrusted: ignored, exactly as the CLI ignores it.

    if use_user_config:
        user_path = home / ".config" / "neotoma" / "config.json"
        present, config, error = _read_config(user_path)
        if error:
            return Route("user", error=f"user config {error}")
        if present and config is not None:
            route = _route_from_config("user", config)
            if route is not None:
                return route

    port = _session_port()
    if port is not None:
        url = f"http://{SESSION_HOST}:{port}"
        if not _serves_neotoma_health(url):
            return Route(
                "session",
                error="the session-selected port no longer serves Neotoma",
            )
        return Route("session", base_url=url)

    return Route("default", base_url=DEFAULT_BASE_URL)


def project_local_untrusted(cwd: Path | None = None) -> bool:
    """True when a project-local config exists but is ignored as untrusted."""
    try:
        directory = cwd or Path.cwd()
        path = directory / ".neotoma" / "config.json"
        return path.exists() and not project_local_trusted(directory)
    except Exception:
        return False


__all__ = [
    "DEFAULT_BASE_URL",
    "Route",
    "project_local_trusted",
    "project_local_untrusted",
    "resolve_route",
]
