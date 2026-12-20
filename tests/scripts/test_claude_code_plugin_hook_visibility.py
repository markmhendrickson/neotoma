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

    @contextlib.contextmanager
    def load(self, hook: str):
        """Import ``_common``, ``_visibility`` and ``hook`` fresh, in this runner's env."""
        saved_env = dict(os.environ)
        saved_path = list(sys.path)
        for name in ("NEOTOMA_BASE_URL", "NEOTOMA_TOKEN", "NEOTOMA_LOG_LEVEL"):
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
        # Two writes per run (tool_invocation and conversation_turn), each counted.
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
        # The bad count read as 0, then this run's two writes failed.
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
        # Two writes per run (tool_invocation and conversation_turn), each counted.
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

    def test_unset_address_only_says_default_local_address(self):
        message = self.message_for({"NEOTOMA_TOKEN": FAKE_TOKEN})
        self.assertIn("NEOTOMA_BASE_URL is not set", message)
        self.assertIn("default local server address", message)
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
        self.assertIn("default local server address", message)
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


if __name__ == "__main__":
    unittest.main()


# ---------------------------------------------------------------------------
# Write health: only a 2xx with a JSON object body counts as written
# ---------------------------------------------------------------------------


class FakeResponse:
    """Duck-typed ``httpx.Response``: just what ``_parse_response`` reads."""

    def __init__(self, status_code: int, content: bytes = b""):
        self.status_code = status_code
        self.content = content
        self.text = content.decode("utf-8", errors="replace")

    def json(self):
        return json.loads(self.content)


@contextlib.contextmanager
def bundled_client_module():
    """Import the bundled ``neotoma_client.client``; stub httpx when absent.

    The stub only satisfies the import. ``_parse_response`` never touches
    httpx, so the parsing under test is the real code either way.
    """
    import types

    saved_path = list(sys.path)
    stubbed = False
    sys.path.insert(0, str(HOOKS_DIR))
    try:
        import httpx  # noqa: F401
    except ImportError:
        stub = types.ModuleType("httpx")
        for name in ("Client", "AsyncClient", "Response"):
            setattr(stub, name, type(name, (), {}))
        stub.HTTPError = type("HTTPError", (Exception,), {})
        sys.modules["httpx"] = stub
        stubbed = True
    for name in [m for m in sys.modules if m == "neotoma_client" or m.startswith("neotoma_client.")]:
        sys.modules.pop(name)
    try:
        yield importlib.import_module("neotoma_client.client")
    finally:
        for name in [m for m in sys.modules if m == "neotoma_client" or m.startswith("neotoma_client.")]:
            sys.modules.pop(name)
        if stubbed:
            sys.modules.pop("httpx", None)
        sys.path[:] = saved_path


class ParsedResponseClient(RecordingClient):
    """Fake client whose ``store`` runs the real ``_parse_response``."""

    def __init__(self, response: FakeResponse):
        super().__init__()
        self.response = response

    def store(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        with bundled_client_module() as client_module:
            return client_module.HttpTransport._parse_response(self.response, "/store")


class ReturningClient(RecordingClient):
    """Fake client whose ``store`` returns ``value`` without raising."""

    def __init__(self, value):
        super().__init__()
        self.value = value

    def store(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        return self.value


NOT_WRITTEN = [
    ("301 redirect", FakeResponse(301), "HTTP 301"),
    ("302 redirect", FakeResponse(302), "HTTP 302"),
    ("204 with empty body", FakeResponse(204), "HTTP 204"),
    ("200 with empty body", FakeResponse(200), "HTTP 200"),
    ("200 with unparseable body", FakeResponse(200, b"<html>not json</html>"), "HTTP 200"),
    ("500", FakeResponse(500, b'{"error": "made up"}'), "HTTP 500"),
]


def response_calls(runner: HookRunner, response: FakeResponse) -> list:
    """Run one post_tool_use against ``response`` in a scratch state dir; its store calls."""
    client = ParsedResponseClient(response)
    with tempfile.TemporaryDirectory() as scratch:
        HookRunner(scratch, runner.env).run("post_tool_use", tool_payload(session="count"), client)
    return client.calls


class WriteHealthTests(PluginHookTestCase):
    def succeed_first(self) -> str:
        self.runner.run("post_tool_use", tool_payload(session="ok"), RecordingClient())
        return self.health()["last_success_at"]

    def test_parse_response_raises_for_every_non_written_response(self):
        with bundled_client_module() as client_module:
            for label, response, failure_class in NOT_WRITTEN:
                with self.subTest(label):
                    with self.assertRaises(client_module.NeotomaClientError) as caught:
                        client_module.HttpTransport._parse_response(response, "/store")
                    self.assertEqual(caught.exception.status, response.status_code)

    def test_parse_response_returns_the_json_body_of_a_2xx(self):
        with bundled_client_module() as client_module:
            body = client_module.HttpTransport._parse_response(
                FakeResponse(200, b'{"entities": []}'), "/store"
            )
        self.assertEqual(body, {"entities": []})

    def test_each_non_written_response_is_a_failed_write_that_keeps_health_failing(self):
        for index, (label, response, failure_class) in enumerate(NOT_WRITTEN):
            with self.subTest(label):
                last_success = self.succeed_first()
                _, stdout, stderr = self.runner.run(
                    "post_tool_use",
                    tool_payload(session=f"bad-{index}"),
                    ParsedResponseClient(response),
                )
                state = self.health()
                # Every store in the hook run failed; none reset the count.
                self.assertGreaterEqual(state["consecutive_failures"], 1)
                self.assertEqual(state["consecutive_failures"], len(response_calls(self.runner, response)))
                self.assertEqual(state["last_success_at"], last_success)
                self.assertTrue(state["last_failure_class"].startswith(failure_class))
                self.assertIn("Neotoma write failed", stderr)
                self.assertIn(failure_class, system_message(stdout) or "")
                self.assertIn("Check the server.", stderr)

    def test_a_failed_write_does_not_reset_an_existing_failure_streak(self):
        self.runner.run("post_tool_use", tool_payload(), ParsedResponseClient(FakeResponse(302)))
        after_first = self.health()["consecutive_failures"]
        self.assertGreaterEqual(after_first, 1)
        self.runner.run("post_tool_use", tool_payload(), ParsedResponseClient(FakeResponse(204)))
        self.assertGreater(self.health()["consecutive_failures"], after_first)
        self.assertNotIn("last_success_at", self.health())

    def test_a_2xx_with_a_json_object_is_written(self):
        self.runner.run(
            "post_tool_use", tool_payload(), ParsedResponseClient(FakeResponse(200, b'{"entities": []}'))
        )
        state = self.health()
        self.assertEqual(state["consecutive_failures"], 0)
        self.assertIn("last_success_at", state)

    def test_a_store_returning_no_object_is_a_failed_write(self):
        for index, value in enumerate((None, [], "ok", 1)):
            with self.subTest(value=value):
                _, _, stderr = self.runner.run(
                    "post_tool_use", tool_payload(session=f"odd-{index}"), ReturningClient(value)
                )
                self.assertIn("Neotoma write failed (unexpected response)", stderr)
        self.assertNotIn("last_success_at", self.health())

    def test_conversation_turn_write_shares_the_rule(self):
        # The turn writer is the other caller of the health path.
        with self.runner.load("stop") as (common, _module):
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                result = common.record_conversation_turn(
                    ParsedResponseClient(FakeResponse(301)), session_id="s", turn_id="t"
                )
        self.assertIsNone(result)
        self.assertEqual(self.health()["consecutive_failures"], 1)
        self.assertNotIn("last_success_at", self.health())


class RealTransportTests(PluginHookTestCase):
    """The real ``HttpTransport`` against a local server; needs httpx."""

    def setUp(self):
        super().setUp()
        try:
            import httpx  # noqa: F401
        except ImportError:
            self.skipTest("httpx is not installed; the stdlib tests above cover _parse_response")

    def test_real_transport_raises_for_redirects_empty_bodies_and_errors(self):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        replies = {
            "/301": (301, b"", {"Location": "http://127.0.0.1:9/store"}),
            "/302": (302, b"", {"Location": "http://127.0.0.1:9/store"}),
            "/204": (204, b"", {}),
            "/500": (500, b'{"error": "made up"}', {}),
            "/200": (200, b'{"entities": []}', {}),
        }

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                status, body, headers = replies[self.path.split("/store")[0]]
                self.send_response(status)
                for key, value in headers.items():
                    self.send_header(key, value)
                if status != 204:
                    self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if body:
                    self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        port = server.server_address[1]
        with bundled_client_module() as client_module:
            for prefix in ("/301", "/302", "/204", "/500"):
                with self.subTest(prefix):
                    transport = client_module.HttpTransport(base_url=f"http://127.0.0.1:{port}{prefix}")
                    with self.assertRaises(client_module.NeotomaClientError) as caught:
                        transport.store({"entities": []})
                    self.assertEqual(caught.exception.status, int(prefix[1:]))
            transport = client_module.HttpTransport(base_url=f"http://127.0.0.1:{port}/200")
            self.assertEqual(transport.store({"entities": []}), {"entities": []})


def load_tests(loader, standard_tests, pattern):
    """Also run the routing suite when this file is the one selected.

    CI's baseline job ("Test Claude Code plugin hooks ...") discovers only this
    file. The routing tests live beside it and import its fakes, so they are
    added here to run, and fail, in that same step. A discovery pattern that
    already matches the routing file collects it on its own; skip it then so it
    does not run twice. An import error is not caught: it fails the run.
    """
    from fnmatch import fnmatch

    routing_file = "test_claude_code_plugin_hook_routing.py"
    if pattern is None or not fnmatch(routing_file, pattern):
        import test_claude_code_plugin_hook_routing as routing

        standard_tests.addTests(loader.loadTestsFromModule(routing))
    return standard_tests
