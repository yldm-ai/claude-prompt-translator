# prompt-translator

A [Claude Code](https://code.claude.com/docs/en/plugins) **mod** (a plugin with
a hooks module) that translates non-English prompts into English **before
Claude sees them**. The prompt Claude receives is the English translation; the
original non-English text is never sent to Claude.

**No API key needed.** Translation uses Claude itself, through your existing
Claude Code session. Install it and it works, with zero configuration.

English prompts pass through untouched.

## What it does

- You type a prompt in any language (e.g. Chinese, Japanese, Korean, French).
- A `prompt.submit` hook translates it to English before the session sees it.
- The hook rewrites the prompt with `next({ ...e, text: translation })`, so the
  English text is what enters the session: the transcript, prompt history, and
  Claude all see the translation. The original never reaches Claude.
- Any Chinese, Japanese, or Korean character triggers translation, so mixed
  prompts such as `fix this bug 順便加測試` are translated too.
- Code, URLs, and file paths are kept exactly as you typed them.
- English prompts, slash commands, and very short prompts (fewer than 4
  characters) pass through unchanged with no translation call.
- Submitting the same prompt again in a session reuses its translation.

## Translation backend

Claude itself. The hook calls `$.model.complete` with the small, fast `haiku`
model, using your session's own Claude Code credentials or plan. There is
nothing to configure.

Optional: if you already keep a MegaSeek key in `~/.config/megaseek/env`, that third-party API is tried first, with Claude as the fallback.
Set `PROMPT_TRANSLATOR_BACKEND=claude` (environment or `~/.config/prompt-translator/env`) to always use Claude only.

## What is kept exactly

Before translation these are replaced with placeholders (`[[KEEP_0]]`,
`[[KEEP_1]]`, ...), and afterwards they are put back character for character:

- fenced code blocks and inline code,
- URLs,
- file paths: `~/...`, `/abs/path`, `./rel`, `../rel`, and `name.ext` with or
  without directories (`src/app.js`).

Text inside them is not translated, including non-English comments in a code
block. A prompt that contains nothing else passes through unchanged.

If a translation is missing a placeholder, or repeats or changes one, it is
treated as a failed translation, and the prompt is dropped.

Chinese and Japanese put no spaces around a path, so a URL or a file name ends
at the first CJK character (`看/etc/hosts的內容` keeps `/etc/hosts`). Whole CJK
segments inside a path are kept (`~/文檔/報告.md`), but a name that mixes both, a
bare `報告.md`, or a URL with unencoded CJK is not recognized in full. Put those
in backticks.

## Fail-closed behavior

For a non-English prompt, translation must succeed. If anything goes wrong —
the model call fails or is refused, the response is empty, the translation lost
protected code or a path, or the hook itself throws or times out — the hook
drops the prompt instead of sending it:

```
prompt-translator: translation failed, prompt not sent. <short reason>
```

Your original text stays in the prompt input so you can fix the problem and
submit again. English prompts are never dropped: they need no translation.

The hook also attaches a `.catch` handler that returns the same drop when the
hook fails before it could pass the prompt on, so a failure cannot let the
original through.

## Requirements

- **Claude Code v2.1.287 or later** (mods were introduced in 2.1.287, and the
  translation uses the `$.model.complete` mods API). Mods must be enabled for
  your session.
- No API key and no configuration.

## How it works

```
.claude-plugin/plugin.json       Manifest (name: prompt-translator)
.claude-plugin/marketplace.json  Marketplace manifest for installing the mod
hooks/hooks.json                 {"modules": ["./register.js"]}
hooks/register.js                The hooks module: registers the prompt.submit hook
hooks/translate.js               Pure helpers (detection, masking, config, body/response)
tests/translate.test.js          Unit tests with a fake mods API (node --test)
```

- `hooks/hooks.json` declares the mod's hooks module with
  `"modules": ["./register.js"]`.
- `hooks/register.js` exports `register(on)` and registers one `prompt.submit`
  hook. For a non-English prompt it:
  - returns the cached translation if this exact prompt (ignoring surrounding
    whitespace) was already translated. The cache is in memory only, holds the
    100 most recent translations, and never stores failures;
  - masks code, URLs, and paths;
  - calls `$.model.complete` with the `haiku` model, `thinking: false`,
    `maxTokens: 8192`, a 30 s timeout, and the translation system prompt;
  - restores the masked text, then passes the trimmed translation on with
    `next({ ...e, text })`, or drops the prompt with a short error when
    there is no translation.

  The system prompt asks for a faithful English translation that keeps
  grammatical person and voice ("you" stays "you"), imperative mood, markdown
  structure, line breaks, and placeholders, with only the translation as output.
- `hooks/translate.js` holds the testable logic with no mods API calls:
  `shouldTranslate` (CJK check, mostly-ASCII check, slash commands, short
  prompts), `maskLiterals`, `restoreLiterals`, `parseBackend`, `parseEnvValue`,
  `buildRequestBody`, `extractTranslation`, `readModelResult`, and `dropReason`.

### When translation is skipped

The hook passes the prompt through unchanged, with no translation call, when
the prompt:

- is a slash command (`/name ...`, or any event that carries `e.command`). An
  absolute path at the start, such as `/home/me/app.js ...`, is not one;
- is very short (fewer than 4 characters after trimming);
- consists only of code, URLs, and paths;
- has no Chinese ideograph, hiragana, katakana, or hangul character **and** is
  mostly ASCII: at most 10% of its non-whitespace characters are non-ASCII, and
  at most 20% of its words contain one. Lightly accented French, Spanish, or
  German prompts are therefore still translated.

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

The tests use a fake mods API (`$.http.fetch`, `$.fs.read`, `$.env.get`,
`$.model.complete`) and cover:

- detection: any single CJK character, accented Latin, paths at the start;
- masking: each kind of literal, exact restoration, and a dropped prompt when a
  placeholder is lost or changed;
- the cache (one call per prompt, size limit, no failures stored) and backend
  selection (environment, file, precedence, invalid values);
- passthrough: English, mostly-ASCII with an accent, slash commands, very short
  prompts (asserting no backend is called);
- Claude backend, with no key configured: Chinese rewritten to English
  (asserting the original is gone), trimmed output, and fail-closed drops when
  Claude refuses the call, does not answer, or answers empty;
- the optional backend: used only when configured, fallback to Claude, and
  fail-closed drops that never leak the key;
- helper functions (`parseEnvValue`, `extractTranslation`, `readModelResult`) and
  the `.catch` handler.

## License

MIT © yldm-ai
