import { redactSecrets } from '@faslocalize/client'

// Text from the API and from repository files is untrusted. Before it reaches the log, an annotation, the job summary
// or the JSON report it passes through here, so it cannot start a workflow command (`::error`, `::add-mask`,
// `::stop-commands`) on a line of its own, carry a legacy `##[command]` (which the runner looks for ANYWHERE in a
// line that is not a `::` command), smuggle a line break in as %0A, move the cursor, hide text with bidi controls or
// leak a key.

const BACKSLASH = String.fromCharCode(92)
const hex = (code: number): string => `${BACKSLASH}u${code.toString(16).padStart(4, '0')}`
const charClass = (ranges: readonly (readonly [number, number])[]): RegExp =>
  new RegExp(`[${ranges.map(([from, to]) => (from === to ? hex(from) : `${hex(from)}-${hex(to)}`)).join('')}]`, 'g')

// C0 controls except tab and newline, DEL, C1 controls, bidirectional and zero-width controls, the BOM.
const UNSAFE = charClass([
  [0x00, 0x08],
  [0x0b, 0x0c],
  [0x0e, 0x1f],
  [0x7f, 0x9f],
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
])
// Everything a log viewer may treat as a line break.
const BREAKS = charClass([
  [0x0a, 0x0a],
  [0x0d, 0x0d],
  [0x85, 0x85],
  [0x2028, 0x2029],
])

function toText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

// The run's own API key, with and without its vl_live_ / vl_test_ prefix. redactSecrets() only knows the prefixed
// shapes; an API answer could echo the bare 32-character body, which must never reach an annotation, the job summary,
// an output or the report file (the runner masks it in logs only). Set once per run by setOwnKey().
let ownKeyPattern: RegExp | null = null

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Remembers the run's own key, so every text that goes through oneLine() (and so md(), annotations, the summary, the
 * report and failure messages) has the key and its bare body replaced by [redacted]. An empty key forgets it.
 */
export function setOwnKey(raw: string): void {
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (key === '') {
    ownKeyPattern = null
    return
  }
  const secrets = new Set<string>([key])
  const body = key.replace(/^vl_(?:live|test)_/i, '')
  if (body !== key && body.length >= 16) secrets.add(body)
  // Longest first, so the prefixed key is replaced whole rather than only its body.
  const alternatives = [...secrets].sort((a, b) => b.length - a.length).map(escapeRegExp)
  ownKeyPattern = new RegExp(alternatives.join('|'), 'gi')
}

/** Replaces the run's own key, prefixed or bare, in any case. */
export function redactOwnKey(text: string): string {
  return ownKeyPattern === null ? text : text.replace(ownKeyPattern, '[redacted]')
}

/**
 * Untrusted text on one line: line breaks and tabs become spaces, unsafe characters are removed, key-shaped strings
 * and the run's own key (also its bare body) are redacted, every `::` and every `##[` is broken up by a space (so the
 * text can never be read as a workflow command, wherever it lands; `:::` and `###[` included) and the length is
 * capped. Spaces are collapsed BEFORE the break-up, so nothing later can join the halves again.
 */
export function oneLine(value: unknown, max = 500): string {
  const text = redactOwnKey(redactSecrets(toText(value).replace(BREAKS, ' ').replace(UNSAFE, '').replace(/\t/g, ' ')))
    .replace(/ {2,}/g, ' ')
    .replace(/:(?=:)/g, ': ')
    .replace(/#(?=#\[)/g, '# ')
    .trim()
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

/** A line for the build log: always starts with a fixed prefix, so untrusted text never starts the line. */
export function logLine(text: string): string {
  return `fas: ${oneLine(text, 2000)}`
}

// A bare URL that GitHub would turn into a link by itself (GFM autolinks: http(s)://, ftp://, www., mailto:, xmpp:).
// Up to the next space, backtick or pipe: a code span cannot hold a backtick, and a pipe would end a table cell.
const BARE_URL = /(?:(?:https?|ftp|mailto|xmpp):|www\.)[^\s`|]*/gi

/** Markdown, HTML and mention syntax escaped. */
function escapeMarkdown(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_{}[\]()#+!|~]/g, (ch) => `\\${ch}`)
    .replace(/@/g, '&#64;')
}

/**
 * Text for a Markdown table cell or paragraph: one line, with Markdown, HTML and mention syntax escaped. A bare URL
 * (a locale key or file name such as https://evil.example/login from a pull request) is put in a code span, where
 * GitHub never makes a link, so it shows as plain text.
 */
export function md(value: unknown, max = 300): string {
  const text = oneLine(value, max)
  let out = ''
  let last = 0
  for (const m of text.matchAll(BARE_URL)) {
    const start = m.index ?? 0
    out += `${escapeMarkdown(text.slice(last, start))}\`${m[0]}\``
    last = start + m[0].length
  }
  return out + escapeMarkdown(text.slice(last))
}

/**
 * A request id that is safe to hand to later workflow steps as an output (which a workflow may drop into a `run:`
 * script through `${{ }}`): letters, digits, `.`, `_`, `:` and `-`, at most 100 characters. Anything else from the API
 * (shell metacharacters, quotes) is dropped, and so is an id that contains the run's own key: the result is then ''.
 */
export function safeRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value)) return ''
  // An id that holds the run's own key (a bare body is a plain token too) is dropped, not shown.
  return redactOwnKey(value) === value ? value : ''
}

/** Thousands separators, independent of the machine's locale. */
export function num(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-'
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}
