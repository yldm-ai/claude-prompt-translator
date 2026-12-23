// Unit tests for the prompt-translator mod logic, using a fake mods API.
// Run with: node --test

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { handlePrompt, register } from '../hooks/register.js'
import {
  API_URL,
  CLAUDE_MAX_TOKENS,
  CLAUDE_MODEL,
  CLAUDE_TIMEOUT_MS,
  MODEL,
  SYSTEM_PROMPT,
  USER_AGENT,
  extractTranslation,
  parseApiKey,
  readModelResult,
  shouldTranslate,
} from '../hooks/translate.js'

const HOME = '/home/tester'
const ENV_PATH = HOME + '/.config/megaseek/env'
const KEY = 'test-key-123'

function apiReply(text) {
  return JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] })
}

function answered(text) {
  return { isAnswered: true, text, usage: {}, model: 'claude-haiku-test' }
}

/**
 * Build a fake mods API ($) with canned answers.
 * - envFile: contents of ~/.config/megaseek/env, or null for "no file"
 * - fetchImpl: MegaSeek answer; default is a working MegaSeek reply
 * - completeImpl: Claude answer; default is a working Claude reply
 * - claudeText / megaseekText: shorthand for the default answers
 */
function fakeApi({
  envFile = null,
  fetchImpl,
  completeImpl,
  claudeText = 'Claude translation',
  megaseekText = 'MegaSeek translation',
} = {}) {
  const calls = { fetch: [], read: [], complete: [] }
  const $ = {
    env: {
      get: async (name) => (name === 'HOME' ? HOME : undefined),
    },
    fs: {
      read: async (path) => {
        calls.read.push(path)
        if (path !== ENV_PATH || envFile === null) throw new Error('ENOENT')
        return envFile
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

const CHINESE = '請幫我修正 scripts/translate_prompt.py 裡的 bug，順便把 timeout 改成 30 秒'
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
  assert.equal(calls.read.length, 1)
  assert.equal(calls.read[0], ENV_PATH)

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
  assert.equal(shouldTranslate(''), false)
  assert.equal(shouldTranslate(undefined), false)
  assert.equal(shouldTranslate('請幫我修正這個 bug'), true)
  assert.equal(shouldTranslate('この関数を説明して'), true)
  assert.equal(shouldTranslate('Réécris cette fonction proprement'), true)
})

test('parseApiKey handles common env file forms', () => {
  assert.equal(parseApiKey('MEGASEEK_API_KEY=abc\n'), 'abc')
  assert.equal(parseApiKey('export MEGASEEK_API_KEY="abc"\n'), 'abc')
  assert.equal(parseApiKey("MEGASEEK_API_KEY='abc'"), 'abc')
  assert.equal(parseApiKey('# MEGASEEK_API_KEY=no\nA=1\nMEGASEEK_API_KEY=yes\n'), 'yes')
  assert.equal(parseApiKey('A=1\n'), null)
  assert.equal(parseApiKey('MEGASEEK_API_KEY=\n'), null)
  assert.equal(parseApiKey(''), null)
  assert.equal(parseApiKey(null), null)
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
