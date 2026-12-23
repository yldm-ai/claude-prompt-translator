// Hook module for the prompt-translator mod. Registered from hooks/hooks.json
// via "modules": ["./register.js"].
//
// A prompt that is not English is translated to English and the translation is
// passed on as the prompt itself, so the original text never reaches Claude.
// Code, URLs, and file paths are masked before translation and restored after.
//
// Backends, chosen with PROMPT_TRANSLATOR_BACKEND:
//   auto      MegaSeek when MEGASEEK_API_KEY is in ~/.config/megaseek/env, then
//             Claude if that fails; Claude alone when there is no key (default).
//   claude    Claude only, via $.model.complete (the user's own credentials).
//   megaseek  MegaSeek only; Claude when there is no key.
// No key is ever required: without one, Claude translates.
// The prompt is dropped when every applicable backend fails, never sent
// untranslated.

import {
  API_KEY_NAME,
  API_URL,
  BACKEND_NAME,
  CACHE_LIMIT,
  CLAUDE_MAX_TOKENS,
  CLAUDE_MODEL,
  CLAUDE_TIMEOUT_MS,
  CONFIG_FILE_RELATIVE,
  ENV_FILE_RELATIVE,
  SYSTEM_PROMPT,
  TIMEOUT_MS,
  USER_AGENT,
  buildRequestBody,
  dropReason,
  extractTranslation,
  hasProse,
  maskLiterals,
  parseBackend,
  parseEnvValue,
  readModelResult,
  restoreLiterals,
  shortError,
  shouldTranslate,
} from './translate.js'

/** Finished translations by prompt text, for this session only. */
export const cache = new Map()

function remember(text, translation) {
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value)
  cache.set(text, translation)
}

/**
 * Read one variable from an env file under the home directory. Resolves to
 * null when the file or the variable is missing or unreadable.
 */
async function readEnvFile($, relativePath, name) {
  try {
    const home = await $.env.get('HOME')
    return home ? parseEnvValue(await $.fs.read(home + '/' + relativePath), name) : null
  } catch {
    return null
  }
}

/** The configured backend: process environment first, then the config file. */
async function loadBackend($) {
  let fromEnv
  try {
    // The mods API requires the variable's name as a literal here.
    fromEnv = await $.env.get('PROMPT_TRANSLATOR_BACKEND')
  } catch {
    // Not readable: use the file.
  }
  return parseBackend(fromEnv || (await readEnvFile($, CONFIG_FILE_RELATIVE, BACKEND_NAME)))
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
 * Translate masked text with the configured backends, in order, and restore
 * its literals. Resolves to { translation } or { error }.
 */
async function translate($, masked, literals) {
  const backend = await loadBackend($)
  const errors = []
  const attempts = []

  if (backend !== 'claude') {
    const apiKey = await readEnvFile($, ENV_FILE_RELATIVE, API_KEY_NAME)
    if (apiKey) attempts.push(['MegaSeek', () => translateWithMegaseek($, apiKey, masked)])
  }
  // A missing key is never an error: with nothing else to try, use Claude.
  if (backend !== 'megaseek' || attempts.length === 0) attempts.push(['Claude', () => translateWithClaude($, masked)])

  for (const [name, attempt] of attempts) {
    const result = await attempt()
    if (result.translation) {
      const translation = restoreLiterals(result.translation, literals)
      if (translation !== null) return { translation }
      errors.push(name + ': translation lost or changed a protected code, URL, or path')
    } else {
      errors.push(name + ': ' + result.error)
    }
  }
  return { error: errors.join('; ') }
}

/**
 * The prompt.submit hook. Rewrites a non-English prompt into English, passes
 * anything else through untouched, and drops the prompt when no backend can
 * translate it.
 */
export async function handlePrompt($, e, next) {
  const text = typeof e.text === 'string' ? e.text.trim() : ''
  // Slash commands (with their arguments) and English/very short prompts pass
  // through unchanged.
  if (e.command || !shouldTranslate(text)) return next(e)

  const cached = cache.get(text)
  if (cached !== undefined) return next({ ...e, text: cached })

  const { masked, literals } = maskLiterals(text)
  // Only code, URLs, or paths: they are kept as they are, so nothing is left
  // to translate.
  if (!hasProse(masked)) return next(e)

  let result
  try {
    result = await translate($, masked, literals)
  } catch (error) {
    result = { error: shortError(error) }
  }
  // Nothing of the original is passed on without a complete translation.
  if (!result.translation) return { drop: dropReason(result.error) }

  remember(text, result.translation)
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
