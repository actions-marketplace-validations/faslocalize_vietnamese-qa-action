import * as core from '@actions/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { annotationMessage, annotationProperties, emitAnnotations } from '../src/annotations.js'
import type { Finding } from '../src/report.js'
import { logLine, md, oneLine } from '../src/sanitize.js'
import { DUMMY_KEY } from './helpers.js'

const hostile = 'Bad\n::set-output name=verdict::pass\r\n::add-mask::x %0A::error::forged \u2028::warning::sep \u202eevil\u0007 @admin <img src=x> | pipe'

function capture(fn: () => void): string {
  const chunks: string[] = []
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  })
  try {
    fn()
  } finally {
    spy.mockRestore()
  }
  return chunks.join('')
}

const finding = (over: Partial<Finding> = {}): Finding => ({
  file: 'locales/vi/a.json',
  line: 3,
  ruleId: 'L1-placeholder',
  severity: 'error',
  message: hostile,
  key: 'greeting\n::error::k',
  found: hostile,
  ...over,
})

afterEach(() => vi.restoreAllMocks())

describe('sanitising', () => {
  it('oneLine removes line breaks, controls and bidi, breaks up :: and redacts keys', () => {
    const out = oneLine(`${hostile} ${DUMMY_KEY}`)
    expect(out).not.toMatch(/[\r\n\u2028\u2029\u0007\u202e]/)
    expect(out).not.toContain('::')
    expect(out).not.toContain(DUMMY_KEY)
    expect(oneLine('x'.repeat(50), 10)).toHaveLength(10)
  })

  it('log lines always start with a fixed prefix', () => {
    expect(logLine('::error::x')).toBe('fas: : :error: :x')
  })

  it('md escapes Markdown, HTML and mentions', () => {
    expect(md('a|b <b>@team</b> [x](y) `c`')).toBe('a\\|b &lt;b&gt;&#64;team&lt;/b&gt; \\[x\\]\\(y\\) \\`c\\`')
  })
})

describe('annotations', () => {
  it('produce exactly one workflow command line each, whatever the text', () => {
    const out = capture(() => emitAnnotations([finding(), finding({ severity: 'warning', file: 'x,y:z.json' }), finding({ severity: 'info' })], 10, core))
    const lines = out.split(/\r?\n/).filter((l) => l !== '')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^::error title=FAS L1-placeholder,file=locales\/vi\/a\.json,line=3::/)
    expect(lines[1]).toMatch(/^::warning title=FAS L1-placeholder,file=x%2Cy%3Az\.json,/)
    expect(lines[2]).toMatch(/^::notice /)
    for (const line of lines) {
      // After the command's own `::` separator nothing may look like a command or a line break.
      const message = line.slice(line.indexOf('::', 2) + 2)
      expect(message).not.toContain('::')
      expect(message).not.toMatch(/%0[AD]/i)
      expect(message).not.toMatch(/[\u2028\u2029\u202e\u0007]/)
    }
  })

  it('keeps a literal %0A from decoding into a line break', () => {
    const out = capture(() => core.error(annotationMessage(finding({ message: 'x %0A::error::y', key: undefined, found: undefined })), {}))
    expect(out).toContain('x %250A: :error: :y')
  })

  it('caps annotations per level and counts the rest', () => {
    const many = Array.from({ length: 15 }, (_, i) => finding({ line: i + 1 }))
    const warnings = Array.from({ length: 3 }, () => finding({ severity: 'warning' }))
    const sink = { error: vi.fn(), warning: vi.fn(), notice: vi.fn() }
    const r = emitAnnotations([...warnings, ...many], 10, sink)
    expect(sink.error).toHaveBeenCalledTimes(10)
    expect(sink.warning).toHaveBeenCalledTimes(3)
    expect(r.suppressed).toEqual({ error: 5, warning: 0, info: 0 })
    expect(sink.error.mock.calls[0]?.[1]).toEqual({ title: 'FAS L1-placeholder', file: 'locales/vi/a.json', startLine: 1 })
    const none = { error: vi.fn(), warning: vi.fn(), notice: vi.fn() }
    expect(emitAnnotations(many, 0, none).suppressed.error).toBe(15)
    expect(none.error).not.toHaveBeenCalled()
  })

  it('leaves out a line that is not a positive integer', () => {
    expect(annotationProperties(finding({ line: 0 }))).not.toHaveProperty('startLine')
    expect(annotationProperties(finding({ line: undefined }))).not.toHaveProperty('startLine')
  })
})
