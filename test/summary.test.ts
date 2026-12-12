import { describe, expect, it } from 'vitest'
import { SUMMARY_MAX_FINDINGS, buildReport, countFindings, renderSummary, shouldFail, verdictOf, type Finding, type Outcome } from '../src/report.js'
import { DUMMY_KEY } from './helpers.js'

const outcome = (findings: Finding[], over: Partial<Outcome> = {}): Outcome => ({
  files: [
    { path: 'locales/vi/a|b.json', format: 'json', segments: 3, characters: 40, missing: 1, untranslated: 0, extra: 0, errors: 1, warnings: 1, notes: 0 },
  ],
  skipped: [],
  findings,
  requestIds: ['req-1'],
  rulesetVersion: '2026.12',
  characters: 40,
  ...over,
})

const f = (over: Partial<Finding>): Finding => ({ file: 'locales/vi/a.json', line: 2, ruleId: 'r1', severity: 'error', message: 'm', ...over })

describe('verdict and exit rule', () => {
  it('derives the verdict from the counts', () => {
    expect(verdictOf(countFindings([]))).toBe('pass')
    expect(verdictOf(countFindings([f({ severity: 'info' })]))).toBe('pass')
    expect(verdictOf(countFindings([f({ severity: 'warning' })]))).toBe('warn')
    expect(verdictOf(countFindings([f({ severity: 'warning' }), f({})]))).toBe('fail')
  })

  it('fails at or above fail-on', () => {
    const w = countFindings([f({ severity: 'warning' })])
    const e = countFindings([f({})])
    expect(shouldFail(w, 'error')).toBe(false)
    expect(shouldFail(w, 'warning')).toBe(true)
    expect(shouldFail(e, 'error')).toBe(true)
    expect(shouldFail(e, 'none')).toBe(false)
    expect(shouldFail(countFindings([f({ severity: 'info' })]), 'warning')).toBe(false)
  })
})

describe('job summary', () => {
  it('renders the verdict, the file table and the findings', () => {
    const md = renderSummary(outcome([f({ severity: 'warning', ruleId: 'local/missing-translation', key: 'k' }), f({})]), { failOn: 'error' })
    expect(md).toContain('## FAS Vietnamese Translation QA')
    expect(md).toContain('**Verdict: fail** · 1 error · 1 warning · 0 notes · 1 file · 3 segments · 40 characters audited (fail-on: error)')
    expect(md).toContain('| locales/vi/a\\|b.json | json | 3 | 1 | 1 | 0 | 1 | 0 |')
    // Errors come first.
    expect(md.indexOf('| Error |')).toBeLessThan(md.indexOf('| Warning |'))
    expect(md).toContain('Request ids: req-1')
    expect(md).toContain('https://faslocalize.com/privacy#api')
  })

  it('escapes hostile text from files and the API', () => {
    const md = renderSummary(
      outcome([f({ message: 'x | y\n## Heading <script>alert(1)</script> @org/team [link](https://evil.example) ' + DUMMY_KEY, key: '`k`|', found: '<b>' })]),
      { failOn: 'error' },
    )
    const row = md.split('\n').find((l) => l.startsWith('| Error |'))!
    expect(row).toBeDefined()
    expect(row.split(/(?<!\\)\|/)).toHaveLength(8) // 6 cells, no injected column
    expect(md).not.toContain('<script>')
    expect(md).not.toContain('<b>')
    expect(md).not.toContain('@org')
    expect(md).not.toContain('](https://evil')
    expect(md).not.toContain(DUMMY_KEY)
    expect(md).not.toMatch(/\n## Heading/)
  })

  it('caps the findings table', () => {
    const many = Array.from({ length: SUMMARY_MAX_FINDINGS + 7 }, (_, i) => f({ line: i + 1 }))
    const md = renderSummary(outcome(many), { failOn: 'error', reportPath: 'fas-report.json' })
    expect(md).toContain(`### Findings (first ${SUMMARY_MAX_FINDINGS} of ${SUMMARY_MAX_FINDINGS + 7})`)
    expect(md.split('\n').filter((l) => l.startsWith('| Error |'))).toHaveLength(SUMMARY_MAX_FINDINGS)
    expect(md).toContain('The full list is in the JSON report: fas-report.json.')
  })

  it('lists skipped files', () => {
    const md = renderSummary(outcome([], { skipped: [{ path: 'locales/en/a.json', reason: 'not a Vietnamese file (en)' }] }), { failOn: 'error' })
    expect(md).toContain('**Verdict: pass**')
    expect(md).toContain('Skipped 1 file: locales/en/a.json (not a Vietnamese file \\(en\\))')
  })
})

describe('JSON report', () => {
  it('holds every finding, sanitised', () => {
    const r = buildReport(outcome([f({ message: `a\nb ${DUMMY_KEY}` }), f({ severity: 'info' })]), { failOn: 'warning' }) as {
      verdict: string
      counts: unknown
      findings: { message: string }[]
    }
    expect(r.verdict).toBe('fail')
    expect(r.counts).toEqual({ errors: 1, warnings: 0, notes: 1 })
    expect(r.findings).toHaveLength(2)
    expect(r.findings[0]?.message).not.toContain('\n')
    expect(JSON.stringify(r)).not.toContain(DUMMY_KEY)
  })
})
