"""Which Neotoma instance the hooks send captured content to.

The hooks capture conversation content (user prompts, assistant replies), so
the target must be the instance the user chose, not whatever happens to
answer on a port. Resolution follows the CLI's ``resolveBaseUrl`` order in
``src/cli/config.ts`` step for step (the parity test
``tests/cli/claude_code_plugin_routing_parity.test.ts`` fails if it drifts):

1. An explicit ``option`` (the CLI's ``--base-url`` flag).
2. ``NEOTOMA_BASE_URL`` in the environment.
3. ``NEOTOMA_SESSION_API_PORT``.
4. ``NEOTOMA_SESSION_DEV_PORT`` / ``NEOTOMA_SESSION_PROD_PORT``: the only one
   set, or, when both are, the one ``NEOTOMA_SESSION_ENV`` names (else prod).
5. The local port file ``.dev-serve/local_http_port_<dev|prod>`` (dev also
   reads the legacy ``local_http_port``), only when
   ``NEOTOMA_MCP_USE_LOCAL_PORT_FILE`` is on. The root is
   ``NEOTOMA_PROJECT_ROOT``, else the config's ``project_root`` /
   ``repo_root``, else the working directory.
6. The effective config's ``base_url``: ``<cwd>/.neotoma/config.json`` when
   the directory holding ``.neotoma/`` is owned by the current user (it then
   replaces the user-level file entirely), else
   ``~/.config/neotoma/config.json``.
7. The preferred environment (``NEOTOMA_SESSION_ENV``, else the config's
   ``preferred_env``): its default local port when Neotoma answers there.
8. The default local address. The CLI first scans candidate ports here; the
   hooks do not, so capture never lands on whatever answers on a port.

A session port, port-file port or preferred-env port can outlive its server,
so it is used only after ``/health`` on that exact host and port answers as
Neotoma, without following a redirect.

Fail closed: every selector that is present but unusable (an invalid URL, an
unreadable or malformed config, an unparseable or out-of-range port, an
unreadable or malformed port file, an unrecognized environment value, or a
selected port that no longer serves Neotoma) gives a result with an ``error``
and no URL. The hooks then skip capture and show one notice. They never fall
through to another instance or the default.

The error text names the source and the failure kind only. It never contains
a value, a URL, a path or a token.
"""

from __future__ import annotations

import http.client
import json
import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

SESSION_HOST = "localhost"
# The CLI's FALLBACK_BASE_URL (loopback host "localhost", port 3080).
DEFAULT_BASE_URL = f"http://{SESSION_HOST}:3080"
PREFERRED_ENV_PORTS = {"dev": 3080, "prod": 3180}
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


class _Unusable(Exception):
    """A present selector that cannot be used; ``str()`` is the notice text."""

    def __init__(self, source: str, message: str):
        super().__init__(message)
        self.source = source


def _env_value(name: str) -> str | None:
    """The variable's raw value; None when unset or empty (the CLI's falsy)."""
    value = os.environ.get(name)
    return value if value else None


def _env_port(name: str) -> int | None:
    """A session port variable; None when unset. Raises when present but bad."""
    value = _env_value(name)
    if value is None:
        return None
    if not (value.isascii() and value.isdigit()):
        raise _Unusable("session", f"{name} is not a port number")
    port = int(value)
    if not 0 < port <= 65535:
        raise _Unusable("session", f"{name} is out of the port range")
    return port


def _session_env() -> str | None:
    """``NEOTOMA_SESSION_ENV`` as dev/prod; None when unset. Raises otherwise."""
    value = _env_value("NEOTOMA_SESSION_ENV")
    if value is None:
        return None
    normalized = value.strip().lower()
    if normalized in ("dev", "development"):
        return "dev"
    if normalized in ("prod", "production"):
        return "prod"
    raise _Unusable("session", "NEOTOMA_SESSION_ENV is not a recognized environment")


def _session_port() -> int | None:
    """The session-selected port, in ``resolveBaseUrl`` order; None if unset."""
    active = _env_port("NEOTOMA_SESSION_API_PORT")
    if active is not None:
        return active
    dev = _env_port("NEOTOMA_SESSION_DEV_PORT")
    prod = _env_port("NEOTOMA_SESSION_PROD_PORT")
    if dev is not None and prod is not None:
        return dev if _session_env() == "dev" else prod
    return dev if dev is not None else prod


def _port_file_enabled() -> bool:
    value = _env_value("NEOTOMA_MCP_USE_LOCAL_PORT_FILE")
    if value is None:
        return False
    normalized = value.strip().lower()
    if normalized in ("1", "true", "yes"):
        return True
    if normalized in ("0", "false", "no", ""):
        return False
    raise _Unusable(
        "port-file", "NEOTOMA_MCP_USE_LOCAL_PORT_FILE is not a recognized value"
    )


def _port_file_profile() -> str:
    explicit = _env_value("NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE")
    if explicit is not None:
        normalized = explicit.strip().lower()
        if normalized in ("dev", "prod"):
            return normalized
        raise _Unusable(
            "port-file", "NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE is not a recognized profile"
        )
    env = (os.environ.get("NEOTOMA_ENV") or "").strip().lower()
    if env == "production":
        return "prod"
    if env in ("", "development", "dev", "test"):
        return "dev"
    raise _Unusable("port-file", "NEOTOMA_ENV is not a recognized environment")


def _port_file_port(root: Path) -> int | None:
    """The port in the first present port file; None when there is none."""
    serve_dir = root / ".dev-serve"
    if _port_file_profile() == "prod":
        paths = [serve_dir / "local_http_port_prod"]
    else:
        paths = [serve_dir / "local_http_port_dev", serve_dir / "local_http_port"]
    for path in paths:
        try:
            raw = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            continue
        except Exception:
            raise _Unusable("port-file", "the local port file cannot be read")
        first = raw.splitlines()[0].strip() if raw.splitlines() else ""
        if not (first.isascii() and first.isdigit()) or not 0 < int(first) <= 65535:
            raise _Unusable("port-file", "the local port file does not hold a valid port")
        return int(first)
    return None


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


def resolve_route(
    cwd: Path | None = None,
    home: Path | None = None,
    option: str | None = None,
    probe: bool = True,
) -> Route:
    """Resolve the capture target. Never raises.

    ``option`` is the flag-equivalent explicit address. ``probe=False`` skips
    the ``/health`` checks; only the parity test uses it.
    """
    try:
        return _resolve(cwd or Path.cwd(), home or Path.home(), option, probe)
    except _Unusable as exc:
        return Route(exc.source, error=str(exc))
    except Exception:
        return Route("unknown", error="the Neotoma address could not be resolved")


def _effective_config(cwd: Path, home: Path) -> tuple[str, dict]:
    """(source, config) as in ``readEffectiveConfig``. Raises when unusable."""
    local_path = cwd / ".neotoma" / "config.json"
    if (local_path.exists() or local_path.is_symlink()) and project_local_trusted(cwd):
        _present, config, error = _read_config(local_path)
        if error:
            raise _Unusable("project-local", f"project-local config {error}")
        return "project-local", config or {}
    # Untrusted project-local config is ignored, exactly as the CLI ignores it.
    present, config, error = _read_config(home / ".config" / "neotoma" / "config.json")
    if error:
        raise _Unusable("user", f"user config {error}")
    return "user", config if present and config is not None else {}


def _live(source: str, port: int, probe: bool, what: str) -> Route:
    url = f"http://{SESSION_HOST}:{port}"
    if probe and not _serves_neotoma_health(url):
        return Route(source, error=f"the {what} no longer serves Neotoma")
    return Route(source, base_url=url)


def _config_string(source: str, config: dict, key: str) -> str | None:
    value = config.get(key)
    if value is None or value == "":
        return None
    if not isinstance(value, str) or not value.strip():
        raise _Unusable(source, f"{source} config has an invalid {key}")
    return value.strip()


def _preferred_env_from_config(source: str, config: dict) -> str | None:
    value = config.get("preferred_env")
    if value is None or value == "":
        return None
    normalized = value.strip().lower() if isinstance(value, str) else ""
    preferred = {"dev": "dev", "development": "dev", "prod": "prod", "production": "prod"}
    if normalized not in preferred:
        raise _Unusable(source, f"{source} config has an unrecognized preferred_env")
    return preferred[normalized]


def _check_selectors(cwd: Path, home: Path) -> tuple[str, dict]:
    """Validate every present selector before choosing; raise on the first bad one.

    A selector that is present but unusable stops capture even when a
    higher-precedence selector would have won, so a broken setting is always
    reported rather than silently shadowed. Returns the effective config.
    """
    for name in ("NEOTOMA_SESSION_API_PORT", "NEOTOMA_SESSION_DEV_PORT", "NEOTOMA_SESSION_PROD_PORT"):
        _env_port(name)
    _session_env()
    if _port_file_enabled():
        _port_file_profile()
    source, config = _effective_config(cwd, home)
    for key in ("project_root", "repo_root"):
        _config_string(source, config, key)
    _preferred_env_from_config(source, config)
    return source, config


def _resolve(cwd: Path, home: Path, option: str | None, probe: bool) -> Route:
    source, cfg = _check_selectors(cwd, home)
    if "base_url" in cfg:
        route = _route_from_config(source, cfg)
        if route is not None and route.error:
            return route

    if option is not None and option.strip():
        url = _validate_url(option)
        if url is None:
            return Route("option", error="the explicit address is not a valid http(s) URL")
        return Route("option", base_url=url)

    env_value = os.environ.get("NEOTOMA_BASE_URL")
    if env_value is not None and env_value.strip():
        url = _validate_url(env_value)
        if url is None:
            return Route("environment", error="NEOTOMA_BASE_URL is not a valid http(s) URL")
        return Route("environment", base_url=url)

    port = _session_port()
    if port is not None:
        return _live("session", port, probe, "session-selected port")

    if _port_file_enabled():
        root_text = (os.environ.get("NEOTOMA_PROJECT_ROOT") or "").strip()
        if not root_text:
            root_text = (
                _config_string(source, cfg, "project_root")
                or _config_string(source, cfg, "repo_root")
                or ""
            )
        port = _port_file_port(Path(root_text) if root_text else cwd)
        if port is not None:
            return _live("port-file", port, probe, "local port file's port")

    route = _route_from_config(source, cfg)
    if route is not None:
        return route

    preferred = _session_env() or _preferred_env_from_config(source, cfg)
    if preferred is not None and probe:
        url = f"http://{SESSION_HOST}:{PREFERRED_ENV_PORTS[preferred]}"
        if _serves_neotoma_health(url):
            return Route("preferred-env", base_url=url)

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
