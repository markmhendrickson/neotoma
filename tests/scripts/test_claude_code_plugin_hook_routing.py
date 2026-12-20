"""Claude Code plugin hooks: capture goes only to the selected Neotoma instance.

Run with:  python3 -m unittest discover -s tests/scripts -p test_claude_code_plugin_hook_routing.py -v

Made-up data only. Local throwaway HTTP servers on 127.0.0.1 stand in for a
Neotoma instance, a stale port reused by something else, and a redirector.
No real home directory, config or credential is touched.
"""

from __future__ import annotations

import contextlib
import importlib
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claude_code_plugin_hook_visibility import (  # noqa: E402
    HOOKS_DIR,
    FakeHttpError,
    RecordingClient,
    system_message,
)

ROUTE_ENV_VARS = (
    "NEOTOMA_BASE_URL",
    "NEOTOMA_TOKEN",
    "NEOTOMA_LOG_LEVEL",
    "NEOTOMA_SESSION_API_PORT",
    "NEOTOMA_SESSION_DEV_PORT",
    "NEOTOMA_SESSION_PROD_PORT",
    "NEOTOMA_SESSION_ENV",
    "NEOTOMA_MCP_USE_LOCAL_PORT_FILE",
    "NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE",
    "NEOTOMA_PROJECT_ROOT",
    "NEOTOMA_ENV",
)

PROJECT_URL = "http://project-local.neotoma.invalid:3080"
USER_URL = "http://user-level.neotoma.invalid:3080"


def _server(handler_body):
    """Start a throwaway HTTP server; ``handler_body(handler)`` answers GETs."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            handler_body(self)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def _reply(handler, status, body=b"", headers=None):
    handler.send_response(status)
    for key, value in (headers or {}).items():
        handler.send_header(key, value)
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def neotoma_health(handler):
    _reply(handler, 200, json.dumps({"ok": True, "version": "0.0.0"}).encode())


def not_neotoma(handler):
    _reply(handler, 200, b"<html>some other dev server</html>")


class RoutingTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        root = Path(self._tmp.name)
        self.home = root / "home"
        self.cwd = root / "project"
        self.state = root / "state"
        for d in (self.home, self.cwd, self.state):
            d.mkdir()
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        for name in ROUTE_ENV_VARS:
            os.environ.pop(name, None)
        os.environ["HOME"] = str(self.home)
        os.environ["NEOTOMA_HOOK_STATE_DIR"] = str(self.state)
        sys.path.insert(0, str(HOOKS_DIR))
        self.addCleanup(lambda: sys.path.remove(str(HOOKS_DIR)))
        for name in ("_routing", "_common", "_visibility"):
            sys.modules.pop(name, None)
        self.routing = importlib.import_module("_routing")

    def tearDown(self):
        for name in ("_routing", "_common", "_visibility"):
            sys.modules.pop(name, None)

    def write_project(self, content: str) -> Path:
        path = self.cwd / ".neotoma" / "config.json"
        path.parent.mkdir(exist_ok=True)
        path.write_text(content)
        return path

    def write_user(self, content: str) -> Path:
        path = self.home / ".config" / "neotoma" / "config.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return path

    def resolve(self):
        return self.routing.resolve_route(cwd=self.cwd, home=self.home)

    def serve(self, body):
        server = _server(body)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server.server_address[1]


class ResolverOrderTests(RoutingTestCase):
    def test_environment_wins_over_both_configs(self):
        self.write_project(json.dumps({"base_url": PROJECT_URL}))
        self.write_user(json.dumps({"base_url": USER_URL}))
        os.environ["NEOTOMA_BASE_URL"] = "http://env.neotoma.invalid:9/"
        route = self.resolve()
        self.assertEqual((route.source, route.base_url), ("environment", "http://env.neotoma.invalid:9"))

    def test_project_local_wins_over_user_config(self):
        self.write_project(json.dumps({"base_url": PROJECT_URL}))
        self.write_user(json.dumps({"base_url": USER_URL}))
        route = self.resolve()
        self.assertEqual((route.source, route.base_url), ("project-local", PROJECT_URL))

    def test_user_config_used_without_project_local(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        route = self.resolve()
        self.assertEqual((route.source, route.base_url), ("user", USER_URL))

    def test_trusted_project_local_without_base_url_replaces_user_config(self):
        # Same as the CLI: a trusted project-local config is the whole config.
        self.write_project(json.dumps({"preferred_env": "dev"}))
        self.write_user(json.dumps({"base_url": USER_URL}))
        route = self.resolve()
        self.assertEqual(route.source, "default")

    def test_untrusted_project_local_is_ignored(self):
        self.write_project(json.dumps({"base_url": PROJECT_URL}))
        self.write_user(json.dumps({"base_url": USER_URL}))
        real_uid = os.getuid()
        with mock.patch.object(self.routing.os, "getuid", lambda: real_uid + 1):
            route = self.resolve()
            self.assertTrue(self.routing.project_local_untrusted(self.cwd))
        self.assertEqual((route.source, route.base_url), ("user", USER_URL))

    def test_default_when_nothing_is_selected(self):
        route = self.resolve()
        self.assertEqual((route.source, route.base_url), ("default", "http://localhost:3080"))


class FailClosedTests(RoutingTestCase):
    def assert_closed(self, route, source):
        self.assertEqual(route.source, source)
        self.assertIsNone(route.base_url)
        self.assertTrue(route.error)
        self.assertNotIn("invalid:", route.error)  # no address in the text
        self.assertNotIn(str(self.home), route.error)

    def test_invalid_environment_url(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        os.environ["NEOTOMA_BASE_URL"] = "not a url"
        self.assert_closed(self.resolve(), "environment")

    def test_malformed_project_local_does_not_fall_through(self):
        self.write_project("{ not json")
        self.write_user(json.dumps({"base_url": USER_URL}))
        self.assert_closed(self.resolve(), "project-local")

    def test_unreadable_project_local_does_not_fall_through(self):
        # A directory where the file should be: present but unreadable as a file.
        (self.cwd / ".neotoma" / "config.json").mkdir(parents=True)
        self.write_user(json.dumps({"base_url": USER_URL}))
        self.assert_closed(self.resolve(), "project-local")

    def test_malformed_user_config_does_not_fall_through(self):
        self.write_user("[1, 2")
        port = self.serve(neotoma_health)
        os.environ["NEOTOMA_SESSION_API_PORT"] = str(port)
        self.assert_closed(self.resolve(), "user")

    def test_unreadable_user_config_does_not_fall_through(self):
        (self.home / ".config" / "neotoma" / "config.json").mkdir(parents=True)
        self.assert_closed(self.resolve(), "user")

    def test_invalid_explicit_option(self):
        route = self.routing.resolve_route(cwd=self.cwd, home=self.home, option="not a url")
        self.assert_closed(route, "option")

    def test_bad_session_port_values_fail_closed(self):
        # Every session variable, every way of being unusable; never the next
        # variable, the config or the default.
        self.write_user(json.dumps({"base_url": USER_URL}))
        port = self.serve(neotoma_health)
        bad_values = ("abc", "30 80", "-1", "0", "70000", "3080.5", "\u0663\u0660")
        for name in (
            "NEOTOMA_SESSION_API_PORT",
            "NEOTOMA_SESSION_DEV_PORT",
            "NEOTOMA_SESSION_PROD_PORT",
        ):
            for value in bad_values:
                with self.subTest(name=name, value=value):
                    for other in ("NEOTOMA_SESSION_API_PORT", "NEOTOMA_SESSION_DEV_PORT", "NEOTOMA_SESSION_PROD_PORT"):
                        os.environ.pop(other, None)
                    if name != "NEOTOMA_SESSION_API_PORT":
                        # A valid higher-precedence port does not hide the bad one.
                        os.environ["NEOTOMA_SESSION_API_PORT"] = str(port)
                    os.environ[name] = value
                    route = self.resolve()
                    self.assert_closed(route, "session")
                    self.assertIn(name, route.error)
                    self.assertNotIn(value, route.error)

    def test_unrecognized_session_env_fails_closed(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        os.environ["NEOTOMA_SESSION_ENV"] = "staging"
        route = self.resolve()
        self.assert_closed(route, "session")
        self.assertIn("NEOTOMA_SESSION_ENV", route.error)
        self.assertNotIn("staging", route.error)

    def test_unrecognized_port_file_switch_fails_closed(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        os.environ["NEOTOMA_MCP_USE_LOCAL_PORT_FILE"] = "maybe"
        self.assert_closed(self.resolve(), "port-file")

    def test_unrecognized_port_file_profile_fails_closed(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        os.environ["NEOTOMA_MCP_USE_LOCAL_PORT_FILE"] = "1"
        os.environ["NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE"] = "staging"
        self.assert_closed(self.resolve(), "port-file")

    def test_unrecognized_neotoma_env_for_port_file_fails_closed(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        os.environ["NEOTOMA_MCP_USE_LOCAL_PORT_FILE"] = "1"
        os.environ["NEOTOMA_ENV"] = "staging"
        self.assert_closed(self.resolve(), "port-file")

    def port_file(self, name="local_http_port_dev"):
        os.environ["NEOTOMA_MCP_USE_LOCAL_PORT_FILE"] = "1"
        os.environ["NEOTOMA_PROJECT_ROOT"] = str(self.cwd)
        path = self.cwd / ".dev-serve" / name
        path.parent.mkdir(exist_ok=True)
        return path

    def test_unreadable_port_file_fails_closed(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        self.port_file().mkdir()
        self.assert_closed(self.resolve(), "port-file")

    def test_malformed_or_out_of_range_port_file_fails_closed(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        path = self.port_file()
        for content in ("not a port\n", "70000\n", "0\n", "", "3080abc\n"):
            with self.subTest(content=content):
                path.write_text(content)
                route = self.resolve()
                self.assert_closed(route, "port-file")
                if content.strip():
                    self.assertNotIn(content.strip(), route.error)

    def test_port_file_port_not_serving_neotoma_fails_closed(self):
        self.write_user(json.dumps({"base_url": USER_URL}))
        self.port_file().write_text(f"{self.serve(not_neotoma)}\n")
        self.assert_closed(self.resolve(), "port-file")

    def test_live_port_file_port_is_used(self):
        port = self.serve(neotoma_health)
        self.port_file().write_text(f"{port}\n")
        route = self.resolve()
        self.assertEqual((route.source, route.base_url), ("port-file", f"http://localhost:{port}"))

    def test_unrecognized_preferred_env_in_config_fails_closed(self):
        self.write_user(json.dumps({"preferred_env": "staging"}))
        self.assert_closed(self.resolve(), "user")

    def test_non_string_project_root_in_config_fails_closed(self):
        self.write_user(json.dumps({"base_url": USER_URL, "project_root": 7}))
        self.assert_closed(self.resolve(), "user")

    def test_malformed_config_is_reported_even_when_a_session_port_wins(self):
        self.write_project("{ not json")
        os.environ["NEOTOMA_SESSION_API_PORT"] = str(self.serve(neotoma_health))
        self.assert_closed(self.resolve(), "project-local")

    def test_invalid_base_url_in_config(self):
        self.write_user(json.dumps({"base_url": "ftp://user-level.neotoma.invalid"}))
        self.assert_closed(self.resolve(), "user")


class SessionPortTests(RoutingTestCase):
    def test_live_neotoma_session_port_is_used(self):
        port = self.serve(neotoma_health)
        os.environ["NEOTOMA_SESSION_API_PORT"] = str(port)
        route = self.resolve()
        self.assertEqual((route.source, route.base_url), ("session", f"http://localhost:{port}"))

    def test_stale_port_answered_by_something_else_fails_closed(self):
        port = self.serve(not_neotoma)
        os.environ["NEOTOMA_SESSION_API_PORT"] = str(port)
        route = self.resolve()
        self.assertEqual(route.source, "session")
        self.assertIsNone(route.base_url)

    def test_redirect_to_a_real_neotoma_is_refused(self):
        real = self.serve(neotoma_health)
        redirector = self.serve(
            lambda h: _reply(h, 302, headers={"Location": f"http://127.0.0.1:{real}/health"})
        )
        os.environ["NEOTOMA_SESSION_API_PORT"] = str(redirector)
        self.assertIsNone(self.resolve().base_url)
        self.assertFalse(self.routing._serves_neotoma_health(f"http://127.0.0.1:{redirector}"))
        self.assertTrue(self.routing._serves_neotoma_health(f"http://127.0.0.1:{real}"))

    def test_nothing_listening_fails_closed(self):
        import socket

        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        os.environ["NEOTOMA_SESSION_API_PORT"] = str(port)
        self.assertIsNone(self.resolve().base_url)

    def test_session_port_wins_over_user_config(self):
        # The CLI's resolveBaseUrl order: session ports before config.base_url.
        port = self.serve(neotoma_health)
        os.environ["NEOTOMA_SESSION_API_PORT"] = str(port)
        self.write_user(json.dumps({"base_url": USER_URL}))
        route = self.resolve()
        self.assertEqual((route.source, route.base_url), ("session", f"http://localhost:{port}"))


class FakeClientClass:
    """Stands in for NeotomaClient; records the base_url of every construction."""

    constructed: list[str] = []

    def __init__(self, *, base_url, token=None):
        FakeClientClass.constructed.append(base_url)
        self._inner = RecordingClient()

    def __getattr__(self, name):
        return getattr(self._inner, name)


class StrictClient(RecordingClient):
    """Fake client with the real ``store(input)`` signature (no keywords)."""

    def store(self, input):  # noqa: A002
        return super().store(input)


ALL_HOOKS = {
    "session_start": {"session_id": "s1"},
    "user_prompt_submit": {"session_id": "s1", "turn_id": "t1", "prompt": "made-up prompt"},
    "post_tool_use": {"session_id": "s1", "turn_id": "t1", "tool_name": "Read", "tool_input": {}},
    "pre_compact": {"session_id": "s1", "turn_id": "t1"},
    "stop": {"session_id": "s1", "turn_id": "t1", "response": "made-up reply"},
}


class HookRoutingTests(RoutingTestCase):
    def run_hook(self, hook, payload, client=None, use_real_get_client=False):
        """Run a hook in-process from ``self.cwd``; returns (code, stdout, stderr)."""
        out, err = io.StringIO(), io.StringIO()
        for name in ("_common", "_visibility", hook):
            sys.modules.pop(name, None)
        common = importlib.import_module("_common")
        module = importlib.import_module(hook)
        FakeClientClass.constructed = []
        if use_real_get_client:
            common.NeotomaClient = FakeClientClass
        else:
            module.get_client = lambda: client
        if hook == "user_prompt_submit":
            module.fetch_mcp_instructions = lambda base_url: None
        saved_cwd, saved_stdin = os.getcwd(), sys.stdin
        os.chdir(self.cwd)
        sys.stdin = io.StringIO(json.dumps(payload))
        try:
            with mock.patch("urllib.request.urlopen", side_effect=OSError("no network")):
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    code = module.main()
        finally:
            os.chdir(saved_cwd)
            sys.stdin = saved_stdin
            sys.modules.pop(hook, None)
        return code, out.getvalue(), err.getvalue()

    def test_every_hook_skips_capture_and_says_so_on_malformed_config(self):
        self.write_user("{ broken")
        for hook, payload in ALL_HOOKS.items():
            with self.subTest(hook=hook):
                # Fresh state dir per hook so each one's once-per-session notice shows.
                for f in self.state.iterdir():
                    f.unlink()
                code, stdout, _ = self.run_hook(hook, payload, use_real_get_client=True)
                self.assertEqual(code, 0)
                self.assertEqual(FakeClientClass.constructed, [])
                message = system_message(stdout) or ""
                self.assertIn("Neotoma recording is off", message)
                self.assertIn("user config", message)
                self.assertNotIn("invalid", message)

    def test_every_hook_skips_capture_and_says_so_on_a_bad_session_port(self):
        os.environ["NEOTOMA_SESSION_API_PORT"] = "70000"
        for hook, payload in ALL_HOOKS.items():
            with self.subTest(hook=hook):
                for f in self.state.iterdir():
                    f.unlink()
                code, stdout, _ = self.run_hook(hook, payload, use_real_get_client=True)
                self.assertEqual(code, 0)
                self.assertEqual(FakeClientClass.constructed, [])
                message = system_message(stdout) or ""
                self.assertEqual(message.count("Neotoma recording is off"), 1)
                self.assertIn("NEOTOMA_SESSION_API_PORT", message)
                self.assertNotIn("70000", message)

    def test_every_hook_captures_to_the_project_local_address(self):
        self.write_project(json.dumps({"base_url": PROJECT_URL}))
        self.write_user(json.dumps({"base_url": USER_URL}))
        for hook, payload in ALL_HOOKS.items():
            with self.subTest(hook=hook):
                self.run_hook(hook, payload, use_real_get_client=True)
                self.assertEqual(set(FakeClientClass.constructed), {PROJECT_URL})

    def test_every_hook_shows_a_failed_write(self):
        os.environ["NEOTOMA_BASE_URL"] = "https://neotoma.invalid"
        os.environ["NEOTOMA_TOKEN"] = "tok_made_up_0123456789abcdef"
        for hook, payload in ALL_HOOKS.items():
            with self.subTest(hook=hook):
                for f in self.state.iterdir():
                    f.unlink()
                failing = RecordingClient(fail_with=FakeHttpError("x", status=503))
                code, stdout, _ = self.run_hook(hook, payload, failing)
                self.assertEqual(code, 0)
                self.assertIn("Neotoma write failed (HTTP 503)", system_message(stdout) or "")

    def test_conversation_turn_is_written_with_the_real_store_signature(self):
        os.environ["NEOTOMA_BASE_URL"] = "https://neotoma.invalid"
        client = StrictClient()
        self.run_hook("stop", ALL_HOOKS["stop"], client)
        self.assertEqual(len(client.entities_stored("conversation_turn")), 1)
        self.assertEqual(len(client.entities_stored("conversation_message")), 1)

    def test_untrusted_project_local_is_named_in_a_notice(self):
        self.write_project(json.dumps({"base_url": PROJECT_URL}))
        self.write_user(json.dumps({"base_url": USER_URL}))
        real_uid = os.getuid()
        with mock.patch("os.getuid", lambda: real_uid + 1):
            _, stdout, _ = self.run_hook("stop", ALL_HOOKS["stop"], use_real_get_client=True)
        self.assertEqual(set(FakeClientClass.constructed), {USER_URL})
        self.assertIn("project-local .neotoma/config.json is ignored", system_message(stdout) or "")


if __name__ == "__main__":
    unittest.main()
