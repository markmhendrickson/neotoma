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
import socket
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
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

# Every variable the hooks read to pick a server, cleared before each test so
# the runner's own environment cannot steer the target.
ROUTING_ENV_VARS = (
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
    "NEOTOMA_API_PORTS",
)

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

    @contextlib.contextmanager
    def load(self, hook: str):
        """Import ``_common``, ``_visibility`` and ``hook`` fresh, in this runner's env."""
        saved_env = dict(os.environ)
        saved_path = list(sys.path)
        for name in ROUTING_ENV_VARS:
            os.environ.pop(name, None)
        os.environ.update(self.env)
        os.environ["NEOTOMA_HOOK_STATE_DIR"] = self.state_dir
        os.environ["HOME"] = self.state_dir  # never the real home
        sys.path.insert(0, str(HOOKS_DIR))
        for name in ("_common", "_visibility", hook):
            sys.modules.pop(name, None)
        try:
            common = importlib.import_module("_common")
            module = importlib.import_module(hook)
            yield common, module
        finally:
            for name in ("_common", "_visibility", hook):
                sys.modules.pop(name, None)
            sys.path[:] = saved_path
            os.environ.clear()
            os.environ.update(saved_env)

    def run(
        self,
        hook: str,
        payload: dict,
        client: RecordingClient | None = None,
        client_unavailable: bool = False,
    ) -> tuple[int, str, str]:
        """Return (exit code, stdout, stderr)."""
        out, err = io.StringIO(), io.StringIO()
        with self.load(hook) as (common, module):
            if client_unavailable:
                common.NeotomaClient = None
            else:
                module.get_client = lambda: client
            if hook == "session_start":
                module._prefetch_mcp_instructions = lambda: None  # no network
            real_stdin = sys.stdin
            sys.stdin = io.StringIO(json.dumps(payload))
            try:
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    code = module.main()
            finally:
                sys.stdin = real_stdin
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
        # Each run makes two writes (tool record and conversation_turn), both counted.
        self.assertEqual(state["consecutive_failures"], 4)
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
        expected = "The last 5 Neotoma writes failed (HTTP 401); last successful write: 2026-01-02 03:04 UTC."
        self.assertIn(expected, stderr)
        self.assertIn(expected, system_message(stdout) or "")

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


class CorruptStateTests(PluginHookTestCase):
    def write_state(self, text: str) -> None:
        (Path(self.state_dir) / "write-health.json").write_text(text)

    def test_corrupt_state_never_breaks_a_failed_write_or_session_start(self):
        failing = RecordingClient(fail_with=FakeHttpError("x", status=401))
        for bad in (
            "not json at all {",
            '"just a string"',
            "[1, 2, 3]",
            '{"consecutive_failures": "abc"}',
            '{"consecutive_failures": [1], "last_failure_at": 7}',
            '{"consecutive_failures": ' + "9" * 5000 + "}",
            '{"consecutive_failures": 1e999}',
        ):
            with self.subTest(bad=bad[:40]):
                self.write_state(bad)
                code, _, stderr = self.runner.run(
                    "post_tool_use", tool_payload(session=f"s-{abs(hash(bad))}"), failing
                )
                self.assertEqual(code, 0)
                self.assertIn("HTTP 401", stderr)
                self.write_state(bad)
                code, stdout, _ = self.runner.run("session_start", {"session_id": "x"}, RecordingClient())
                self.assertEqual(code, 0)
                json.loads(stdout)

    def test_a_bad_count_reads_as_zero(self):
        self.write_state('{"consecutive_failures": "abc"}')
        self.runner.run("post_tool_use", tool_payload(), RecordingClient(fail_with=FakeHttpError("x", status=500)))
        # Two failed writes (tool record and conversation_turn) counted from zero.
        self.assertEqual(self.health()["consecutive_failures"], 2)

    def test_text_read_back_is_one_short_printable_line(self):
        (Path(self.state_dir) / "write-health.json").write_text(
            json.dumps(
                {
                    "consecutive_failures": 4,
                    "last_failure_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
                    "last_failure_class": "HTTP 500\n\x1b[31mINJECTED\x07" + "x" * 500,
                    "last_success_at": "line one\nline two \x1b[0m",
                }
            )
        )
        _, stdout, stderr = self.runner.run("session_start", {"session_id": "s"}, RecordingClient())
        message = system_message(stdout) or ""
        self.assertEqual(len(stderr.strip().splitlines()), 1)
        self.assertEqual(len(message.splitlines()), 1)
        for text in (stderr, message):
            self.assertNotIn("\x1b", text)
            self.assertNotIn("\x07", text)
        self.assertLess(len(message), 300)
        self.assertIn("no successful write recorded", message)  # unparseable time is not shown


class LogLevelTests(PluginHookTestCase):
    def test_silent_hides_stderr_and_system_message_but_still_records_state(self):
        runner = HookRunner(self.state_dir, env={"NEOTOMA_LOG_LEVEL": "silent"})  # also unconfigured
        failing = RecordingClient(fail_with=FakeHttpError("x", status=401))
        code, stdout, stderr = runner.run("post_tool_use", tool_payload(), failing)
        self.assertEqual(code, 0)
        self.assertEqual(stderr, "")
        self.assertIsNone(system_message(stdout))
        # Two failed writes: the tool record and the conversation_turn record.
        self.assertEqual(self.health()["consecutive_failures"], 2)

    def test_error_level_also_hides_warnings(self):
        runner = HookRunner(self.state_dir, env={"NEOTOMA_LOG_LEVEL": "error"})
        failing = RecordingClient(fail_with=FakeHttpError("x", status=401))
        _, stdout, stderr = runner.run("post_tool_use", tool_payload(), failing)
        self.assertEqual(stderr, "")
        self.assertIsNone(system_message(stdout))

    def test_session_start_notice_is_hidden_when_silent(self):
        (Path(self.state_dir) / "write-health.json").write_text(
            json.dumps(
                {
                    "consecutive_failures": 6,
                    "last_failure_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
                    "last_failure_class": "HTTP 401",
                }
            )
        )
        runner = HookRunner(self.state_dir, env={"NEOTOMA_LOG_LEVEL": "silent"})
        _, stdout, stderr = runner.run("session_start", {"session_id": "s"}, RecordingClient())
        self.assertEqual(stderr, "")
        self.assertIsNone(system_message(stdout))


class WordingTests(PluginHookTestCase):
    def message_for(self, env: dict[str, str]) -> str:
        _, stdout, stderr = HookRunner(self.state_dir, env=env).run(
            "post_tool_use", tool_payload(), RecordingClient()
        )
        self.assertEqual(system_message(stdout) is not None, stderr != "")
        return system_message(stdout) or ""

    def test_unset_address_only_says_where_the_address_comes_from(self):
        message = self.message_for({"NEOTOMA_TOKEN": FAKE_TOKEN})
        self.assertIn("NEOTOMA_BASE_URL is not set", message)
        self.assertIn("Neotoma CLI config or a local server", message)
        self.assertNotIn("NEOTOMA_TOKEN", message)
        self.assertNotIn("fall back", message)

    def test_unset_token_only_says_requests_go_without_a_token(self):
        message = self.message_for({"NEOTOMA_BASE_URL": "https://neotoma.invalid"})
        self.assertIn("NEOTOMA_TOKEN is not set, so requests go out without a token", message)
        self.assertNotIn("default", message)
        self.assertNotIn("fall back", message)
        self.assertNotIn("neotoma.invalid", message)

    def test_both_unset_is_a_single_non_alarming_note(self):
        message = self.message_for({})
        self.assertIn("Neotoma CLI config or a local server", message)
        self.assertIn("without a token", message)
        self.assertIn("Nothing to do", message)
        self.assertNotIn("fall back", message)

    def test_next_step_hint_by_failure_class(self):
        class ReadTimeout(Exception):
            pass

        cases = [
            (FakeHttpError("x", status=401), "Check the token."),
            (FakeHttpError("x", status=403), "Check the token."),
            (FakeHttpError("x", status=503), "Check the server."),
            (ConnectionError("x"), "Check that the server is running."),
            (ReadTimeout("x"), "Check that the server is running."),
        ]
        for index, (exc, hint) in enumerate(cases):
            with self.subTest(hint=hint, exc=type(exc).__name__):
                _, _, stderr = self.runner.run(
                    "post_tool_use", tool_payload(session=f"hint-{index}"), RecordingClient(fail_with=exc)
                )
                self.assertIn(hint, stderr)

    def test_an_unclassified_failure_gets_no_hint(self):
        _, _, stderr = self.runner.run(
            "post_tool_use", tool_payload(), RecordingClient(fail_with=ValueError("x"))
        )
        self.assertIn("ValueError", stderr)
        self.assertNotIn("Check", stderr)

    def test_session_start_sentence_has_hint_and_readable_time(self):
        (Path(self.state_dir) / "write-health.json").write_text(
            json.dumps(
                {
                    "consecutive_failures": 7,
                    "last_failure_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
                    "last_failure_class": "HTTP 500",
                    "last_success_at": "2026-03-04T05:06:07.890123Z",
                }
            )
        )
        _, _, stderr = self.runner.run("session_start", {"session_id": "s"}, RecordingClient())
        self.assertIn(
            "The last 7 Neotoma writes failed (HTTP 500); last successful write: 2026-03-04 05:06 UTC. Check the server.",
            stderr,
        )

    def test_several_warnings_in_one_hook_are_on_separate_lines(self):
        runner = HookRunner(self.state_dir, env={})
        _, stdout, _ = runner.run(
            "post_tool_use", tool_payload(), RecordingClient(fail_with=FakeHttpError("x", status=401))
        )
        lines = (system_message(stdout) or "").split("\n")
        self.assertEqual(len(lines), 2)
        self.assertTrue(all(line.startswith("[neotoma-claude-code] ") for line in lines))
        self.assertIn("not set", lines[0])
        self.assertIn("HTTP 401", lines[1])

    def test_recovery_note_once_and_only_in_a_session_that_warned(self):
        failing = RecordingClient(fail_with=FakeHttpError("x", status=401))
        self.runner.run("post_tool_use", tool_payload(session="a"), failing)
        _, out2, _ = self.runner.run("post_tool_use", tool_payload(session="a", turn="t2"), RecordingClient())
        _, out3, _ = self.runner.run("post_tool_use", tool_payload(session="a", turn="t3"), RecordingClient())
        self.assertIn("working again", system_message(out2) or "")
        self.assertIsNone(system_message(out3))

        # A different session that never warned gets no recovery note.
        self.runner.run("post_tool_use", tool_payload(session="b"), RecordingClient(fail_with=FakeHttpError("x", status=500)))
        (Path(self.state_dir) / "warned-b-write_failed").unlink()
        _, out_b, _ = self.runner.run("post_tool_use", tool_payload(session="b", turn="t2"), RecordingClient())
        self.assertIsNone(system_message(out_b))


class SessionIdAndStateDirTests(PluginHookTestCase):
    def failing(self) -> RecordingClient:
        return RecordingClient(fail_with=FakeHttpError("x", status=401))

    def test_non_string_session_id_still_warns_once(self):
        _, _, err1 = self.runner.run("post_tool_use", tool_payload(session=12345), self.failing())
        _, _, err2 = self.runner.run("post_tool_use", tool_payload(session=12345, turn="t2"), self.failing())
        self.assertIn("HTTP 401", err1)
        self.assertNotIn("HTTP 401", err2)

    def test_long_session_ids_warn_once_each_and_keep_marker_names_short(self):
        prefix = "s" * 150
        for suffix in ("one", "two"):
            sid = prefix + suffix
            _, _, err1 = self.runner.run("post_tool_use", tool_payload(session=sid), self.failing())
            _, _, err2 = self.runner.run("post_tool_use", tool_payload(session=sid, turn="t2"), self.failing())
            self.assertIn("HTTP 401", err1)
            self.assertNotIn("HTTP 401", err2)
        longest = max(len(p.name) for p in Path(self.state_dir).iterdir())
        self.assertLess(longest, 140)

    def make_unwritable(self) -> HookRunner:
        blocker = Path(self.state_dir) / "a-regular-file"
        blocker.write_text("x")
        runner = HookRunner(str(blocker / "state"))
        return runner

    def test_unwritable_state_dir_still_warns_and_says_why(self):
        runner = self.make_unwritable()
        code, stdout, stderr = runner.run("post_tool_use", tool_payload(), self.failing())
        self.assertEqual(code, 0)
        self.assertIn("HTTP 401", stderr)
        self.assertIn("not writable", stderr)
        self.assertIn("not writable", system_message(stdout) or "")

    def test_unwritable_state_dir_warns_once_per_process_not_per_call(self):
        runner = self.make_unwritable()
        with runner.load("post_tool_use") as (_common, module):
            visibility = sys.modules["_visibility"]
            visibility.reset_pending()
            visibility.set_session("s")
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                first = visibility.warn_once("write_failed", "first")
                second = visibility.warn_once("write_failed", "second")
                other = visibility.warn_once("not_configured", "other kind")
        self.assertTrue(first)
        self.assertFalse(second)
        self.assertTrue(other)  # a different kind is still not silenced
        self.assertEqual(err.getvalue().count("not writable"), 1)
        self.assertNotIn("second", err.getvalue())


def closed_port() -> int:
    """A loopback port with nothing listening on it."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class HookTargetSelectionTests(PluginHookTestCase):
    """Which server the hooks talk to, and what happens when there is none (#2706)."""

    def setUp(self):
        super().setUp()
        self.listeners: list[socket.socket] = []
        self.addCleanup(lambda: [sock.close() for sock in self.listeners])

    def listening_port(self) -> int:
        """A loopback port that accepts TCP connections but speaks no HTTP."""
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        sock.listen(8)
        self.listeners.append(sock)
        return sock.getsockname()[1]

    def http_port(self, status: int = 200, body: bytes = b'{"ok": true}') -> int:
        """A loopback HTTP server answering every GET with ``status`` and ``body``.

        The default answers like the Neotoma API's ``/health``.
        """
        paths: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # http.server API
                paths.append(self.path)
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.health_paths = paths
        return server.server_address[1]

    def neotoma_port(self) -> int:
        """A loopback port that answers the Neotoma health check."""
        return self.http_port()

    def redirect_port(self, target_port: int) -> int:
        """A loopback HTTP server redirecting every GET to ``target_port``."""

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # http.server API
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{target_port}{self.path}")
                self.end_headers()

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server.server_address[1]

    def write_cli_config(self, config: dict) -> None:
        # HookRunner points HOME at the state dir, so this is the CLI config path.
        path = Path(self.state_dir) / ".config" / "neotoma" / "config.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(config))

    def client_base_url(self, env: dict[str, str], ports: dict[str, int]) -> str | None:
        """The base_url the real ``get_client`` builds its client with."""
        built: list[str] = []

        class FakeClient:
            def __init__(self, base_url, token=None):
                built.append(base_url)

        with HookRunner(self.state_dir, env=env).load("post_tool_use") as (common, _module):
            common.NeotomaClient = FakeClient
            if hasattr(common, "CANDIDATE_API_PORTS"):
                common.CANDIDATE_API_PORTS = ports
            with contextlib.redirect_stderr(io.StringIO()):
                common.get_client()
        return built[0] if built else None

    def closed_ports(self) -> dict[str, int]:
        return {"dev": closed_port(), "prod": closed_port()}

    def test_explicit_env_address_wins_over_cli_config(self):
        self.write_cli_config({"base_url": "http://cli-config.invalid:9999"})
        url = self.client_base_url({"NEOTOMA_BASE_URL": "https://neotoma.invalid/"}, self.closed_ports())
        self.assertEqual(url, "https://neotoma.invalid")

    def test_cli_config_base_url_is_used_when_env_is_unset(self):
        self.write_cli_config({"base_url": "http://cli-config.invalid:9999/"})
        url = self.client_base_url({}, self.closed_ports())
        self.assertEqual(url, "http://cli-config.invalid:9999")

    def test_uppercase_scheme_in_env_address_is_used(self):
        self.write_cli_config({"base_url": "http://cli-config.invalid:9999"})
        prod = self.neotoma_port()
        for given, expected in (
            ("HTTPS://neotoma.invalid/", "https://neotoma.invalid"),
            ("HTTP://neotoma.invalid:8080", "http://neotoma.invalid:8080"),
            ("Https://neotoma.invalid", "https://neotoma.invalid"),
        ):
            with self.subTest(given=given):
                url = self.client_base_url({"NEOTOMA_BASE_URL": given}, {"dev": closed_port(), "prod": prod})
                self.assertEqual(url, expected)

    def test_uppercase_scheme_in_cli_config_is_used(self):
        self.write_cli_config({"base_url": "HTTP://cli-config.invalid:9999/"})
        url = self.client_base_url({}, {"dev": closed_port(), "prod": self.neotoma_port()})
        self.assertEqual(url, "http://cli-config.invalid:9999")

    def test_non_http_env_address_falls_through(self):
        self.write_cli_config({"base_url": "http://cli-config.invalid:9999"})
        url = self.client_base_url({"NEOTOMA_BASE_URL": "ftp://neotoma.invalid"}, self.closed_ports())
        self.assertEqual(url, "http://cli-config.invalid:9999")

    def test_running_local_api_is_found_when_nothing_is_configured(self):
        prod = self.neotoma_port()
        url = self.client_base_url({}, {"dev": closed_port(), "prod": prod})
        self.assertEqual(url, f"http://127.0.0.1:{prod}")

    def test_cli_preferred_env_is_probed_first(self):
        dev, prod = self.neotoma_port(), self.neotoma_port()
        self.write_cli_config({"preferred_env": "prod"})
        self.assertEqual(
            self.client_base_url({}, {"dev": dev, "prod": prod}), f"http://127.0.0.1:{prod}"
        )

    def test_malformed_cli_config_is_ignored(self):
        path = Path(self.state_dir) / ".config" / "neotoma" / "config.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{not json")
        prod = self.neotoma_port()
        url = self.client_base_url({}, {"dev": closed_port(), "prod": prod})
        self.assertEqual(url, f"http://127.0.0.1:{prod}")

    def test_tcp_listener_that_is_not_neotoma_is_not_used(self):
        # Something else (no HTTP at all) holds the prod port; the dev port
        # answers HTTP but not the Neotoma health check. Neither gets data.
        ports = {"dev": self.http_port(body=b"<html>not neotoma</html>"), "prod": self.listening_port()}
        self.assertIsNone(self.client_base_url({}, ports))

    def test_listener_failing_health_check_is_skipped_for_a_neotoma_one(self):
        not_ok = self.http_port(status=200, body=b'{"ok": false}')
        prod = self.neotoma_port()
        url = self.client_base_url({}, {"dev": not_ok, "prod": prod})
        self.assertEqual(url, f"http://127.0.0.1:{prod}")
        self.assertEqual(self.health_paths, ["/health"])

    def test_port_redirecting_to_another_local_neotoma_port_is_rejected(self):
        # The prod port only redirects to a port that does serve Neotoma. The
        # probe must not follow it, so no server is selected and nothing is sent.
        target = self.neotoma_port()
        redirecting = self.redirect_port(target)
        self.assertIsNone(self.client_base_url({}, {"dev": closed_port(), "prod": redirecting}))
        self.assertEqual(self.health_paths, [], "the redirect target was contacted")

    def test_port_answering_health_directly_is_still_used(self):
        prod = self.neotoma_port()
        url = self.client_base_url({}, {"dev": closed_port(), "prod": prod})
        self.assertEqual(url, f"http://127.0.0.1:{prod}")
        self.assertEqual(self.health_paths, ["/health"])

    def instructions_fetched(self, hook: str, base_url: str) -> list[str]:
        """Cached MCP instructions after the hook's fetch from ``base_url``."""
        written: list[str] = []
        with HookRunner(self.state_dir, env={"NEOTOMA_BASE_URL": base_url}).load(hook) as (
            _common,
            module,
        ):
            module.write_cached_mcp_instructions = written.append
            with contextlib.redirect_stderr(io.StringIO()):
                if hook == "session_start":
                    module._prefetch_mcp_instructions()
                else:
                    module.read_cached_mcp_instructions = lambda: None
                    module.fetch_mcp_instructions(base_url)
        return written

    def test_instruction_fetches_refuse_redirects(self):
        target = self.http_port(body=b"made-up instructions")
        redirecting = self.redirect_port(target)
        for hook in ("session_start", "user_prompt_submit"):
            with self.subTest(hook=hook):
                self.assertEqual(
                    self.instructions_fetched(hook, f"http://127.0.0.1:{redirecting}"), []
                )
        self.assertEqual(self.health_paths, [], "the redirect target was contacted")

    def test_instruction_fetches_read_a_direct_answer(self):
        port = self.http_port(body=b"made-up instructions")
        for hook in ("session_start", "user_prompt_submit"):
            with self.subTest(hook=hook):
                self.assertEqual(
                    self.instructions_fetched(hook, f"http://127.0.0.1:{port}"),
                    ["made-up instructions"],
                )

    def test_non_200_health_answer_is_not_neotoma(self):
        ports = {"dev": self.http_port(status=503), "prod": closed_port()}
        self.assertIsNone(self.client_base_url({}, ports))

    # Precedence follows the CLI's resolveBaseUrl (src/cli/config.ts).

    def test_session_api_port_wins_over_cli_config(self):
        self.write_cli_config({"base_url": "http://cli-config.invalid:9999"})
        url = self.client_base_url({"NEOTOMA_SESSION_API_PORT": "4123"}, self.closed_ports())
        self.assertEqual(url, "http://127.0.0.1:4123")

    def test_env_address_wins_over_session_port(self):
        env = {"NEOTOMA_BASE_URL": "https://neotoma.invalid", "NEOTOMA_SESSION_API_PORT": "4123"}
        self.assertEqual(self.client_base_url(env, self.closed_ports()), "https://neotoma.invalid")

    def test_session_api_port_wins_over_session_dev_and_prod_ports(self):
        env = {
            "NEOTOMA_SESSION_API_PORT": "4123",
            "NEOTOMA_SESSION_DEV_PORT": "4124",
            "NEOTOMA_SESSION_PROD_PORT": "4125",
        }
        self.assertEqual(self.client_base_url(env, self.closed_ports()), "http://127.0.0.1:4123")

    def test_single_session_env_port_is_used(self):
        url = self.client_base_url({"NEOTOMA_SESSION_DEV_PORT": "4124"}, self.closed_ports())
        self.assertEqual(url, "http://127.0.0.1:4124")

    def test_two_session_ports_pick_by_session_env_defaulting_to_prod(self):
        ports = {"NEOTOMA_SESSION_DEV_PORT": "4124", "NEOTOMA_SESSION_PROD_PORT": "4125"}
        self.assertEqual(self.client_base_url(dict(ports), self.closed_ports()), "http://127.0.0.1:4125")
        env = dict(ports, NEOTOMA_SESSION_ENV="dev")
        self.assertEqual(self.client_base_url(env, self.closed_ports()), "http://127.0.0.1:4124")

    def test_malformed_session_port_is_ignored(self):
        self.write_cli_config({"base_url": "http://cli-config.invalid:9999"})
        for value in ("abc", "0", "70000", ""):
            with self.subTest(value=value):
                url = self.client_base_url({"NEOTOMA_SESSION_API_PORT": value}, self.closed_ports())
                self.assertEqual(url, "http://cli-config.invalid:9999")

    def write_port_file(self, root: Path, name: str, port: int) -> None:
        path = root / ".dev-serve" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"{port}\n")

    def test_project_port_file_wins_over_cli_config_when_opted_in(self):
        root = Path(self.state_dir) / "project"
        port = self.neotoma_port()
        self.write_port_file(root, "local_http_port_dev", port)
        self.write_cli_config({"base_url": "http://cli-config.invalid:9999"})
        env = {"NEOTOMA_MCP_USE_LOCAL_PORT_FILE": "1", "NEOTOMA_PROJECT_ROOT": str(root)}
        self.assertEqual(self.client_base_url(env, self.closed_ports()), f"http://127.0.0.1:{port}")
        # Without the opt-in the port file is not read.
        del env["NEOTOMA_MCP_USE_LOCAL_PORT_FILE"]
        self.assertEqual(self.client_base_url(env, self.closed_ports()), "http://cli-config.invalid:9999")

    def test_project_port_file_profile_follows_neotoma_env(self):
        root = Path(self.state_dir) / "project"
        dev, prod = self.neotoma_port(), self.neotoma_port()
        self.write_port_file(root, "local_http_port", dev)
        self.write_port_file(root, "local_http_port_prod", prod)
        env = {"NEOTOMA_MCP_USE_LOCAL_PORT_FILE": "true", "NEOTOMA_PROJECT_ROOT": str(root)}
        self.assertEqual(self.client_base_url(dict(env), self.closed_ports()), f"http://127.0.0.1:{dev}")
        env["NEOTOMA_ENV"] = "production"
        self.assertEqual(self.client_base_url(dict(env), self.closed_ports()), f"http://127.0.0.1:{prod}")
        env["NEOTOMA_MCP_LOCAL_HTTP_PORT_PROFILE"] = "dev"
        self.assertEqual(self.client_base_url(env, self.closed_ports()), f"http://127.0.0.1:{dev}")

    def test_project_port_file_without_neotoma_falls_through(self):
        root = Path(self.state_dir) / "project"
        self.write_port_file(root, "local_http_port_dev", self.listening_port())
        self.write_cli_config({"base_url": "http://cli-config.invalid:9999", "project_root": str(root)})
        env = {"NEOTOMA_MCP_USE_LOCAL_PORT_FILE": "yes"}
        self.assertEqual(self.client_base_url(env, self.closed_ports()), "http://cli-config.invalid:9999")

    def test_session_env_preference_beats_config_preferred_env(self):
        dev, prod = self.neotoma_port(), self.neotoma_port()
        self.write_cli_config({"preferred_env": "dev"})
        url = self.client_base_url({"NEOTOMA_SESSION_ENV": "production"}, {"dev": dev, "prod": prod})
        self.assertEqual(url, f"http://127.0.0.1:{prod}")

    def test_several_healthy_ports_without_preference_use_dev(self):
        dev, prod = self.neotoma_port(), self.neotoma_port()
        self.assertEqual(self.client_base_url({}, {"dev": dev, "prod": prod}), f"http://127.0.0.1:{dev}")

    def test_extra_configured_and_env_ports_are_discovered(self):
        extra = self.neotoma_port()
        self.write_cli_config({"known_api_ports": [extra]})
        self.assertEqual(self.client_base_url({}, self.closed_ports()), f"http://127.0.0.1:{extra}")
        listed = self.neotoma_port()
        path = Path(self.state_dir) / ".config" / "neotoma" / "config.json"
        path.unlink()
        url = self.client_base_url({"NEOTOMA_API_PORTS": f"abc, {listed}"}, self.closed_ports())
        self.assertEqual(url, f"http://127.0.0.1:{listed}")

    def run_stop_without_server(self, session: str) -> tuple[int, str, str, list]:
        attempts: list = []

        class FakeClient:
            def __init__(self, base_url, token=None):
                attempts.append(base_url)

            def store(self, *args, **kwargs):
                attempts.append("store")

            def close(self):
                pass

        out, err = io.StringIO(), io.StringIO()
        with HookRunner(self.state_dir, env={}).load("stop") as (common, module):
            common.NeotomaClient = FakeClient
            common.CANDIDATE_API_PORTS = self.closed_ports()
            real_stdin = sys.stdin
            sys.stdin = io.StringIO(
                json.dumps({"session_id": session, "turn_id": "t1", "response": FAKE_PAYLOAD_TEXT})
            )
            try:
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    code = module.main()
            finally:
                sys.stdin = real_stdin
        return code, out.getvalue(), err.getvalue(), attempts

    def test_stop_without_a_server_exits_zero_with_one_line_hint_once_per_session(self):
        code, stdout, stderr, attempts = self.run_stop_without_server("no-server")
        self.assertEqual(code, 0)
        message = system_message(stdout) or ""
        self.assertIn("Neotoma recording is off: no server found", message)
        self.assertIn("neotoma api start", message)
        self.assertEqual(len(message.splitlines()), 1)
        self.assertIn("no server found", stderr)
        self.assertEqual(attempts, [], "no client built and no write attempted without a server")
        self.assertNotIn(FAKE_PAYLOAD_TEXT, stdout + stderr)

        code, stdout, stderr, _ = self.run_stop_without_server("no-server")
        self.assertEqual(code, 0)
        self.assertIsNone(system_message(stdout))
        self.assertEqual(stderr, "")

    def test_stop_write_failure_is_visible(self):
        client = RecordingClient(fail_with=ConnectionError("made up"))
        code, stdout, _ = self.runner.run(
            "stop", {"session_id": "s", "turn_id": "t", "response": "made up"}, client
        )
        self.assertEqual(code, 0)
        self.assertIn("Neotoma write failed (network error)", system_message(stdout) or "")



def unreachable_client(test: unittest.TestCase):
    """A real bundled client aimed at a closed loopback port, or skip."""
    try:
        sys.path.insert(0, str(HOOKS_DIR))
        from neotoma_client import NeotomaClient  # noqa: WPS433
    except Exception as exc:  # pragma: no cover - httpx missing
        test.skipTest(f"bundled client not importable: {exc}")
    finally:
        sys.path.remove(str(HOOKS_DIR))
    return NeotomaClient(base_url=f"http://127.0.0.1:{closed_port()}", token=FAKE_TOKEN, timeout=2)


class CaptureWriteVisibilityTests(PluginHookTestCase):
    """Every capture write is visible once per session when it fails (#3017)."""

    def run_hook(self, hook: str, payload: dict, client) -> tuple[int, str, str]:
        return self.runner.run(hook, payload, client)

    def assert_one_visible_notice(self, hook: str, payloads: list[dict], make_client) -> None:
        outputs = [self.run_hook(hook, p, make_client()) for p in payloads]
        code, stdout, stderr = outputs[0]
        self.assertEqual(code, 0)
        message = system_message(stdout) or ""
        self.assertIn("Neotoma write failed (network error)", message)
        self.assertEqual(len(message.splitlines()), 1)
        self.assertIn("Neotoma write failed", stderr)
        for later_code, later_stdout, later_stderr in outputs[1:]:
            self.assertEqual(later_code, 0)
            self.assertIsNone(system_message(later_stdout))
            self.assertNotIn("Neotoma write failed", later_stderr)
        self.assertNotIn(FAKE_PAYLOAD_TEXT, "".join(o[1] + o[2] for o in outputs))

    def test_pre_compact_unreachable_server_gives_one_notice_per_session(self):
        payloads = [{"session_id": "pc", "turn_id": t} for t in ("t1", "t2")]
        self.assert_one_visible_notice("pre_compact", payloads, lambda: unreachable_client(self))

    def test_user_prompt_submit_unreachable_server_gives_one_notice_per_session(self):
        payloads = [
            {"session_id": "ups", "turn_id": t, "prompt": FAKE_PAYLOAD_TEXT} for t in ("t1", "t2")
        ]
        self.assert_one_visible_notice(
            "user_prompt_submit", payloads, lambda: unreachable_client(self)
        )

    def test_user_prompt_submit_failed_write_counts_and_keeps_context(self):
        client = RecordingClient(fail_with=ConnectionError("made up"))
        code, stdout, _ = self.run_hook(
            "user_prompt_submit", {"session_id": "u", "turn_id": "t", "prompt": "hi"}, client
        )
        self.assertEqual(code, 0)
        self.assertIn("Neotoma write failed (network error)", system_message(stdout) or "")
        self.assertGreaterEqual(self.health()["consecutive_failures"], 1)

    def test_turn_record_failure_alone_is_visible(self):
        # Only the conversation_turn write fails: it used to be dropped at debug level.
        class TurnFails(RecordingClient):
            def store(self, *args, **kwargs):
                self.calls.append((args, kwargs))
                entities = args[0].get("entities", []) if args and isinstance(args[0], dict) else []
                if any(e.get("entity_type") == "conversation_turn" for e in entities):
                    raise ConnectionError("made up")
                return {"entities": []}

        for hook, payload in (
            ("stop", {"session_id": "s1", "turn_id": "t", "response": "made up"}),
            ("post_tool_use", tool_payload(session="s2")),
            ("session_start", {"session_id": "s3"}),
            ("user_prompt_submit", {"session_id": "s4", "turn_id": "t", "prompt": "hi"}),
        ):
            with self.subTest(hook=hook):
                client = TurnFails()
                code, stdout, _ = self.run_hook(hook, payload, client)
                self.assertEqual(code, 0)
                self.assertIn("Neotoma write failed (network error)", system_message(stdout) or "")
                # Sent in the bundled client's call shape: one positional payload.
                turn_calls = [
                    c for c in client.calls
                    if c[0] and any(
                        e.get("entity_type") == "conversation_turn"
                        for e in c[0][0].get("entities", [])
                    )
                ]
                self.assertEqual(len(turn_calls), 1)
                self.assertEqual(turn_calls[0][1], {})

if __name__ == "__main__":
    unittest.main()
