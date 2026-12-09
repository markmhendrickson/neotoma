"""Claude Code plugin hooks: invoked_at on tool_invocation, and visible failed writes.

Run with:  python3 -m unittest discover -s tests/scripts -p test_claude_code_plugin_hook_visibility.py -v

Everything here uses made-up data and an in-process fake client. No server,
no credential and no real home directory is touched: each test gets a
throwaway state directory and the hooks never open a network connection
(the session-start prefetch is replaced with a no-op).

Set NEOTOMA_PLUGIN_HOOKS_DIR to run the same tests against another copy of the
hooks (used to show the tests fail on the pre-change files).
"""

from __future__ import annotations

import contextlib
import importlib
import io
import json
import os
import re
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
HOOKS_DIR = Path(
    os.environ.get("NEOTOMA_PLUGIN_HOOKS_DIR")
    or REPO_ROOT / "packages" / "claude-code-plugin" / "hooks"
)

# Made-up values. The test asserts none of them ever reach a warning.
FAKE_TOKEN = "tok_made_up_0123456789abcdef"
FAKE_URL_WITH_CREDENTIALS = "https://someuser:hunter2-made-up@neotoma.invalid/store"
FAKE_PAYLOAD_TEXT = "made-up-payload-text-should-never-be-echoed"

TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$")


class FakeHttpError(Exception):
    """Stands in for the bundled client's HTTP error (carries status and body)."""

    def __init__(self, message: str, status: int | None = None, body: object = None):
        super().__init__(message)
        self.status = status
        self.body = body


class RecordingClient:
    """Fake Neotoma client. ``fail_with`` makes every store raise it."""

    def __init__(self, fail_with: Exception | None = None):
        self.fail_with = fail_with
        self.calls: list[tuple[tuple, dict]] = []

    def store(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        if self.fail_with is not None:
            raise self.fail_with
        return {"entities": []}

    def close(self):
        pass

    def entities_stored(self, entity_type: str) -> list[dict]:
        found = []
        for args, _kwargs in self.calls:
            if args and isinstance(args[0], dict):
                found += [
                    e for e in args[0].get("entities", []) if e.get("entity_type") == entity_type
                ]
        return found


class HookRunner:
    """Runs a hook's ``main()`` in-process with a throwaway state dir and env."""

    def __init__(self, state_dir: str, env: dict[str, str] | None = None):
        self.state_dir = state_dir
        self.env = env if env is not None else {
            "NEOTOMA_BASE_URL": "https://neotoma.invalid",
            "NEOTOMA_TOKEN": FAKE_TOKEN,
        }

    def run(
        self,
        hook: str,
        payload: dict,
        client: RecordingClient | None = None,
        client_unavailable: bool = False,
    ) -> tuple[int, str, str]:
        """Return (exit code, stdout, stderr)."""
        saved_env = dict(os.environ)
        saved_path = list(sys.path)
        os.environ.pop("NEOTOMA_BASE_URL", None)
        os.environ.pop("NEOTOMA_TOKEN", None)
        os.environ.pop("NEOTOMA_LOG_LEVEL", None)
        os.environ.update(self.env)
        os.environ["NEOTOMA_HOOK_STATE_DIR"] = self.state_dir
        os.environ["HOME"] = self.state_dir  # never the real home
        sys.path.insert(0, str(HOOKS_DIR))
        for name in ("_common", "_visibility", hook):
            sys.modules.pop(name, None)
        out, err = io.StringIO(), io.StringIO()
        try:
            common = importlib.import_module("_common")
            module = importlib.import_module(hook)
            if client_unavailable:
                common.NeotomaClient = None
            else:
                module.get_client = lambda: client
            if hook == "session_start":
                module._prefetch_mcp_instructions = lambda: None  # no network
            stdin = io.StringIO(json.dumps(payload))
            real_stdin = sys.stdin
            sys.stdin = stdin
            try:
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    code = module.main()
            finally:
                sys.stdin = real_stdin
        finally:
            for name in ("_common", "_visibility", hook):
                sys.modules.pop(name, None)
            sys.path[:] = saved_path
            os.environ.clear()
            os.environ.update(saved_env)
        return code, out.getvalue(), err.getvalue()


def tool_payload(session: str = "session-a", turn: str = "turn-1", tool: str = "Read") -> dict:
    return {
        "session_id": session,
        "turn_id": turn,
        "tool_name": tool,
        "tool_input": {"file_path": "/tmp/made-up.txt"},
        "tool_response": {"output": FAKE_PAYLOAD_TEXT},
    }


def system_message(stdout: str) -> str | None:
    return json.loads(stdout or "{}").get("systemMessage")


class PluginHookTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.state_dir = self._tmp.name
        self.runner = HookRunner(self.state_dir)

    def health(self) -> dict:
        return json.loads((Path(self.state_dir) / "write-health.json").read_text())


class InvokedAtTests(PluginHookTestCase):
    def test_tool_invocation_carries_full_utc_timestamp(self):
        client = RecordingClient()
        self.runner.run("post_tool_use", tool_payload(), client)
        [entity] = client.entities_stored("tool_invocation")
        self.assertIn("invoked_at", entity)
        self.assertRegex(entity["invoked_at"], TIMESTAMP_RE)

    def test_two_calls_same_turn_and_tool_stay_two_records(self):
        client = RecordingClient()
        for _ in range(2):
            self.runner.run("post_tool_use", tool_payload(turn="turn-1", tool="Read"), client)
        first, second = client.entities_stored("tool_invocation")
        # The schema keys a tool_invocation on (turn_key, tool_name, invoked_at).
        keys = {(e["turn_key"], e["tool_name"], e.get("invoked_at")) for e in (first, second)}
        self.assertEqual(len(keys), 2, "two calls in one turn collapsed into one identity")
        self.assertNotIn(None, {k[2] for k in keys})

    def test_failed_tool_call_record_is_timestamped_too(self):
        client = RecordingClient()
        payload = tool_payload(tool="mcp__neotoma__store")
        payload["tool_response"] = {"error": "ECONNREFUSED made up"}
        self.runner.run("post_tool_use", payload, client)
        [failure] = client.entities_stored("tool_invocation_failure")
        self.assertRegex(failure.get("observed_at", ""), TIMESTAMP_RE)


class FailedWriteVisibilityTests(PluginHookTestCase):
    def failing_client(self) -> RecordingClient:
        return RecordingClient(
            fail_with=FakeHttpError(
                f"Neotoma API 401 on POST {FAKE_URL_WITH_CREDENTIALS} token={FAKE_TOKEN}",
                status=401,
                body={"echo": FAKE_PAYLOAD_TEXT},
            )
        )

    def test_failed_write_warns_at_default_level_naming_class_and_status_only(self):
        code, stdout, stderr = self.runner.run("post_tool_use", tool_payload(), self.failing_client())
        self.assertEqual(code, 0)  # still fail-open
        self.assertIn("HTTP 401", stderr)
        message = system_message(stdout)
        self.assertIsNotNone(message)
        self.assertIn("HTTP 401", message)
        for secret in (FAKE_TOKEN, "hunter2", "neotoma.invalid", FAKE_PAYLOAD_TEXT, "made-up.txt"):
            self.assertNotIn(secret, stderr)
            self.assertNotIn(secret, message)

    def test_warns_once_per_session_not_per_call(self):
        client = self.failing_client()
        _, out1, err1 = self.runner.run("post_tool_use", tool_payload(), client)
        _, out2, err2 = self.runner.run("post_tool_use", tool_payload(turn="turn-2"), client)
        self.assertEqual((err1 + err2).count("HTTP 401"), 1)
        self.assertIsNotNone(system_message(out1))
        self.assertIsNone(system_message(out2))

    def test_a_new_session_warns_again(self):
        client = self.failing_client()
        self.runner.run("post_tool_use", tool_payload(session="session-a"), client)
        _, _, err = self.runner.run("post_tool_use", tool_payload(session="session-b"), client)
        self.assertIn("HTTP 401", err)

    def test_non_http_failure_names_the_class_not_the_message(self):
        client = RecordingClient(fail_with=ConnectionError(f"cannot reach {FAKE_URL_WITH_CREDENTIALS}"))
        _, stdout, stderr = self.runner.run("post_tool_use", tool_payload(), client)
        self.assertIn("network error", stderr)
        self.assertNotIn("hunter2", stderr + stdout)
        self.assertNotIn("neotoma.invalid", stderr + stdout)

    def test_no_retry_one_write_attempt_for_the_tool_record(self):
        client = self.failing_client()
        self.runner.run("post_tool_use", tool_payload(), client)
        tool_writes = [
            c for c in client.calls
            if c[0] and isinstance(c[0][0], dict)
            and any(e.get("entity_type") == "tool_invocation" for e in c[0][0].get("entities", []))
        ]
        self.assertEqual(len(tool_writes), 1)

    def test_a_working_write_stays_silent(self):
        code, stdout, stderr = self.runner.run("post_tool_use", tool_payload(), RecordingClient())
        self.assertEqual(code, 0)
        self.assertEqual(stderr, "")
        self.assertIsNone(system_message(stdout))


class NotConfiguredAndClientTests(PluginHookTestCase):
    def test_missing_address_and_token_are_named_once_per_session(self):
        runner = HookRunner(self.state_dir, env={})
        _, out1, err1 = runner.run("post_tool_use", tool_payload(), RecordingClient())
        _, _, err2 = runner.run("post_tool_use", tool_payload(turn="turn-2"), RecordingClient())
        self.assertIn("NEOTOMA_BASE_URL", err1)
        self.assertIn("NEOTOMA_TOKEN", err1)
        self.assertIn("not set", err1)
        self.assertEqual(err2, "")
        self.assertIsNotNone(system_message(out1))

    def test_configured_setup_says_nothing(self):
        _, _, stderr = self.runner.run("post_tool_use", tool_payload(), RecordingClient())
        self.assertEqual(stderr, "")

    def test_unimportable_client_is_reported_once_per_session(self):
        _, out1, err1 = self.runner.run("post_tool_use", tool_payload(), client_unavailable=True)
        code, _, err2 = self.runner.run(
            "post_tool_use", tool_payload(turn="turn-2"), client_unavailable=True
        )
        self.assertEqual(code, 0)
        self.assertIn("could not be imported", err1)
        self.assertNotIn("could not be imported", err2)
        self.assertIn("could not be imported", system_message(out1) or "")


class LocalStateTests(PluginHookTestCase):
    def test_success_then_failures_then_success_updates_state(self):
        self.runner.run("post_tool_use", tool_payload(), RecordingClient())
        state = self.health()
        self.assertEqual(state["consecutive_failures"], 0)
        self.assertRegex(state["last_success_at"], TIMESTAMP_RE)

        failing = RecordingClient(fail_with=FakeHttpError("x", status=503))
        for turn in ("t2", "t3"):
            self.runner.run("post_tool_use", tool_payload(turn=turn), failing)
        state = self.health()
        self.assertEqual(state["consecutive_failures"], 2)
        self.assertEqual(state["last_failure_class"], "HTTP 503")
        self.assertRegex(state["last_success_at"], TIMESTAMP_RE)  # kept

        self.runner.run("post_tool_use", tool_payload(turn="t4"), RecordingClient())
        self.assertEqual(self.health()["consecutive_failures"], 0)

    def seed_health(self, failures: int, failed_at: datetime, success_at: str | None) -> None:
        state = {
            "consecutive_failures": failures,
            "last_failure_at": failed_at.strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
            "last_failure_class": "HTTP 401",
        }
        if success_at:
            state["last_success_at"] = success_at
        (Path(self.state_dir) / "write-health.json").write_text(json.dumps(state))

    def test_session_start_warns_when_recent_writes_were_failing(self):
        self.seed_health(5, datetime.now(timezone.utc), "2026-01-02T03:04:05.000000Z")
        code, stdout, stderr = self.runner.run(
            "session_start", {"session_id": "session-new"}, RecordingClient()
        )
        self.assertEqual(code, 0)
        self.assertIn("2026-01-02T03:04:05.000000Z", stderr)
        self.assertIn("HTTP 401", stderr)
        self.assertIn("2026-01-02T03:04:05.000000Z", system_message(stdout) or "")

    def test_session_start_is_quiet_for_a_single_failure(self):
        self.seed_health(1, datetime.now(timezone.utc), "2026-01-02T03:04:05.000000Z")
        _, _, stderr = self.runner.run("session_start", {"session_id": "s"}, RecordingClient())
        self.assertEqual(stderr, "")

    def test_session_start_ignores_old_failures(self):
        self.seed_health(9, datetime.now(timezone.utc) - timedelta(days=3), None)
        _, _, stderr = self.runner.run("session_start", {"session_id": "s"}, RecordingClient())
        self.assertEqual(stderr, "")

    def test_session_start_failed_write_is_fail_open_and_visible(self):
        client = RecordingClient(fail_with=FakeHttpError("x", status=500))
        code, stdout, stderr = self.runner.run("session_start", {"session_id": "s"}, client)
        self.assertEqual(code, 0)
        self.assertIn("HTTP 500", stderr)
        json.loads(stdout)  # still valid hook output


if __name__ == "__main__":
    unittest.main()
