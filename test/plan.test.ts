import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError } from '../src/errors.js'
import { openWorkspace, resolveFiles } from '../src/files.js'
import { planFiles, renderTemplate } from '../src/plan.js'
import { makeWorkspace } from './helpers.js'

let cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups) c()
  cleanups = []
})

async function setup(files: Record<string, string>, patterns: string[]) {
  const made = makeWorkspace(files)
  cleanups.push(made.cleanup)
  const ws = await openWorkspace(made.dir)
  const { files: targets } = await resolveFiles(ws, patterns)
  return { ws, targets }
}

describe('pairing', () => {
  it('pairs a monolingual file with its source found from the path', async () => {
    const { ws, targets } = await setup(
      {
        'locales/en/common.json': '{"a":"Hello","b":"Bye","c":"Save"}',
        'locales/vi/common.json': '{\n"a":"Xin chào",\n"c":""\n}',
      },
      ['locales/**/*.json'],
    )
    const plan = await planFiles(ws, targets, { mode: 'auto' }, 'en')
    expect(plan.skipped).toEqual([{ display: 'locales/en/common.json', reason: 'not a Vietnamese file (en)' }])
    expect(plan.files).toHaveLength(1)
    const f = plan.files[0]!
    expect(f.target.display).toBe('locales/vi/common.json')
    expect(f.source?.display).toBe('locales/en/common.json')
    expect(f.result.segments.map((s) => [s.source, s.target])).toEqual([['Hello', 'Xin chào']])
    expect(f.result.locations[0]?.line).toBe(2)
    expect(f.result.missingInTarget.map((m) => m.key)).toEqual(['b'])
    expect(f.result.untranslated.map((u) => u.key)).toEqual(['c'])
    expect(plan.characters).toBe('Hello'.length + 'Xin chào'.length)
  })

  it('pairs bilingual files without a source file', async () => {
    const { ws, targets } = await setup(
      { 'po/vi.po': 'msgid ""\nmsgstr ""\n"Language: vi\\n"\n\nmsgid "Settings"\nmsgstr "Cài đặt"\n' },
      ['po/*.po'],
    )
    const plan = await planFiles(ws, targets, { mode: 'auto' }, 'en')
    expect(plan.files[0]?.source).toBeUndefined()
    expect(plan.files[0]?.result.segments).toHaveLength(1)
  })

  it('uses a source path template', async () => {
    expect(renderTemplate('i18n/{source-locale}/{name}{ext}', 'app/vi/strings.json', 'en')).toBe('i18n/en/strings.json')
    expect(renderTemplate('{dir}/../en/{file}', 'app/vi/strings.json', 'en')).toBe('app/vi/../en/strings.json')
    const { ws, targets } = await setup(
      { 'src/vi/strings.json': '{"x":"Lưu"}', 'base/strings.json': '{"x":"Save"}' },
      ['src/vi/*.json'],
    )
    const plan = await planFiles(ws, targets, { mode: 'template', template: 'base/{file}' }, 'en')
    expect(plan.files[0]?.source?.display).toBe('base/strings.json')
  })

  it('never resolves a template outside the workspace', async () => {
    const { ws, targets } = await setup({ 'vi/strings.json': '{"x":"Lưu"}' }, ['vi/*.json'])
    await expect(planFiles(ws, targets, { mode: 'template', template: '../../{file}' }, 'en')).rejects.toThrow(/cannot find the en source file/)
  })

  it('fails before any request when a source file is missing or a file cannot be parsed', async () => {
    const a = await setup({ 'locales/vi/a.json': '{"x":"y"}' }, ['locales/vi/*.json'])
    await expect(planFiles(a.ws, a.targets, { mode: 'auto' }, 'en')).rejects.toBeInstanceOf(ConfigError)
    const b = await setup({ 'locales/en/a.json': '{"x":"y"}', 'locales/vi/a.json': '{"x": ' }, ['locales/vi/*.json'])
    await expect(planFiles(b.ws, b.targets, { mode: 'auto' }, 'en')).rejects.toThrow(/cannot read locales\/vi\/a.json/)
  })
})
