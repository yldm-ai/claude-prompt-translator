// Pure logic for the prompt-translator mod: no mods API calls live here, so
// this file can be unit tested with plain node --test.

// Default backend: the Claude model through the mods API. Uses the session's
// own credentials, so no extra key or third party is needed.
// "haiku" is the small, fast alias the mods API documents for small jobs.
export const CLAUDE_MODEL = 'haiku'
export const CLAUDE_TIMEOUT_MS = 30000
// Generous cap: translation output is usually close to the input length.
export const CLAUDE_MAX_TOKENS = 8192

// Optional backend: MegaSeek, used only when MEGASEEK_API_KEY is configured.
export const API_URL = 'https://api.megaseek.dev/v1/chat/completions'
export const MODEL = 'deepseek-v4.1-flash'
export const TIMEOUT_MS = 30000
// The API sits behind Cloudflare, which rejects non-browser User-Agents (403).
export const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

export const API_KEY_NAME = 'MEGASEEK_API_KEY'
export const ENV_FILE_RELATIVE = '.config/megaseek/env'

export const SYSTEM_PROMPT =
  "Translate the user's message faithfully into English. " +
  'Preserve code, file paths, identifiers, numbers, and formatting exactly ' +
  'as they appear. Output only the translation, with no explanations, ' +
  'quotes, or extra text.'

export const DROP_PREFIX = 'prompt-translator: translation failed, prompt not sent. '

/** Return true when the prompt is already mostly ASCII/English. */
export function isMostlyAscii(text) {
  const nonWs = [...text].filter((c) => !/\s/.test(c))
  if (nonWs.length === 0) return true
  const nonAscii = nonWs.filter((c) => c.codePointAt(0) > 127).length
  if (nonAscii / nonWs.length > 0.1) return false
  // Checking words as well as characters catches Latin-script languages
  // (French, Spanish, German, ...) that only have a few accented letters.
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const accentedWords = words.filter((w) => [...w].some((c) => c.codePointAt(0) > 127)).length
  return accentedWords / words.length <= 0.2
}

/** Decide whether a prompt needs translating. */
export function shouldTranslate(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length < 4) return false
  if (trimmed.startsWith('/')) return false
  if (isMostlyAscii(trimmed)) return false
  return true
}

/**
 * Parse MEGASEEK_API_KEY out of the contents of ~/.config/megaseek/env.
 * Returns the key, or null when the file has none.
 */
export function parseApiKey(envText) {
  if (typeof envText !== 'string') return null
  for (const rawLine of envText.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('export ')) line = line.slice('export '.length).trim()
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const name = line.slice(0, eq).trim()
    if (name !== API_KEY_NAME) continue
    let value = line.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    return value || null
  }
  return null
}

/** The JSON body sent to the MegaSeek chat completions endpoint. */
export function buildRequestBody(text) {
  return JSON.stringify({
    model: MODEL,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: text },
    ],
  })
}

/**
 * Pull the translated text out of the MegaSeek API's response body.
 * Returns { translation }, or { error } describing why there is none.
 */
export function extractTranslation(responseText) {
  let data
  try {
    data = JSON.parse(responseText)
  } catch {
    return { error: 'invalid JSON from API' }
  }
  const content = data?.choices?.[0]?.message?.content
  if (typeof content !== 'string') return { error: 'no translation in API response' }
  const translation = content.trim()
  if (!translation) return { error: 'empty translation' }
  return { translation }
}

/**
 * Turn a $.model.complete result into { translation } or { error }.
 * The call resolves with isAnswered: false (not a rejection) when the model
 * did not answer, so the reason goes into the error text.
 */
export function readModelResult(result) {
  if (!result || typeof result !== 'object') return { error: 'no result from model' }
  if (!result.isAnswered) {
    const reason = result.reason || 'unknown'
    const extra = []
    if (result.status != null) extra.push('HTTP ' + result.status)
    if (result.error) extra.push(String(result.error))
    return { error: 'model did not answer: ' + reason + (extra.length ? ' (' + extra.join(', ') + ')' : '') }
  }
  const translation = typeof result.text === 'string' ? result.text.trim() : ''
  if (!translation) return { error: 'empty translation from model' }
  return { translation }
}

/** The reason shown to the user when a prompt is dropped. */
export function dropReason(reason) {
  const short = String(reason ?? 'unknown error')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
  return DROP_PREFIX + (short || 'unknown error')
}

/** Keep an error message short and free of line breaks for the drop reason. */
export function shortError(error) {
  if (error && typeof error.message === 'string' && error.message) return error.message
  return String(error ?? 'unknown error')
}
