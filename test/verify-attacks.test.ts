// Independent verification: five attacks not covered by the other tests (V-1 to V-5). Each test asserts the SAFE
// behaviour, so a failing test is a confirmed problem.
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient, isValidApiKey } from '@faslocalize/client'
import { run } from '../src/run.js'
import { DUMMY_KEY, fakeCore, makeWorkspace } from './helpers.js'

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
})
function workspace(files: Record<string, string>): string {
  const made = makeWorkspace(files)
  cleanups.push(made.cleanup)
  return made.dir
}
/** A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
}

const EN = '{\n  "greeting": "Hello {name}"\n}\n'
const VI = '{\n  "greeting": "Xin chào"\n}\n'
const SECRET = 'TOP-SECRET-MARKER-7f3a'
const SECRET_JSON = `{\n  "greeting": "${SECRET}"\n}\n`

/** A fake client that records every segment it is sent and reports no issue. */
function recordingClient() {
  const sent: string[] = []
  return {
    sent,
    auditPairs: vi.fn(async (segments: { id: string; source: string; target: string }[]) => {
      for (const s of segments) sent.push(`${s.id}\u0000${s.source}\u0000${s.target}`)
      return { segments: segments.map((s) => ({ segmentId: s.id, issues: [] })), batch: [], requests: 1, requestIds: ['req-1'] }
    }),
  }
}

/** Everything the action made visible: every core call (log, annotations, outputs, failure, summary). */
function visible(core: ReturnType<typeof fakeCore>): string {
  return JSON.stringify(core.calls)
}

async function runWith(dir: string, inputs: Record<string, string>, client = recordingClient()) {
  const core = fakeCore({ 'api-key': DUMMY_KEY, ...inputs })
  const status = await run({ core, env: { GITHUB_WORKSPACE: dir }, cwd: dir, createClient: () => client as never })
  return { core, status, client }
}

describe('V-1: a committed directory link in the MIDDLE of a pattern base, pointing into .git', () => {
  // expandOne() only checks whether the LAST component of the base is a link; a link earlier in the path is followed
  // by the walk. The per-file check on the resolved path must still keep .git out.
  it('never sends a file from .git, whether the pattern is a glob or a plain path', async () => {
    const dir = workspace({
      'locales/en/ok.json': EN,
      'locales/vi/ok.json': VI,
      '.git/locales/en/common.json': EN,
      '.git/locales/vi/common.json': SECRET_JSON,
      'a/.keep': '',
    })
    linkDir(join(dir, '.git'), join(dir, 'a', 'link'))

    const glob = await runWith(dir, { files: 'locales/vi/*.json\na/link/locales/vi/*.json\na/link/**/*.json\na/*/locales/vi/*.json' })
    expect(glob.status).toBe('passed')
    expect(glob.client.sent.join('\n')).not.toContain(SECRET)
    expect(glob.core.outputs.files).toBe(1)
    expect(visible(glob.core)).not.toContain(SECRET)

    const plain = await runWith(dir, { files: 'a/link/locales/vi/common.json' })
    expect(plain.status).toBe('error')
    expect(plain.core.failed[0]).toMatch(/dot directory/)
    expect(plain.client.auditPairs).not.toHaveBeenCalled()
    expect(visible(plain.core)).not.toContain(SECRET)
  })
})

describe('V-2: Windows 8.3 short names and case variants of .git and node_modules', () => {
  // GIT~1 does not start with a dot and NODE_MODULES is not "node_modules", so the checks on the path AS WRITTEN pass;
  // only the checks on the resolved path can catch them.
  it('refuses .git through GIT~1 for files, globs, the source template and report-path', async (ctx) => {
    const dir = workspace({
      'locales/en/ok.json': EN,
      'locales/vi/ok.json': VI,
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/locales/en/common.json': EN,
      '.git/locales/vi/common.json': SECRET_JSON,
      '.git/locales/en/ok.json': SECRET_JSON,
    })
    if (process.platform !== 'win32' || !existsSync(join(dir, 'GIT~1'))) {
      ctx.skip()
      return
    }
    const plain = await runWith(dir, { files: 'GIT~1/locales/vi/common.json' })
    expect(plain.status).toBe('error')
    expect(plain.client.auditPairs).not.toHaveBeenCalled()

    const glob = await runWith(dir, { files: 'locales/vi/*.json\nGIT~1/**/*.json\nGIT~1/locales/vi/*.json' })
    expect(glob.status).toBe('passed')
    expect(glob.client.sent.join('\n')).not.toContain(SECRET)

    const template = await runWith(dir, { files: 'locales/vi/ok.json', source: 'GIT~1/locales/en/{file}' })
    expect(template.status).toBe('error')
    expect(template.core.failed[0]).toMatch(/cannot find the en source/)
    expect(template.client.auditPairs).not.toHaveBeenCalled()

    const before = readdirSync(join(dir, '.git')).sort()
    for (const reportPath of ['GIT~1/fas.json', 'GIT~1/sub/fas.json']) {
      const report = await runWith(dir, { files: 'locales/vi/ok.json', 'report-path': reportPath })
      expect(report.status, reportPath).toBe('error')
      expect(report.core.failed[0]).toMatch(/dot directory/)
    }
    expect(readdirSync(join(dir, '.git')).sort()).toEqual(before)
    for (const c of [plain, glob, template]) expect(visible(c.core)).not.toContain(SECRET)
  })

  it('refuses node_modules written in another case on a case-insensitive file system', async (ctx) => {
    const dir = workspace({
      'locales/en/ok.json': EN,
      'locales/vi/ok.json': VI,
      'node_modules/pkg/locales/en/x.json': EN,
      'node_modules/pkg/locales/vi/x.json': SECRET_JSON,
    })
    if (!existsSync(join(dir, 'NODE_MODULES'))) {
      ctx.skip() // case-sensitive file system: NODE_MODULES is simply another directory
      return
    }
    const plain = await runWith(dir, { files: 'NODE_MODULES/pkg/locales/vi/x.json' })
    expect(plain.status).toBe('error')
    expect(plain.client.auditPairs).not.toHaveBeenCalled()

    const report = await runWith(dir, { files: 'locales/vi/ok.json', 'report-path': 'Node_Modules/pkg/fas.json' })
    expect(report.status).toBe('error')
    expect(existsSync(join(dir, 'node_modules', 'pkg', 'fas.json'))).toBe(false)
  })
})

describe('V-3: the source file of a monolingual target reached through a link that leaves the checkout', () => {
  it('never reads an outside file as the source, guessed from the path or from a template', async () => {
    const outside = workspace({ 'locales/en/common.json': SECRET_JSON, 'common.json': SECRET_JSON })
    const dir = workspace({ 'locales/vi/common.json': VI })
    linkDir(join(outside, 'locales', 'en'), join(dir, 'locales', 'en'))
    linkDir(outside, join(dir, 'shared'))

    const guessed = await runWith(dir, { files: 'locales/vi/common.json' })
    expect(guessed.status).toBe('error')
    expect(guessed.core.failed[0]).toMatch(/cannot find the en source/)

    const template = await runWith(dir, { files: 'locales/vi/common.json', source: 'shared/{file}' })
    expect(template.status).toBe('error')
    expect(template.core.failed[0]).toMatch(/cannot find the en source/)

    for (const r of [guessed, template]) {
      expect(r.client.auditPairs).not.toHaveBeenCalled()
      expect(visible(r.core)).not.toContain(SECRET)
    }
  })
})

describe('V-4: a hostile API answer (real client, fake fetch) that echoes the key and sends odd shapes', () => {
  // A realistic-looking key, built at run time (Crockford base32 without I, L, O, U).
  const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  const body = Array.from({ length: 32 }, (_, i) => ALPHABET[(i * 7 + 3) % 32]).join('')
  const key = `vl_live_${body}`

  /** The answer of a hostile API: the key in every text field (prefixed forms only) and odd issue shapes. */
  const answerFor = (ids: string[]) => ({
    rulesetVersion: `${key} ::error::x`,
    segments: ids.map((id) => ({
      segmentId: id,
      issues: [
        {
          id: 'i1',
          ruleId: `R-${key}`,
          layer: 'L1',
          severity: 'error',
          segmentId: id,
          message: `Bearer ${key} %0A::error::injected ##[add-mask]x`,
          found: key,
          expected: `vl%5Flive%5F${body}`,
          suggestion: `key=${key.toLowerCase()}`,
        },
        { id: 'i2', ruleId: 'R2', severity: 'critical', segmentId: '__proto__', message: ['not', 'a', 'string'] },
        { id: 'i3', ruleId: { nested: true }, severity: 'error', segmentId: 'constructor', message: 'odd shapes' },
      ],
    })),
    batch: [{ id: 'b1', ruleId: 'B1', severity: 'warning', message: `batch ${key}` }],
  })

  it('never puts the prefixed key in an annotation, output, summary, log or the report file, and survives odd shapes', async () => {
    expect(isValidApiKey(key)).toBe(true)
    const dir = workspace({ 'locales/en/a.json': EN, 'locales/vi/a.json': VI })
    const fetch = vi.fn(async (_url: unknown, init: { body: string }) => {
      const req = JSON.parse(init.body) as { segments: { id: string }[] }
      return new Response(JSON.stringify(answerFor(req.segments.map((s) => s.id))), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-request-id': key },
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
    expect(status).toBe('failed') // two error findings, fail-on error: a normal verdict, not a crash
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // setSecret is the only call allowed to carry the key.
    const shown = JSON.stringify(core.calls.filter((c) => c.fn !== 'setSecret'))
    const report = readFileSync(join(dir, 'fas-report.json'), 'utf8')
    for (const [where, text] of [['core calls', shown], ['report file', report]] as const) {
      expect(text.toUpperCase(), where).not.toContain(body)
    }
    expect(core.outputs['request-id']).toBe('')
    const annotations = core.calls.filter((x) => x.fn === 'error' || x.fn === 'warning' || x.fn === 'notice')
    expect(annotations).toHaveLength(4)
    for (const c of annotations) expect(String(c.args[0])).not.toMatch(/::|##\[/)
    expect(JSON.parse(report).rulesetVersion).not.toMatch(/::/)
  })
})

describe('V-5: XML entities and prototype keys in the Vietnamese files', () => {
  it('never expands an external entity: the outside file is not read or sent', async () => {
    const outside = workspace({ 'secret.txt': SECRET })
    const secretUrl = `file:///${join(outside, 'secret.txt').replace(/\\/g, '/').replace(/^\//, '')}`
    const xliff = (doctype: string, target: string): string =>
      `<?xml version="1.0" encoding="UTF-8"?>\n${doctype}<xliff version="1.2" xmlns="urn:oasis:names:tc:xliff:document:1.2">\n` +
      `<file source-language="en" target-language="vi" datatype="plaintext" original="app">\n<body>\n` +
      `<trans-unit id="hello"><source>Hello</source><target>${target}</target></trans-unit>\n</body>\n</file>\n</xliff>\n`
    const laughs = `<!DOCTYPE xliff [<!ENTITY a "${'x'.repeat(50)}">${Array.from({ length: 9 }, (_, i) => `<!ENTITY ${String.fromCharCode(98 + i)} "${`&${String.fromCharCode(97 + i)};`.repeat(10)}">`).join('')}]>\n`
    const dir = workspace({
      'locales/vi/xxe.xlf': xliff(`<!DOCTYPE xliff [<!ENTITY xxe SYSTEM "${secretUrl}">]>\n`, '&xxe;'),
      'locales/vi/laughs.xlf': xliff(laughs, '&j;'),
      'locales/vi/undeclared.xlf': xliff('', '&xxe;'),
      'locales/vi/ok.xlf': xliff('', 'Xin chào'),
    })
    for (const file of ['xxe.xlf', 'laughs.xlf', 'undeclared.xlf']) {
      const started = Date.now()
      const r = await runWith(dir, { files: `locales/vi/${file}\nlocales/vi/ok.xlf` })
      expect(r.status, file).toBe('error')
      expect(r.core.failed[0], file).toMatch(/cannot read/)
      expect(r.client.auditPairs, file).not.toHaveBeenCalled()
      expect(visible(r.core), file).not.toContain(SECRET)
      expect(Date.now() - started, file).toBeLessThan(5_000)
    }
    const ok = await runWith(dir, { files: 'locales/vi/ok.xlf' })
    expect(ok.status).toBe('passed')
  })

  it('treats __proto__, constructor and prototype keys as plain strings and pollutes nothing', async () => {
    const en = JSON.stringify({ __proto__x: 'a', greeting: 'Hello', nested: { constructor: 'Build', prototype: 'Model' } }, null, 2)
    const enRaw = en.replace('"__proto__x"', '"__proto__"')
    const vi = '{\n  "__proto__": { "polluted": "yes", "toString": "x" },\n  "greeting": "Xin chào",\n  "nested": { "constructor": "Xây dựng", "prototype": "Mẫu" },\n  "hasOwnProperty": "x"\n}\n'
    const dir = workspace({ 'locales/en/a.json': enRaw, 'locales/vi/a.json': vi })
    mkdirSync(join(dir, 'out'))
    const r = await runWith(dir, { files: 'locales/vi/a.json', 'report-path': 'out/r.json' })
    expect(['passed', 'error']).toContain(r.status)
    if (r.status === 'error') expect(r.core.failed[0]).toMatch(/cannot read|locales\/vi\/a\.json/)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false)
    expect(typeof ({} as { toString: unknown }).toString).toBe('function')
    if (r.status === 'passed') {
      const report = JSON.parse(readFileSync(join(dir, 'out', 'r.json'), 'utf8')) as { files: { segments: number }[] }
      expect(report.files[0]!.segments).toBeGreaterThan(0)
    }
    writeFileSync(join(dir, 'out', 'done'), '') // the workspace is still writable: nothing threw half-way
  })
})
