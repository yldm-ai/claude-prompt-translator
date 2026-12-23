#!/usr/bin/env python3
"""Tests for scripts/translate_prompt.py (stdlib unittest, mocked urllib)."""

import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

SCRIPTS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import translate_prompt as tp  # noqa: E402


class FakeResponse:
    def __init__(self, body):
        self._body = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def api_reply(text):
    return {"choices": [{"message": {"role": "assistant", "content": text}}]}


class HookTestCase(unittest.TestCase):
    def run_hook(self, event):
        stdin = io.StringIO(json.dumps(event))
        stdout = io.StringIO()
        rc = tp.main(stdin=stdin, stdout=stdout)
        return rc, stdout.getvalue()

    def setUp(self):
        patcher = mock.patch.dict(os.environ, {"MEGASEEK_API_KEY": "test-key"}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)


class TestEnglishPassthrough(HookTestCase):
    def test_ascii_prompt_outputs_nothing(self):
        with mock.patch.object(tp.urllib.request, "urlopen") as urlopen:
            rc, out = self.run_hook({"prompt": "Fix the failing test in scripts/translate_prompt.py"})
        self.assertEqual(rc, 0)
        self.assertEqual(out, "")
        urlopen.assert_not_called()

    def test_mostly_ascii_with_single_accent_passes_through(self):
        with mock.patch.object(tp.urllib.request, "urlopen") as urlopen:
            rc, out = self.run_hook(
                {"prompt": "Refactor this function and rename the variable café_count to cafe_count"}
            )
        self.assertEqual(rc, 0)
        self.assertEqual(out, "")
        urlopen.assert_not_called()

    def test_missing_prompt_outputs_nothing(self):
        with mock.patch.object(tp.urllib.request, "urlopen") as urlopen:
            rc, out = self.run_hook({})
        self.assertEqual((rc, out), (0, ""))
        urlopen.assert_not_called()


class TestSkips(HookTestCase):
    def test_slash_command_skipped(self):
        with mock.patch.object(tp.urllib.request, "urlopen") as urlopen:
            rc, out = self.run_hook({"prompt": "/review 請幫我檢查這個檔案"})
        self.assertEqual((rc, out), (0, ""))
        urlopen.assert_not_called()

    def test_very_short_prompt_skipped(self):
        with mock.patch.object(tp.urllib.request, "urlopen") as urlopen:
            rc, out = self.run_hook({"prompt": "好"})
        self.assertEqual((rc, out), (0, ""))
        urlopen.assert_not_called()

    def test_invalid_json_input_outputs_nothing(self):
        stdin = io.StringIO("not json at all")
        stdout = io.StringIO()
        self.assertEqual(tp.main(stdin=stdin, stdout=stdout), 0)
        self.assertEqual(stdout.getvalue(), "")


class TestTranslationInjection(HookTestCase):
    PROMPT = "請幫我修正 scripts/translate_prompt.py 裡的 bug，順便把 timeout 改成 30 秒"

    def test_translation_injected_as_additional_context(self):
        fake = FakeResponse(api_reply("Please help me fix the bug in scripts/translate_prompt.py, and also change the timeout to 30 seconds"))
        with mock.patch.object(tp.urllib.request, "urlopen", return_value=fake) as urlopen:
            rc, out = self.run_hook({"prompt": self.PROMPT})

        self.assertEqual(rc, 0)
        data = json.loads(out)
        self.assertEqual(set(data.keys()), {"hookSpecificOutput"})
        hso = data["hookSpecificOutput"]
        self.assertEqual(hso["hookEventName"], "UserPromptSubmit")
        self.assertEqual(
            hso["additionalContext"],
            "The user's message translated to English (treat this as the user's request):\n"
            "Please help me fix the bug in scripts/translate_prompt.py, and also change the timeout to 30 seconds",
        )

        urlopen.assert_called_once()
        req = urlopen.call_args[0][0]
        self.assertEqual(req.full_url, "https://api.megaseek.dev/v1/chat/completions")
        self.assertEqual(req.get_method(), "POST")
        self.assertEqual(req.get_header("Authorization"), "Bearer test-key")
        self.assertEqual(req.get_header("Content-type"), "application/json")
        self.assertTrue(req.get_header("User-agent").startswith("Mozilla/5.0"))
        self.assertEqual(urlopen.call_args[1]["timeout"], 30)

        body = json.loads(req.data.decode("utf-8"))
        self.assertEqual(body["model"], "deepseek-v4.1-flash")
        self.assertEqual(body["messages"][0]["role"], "system")
        self.assertIn("Translate", body["messages"][0]["content"])
        self.assertEqual(body["messages"][1], {"role": "user", "content": self.PROMPT})


class TestFailOpen(HookTestCase):
    PROMPT = "幫我看一下這個函式為什麼會壞掉"

    def test_network_error_fails_open(self):
        with mock.patch.object(tp.urllib.request, "urlopen", side_effect=OSError("network down")):
            rc, out = self.run_hook({"prompt": self.PROMPT})
        self.assertEqual((rc, out), (0, ""))

    def test_timeout_fails_open(self):
        with mock.patch.object(tp.urllib.request, "urlopen", side_effect=TimeoutError("timed out")):
            rc, out = self.run_hook({"prompt": self.PROMPT})
        self.assertEqual((rc, out), (0, ""))

    def test_malformed_api_response_fails_open(self):
        fake = FakeResponse(b"not json")
        with mock.patch.object(tp.urllib.request, "urlopen", return_value=fake):
            rc, out = self.run_hook({"prompt": self.PROMPT})
        self.assertEqual((rc, out), (0, ""))

    def test_empty_translation_fails_open(self):
        fake = FakeResponse(api_reply("   "))
        with mock.patch.object(tp.urllib.request, "urlopen", return_value=fake):
            rc, out = self.run_hook({"prompt": self.PROMPT})
        self.assertEqual((rc, out), (0, ""))

    def test_missing_api_key_fails_open(self):
        env = {k: v for k, v in os.environ.items() if k != "MEGASEEK_API_KEY"}
        with mock.patch.dict(os.environ, env, clear=True), \
             mock.patch.object(tp, "load_api_key_from_file", return_value=None), \
             mock.patch.object(tp.urllib.request, "urlopen") as urlopen:
            rc, out = self.run_hook({"prompt": self.PROMPT})
        self.assertEqual((rc, out), (0, ""))
        urlopen.assert_not_called()


class TestApiKeyResolution(unittest.TestCase):
    def test_reads_key_from_env_file(self):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False, encoding="utf-8") as f:
            f.write("# comment\nexport MEGASEEK_API_KEY=\"file-key-123\"\nOTHER=1\n")
            path = f.name
        self.addCleanup(os.unlink, path)
        self.assertEqual(tp.load_api_key_from_file(path), "file-key-123")

    def test_missing_env_file_returns_none(self):
        self.assertIsNone(tp.load_api_key_from_file("/nonexistent/megaseek/env"))

    def test_env_var_takes_precedence(self):
        with mock.patch.dict(os.environ, {"MEGASEEK_API_KEY": "env-key"}), \
             mock.patch.object(tp, "load_api_key_from_file", return_value="file-key"):
            self.assertEqual(tp.get_api_key(), "env-key")


class TestShouldTranslate(unittest.TestCase):
    def test_cases(self):
        self.assertFalse(tp.should_translate("hello world"))
        self.assertFalse(tp.should_translate("/commit"))
        self.assertFalse(tp.should_translate("嗨"))
        self.assertFalse(tp.should_translate(""))
        self.assertFalse(tp.should_translate(None))
        self.assertTrue(tp.should_translate("請幫我修正這個 bug"))
        self.assertTrue(tp.should_translate("この関数を説明して"))
        self.assertTrue(tp.should_translate("Réécris cette fonction proprement"))


if __name__ == "__main__":
    unittest.main()
