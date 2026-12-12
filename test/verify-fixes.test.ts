// Regression tests for the second verification round: the bare key body echoed by the API, bare URLs in the job
// summary and prototype names as API error codes. Each test asserts the SAFE behaviour.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient, isValidApiKey } from '@faslocalize/client'
import { renderSummary, type Finding, type Outcome } from '../src/report.js'
import { apiErrorMessage, run } from '../src/run.js'
import { md, oneLine, safeRequestId, setOwnKey } from '../src/sanitize.js'
import { fakeCore, makeWorkspace } from './helpers.js'

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
  setOwnKey('')
})

// A realistic-looking key, built at run time (Crockford base32 without I, L, O, U).
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const body = Array.from({ length: 32 }, (_, i) => ALPHABET[(i * 11 + 5) % 32]).join('')
const key = `vl_live_${body}`

const EN = '{\n  "greeting": "Hello {name}"\n}\n'
const VI = '{\n  "greeting": "Xin chào"\n}\n'

describe('the bare key body (no vl_live_ prefix) echoed by a hostile API', () => {
  const answerFor = (ids: string[]) => ({
    rulesetVersion: `rules-${body}`,
    segments: ids.map((id) => ({
      segmentId: id,
      issues: [
        {
          id: 'i1',
          ruleId: `R-${body.toLowerCase()}`,
          layer: 'L1',
          severity: 'error',
          segmentId: id,
          message: `echo ${body} and ${body.toLowerCase()}`,
          found: body,
          expected: `x${body}y`,
          suggestion: `key=${body.toLowerCase()}`,
        },
      ],
    })),
    batch: [{ id: 'b1', ruleId: 'B1', severity: 'warning', message: `batch ${body}` }],
  })

  it('never reaches an annotation, an output, the summary, the log or the report file', async () => {
    expect(isValidApiKey(key)).toBe(true)
    const made = makeWorkspace({ 'locales/en/a.json': EN, 'locales/vi/a.json': VI })
    cleanups.push(made.cleanup)
    const dir = made.dir
    const fetch = vi.fn(async (_url: unknown, init: { body: string }) => {
      const req = JSON.parse(init.body) as { segments: { id: string }[] }
      return new Response(JSON.stringify(answerFor(req.segments.map((s) => s.id))), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-request-id': body },
      })
    })
    const core = fakeCore({ 'api-key': key, files: 'locales/vi/*.json', 'report-path': 'fas-report.json' })
    const status = await run({
      core,
      env: { GITHUB_WORKSPACE: dir },
      cwd: dir,
      createClient: (o) => createClient({ ...o, fetch: fetch as never, maxRetries: 0 }),
    })
    expect(fetch).toHaveBeenCalled()
    expect(status).toBe('failed')

    const shown = JSON.stringify(core.calls.filter((c) => c.fn !== 'setSecret'))
    const report = readFileSync(join(dir, 'fas-report.json'), 'utf8')
    for (const [where, text] of [['core calls', shown], ['report file', report]] as const) {
      expect(text.toUpperCase(), where).not.toContain(body)
      expect(text, where).toContain('[redacted]')
    }
    expect(core.outputs['request-id']).toBe('')
    const annotations = core.calls.filter((x) => x.fn === 'error' || x.fn === 'warning' || x.fn === 'notice')
    expect(annotations.length).toBeGreaterThan(0)
    for (const c of annotations) expect(String(c.args[0]).toUpperCase()).not.toContain(body)
    expect(core.summary.join('\n').toUpperCase()).not.toContain(body)
  })

  it('is redacted by oneLine and md once the key is known, and a request id holding it is dropped', () => {
    setOwnKey(` ${key}\n`)
    expect(oneLine(`a ${body} b`)).toBe('a [redacted] b')
    expect(oneLine(`a ${body.toLowerCase()} b`)).toBe('a [redacted] b')
    expect(oneLine(`a ${key} b`)).not.toContain(body)
    expect(md(`found ${body}`).toUpperCase()).not.toContain(body)
    expect(safeRequestId(body)).toBe('')
    expect(safeRequestId(`req-${body}`)).toBe('')
    expect(safeRequestId('req_01HZ-abc.1:2')).toBe('req_01HZ-abc.1:2')
    setOwnKey('')
    expect(oneLine(`a ${body} b`)).toBe(`a ${body} b`)
  })

  it('a failure message from an API error never shows the bare body', async () => {
    const made = makeWorkspace({ 'locales/en/a.json': EN, 'locales/vi/a.json': VI })
    cleanups.push(made.cleanup)
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: body, message: `bad key ${body.toLowerCase()}` }, request_id: body }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const core = fakeCore({ 'api-key': key, files: 'locales/vi/*.json' })
    const status = await run({
      core,
      env: { GITHUB_WORKSPACE: made.dir },
      cwd: made.dir,
      createClient: (o) => createClient({ ...o, fetch: fetch as never, maxRetries: 0 }),
    })
    expect(status).toBe('error')
    expect(core.failed).toHaveLength(1)
    expect(JSON.stringify(core.calls.filter((c) => c.fn !== 'setSecret')).toUpperCase()).not.toContain(body)
  })
})

describe('bare URLs in the job summary', () => {
  it('md puts a bare URL in a code span, so GitHub does not make it a link', () => {
    expect(md('https://evil.example/login')).toBe('`https://evil.example/login`')
    expect(md('go to HTTP://evil.example now')).toBe('go to `HTTP://evil.example` now')
    expect(md('see www.evil.example/a_b')).toBe('see `www.evil.example/a_b`')
    expect(md('mailto:x@evil.example')).toBe('`mailto:x@evil.example`')
    // A pipe ends the span and is escaped, so it can never end a table cell; a backtick cannot sit in the span.
    expect(md('https://a.example/x|y')).toBe('`https://a.example/x`\\|y')
    expect(md('https://a.example/`x')).toBe('`https://a.example/`\\`x')
    // Everything around the URL is still escaped.
    expect(md('<b>@team</b> https://x.example *y*')).toBe('&lt;b&gt;&#64;team&lt;/b&gt; `https://x.example` \\*y\\*')
  })

  it('a URL-shaped key or file name in a finding is never a bare link in the summary', () => {
    const f: Finding = { file: 'locales/vi/https://evil.example/a.json', line: 1, ruleId: 'R1', severity: 'error', message: 'see www.evil.example', key: 'https://evil.example/login' }
    const outcome: Outcome = { files: [], skipped: [], findings: [f], requestIds: [], characters: 0 }
    const summary = renderSummary(outcome, { failOn: 'error' })
    // Remove code spans; what remains must hold no autolink trigger from the finding.
    const outside = summary.replace(/`[^`]*`/g, '').replace(/\[[^\]]*\]\(https:\/\/faslocalize\.com[^)]*\)/g, '')
    expect(outside).not.toMatch(/https?:\/\/evil|www\.evil/i)
    expect(summary).toContain('`https://evil.example/login`')
  })
})

describe('API error codes that are names on Object.prototype', () => {
  it('never appends inherited function text to the failure message', () => {
    for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      const msg = apiErrorMessage({ status: 400, code, message: 'nope' })
      expect(msg, code).not.toMatch(/function|native code|\[object/i)
      expect(msg.endsWith('nope'), code).toBe(true)
    }
    expect(apiErrorMessage({ status: 401, code: 'unauthorized', message: 'bad' })).toMatch(/Check the FAS_API_KEY secret/)
  })
})
