import { isValidApiKey } from '@faslocalize/client'
import { ConfigError } from './errors.js'
import { oneLine } from './sanitize.js'

export const DEFAULT_API_URL = 'https://api.faslocalize.com'
export const DEFAULT_MAX_CHARS = 200_000
export const MAX_MAX_CHARS = 20_000_000
export const DEFAULT_MAX_ANNOTATIONS = 10
export const MAX_MAX_ANNOTATIONS = 50
export const MAX_PATTERNS = 100

export const FAIL_ON = ['error', 'warning', 'none'] as const
export type FailOn = (typeof FAIL_ON)[number]

export type SourceMode = { mode: 'auto' } | { mode: 'template'; template: string }

export interface Inputs {
  /** '' when the secret is not available (fork pull requests, Dependabot without a Dependabot secret). */
  apiKey: string
  requireApiKey: boolean
  patterns: string[]
  sourceLocale: string
  source: SourceMode
  failOn: FailOn
  maxAnnotations: number
  maxChars: number
  /** Workspace-relative path as written, or '' for no report. */
  reportPath: string
  apiUrl: string
}

/** Reads one input as the runner passes it (INPUT_<NAME>, hyphens kept). */
export type GetInput = (name: string) => string

const show = (value: string): string => oneLine(value, 80)

export function parseBoolean(value: string, name: string, fallback: boolean): boolean {
  const v = value.trim()
  if (v === '') return fallback
  if (/^(?:true|yes|on)$/i.test(v)) return true
  if (/^(?:false|no|off)$/i.test(v)) return false
  throw new ConfigError(`input ${name} must be true or false, not "${show(v)}"`)
}

export function parseInteger(value: string, name: string, fallback: number, min: number, max: number): number {
  const v = value.trim().replace(/[_,](?=\d{3}(?:\D|$))/g, '')
  if (v === '') return fallback
  if (!/^\d{1,9}$/.test(v)) throw new ConfigError(`input ${name} must be a whole number, not "${show(value.trim())}"`)
  const n = Number(v)
  if (n < min || n > max) throw new ConfigError(`input ${name} must be between ${min} and ${max}`)
  return n
}

/** Splits the files input on newlines and commas; `#` starts a comment line. */
export function parsePatterns(value: string): string[] {
  const out: string[] = []
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    for (const part of splitOutsideBraces(trimmed)) {
      const p = part.trim()
      if (p !== '' && !out.includes(p)) out.push(p)
    }
  }
  if (out.length > MAX_PATTERNS) throw new ConfigError(`input files names more than ${MAX_PATTERNS} patterns`)
  return out
}

/** Commas separate patterns, except inside {a,b} alternatives. */
function splitOutsideBraces(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const ch of text) {
    if (ch === '{') depth++
    else if (ch === '}') depth = Math.max(0, depth - 1)
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)
  return parts
}

const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8}){0,3}$/

export function parseSourceLocale(value: string): string {
  const v = value.trim()
  if (v === '') return 'en'
  if (!LANGUAGE_TAG.test(v)) throw new ConfigError(`input source-locale must be a language tag such as en or en-US, not "${show(v)}"`)
  if (/^vi(?:[-_]|$)/i.test(v)) throw new ConfigError('input source-locale is the language the Vietnamese files were translated from, so it cannot be vi')
  return v
}

const TEMPLATE_TOKENS = ['{dir}', '{file}', '{name}', '{ext}', '{source-locale}'] as const

export function parseSource(value: string): SourceMode {
  const v = value.trim()
  if (v === '' || v.toLowerCase() === 'auto') return { mode: 'auto' }
  if (v.length > 500) throw new ConfigError('input source is longer than 500 characters')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new ConfigError('input source contains control characters')
  if (/[*?[\]]/.test(v)) throw new ConfigError('input source is a path template, not a pattern: use {dir}, {file}, {name}, {ext} and {source-locale}')
  const unknown = v.match(/\{[^}]*\}/g)?.find((t) => !(TEMPLATE_TOKENS as readonly string[]).includes(t))
  if (unknown !== undefined) throw new ConfigError(`input source has an unknown placeholder "${show(unknown)}"; use ${TEMPLATE_TOKENS.join(', ')}`)
  if (isAbsoluteLike(v)) throw new ConfigError('input source must be relative to the repository root')
  return { mode: 'template', template: v }
}

export function isAbsoluteLike(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p) || p.startsWith('~')
}

/**
 * The API base URL. Only https on faslocalize.com (or a subdomain) on the default port, unless
 * allow-custom-api-url is true: an edited workflow must not be able to send the key anywhere else quietly.
 */
export function parseApiUrl(value: string, allowCustom: boolean): string {
  const v = value.trim()
  if (v === '') return DEFAULT_API_URL
  let url: URL
  try {
    url = new URL(v)
  } catch {
    throw new ConfigError('input api-url is not a valid URL')
  }
  if (url.username !== '' || url.password !== '') throw new ConfigError('input api-url must not contain credentials')
  if (url.search !== '' || url.hash !== '') throw new ConfigError('input api-url must not have a query or a fragment')
  if (!allowCustom) {
    const host = url.hostname.toLowerCase()
    const ours = host === 'faslocalize.com' || host.endsWith('.faslocalize.com')
    if (url.protocol !== 'https:' || !ours || url.port !== '') {
      throw new ConfigError('input api-url must be https://api.faslocalize.com or another https://*.faslocalize.com address; set allow-custom-api-url: true to use a different API')
    }
  } else if (url.protocol !== 'https:') {
    throw new ConfigError('input api-url must use https')
  }
  return url.toString().replace(/\/+$/, '')
}

/**
 * Reads and validates every input. The key is checked for its format only, and never quoted in an error.
 * The caller masks the key before calling this.
 */
export function readInputs(get: GetInput): Inputs {
  const apiKey = get('api-key').trim()
  // Fail closed by default: a required check must not pass without an audit. Repositories that accept pull requests
  // from forks opt in to skipping with require-api-key: false.
  const requireApiKey = parseBoolean(get('require-api-key'), 'require-api-key', true)
  if (apiKey !== '' && !isValidApiKey(apiKey)) {
    throw new ConfigError('input api-key is not a FAS API key (vl_live_… or vl_test_… followed by 32 characters); check the FAS_API_KEY secret')
  }
  const patterns = parsePatterns(get('files'))
  if (patterns.length === 0) throw new ConfigError('input files is empty: name the Vietnamese locale files, e.g. locales/vi/**/*.json')
  const failOnRaw = get('fail-on').trim().toLowerCase() || 'error'
  if (!(FAIL_ON as readonly string[]).includes(failOnRaw)) throw new ConfigError(`input fail-on must be one of: ${FAIL_ON.join(', ')}`)
  const allowCustom = parseBoolean(get('allow-custom-api-url'), 'allow-custom-api-url', false)
  const reportPath = get('report-path').trim()
  if (reportPath !== '') {
    if (reportPath.length > 500) throw new ConfigError('input report-path is longer than 500 characters')
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(reportPath)) throw new ConfigError('input report-path contains control characters')
  }
  return {
    apiKey,
    requireApiKey,
    patterns,
    sourceLocale: parseSourceLocale(get('source-locale')),
    source: parseSource(get('source')),
    failOn: failOnRaw as FailOn,
    maxAnnotations: parseInteger(get('max-annotations'), 'max-annotations', DEFAULT_MAX_ANNOTATIONS, 0, MAX_MAX_ANNOTATIONS),
    maxChars: parseInteger(get('max-chars'), 'max-chars', DEFAULT_MAX_CHARS, 1, MAX_MAX_CHARS),
    reportPath,
    apiUrl: parseApiUrl(get('api-url'), allowCustom),
  }
}
