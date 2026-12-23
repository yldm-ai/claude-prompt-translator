#!/usr/bin/env python3
"""UserPromptSubmit hook: translate non-English prompts to English.

Reads the hook JSON from stdin. If the prompt is already mostly ASCII/English
(or is a slash command, or is very short), outputs nothing and exits 0.
Otherwise calls the MegaSeek API to translate the prompt to English and prints
a UserPromptSubmit hookSpecificOutput whose additionalContext carries the
English version.

Fail-open: any error, timeout, or missing API key results in no output and
exit code 0, so the user's prompt is never blocked.
"""

import json
import os
import sys
import urllib.request

API_URL = "https://api.megaseek.dev/v1/chat/completions"
MODEL = "deepseek-v4.1-flash"
TIMEOUT = 30
# The API sits behind Cloudflare, which rejects non-browser User-Agents (403).
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
ENV_FILE = os.path.join("~", ".config", "megaseek", "env")

SYSTEM_PROMPT = (
    "Translate the user's message faithfully into English. "
    "Preserve code, file paths, identifiers, numbers, and formatting exactly "
    "as they appear. Output only the translation, with no explanations, "
    "quotes, or extra text."
)

PREFIX = "The user's message translated to English (treat this as the user's request):\n"


def is_mostly_ascii(prompt):
    """Return True if the prompt is already mostly ASCII/English.

    A prompt counts as English when both the non-ASCII character ratio and
    the share of words containing a non-ASCII letter are low. Checking words
    as well as characters catches Latin-script languages (French, Spanish,
    German, ...) that only have a few accented letters.
    """
    non_ws = [c for c in prompt if not c.isspace()]
    if not non_ws:
        return True
    non_ascii = sum(1 for c in non_ws if ord(c) > 127)
    if non_ascii / len(non_ws) > 0.10:
        return False
    words = prompt.split()
    if not words:
        return True
    accented_words = sum(1 for w in words if any(ord(c) > 127 for c in w))
    return accented_words / len(words) <= 0.20


def should_translate(prompt):
    """Decide whether the prompt needs translation."""
    if not isinstance(prompt, str):
        return False
    text = prompt.strip()
    if len(text) < 4:
        return False
    if text.startswith("/"):
        return False
    if is_mostly_ascii(text):
        return False
    return True


def load_api_key_from_file(path=None):
    """Read MEGASEEK_API_KEY from ~/.config/megaseek/env, or None."""
    path = path or os.path.expanduser(ENV_FILE)
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("export "):
                    line = line[len("export "):].strip()
                name, sep, value = line.partition("=")
                if sep and name.strip() == "MEGASEEK_API_KEY":
                    value = value.strip().strip('"').strip("'")
                    return value or None
    except OSError:
        return None
    return None


def get_api_key():
    """Return the API key from the environment, falling back to the env file."""
    key = os.environ.get("MEGASEEK_API_KEY")
    if key:
        return key
    return load_api_key_from_file()


def translate(text, api_key):
    """Translate text to English via the MegaSeek API. Returns str or None."""
    payload = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": text},
        ],
    }
    req = urllib.request.Request(
        API_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + api_key,
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        content = data["choices"][0]["message"]["content"]
    except Exception:
        return None
    if not isinstance(content, str):
        return None
    content = content.strip()
    return content or None


def main(stdin=None, stdout=None):
    """Hook entry point. Always exits 0 and never raises."""
    stdin = sys.stdin if stdin is None else stdin
    stdout = sys.stdout if stdout is None else stdout
    try:
        raw = stdin.read()
        try:
            event = json.loads(raw)
        except Exception:
            return 0
        if not isinstance(event, dict):
            return 0
        prompt = event.get("prompt")
        if not should_translate(prompt):
            return 0
        api_key = get_api_key()
        if not api_key:
            return 0
        translation = translate(prompt.strip(), api_key)
        if not translation:
            return 0
        output = {
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": PREFIX + translation,
            }
        }
        stdout.write(json.dumps(output, ensure_ascii=False))
        stdout.flush()
    except Exception:
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
