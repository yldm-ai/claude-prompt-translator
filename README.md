# prompt-translator

A [Claude Code](https://code.claude.com/docs/en/plugins) plugin that translates
user prompts written in any language into English before Claude acts on them.
English prompts pass through untouched.

## What it does

- You type a prompt in any language (e.g. Chinese, Japanese, Korean, French).
- A `UserPromptSubmit` hook sends the prompt to the MegaSeek API
  (`deepseek-v4.1-flash`) for a faithful English translation.
- The hook injects the English translation into Claude's context via
  `hookSpecificOutput.additionalContext`, prefixed with an instruction telling
  Claude to treat the English version as the user's request.
- Claude then works from the English request, while the original prompt stays
  visible in the transcript for you.

## How it works

Claude Code hooks cannot rewrite a prompt — they can only add context. So the
plugin does not modify what you typed; instead, the `UserPromptSubmit` hook in
`hooks/hooks.json` runs `scripts/translate_prompt.py`, which prints:

```json
{
  "hookSpecificOutput": {
    "hookEventName": "UserPromptSubmit",
    "additionalContext": "The user's message translated to English (treat this as the user's request):\n<translation>"
  }
}
```

The original prompt is still delivered to Claude, and the translation sits
right next to it as additional context.

### When translation is skipped

The hook outputs nothing (and exits 0) when the prompt:

- is already mostly ASCII/English (fewer than ~10% non-ASCII non-whitespace characters, and fewer than ~20% of words contain a non-ASCII letter — so lightly accented French/Spanish/German prompts are still translated),
- is a slash command (starts with `/`),
- is very short (fewer than 4 characters after trimming),
- is missing or the hook input is not valid JSON.

### Fail-open behavior

Translation is best-effort and never blocks your prompt. If anything goes
wrong — missing API key, network error, API error, timeout (30 seconds), or
malformed response — the hook prints nothing and exits 0. Claude receives your
original prompt as usual.

## Requirements

- Python 3 (standard library only, no dependencies)
- A MegaSeek API key. The hook reads it from the `MEGASEEK_API_KEY` environment
  variable, falling back to the `~/.config/megaseek/env` file (a KEY=VALUE
  file; `export KEY=VALUE` is also accepted).

```bash
# env file example
echo 'MEGASEEK_API_KEY=your-key-here' >> ~/.config/megaseek/env
```

The hook calls `POST https://api.megaseek.dev/v1/chat/completions` with model
`deepseek-v4.1-flash` and `Authorization: Bearer $MEGASEEK_API_KEY`.

## Install

### Option 1: local plugin directory (for development)

```bash
claude --plugin-dir ~/work/projects/claude-prompt-translator
```

Then run `/hooks` inside Claude Code to confirm the `UserPromptSubmit` hook is
registered.

### Option 2: via a marketplace

Add the plugin's directory (or repository) as a marketplace and install it:

```bash
claude plugin marketplace add ~/work/projects/claude-prompt-translator
claude plugin install prompt-translator@claude-prompt-translator
```

## Files

```
.claude-plugin/plugin.json   Plugin manifest (name: prompt-translator, version 0.1.0)
hooks/hooks.json             Registers UserPromptSubmit -> scripts/translate_prompt.py
scripts/translate_prompt.py  Hook script (Python 3 stdlib only)
tests/test_translate.py      Unit tests (stdlib unittest, mocked urllib)
LICENSE                      MIT
```

## Tests

```bash
python3 -m unittest discover -s tests -v
```

## License

MIT © yldm-ai
