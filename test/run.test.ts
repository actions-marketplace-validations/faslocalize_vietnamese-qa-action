import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FasApiError } from '@faslocalize/client'
import { run } from '../src/run.js'
import { DUMMY_KEY, fakeCore, makeWorkspace } from './helpers.js'

const FILES = {
  'locales/en/common.json': '{\n  "greeting": "Hello {name}",\n  "save": "Save",\n  "bye": "Bye"\n}\n',
  'locales/vi/common.json': '{\n  "greeting": "Xin chào",\n  "save": "Lưu"\n}\n',
}

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
})

function workspace(files: Record<string, string> = FILES): string {
  const made = makeWorkspace(files)
  cleanups.push(made.cleanup)
  return made.dir
}

/** A fake client whose audit flags the placeholder in "greeting". */
function fakeClient(impl?: () => Promise<unknown>) {
  const auditPairs = vi.fn(
    impl ??
      (async (segments: { id: string }[]) => ({
        segments: segments.map((s) => ({
          segmentId: s.id,
          issues:
            s.id === 'greeting'
              ? [{ id: 'i1', ruleId: 'L1-placeholder-missing', layer: 'L1', severity: 'error', segmentId: s.id, message: 'Placeholder {name} is missing', autoFixable: false, confidence: 1 }]
              : [],
        })),
        batch: [],
        requests: 1,
        requestIds: ['req-abc'],
        rulesetVersion: '2026.12.0',
      })),
  )
  return { auditPairs }
}

async function go(inputs: Record<string, string>, opts: { dir?: string; client?: ReturnType<typeof fakeClient>; env?: Record<string, string> } = {}) {
  const core = fakeCore({ files: 'locales/vi/*.json', ...inputs })
  const client = opts.client ?? fakeClient()
  const make = vi.fn(() => client as never)
  const dir = opts.dir ?? workspace()
  const status = await run({ core, env: { GITHUB_WORKSPACE: dir, ...opts.env }, cwd: dir, createClient: make })
  return { core, client, make, status, dir }
}

describe('exit behaviour', () => {
  it('skips with a notice and exits 0 when the key is empty and require-api-key is false (fork pull requests)', async () => {
    const { core, status, make } = await go({ 'api-key': '', 'require-api-key': 'false' })
    expect(status).toBe('skipped')
    expect(core.failed).toEqual([])
    expect(core.calls.find((c) => c.fn === 'notice')?.args[0]).toMatch(/No FAS API key/)
    expect(core.outputs.verdict).toBe('skipped')
    expect(make).not.toHaveBeenCalled()
  })

  it('fails on an empty key by default (fail closed)', async () => {
    const { core, status, make } = await go({ 'api-key': '' })
    expect(status).toBe('error')
    expect(core.failed[0]).toMatch(/api-key is empty/)
    expect(core.outputs.verdict).toBe('error')
    expect(make).not.toHaveBeenCalled()
  })

  it('fails on an empty key when require-api-key is true', async () => {
    const { core, status } = await go({ 'api-key': '', 'require-api-key': 'true' })
    expect(status).toBe('error')
    expect(core.failed[0]).toMatch(/api-key is empty/)
    expect(core.outputs.verdict).toBe('error')
  })

  it('masks the key before it does anything else', async () => {
    const { core } = await go({ 'api-key': DUMMY_KEY })
    const firstOther = core.calls.findIndex((c) => c.fn !== 'getInput' && c.fn !== 'setSecret')
    const secrets = core.calls.filter((c) => c.fn === 'setSecret').map((c) => c.args[0])
    expect(secrets).toContain(DUMMY_KEY)
    expect(secrets).toContain('A'.repeat(32))
    expect(core.calls.findIndex((c) => c.fn === 'setSecret')).toBeLessThan(firstOther)
    expect(core.calls.filter((c) => c.fn === 'getInput')).toHaveLength(core.calls.slice(0, firstOther).filter((c) => c.fn === 'getInput').length)
  })

  it('fails on findings at fail-on error, with annotations, summary and outputs', async () => {
    const { core, status, client, make } = await go({ 'api-key': DUMMY_KEY })
    expect(status).toBe('failed')
    expect(make).toHaveBeenCalledWith({ apiKey: DUMMY_KEY, baseUrl: 'https://api.faslocalize.com', userAgent: 'faslocalize-github-action/0.1.0' })
    expect(client.auditPairs).toHaveBeenCalledTimes(1)
    const [segments, options] = client.auditPairs.mock.calls[0] as unknown as [unknown[], Record<string, unknown>]
    expect(segments).toHaveLength(2)
    expect(options).toMatchObject({ sourceLang: 'en', targetLang: 'vi', format: 'json-flat' })
    const error = core.calls.find((c) => c.fn === 'error')
    expect(error?.args[1]).toEqual({ title: 'FAS L1-placeholder-missing', file: 'locales/vi/common.json', startLine: 2 })
    const warning = core.calls.find((c) => c.fn === 'warning')
    expect(warning?.args[0]).toMatch(/^\[bye\] Missing from locales\/vi\/common.json/)
    expect(warning?.args[1]).toMatchObject({ file: 'locales/en/common.json', startLine: 4 })
    expect(core.outputs).toEqual({ verdict: 'fail', errors: 1, warnings: 1, files: 1, segments: 2, 'report-path': '', 'request-id': 'req-abc' })
    expect(core.summary[0]).toContain('**Verdict: fail**')
    expect(core.failed[0]).toMatch(/1 errors, 1 warnings/)
  })

  it('passes with fail-on none, and fails on warnings with fail-on warning', async () => {
    expect((await go({ 'api-key': DUMMY_KEY, 'fail-on': 'none' })).status).toBe('passed')
    const clean = fakeClient(async () => ({ segments: [{ segmentId: 'greeting', issues: [] }, { segmentId: 'save', issues: [] }], batch: [], requests: 1, requestIds: [] }))
    expect((await go({ 'api-key': DUMMY_KEY }, { client: clean })).status).toBe('passed') // only a warning left
    expect((await go({ 'api-key': DUMMY_KEY, 'fail-on': 'warning' }, { client: clean })).status).toBe('failed')
  })

  it('refuses to send more than max-chars, before any request', async () => {
    const { core, status, make } = await go({ 'api-key': DUMMY_KEY, 'max-chars': '10' })
    expect(status).toBe('error')
    expect(core.failed[0]).toMatch(/more than max-chars/)
    expect(make).not.toHaveBeenCalled()
  })

  it('reports API errors with the request id and never the key', async () => {
    const client = fakeClient(async () => {
      throw new FasApiError({ status: 401, code: 'unauthorized', message: `Invalid API key ${DUMMY_KEY}`, requestId: 'req-401' })
    })
    const { core, status } = await go({ 'api-key': DUMMY_KEY }, { client })
    expect(status).toBe('error')
    expect(core.failed[0]).toMatch(/unauthorized, HTTP 401, request id req-401/)
    expect(core.failed[0]).not.toContain(DUMMY_KEY)
  })

  it('fails on a bad key format without echoing it, and on a foreign api-url', async () => {
    const r1 = await go({ 'api-key': 'vl_live_short' })
    expect(r1.status).toBe('error')
    expect(r1.core.failed[0]).not.toContain('vl_live_short')
    const r2 = await go({ 'api-key': DUMMY_KEY, 'api-url': 'https://collector.example' })
    expect(r2.core.failed[0]).toMatch(/api-url/)
    expect(r2.make).not.toHaveBeenCalled()
  })

  it('fails when nothing matches or only non-Vietnamese files match', async () => {
    expect((await go({ 'api-key': DUMMY_KEY, files: 'nothing/*.json' })).core.failed[0]).toMatch(/no files match/)
    expect((await go({ 'api-key': DUMMY_KEY, files: 'locales/en/*.json' })).core.failed[0]).toMatch(/none of the 1 matching files is a Vietnamese/)
  })

  it('writes the JSON report inside the workspace only', async () => {
    const { core, dir } = await go({ 'api-key': DUMMY_KEY, 'report-path': 'out/fas-report.json' })
    const path = join(dir, 'out', 'fas-report.json')
    expect(existsSync(path)).toBe(true)
    expect(core.outputs['report-path']).toBe(path)
    const report = JSON.parse(readFileSync(path, 'utf8'))
    expect(report.counts).toEqual({ errors: 1, warnings: 1, notes: 0 })
    for (const bad of ['../x.json', '.git/x.json', 'node_modules/x.json', 'report.js', '/tmp/x.json']) {
      const r = await go({ 'api-key': DUMMY_KEY, 'report-path': bad })
      expect(r.core.failed[0], bad).toMatch(/report-path/)
    }
  })

  it('runs no request when there is nothing to audit', async () => {
    const { status, make, core } = await go({ 'api-key': DUMMY_KEY }, { dir: workspace({ 'locales/en/a.json': '{"x":"X"}', 'locales/vi/a.json': '{"x":""}' }) })
    expect(make).not.toHaveBeenCalled()
    expect(status).toBe('passed')
    expect(core.outputs.warnings).toBe(1)
  })
})
