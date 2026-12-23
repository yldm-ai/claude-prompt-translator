# prompt-translator

A [Claude Code](https://code.claude.com/docs/en/plugins) **mod** (a plugin with
a hooks module) that translates non-English prompts into English **before
Claude sees them**. The prompt Claude receives is the English translation; the
original non-English text is never sent to Claude.

English prompts pass through untouched.

## What it does

- You type a prompt in any language (e.g. Chinese, Japanese, Korean, French).
- A `prompt.submit` hook sends the prompt to the MegaSeek API
  (`deepseek-v4.1-flash`) for a faithful English translation.
- The hook rewrites the prompt with `next({ ...e, text: translation })`, so the
  English text is what enters the session: the transcript, prompt history, and
  Claude all see the translation. The original never reaches Claude.
- If the prompt is already mostly English/ASCII, is a slash command, or is very
  short (fewer than 4 characters), the hook passes it through unchanged with no
  API call.

## Fail-closed behavior

For a non-English prompt, translation must succeed. If anything goes wrong —
no API key, unreadable env file, network error, HTTP error, malformed or empty
response, or the hook itself throws or times out — the hook drops the prompt
instead of sending it:

```
prompt-translator: translation failed, prompt not sent. <short reason>
```

Your original text stays in the prompt input so you can fix the problem and
submit again. English prompts are never dropped: they need no translation.

The hook also attaches a `.catch` handler that returns the same drop when the
hook fails before it could pass the prompt on, so a failure cannot let the
original through.

## Requirements

- **Claude Code v2.1.287 or later** (mods were introduced in 2.1.287). Mods must
  be enabled for your session.
- A MegaSeek API key in `~/.config/megaseek/env`:

```bash
# ~/.config/megaseek/env
MEGASEEK_API_KEY=your-key-here
```

The file is a simple `KEY=VALUE` file; `export KEY=VALUE` and quoted values are
also accepted. The key is read at prompt time with the mods API (`$.env.get`
for `HOME`, `$.fs.read` for the file) and is only sent to MegaSeek in the
`Authorization: Bearer` header. It is never logged and never appears in the
drop reason.

## How it works

```
.claude-plugin/plugin.json   Manifest (name: prompt-translator)
hooks/hooks.json             {"modules": ["./register.js"]}
hooks/register.js            The hooks module: registers the prompt.submit hook
hooks/translate.js           Pure helpers (detection, key parsing, body/response)
tests/translate.test.js      Unit tests with a fake mods API (node --test)
```

- `hooks/hooks.json` declares the mod's hooks module with
  `"modules": ["./register.js"]`.
- `hooks/register.js` exports `register(on)` and registers one `prompt.submit`
  hook. It reads the key from `~/.config/megaseek/env`, calls
  `POST https://api.megaseek.dev/v1/chat/completions` with body
  `{ model: "deepseek-v4.1-flash", messages: [system, user] }`, a browser
  `User-Agent`, and `Authorization: Bearer <key>`. The system prompt asks for a
  faithful English translation with code, paths, identifiers, numbers, and
  formatting preserved, and only the translation as output.
- `hooks/translate.js` holds the testable logic with no mods API calls:
  `shouldTranslate` (mostly-ASCII check, slash commands, short prompts),
  `parseApiKey`, `buildRequestBody`, `extractTranslation`, and `dropReason`.

### When translation is skipped

The hook passes the prompt through unchanged, with no API call, when the
prompt:

- is already mostly ASCII/English (under ~10% non-ASCII non-whitespace
  characters and at most ~20% of words containing a non-ASCII letter, so
  lightly accented French/Spanish/German prompts are still translated),
- starts with `/` (a slash command, including when the event carries
  `e.command`),
- is very short (fewer than 4 characters after trimming).

## Install

### Load a local directory (for development)

```bash
claude --plugin-dir ~/work/projects/claude-prompt-translator
```

Check that the mod loaded with `/plugin` (the **Installed** tab), or validate
it from your shell:

```bash
claude plugin validate ~/work/projects/claude-prompt-translator
```

### Via a marketplace

Add the plugin's directory (or repository) as a marketplace and install it:

```bash
claude plugin marketplace add ~/work/projects/claude-prompt-translator
claude plugin install prompt-translator@claude-prompt-translator
```

## Tests

```bash
node --test
```

The tests use a fake mods API (`$.http.fetch`, `$.fs.read`, `$.env.get`) and
cover: English passthrough, slash command passthrough, short prompt
passthrough, Chinese rewritten to English (asserting the original is gone),
and the fail-closed drops (HTTP error, network error, empty/malformed
response, missing key, missing env file), plus the `.catch` handler.

## License

MIT © yldm-ai
