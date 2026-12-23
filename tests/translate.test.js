// Unit tests for the prompt-translator mod logic, using a fake mods API.
// Run with: node --test

import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'

import { cache, handlePrompt, register } from '../hooks/register.js'
import {
  API_KEY_NAME,
  API_URL,
  CACHE_LIMIT,
  CLAUDE_MAX_TOKENS,
  CLAUDE_MODEL,
  CLAUDE_TIMEOUT_MS,
  MODEL,
  SYSTEM_PROMPT,
  USER_AGENT,
  extractTranslation,
  maskLiterals,
  parseBackend,
  parseEnvValue,
  readModelResult,
  restoreLiterals,
  shouldTranslate,
} from '../hooks/translate.js'

const HOME = '/home/tester'
const ENV_PATH = HOME + '/.config/megaseek/env'
const CONFIG_PATH = HOME + '/.config/prompt-translator/env'
const KEY = 'test-key-123'

// The cache lives as long as the module, so each test starts with an empty one.
beforeEach(() => cache.clear())

function apiReply(text) {
  return JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] })
}

function answered(text) {
  return { isAnswered: true, text, usage: {}, model: 'claude-haiku-test' }
}

/**
 * Build a fake mods API ($) with canned answers.
 * - envFile: contents of ~/.config/megaseek/env, or null for "no file"
 * - configFile: contents of ~/.config/prompt-translator/env, or null
 * - backendEnv: PROMPT_TRANSLATOR_BACKEND in the process environment
 * - fetchImpl: MegaSeek answer; default is a working MegaSeek reply
 * - completeImpl: Claude answer; default is a working Claude reply
 * - claudeText / megaseekText: shorthand for the default answers
 */
function fakeApi({
  envFile = null,
  configFile = null,
  backendEnv,
  fetchImpl,
  completeImpl,
  claudeText = 'Claude translation',
  megaseekText = 'MegaSeek translation',
} = {}) {
  const calls = { fetch: [], read: [], complete: [] }
  const $ = {
    env: {
      get: async (name) => ({ HOME, PROMPT_TRANSLATOR_BACKEND: backendEnv })[name],
    },
    fs: {
      read: async (path) => {
        calls.read.push(path)
        const content = { [ENV_PATH]: envFile, [CONFIG_PATH]: configFile }[path] ?? null
        if (content === null) throw new Error('ENOENT')
        return content
      },
    },
    http: {
      fetch: async (url, init) => {
        calls.fetch.push({ url, init })
        if (fetchImpl) return fetchImpl(url, init)
        return { ok: true, status: 200, text: apiReply(megaseekText) }
      },
    },
    model: {
      complete: async (request) => {
        calls.complete.push(request)
        if (completeImpl) return completeImpl(request)
        return answered(claudeText)
      },
    },
  }
  return { $, calls }
}

const WITH_KEY = 'MEGASEEK_API_KEY=' + KEY + '\n'

/** Run handlePrompt with a recorded next(). */
async function run($, event) {
  const nextCalls = []
  const next = async (e) => {
    nextCalls.push(e)
    return { text: e.text }
  }
  const result = await handlePrompt($, event, next)
  return { result, nextCalls }
}

// No path or code in it, so the translator receives it as typed.
const CHINESE = '請幫我修正翻譯腳本裡的 bug，順便把 timeout 改成 30 秒'
const ENGLISH = 'Please fix the bug in scripts/translate_prompt.py and change the timeout to 30 seconds'

// --- Passthrough -----------------------------------------------------------

test('English prompt passes through untouched and calls no backend', async () => {
  const { $, calls } = fakeApi({ envFile: WITH_KEY })
  const { result, nextCalls } = await run($, { text: 'Fix the failing test in hooks/register.js' })
  assert.deepEqual(result, { text: 'Fix the failing test in hooks/register.js' })
  assert.equal(nextCalls.length, 1)
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.complete.length, 0)
  assert.equal(calls.read.length, 0)
})

test('mostly ASCII prompt with one accent passes through', async () => {
  const { $, calls } = fakeApi()
  const text = 'Refactor this function and rename the variable café_count to cafe_count'
  const { nextCalls } = await run($, { text })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, text)
  assert.equal(calls.complete.length, 0)
})

test('slash command passes through untouched', async () => {
  const { $, calls } = fakeApi()
  const text = '/review 請幫我檢查這個檔案'
  const { nextCalls } = await run($, { text })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, text)
  assert.equal(calls.complete.length, 0)
  assert.equal(calls.fetch.length, 0)
})

test('a parsed slash command event passes through untouched', async () => {
  const { $, calls } = fakeApi()
  const event = { text: '請幫我檢查', command: { name: 'review', args: '請幫我檢查' } }
  const { nextCalls } = await run($, event)
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0], event)
  assert.equal(calls.complete.length, 0)
})

test('very short prompt passes through untouched', async () => {
  const { $, calls } = fakeApi()
  const { nextCalls } = await run($, { text: '好' })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, '好')
  assert.equal(calls.complete.length, 0)
})

// --- Default backend: Claude via $.model.complete ---------------------------

test('without a MegaSeek key, Chinese prompt is rewritten by Claude', async () => {
  const { $, calls } = fakeApi({ envFile: null, claudeText: ENGLISH })
  const { result, nextCalls } = await run($, { text: CHINESE, wait: false })

  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.deepEqual(result, { text: ENGLISH })
  // Nothing of the original reaches next().
  assert.ok(!JSON.stringify(nextCalls).includes('請幫我'))
  // Other event fields are kept.
  assert.equal(nextCalls[0].wait, false)

  // MegaSeek was not called: no key is configured.
  assert.equal(calls.fetch.length, 0)
  assert.deepEqual(calls.read, [CONFIG_PATH, ENV_PATH])

  // Claude was called through the mods API with the cheapest alias.
  assert.equal(calls.complete.length, 1)
  assert.deepEqual(calls.complete[0], {
    model: CLAUDE_MODEL,
    system: SYSTEM_PROMPT,
    prompt: CHINESE,
    maxTokens: CLAUDE_MAX_TOKENS,
    thinking: false,
    timeoutMs: CLAUDE_TIMEOUT_MS,
  })
  assert.equal(calls.complete[0].model, 'haiku')
})

test('Claude translation is trimmed before it is used', async () => {
  const { $ } = fakeApi({ completeImpl: async () => answered('  Fix the bug.\n') })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls[0].text, 'Fix the bug.')
})

test('no MegaSeek key and Claude does not answer: prompt is dropped', async () => {
  const { $, calls } = fakeApi({
    envFile: null,
    completeImpl: async () => ({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded' }),
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.equal(calls.fetch.length, 0)
  assert.match(result.drop, /^prompt-translator: translation failed, prompt not sent\. /)
  assert.match(result.drop, /Claude: model did not answer: api-error/)
  assert.match(result.drop, /529/)
  assert.match(result.drop, /overloaded/)
})

test('no MegaSeek key and Claude call is refused: prompt is dropped', async () => {
  const { $ } = fakeApi({
    envFile: null,
    completeImpl: async () => {
      throw new Error('model is blocked by your organization')
    },
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.match(result.drop, /^prompt-translator: translation failed, prompt not sent\. /)
  assert.match(result.drop, /Claude: model call refused: model is blocked/)
})

test('no MegaSeek key and Claude returns an empty reply: prompt is dropped', async () => {
  const { $ } = fakeApi({
    envFile: null,
    completeImpl: async () => ({ isAnswered: false, reason: 'empty-reply' }),
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.match(result.drop, /Claude: model did not answer: empty-reply/)
})

test('no MegaSeek key, unreadable env file, Claude answers: Claude is used', async () => {
  const { $, calls } = fakeApi({ envFile: null, claudeText: ENGLISH })
  $.fs.read = async () => {
    throw new Error('EACCES')
  }
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.complete.length, 1)
})

// --- Optional backend: MegaSeek when a key is configured -------------------

test('with a MegaSeek key, MegaSeek is used and Claude is not called', async () => {
  const { $, calls } = fakeApi({ envFile: WITH_KEY, megaseekText: ENGLISH, claudeText: 'unused' })
  const { result, nextCalls } = await run($, { text: CHINESE, wait: false })

  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.deepEqual(result, { text: ENGLISH })
  assert.ok(!JSON.stringify(nextCalls).includes('請幫我'))
  assert.equal(nextCalls[0].wait, false)

  assert.equal(calls.complete.length, 0)

  // Called the MegaSeek API correctly.
  assert.equal(calls.fetch.length, 1)
  const { url, init } = calls.fetch[0]
  assert.equal(url, API_URL)
  assert.equal(init.method, 'POST')
  assert.equal(init.headers.authorization, 'Bearer ' + KEY)
  assert.equal(init.headers['user-agent'], USER_AGENT)
  assert.ok(init.headers['user-agent'].startsWith('Mozilla/5.0'))
  assert.equal(init.headers['content-type'], 'application/json')
  const body = JSON.parse(init.body)
  assert.equal(body.model, MODEL)
  assert.equal(body.model, 'deepseek-v4.1-flash')
  assert.deepEqual(body.messages[0], { role: 'system', content: SYSTEM_PROMPT })
  assert.deepEqual(body.messages[1], { role: 'user', content: CHINESE })
})

test('MegaSeek translation is trimmed before it is used', async () => {
  const { $ } = fakeApi({
    envFile: WITH_KEY,
    fetchImpl: async () => ({ ok: true, status: 200, text: apiReply('  Fix the bug.\n') }),
  })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls[0].text, 'Fix the bug.')
})

// --- Fallback: MegaSeek configured but fails -> Claude ---------------------

test('MegaSeek HTTP error falls back to Claude', async () => {
  const { $, calls } = fakeApi({
    envFile: WITH_KEY,
    claudeText: ENGLISH,
    fetchImpl: async () => ({ ok: false, status: 503, text: 'unavailable' }),
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.deepEqual(result, { text: ENGLISH })
  assert.equal(calls.fetch.length, 1)
  assert.equal(calls.complete.length, 1)
})

test('MegaSeek network failure falls back to Claude', async () => {
  const { $, calls } = fakeApi({
    envFile: WITH_KEY,
    claudeText: ENGLISH,
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED')
    },
  })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.equal(calls.complete.length, 1)
})

test('MegaSeek empty translation falls back to Claude', async () => {
  const { $, calls } = fakeApi({
    envFile: WITH_KEY,
    claudeText: ENGLISH,
    fetchImpl: async () => ({ ok: true, status: 200, text: apiReply('   ') }),
  })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.equal(calls.complete.length, 1)
})

test('MegaSeek malformed response falls back to Claude', async () => {
  const { $, calls } = fakeApi({
    envFile: WITH_KEY,
    claudeText: ENGLISH,
    fetchImpl: async () => ({ ok: true, status: 200, text: 'not json' }),
  })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.equal(calls.complete.length, 1)
})

// --- Both fail: fail closed ------------------------------------------------

test('MegaSeek and Claude both fail: prompt is dropped and names both', async () => {
  const { $, calls } = fakeApi({
    envFile: WITH_KEY,
    fetchImpl: async () => ({ ok: false, status: 503, text: 'unavailable' }),
    completeImpl: async () => ({ isAnswered: false, reason: 'api-error', status: 500, error: 'server_error' }),
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.equal(calls.fetch.length, 1)
  assert.equal(calls.complete.length, 1)
  assert.match(result.drop, /^prompt-translator: translation failed, prompt not sent\. /)
  assert.match(result.drop, /MegaSeek: HTTP 503/)
  assert.match(result.drop, /Claude: model did not answer: api-error/)
  assert.ok(!result.drop.includes(CHINESE))
  // The key is never in the drop reason.
  assert.ok(!result.drop.includes(KEY))
})

test('English prompt still passes through when no backend is available', async () => {
  const { $, calls } = fakeApi({
    envFile: null,
    completeImpl: async () => {
      throw new Error('no credentials')
    },
  })
  const { nextCalls } = await run($, { text: 'Run the tests please' })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, 'Run the tests please')
  assert.equal(calls.complete.length, 0)
})

// --- Key parsing and helper functions --------------------------------------

test('missing key in env file means MegaSeek is not used', async () => {
  const { $, calls } = fakeApi({ envFile: 'OTHER=1\nMEGASEEK_BASE_URL=https://x\n', claudeText: ENGLISH })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.complete.length, 1)
})

test('register wires prompt.submit and its .catch drops the prompt', async () => {
  const registered = []
  const on = (event, handler) => {
    const registration = {
      event,
      handler,
      catchHandler: null,
      catch(fn) {
        this.catchHandler = fn
        return this
      },
    }
    registered.push(registration)
    return registration
  }
  register(on)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].event, 'prompt.submit')
  assert.equal(typeof registered[0].handler, 'function')
  assert.equal(typeof registered[0].catchHandler, 'function')

  const catchHandler = registered[0].catchHandler
  // The hook failed before calling next: the prompt is dropped.
  const dropped = await catchHandler({}, { text: CHINESE }, Object.assign(async () => {}, {
    called: false,
    error: { kind: 'timeout' },
  }))
  assert.match(dropped.drop, /^prompt-translator: translation failed, prompt not sent\. /)
  assert.match(dropped.drop, /timeout/)

  // The hook failed after calling next: the result stands.
  let passedOn = 0
  const next = Object.assign(async (e) => {
    passedOn += 1
    return { text: e.text }
  }, { called: true, error: { kind: 'throw' } })
  const result = await catchHandler({}, { text: CHINESE }, next)
  assert.deepEqual(result, { text: CHINESE })
  assert.equal(passedOn, 1)
})

test('shouldTranslate cases', () => {
  assert.equal(shouldTranslate('hello world'), false)
  assert.equal(shouldTranslate('/commit'), false)
  assert.equal(shouldTranslate('嗨'), false)
  assert.equal(shouldTranslate('改這個'), false)
  assert.equal(shouldTranslate(''), false)
  assert.equal(shouldTranslate(undefined), false)
  assert.equal(shouldTranslate('請幫我修正這個 bug'), true)
  assert.equal(shouldTranslate('この関数を説明して'), true)
  assert.equal(shouldTranslate('Réécris cette fonction proprement'), true)
})

test('parseEnvValue handles common env file forms', () => {
  const parseKey = (text) => parseEnvValue(text, API_KEY_NAME)
  assert.equal(parseKey('MEGASEEK_API_KEY=abc\n'), 'abc')
  assert.equal(parseKey('export MEGASEEK_API_KEY="abc"\n'), 'abc')
  assert.equal(parseKey("MEGASEEK_API_KEY='abc'"), 'abc')
  assert.equal(parseKey('# MEGASEEK_API_KEY=no\nA=1\nMEGASEEK_API_KEY=yes\n'), 'yes')
  assert.equal(parseKey('A=1\n'), null)
  assert.equal(parseKey('MEGASEEK_API_KEY=\n'), null)
  assert.equal(parseKey(''), null)
  assert.equal(parseKey(null), null)
})

test('readModelResult cases', () => {
  assert.deepEqual(readModelResult(answered(' hi ')), { translation: 'hi' })
  assert.match(readModelResult(answered('   ')).error, /empty translation/)
  assert.match(readModelResult({ isAnswered: false, reason: 'empty-reply' }).error, /empty-reply/)
  assert.match(
    readModelResult({ isAnswered: false, reason: 'api-error', status: null, error: 'unknown' }).error,
    /api-error \(unknown\)/,
  )
  assert.ok(readModelResult(null).error)
})

test('extractTranslation cases', () => {
  assert.deepEqual(extractTranslation(apiReply(' hi ')), { translation: 'hi' })
  assert.ok(extractTranslation(apiReply('')).error)
  assert.ok(extractTranslation('{"choices":[]}').error)
  assert.ok(extractTranslation('nope').error)
})

// --- Detection: any CJK character ------------------------------------------

test('a single CJK character in an English prompt triggers translation', () => {
  const english = 'Refactor the session handling in the login module and keep the public API stable'
  assert.equal(shouldTranslate(english), false)
  for (const cjk of ['改', '々', '𠮷', 'の', 'カ', 'ｶ', '한', 'ㅋ']) {
    assert.equal(shouldTranslate(english + ' ' + cjk), true, cjk)
    assert.equal(shouldTranslate(cjk + english), true, cjk)
  }
})

test('text without CJK keeps the existing heuristic', () => {
  assert.equal(shouldTranslate('Rename café_count to cafe_count in the whole project'), false)
  assert.equal(shouldTranslate('Add an emoji 🎉 to the release notes and keep the rest of the text as it is'), false)
  assert.equal(shouldTranslate('Исправь эту функцию'), true)
})

test('an absolute path at the start is not a slash command', () => {
  assert.equal(shouldTranslate('/home/me/app.js 這個檔案有 bug'), true)
  assert.equal(shouldTranslate('/home/me/app.js has a bug'), false)
  assert.equal(shouldTranslate('/plugin:review 請檢查'), false)
})

// --- Masking ---------------------------------------------------------------

test('maskLiterals protects code, URLs, and paths', () => {
  const cases = [
    ['看這段：\n```js\n// 註解\nfoo()\n```\n有錯', ['```js\n// 註解\nfoo()\n```']],
    ['~~~\n中文\n~~~\n解釋', ['~~~\n中文\n~~~']],
    ['````md\n```js\nx\n```\n````\n解釋', ['````md\n```js\nx\n```\n````']],
    ['```\na\n```\n中間\n```\nb\n```', ['```\na\n```', '```\nb\n```']],
    ['執行`npm test`和``a`b``', ['`npm test`', '``a`b``']],
    ['看https://example.com/a_(b)?q=1#x的內容', ['https://example.com/a_(b)?q=1#x']],
    ['見[文件](https://example.com/a)。', ['https://example.com/a']],
    ['比較/etc/hosts和~/.zshrc', ['/etc/hosts', '~/.zshrc']],
    ['比較./src/a和../b/c.ts。', ['./src/a', '../b/c.ts']],
    ['打開~/文檔/報告.md', ['~/文檔/報告.md']],
    ['修改hooks/register.js:12和package.json', ['hooks/register.js', 'package.json']],
    ['@src/foo.test.js 解釋', ['@src/foo.test.js']],
  ]
  for (const [text, expected] of cases) {
    const { masked, literals } = maskLiterals(text)
    assert.deepEqual(literals, expected, text)
    for (const literal of expected) assert.ok(!masked.includes(literal), text)
    assert.equal(restoreLiterals(masked, literals), text)
  }
})

test('maskLiterals leaves ordinary text alone', () => {
  for (const text of [
    '支持紅/黃/藍三種',
    '版本 3.5 比 v0.3.0 快 5 / 3 倍 and/or',
    '好的~~~\n幫我看\n~~~ 謝謝',
    '孤立的`反引號\n\n第二段`結束',
  ]) {
    assert.deepEqual(maskLiterals(text), { masked: text, literals: [] })
  }
})

test('restoreLiterals is exact and allows reordering', () => {
  // $& and placeholder-like text inside a literal are not expanded.
  assert.equal(restoreLiterals('b [[KEEP_1]] a [[KEEP_0]]', ['`$&`', '`[[KEEP_0]]`']), 'b `[[KEEP_0]]` a `$&`')
  const text = '保留 [[KEEP_0]] 和 KEEP_5 以及 `x`'
  const { masked, literals } = maskLiterals(text)
  assert.equal(literals.length, 3)
  assert.equal(restoreLiterals(masked, literals), text)
})

test('restoreLiterals rejects missing, repeated, unknown, and mangled placeholders', () => {
  const literals = ['`a`', '`b`']
  for (const bad of [
    'only [[KEEP_0]]',
    '[[KEEP_0]] [[KEEP_1]] [[KEEP_1]]',
    '[[KEEP_0]] [[KEEP_0]]',
    '[[KEEP_0]] [[KEEP_2]]',
    '[[KEEP_0]] [KEEP_1]',
    '[[KEEP_0]] [[keep_1]]',
    '[[KEEP_0]] [[KEEP_1]] keep_1',
  ]) {
    assert.equal(restoreLiterals(bad, literals), null, bad)
  }
  assert.equal(restoreLiterals('a stray [[KEEP_0]]', []), null)
})

test('the translator sees placeholders and Claude sees the literals', async () => {
  const { $, calls } = fakeApi({ claudeText: 'Fix [[KEEP_0]], then run [[KEEP_1]]' })
  const { nextCalls } = await run($, { text: '修正 src/app.js，然後執行 `npm test`' })
  assert.equal(calls.complete[0].prompt, '修正 [[KEEP_0]]，然後執行 [[KEEP_1]]')
  assert.equal(nextCalls[0].text, 'Fix src/app.js, then run `npm test`')
})

test('a lost placeholder drops the prompt and is not cached', async () => {
  const { $ } = fakeApi({ claudeText: 'Fix the app file' })
  const { result, nextCalls } = await run($, { text: '修正 src/app.js 的問題' })
  assert.equal(nextCalls.length, 0)
  assert.match(result.drop, /^prompt-translator: translation failed, prompt not sent\. Claude: translation lost/)
  assert.equal(cache.size, 0)
})

test('a placeholder lost by MegaSeek falls back to Claude', async () => {
  const { $, calls } = fakeApi({ envFile: WITH_KEY, megaseekText: 'Fix it', claudeText: 'Fix [[KEEP_0]]' })
  const { nextCalls } = await run($, { text: '修正 src/app.js' })
  assert.equal(nextCalls[0].text, 'Fix src/app.js')
  assert.equal(calls.fetch.length, 1)
  assert.equal(calls.complete.length, 1)
})

test('a prompt that is only code passes through without a call', async () => {
  const { $, calls } = fakeApi()
  const event = { text: '```js\n// 註解\n```' }
  const { nextCalls } = await run($, event)
  assert.equal(nextCalls[0], event)
  assert.equal(calls.complete.length, 0)
})

// --- Translation instructions ----------------------------------------------

test('the system prompt covers person, mood, layout, and output', () => {
  assert.match(SYSTEM_PROMPT, /Never turn "you" into "I"/)
  assert.match(SYSTEM_PROMPT, /imperative/)
  assert.match(SYSTEM_PROMPT, /markdown structure and every line break/)
  assert.match(SYSTEM_PROMPT, /\[\[KEEP_0\]\]/)
  assert.match(SYSTEM_PROMPT, /Output only the translation/)
})

// --- Cache -----------------------------------------------------------------

test('an identical prompt is translated once', async () => {
  const { $, calls } = fakeApi({ claudeText: ENGLISH })
  await run($, { text: CHINESE, wait: false })
  const { nextCalls } = await run($, { text: CHINESE, wait: true })
  assert.deepEqual(nextCalls, [{ text: ENGLISH, wait: true }])
  assert.equal(calls.complete.length, 1)
})

test('failures are not cached', async () => {
  const failing = fakeApi({ completeImpl: async () => ({ isAnswered: false, reason: 'api-error' }) })
  assert.ok((await run(failing.$, { text: CHINESE })).result.drop)
  const { nextCalls } = await run(fakeApi({ claudeText: ENGLISH }).$, { text: CHINESE })
  assert.equal(nextCalls[0].text, ENGLISH)
})

test('the cache drops its oldest entry at the limit', async () => {
  const { $ } = fakeApi()
  for (let i = 0; i <= CACHE_LIMIT; i += 1) await run($, { text: '第幾個提示 ' + i })
  assert.equal(cache.size, CACHE_LIMIT)
  assert.ok(!cache.has('第幾個提示 0'))
  assert.ok(cache.has('第幾個提示 ' + CACHE_LIMIT))
})

// --- Backend selection -----------------------------------------------------

test('parseBackend falls back to auto', () => {
  assert.equal(parseBackend('claude'), 'claude')
  assert.equal(parseBackend(' MegaSeek '), 'megaseek')
  assert.equal(parseBackend('auto'), 'auto')
  for (const value of ['gpt', '', null, undefined]) assert.equal(parseBackend(value), 'auto')
})

test('backend claude ignores a configured MegaSeek key', async () => {
  const { $, calls } = fakeApi({ envFile: WITH_KEY, backendEnv: 'claude', claudeText: ENGLISH })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls[0].text, ENGLISH)
  assert.equal(calls.fetch.length, 0)
  assert.deepEqual(calls.read, [])
})

test('backend megaseek never falls back to Claude', async () => {
  const { $, calls } = fakeApi({
    envFile: WITH_KEY,
    backendEnv: 'megaseek',
    fetchImpl: async () => ({ ok: false, status: 503, text: '' }),
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.match(result.drop, /MegaSeek: HTTP 503$/)
  assert.equal(calls.complete.length, 0)
})

test('no backend setting needs a key: Claude translates without one', async () => {
  for (const backendEnv of [undefined, 'auto', 'claude', 'megaseek', 'invalid']) {
    cache.clear()
    const { $, calls } = fakeApi({ backendEnv, claudeText: ENGLISH })
    const { nextCalls } = await run($, { text: CHINESE })
    assert.equal(nextCalls[0]?.text, ENGLISH, `backend ${backendEnv}`)
    assert.equal(calls.complete.length, 1)
    assert.equal(calls.fetch.length, 0)
  }
})

test('the config file sets the backend and the environment overrides it', async () => {
  const configFile = 'export PROMPT_TRANSLATOR_BACKEND="claude"\n'
  const fromFile = fakeApi({ envFile: WITH_KEY, configFile })
  await run(fromFile.$, { text: CHINESE })
  assert.equal(fromFile.calls.fetch.length, 0)
  assert.equal(fromFile.calls.complete.length, 1)

  cache.clear()
  const overridden = fakeApi({ envFile: WITH_KEY, configFile, backendEnv: 'megaseek' })
  await run(overridden.$, { text: CHINESE })
  assert.equal(overridden.calls.fetch.length, 1)
  assert.equal(overridden.calls.complete.length, 0)
})

test('an invalid backend behaves like auto', async () => {
  const { $, calls } = fakeApi({ envFile: WITH_KEY, backendEnv: 'gpt' })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls[0].text, 'MegaSeek translation')
  assert.equal(calls.complete.length, 0)
})

test('an unreadable environment behaves like auto', async () => {
  const { $ } = fakeApi({ claudeText: ENGLISH })
  $.env.get = async () => {
    throw new Error('refused')
  }
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls[0].text, ENGLISH)
})
