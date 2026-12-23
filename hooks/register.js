// Hook module for the prompt-translator mod. Registered from hooks/hooks.json
// via "modules": ["./register.js"].
//
// A prompt that is not mostly English is translated to English and the
// translation is passed on as the prompt itself, so the original text never
// reaches Claude.
//
// Backends, in order:
//   1. Claude itself via $.model.complete (default; uses the user's own Claude
//      Code credentials or plan, no extra key, no third party).
//   2. MegaSeek, only when MEGASEEK_API_KEY is in ~/.config/megaseek/env. It is
//      free, so it saves Claude quota when configured.
// If MegaSeek is configured but fails, the Claude backend is tried next. The
// prompt is dropped only when every applicable backend fails, never sent
// untranslated.

import {
  API_KEY_NAME,
  API_URL,
  CLAUDE_MAX_TOKENS,
  CLAUDE_MODEL,
  CLAUDE_TIMEOUT_MS,
  ENV_FILE_RELATIVE,
  SYSTEM_PROMPT,
  TIMEOUT_MS,
  USER_AGENT,
  buildRequestBody,
  dropReason,
  extractTranslation,
  parseApiKey,
  readModelResult,
  shortError,
  shouldTranslate,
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
async function translateWithMegaseek($, apiKey, text) {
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
 * Ask Claude itself for an English translation through the mods API.
 * Resolves to { translation } or { error }. Only a request the engine refuses
 * rejects (for example a blocked model); an API failure resolves with
 * isAnswered: false.
 */
async function translateWithClaude($, text) {
  let result
  try {
    result = await $.model.complete({
      model: CLAUDE_MODEL,
      system: SYSTEM_PROMPT,
      prompt: text,
      maxTokens: CLAUDE_MAX_TOKENS,
      thinking: false,
      timeoutMs: CLAUDE_TIMEOUT_MS,
    })
  } catch (error) {
    return { error: 'model call refused: ' + shortError(error) }
  }
  return readModelResult(result)
}

/**
 * The prompt.submit hook. Rewrites a non-English prompt into English, passes
 * anything else through untouched, and drops the prompt when no backend can
 * translate it.
 */
export async function handlePrompt($, e, next) {
  const text = typeof e.text === 'string' ? e.text : ''
  // Slash commands (with their arguments) and English/very short prompts pass
  // through unchanged.
  if (e.command || !shouldTranslate(text)) return next(e)

  const trimmed = text.trim()
  const errors = []

  let apiKey
  try {
    apiKey = await loadApiKey($)
  } catch (error) {
    apiKey = null
    errors.push('could not read ' + API_KEY_NAME + ': ' + shortError(error))
  }

  if (apiKey) {
    let result
    try {
      result = await translateWithMegaseek($, apiKey, trimmed)
    } catch (error) {
      result = { error: shortError(error) }
    }
    if (result && result.translation) return next({ ...e, text: result.translation })
    errors.push('MegaSeek: ' + ((result && result.error) || 'empty translation'))
  }

  let claudeResult
  try {
    claudeResult = await translateWithClaude($, trimmed)
  } catch (error) {
    claudeResult = { error: shortError(error) }
  }
  if (claudeResult && claudeResult.translation) return next({ ...e, text: claudeResult.translation })
  errors.push('Claude: ' + ((claudeResult && claudeResult.error) || 'empty translation'))

  // The rewritten prompt replaces the original text; nothing of the original
  // is passed on. If every backend failed, the prompt is dropped.
  return { drop: dropReason(errors.join('; ')) }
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
