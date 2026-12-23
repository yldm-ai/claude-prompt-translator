// Hook module for the prompt-translator mod. Registered from hooks/hooks.json
// via "modules": ["./register.js"].
//
// A prompt that is not mostly English is translated to English through
// MegaSeek and the translation is passed on as the prompt itself, so the
// original text never reaches Claude. If the translation fails, the prompt is
// dropped instead of being sent untranslated.

import {
  API_KEY_NAME,
  API_URL,
  ENV_FILE_RELATIVE,
  TIMEOUT_MS,
  USER_AGENT,
  buildRequestBody,
  dropReason,
  extractTranslation,
  parseApiKey,
  shouldTranslate,
  shortError,
} from './translate.js'

/** Read MEGASEEK_API_KEY from ~/.config/megaseek/env using the mods API. */
async function loadApiKey($) {
  const home = await $.env.get('HOME')
  if (!home) return null
  let envText
  try {
    envText = await $.fs.read(home + '/' + ENV_FILE_RELATIVE)
  } catch {
    return null
  }
  return parseApiKey(envText)
}

/**
 * Ask MegaSeek for an English translation.
 * Resolves to { translation } or { error }.
 */
async function translateText($, apiKey, text) {
  let response
  try {
    response = await $.http.fetch(API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + apiKey,
        'user-agent': USER_AGENT,
      },
      body: buildRequestBody(text),
      timeoutMs: TIMEOUT_MS,
    })
  } catch (error) {
    return { error: 'request failed: ' + shortError(error) }
  }
  if (!response || !response.ok) {
    const status = response && response.status !== undefined ? ' ' + response.status : ''
    return { error: 'HTTP' + status }
  }
  return extractTranslation(response.text)
}

/**
 * The prompt.submit hook. Rewrites a non-English prompt into English, passes
 * anything else through untouched, and drops the prompt when the translation
 * cannot be made.
 */
export async function handlePrompt($, e, next) {
  const text = typeof e.text === 'string' ? e.text : ''
  // Slash commands (with their arguments) and English/very short prompts pass
  // through unchanged.
  if (e.command || !shouldTranslate(text)) return next(e)

  const trimmed = text.trim()
  let apiKey
  try {
    apiKey = await loadApiKey($)
  } catch (error) {
    return { drop: dropReason('could not read ' + API_KEY_NAME + ': ' + shortError(error)) }
  }
  if (!apiKey) return { drop: dropReason('missing ' + API_KEY_NAME + ' in ~/' + ENV_FILE_RELATIVE) }

  let result
  try {
    result = await translateText($, apiKey, trimmed)
  } catch (error) {
    return { drop: dropReason(shortError(error)) }
  }
  if (!result || result.error || !result.translation) {
    return { drop: dropReason((result && result.error) || 'empty translation') }
  }

  // The rewritten prompt replaces the original text; nothing of the original
  // is passed on.
  return next({ ...e, text: result.translation })
}

export function register(on) {
  // The .catch makes the hook fail closed too: if it throws or runs out of
  // time before calling next, the prompt is dropped rather than sent as typed.
  on('prompt.submit', handlePrompt).catch(async ($, e, next) => {
    if (next.called) return next(e)
    const kind = (next.error && next.error.kind) || 'failed'
    return { drop: dropReason('translation hook ' + kind) }
  })
}
