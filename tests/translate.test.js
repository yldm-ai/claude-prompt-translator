// Unit tests for the prompt-translator mod logic, using a fake mods API.
// Run with: node --test

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { handlePrompt, register } from '../hooks/register.js'
import {
  API_URL,
  MODEL,
  SYSTEM_PROMPT,
  USER_AGENT,
  extractTranslation,
  parseApiKey,
  shouldTranslate,
} from '../hooks/translate.js'

const HOME = '/home/tester'
const ENV_PATH = HOME + '/.config/megaseek/env'
const KEY = 'test-key-123'

/** Build a fake mods API ($) with canned answers. */
function fakeApi({ envFile = 'MEGASEEK_API_KEY=' + KEY + '\n', fetchImpl } = {}) {
  const calls = { fetch: [], read: [] }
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
        return { ok: true, status: 200, text: apiReply('Translated prompt') }
      },
    },
  }
  return { $, calls }
}

function apiReply(text) {
  return JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] })
}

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

test('English prompt passes through untouched', async () => {
  const { $, calls } = fakeApi()
  const { result, nextCalls } = await run($, { text: 'Fix the failing test in hooks/register.js' })
  assert.deepEqual(result, { text: 'Fix the failing test in hooks/register.js' })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, 'Fix the failing test in hooks/register.js')
  assert.equal(calls.fetch.length, 0)
  assert.equal(calls.read.length, 0)
})

test('mostly ASCII prompt with one accent passes through', async () => {
  const { $, calls } = fakeApi()
  const text = 'Refactor this function and rename the variable café_count to cafe_count'
  const { nextCalls } = await run($, { text })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, text)
  assert.equal(calls.fetch.length, 0)
})

test('slash command passes through untouched', async () => {
  const { $, calls } = fakeApi()
  const text = '/review 請幫我檢查這個檔案'
  const { nextCalls } = await run($, { text })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, text)
  assert.equal(calls.fetch.length, 0)
})

test('a parsed slash command event passes through untouched', async () => {
  const { $, calls } = fakeApi()
  const event = { text: '請幫我檢查', command: { name: 'review', args: '請幫我檢查' } }
  const { nextCalls } = await run($, event)
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0], event)
  assert.equal(calls.fetch.length, 0)
})

test('very short prompt passes through untouched', async () => {
  const { $, calls } = fakeApi()
  const { nextCalls } = await run($, { text: '好' })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, '好')
  assert.equal(calls.fetch.length, 0)
})

test('Chinese prompt is rewritten to English and the original is gone', async () => {
  const english = 'Please fix the bug in scripts/translate_prompt.py and change the timeout to 30 seconds'
  const { $, calls } = fakeApi({ fetchImpl: async () => ({ ok: true, status: 200, text: apiReply(english) }) })
  const { result, nextCalls } = await run($, { text: CHINESE, wait: false })

  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, english)
  assert.deepEqual(result, { text: english })
  // Nothing of the original reaches next().
  assert.ok(!JSON.stringify(nextCalls).includes('請幫我'))
  // Other event fields are kept.
  assert.equal(nextCalls[0].wait, false)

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

test('translation is trimmed before it is used', async () => {
  const { $ } = fakeApi({
    fetchImpl: async () => ({ ok: true, status: 200, text: apiReply('  Fix the bug.\n') }),
  })
  const { nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls[0].text, 'Fix the bug.')
})

test('HTTP error drops the prompt', async () => {
  const { $ } = fakeApi({
    fetchImpl: async () => ({ ok: false, status: 503, text: 'unavailable' }),
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.match(result.drop, /^prompt-translator: translation failed, prompt not sent\. /)
  assert.match(result.drop, /503/)
  assert.ok(!result.drop.includes(KEY))
})

test('network failure drops the prompt', async () => {
  const { $ } = fakeApi({
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED')
    },
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.ok(result.drop.startsWith('prompt-translator: translation failed'))
  assert.match(result.drop, /ECONNREFUSED/)
  assert.ok(!result.drop.includes(KEY))
})

test('empty translation drops the prompt', async () => {
  const { $ } = fakeApi({
    fetchImpl: async () => ({ ok: true, status: 200, text: apiReply('   ') }),
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.ok(result.drop.startsWith('prompt-translator: translation failed'))
})

test('malformed API response drops the prompt', async () => {
  const { $ } = fakeApi({
    fetchImpl: async () => ({ ok: true, status: 200, text: 'not json' }),
  })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.ok(result.drop.startsWith('prompt-translator: translation failed'))
})

test('missing key in env file drops the prompt without calling the API', async () => {
  const { $, calls } = fakeApi({ envFile: 'OTHER=1\nMEGASEEK_BASE_URL=https://x\n' })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.equal(calls.fetch.length, 0)
  assert.match(result.drop, /^prompt-translator: translation failed, prompt not sent\. missing MEGASEEK_API_KEY/)
})

test('missing env file drops the prompt without calling the API', async () => {
  const { $, calls } = fakeApi({ envFile: null })
  const { result, nextCalls } = await run($, { text: CHINESE })
  assert.equal(nextCalls.length, 0)
  assert.equal(calls.fetch.length, 0)
  assert.ok(result.drop.startsWith('prompt-translator: translation failed'))
})

test('English prompt still passes when the key is missing', async () => {
  const { $ } = fakeApi({ envFile: null })
  const { nextCalls } = await run($, { text: 'Run the tests please' })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].text, 'Run the tests please')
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

test('extractTranslation cases', () => {
  assert.deepEqual(extractTranslation(apiReply(' hi ')), { translation: 'hi' })
  assert.ok(extractTranslation(apiReply('')).error)
  assert.ok(extractTranslation('{"choices":[]}').error)
  assert.ok(extractTranslation('nope').error)
})
