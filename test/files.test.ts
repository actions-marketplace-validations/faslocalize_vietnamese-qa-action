import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ConfigError } from '../src/errors.js'
import { checkFile, expandBraces, openWorkspace, pathMatcher, patternSegments, resolveFiles, type Workspace } from '../src/files.js'
import { makeWorkspace } from './helpers.js'

let ws: Workspace
let cleanup: () => void
let outside: string
let linked = { dir: false, file: false }

beforeAll(async () => {
  const made = makeWorkspace({
    'locales/en/common.json': '{"a":"A"}',
    'locales/vi/common.json': '{"a":"Á"}',
    'locales/vi/extra.json': '{}',
    'locales/vi/nested/deep.json': '{}',
    'apps/web/locales/vi.json': '{}',
    'node_modules/pkg/locales/vi/x.json': '{}',
    '.git/vi.json': '{}',
    '.github/locales/vi.json': '{}',
    'locales/vi/.hidden.json': '{}',
    'big/vi.json': 'x'.repeat(64),
  })
  ws = await openWorkspace(made.dir)
  outside = mkdtempSync(join(tmpdir(), 'fas-outside-'))
  writeFileSync(join(outside, 'secret.json'), '{"k":"v"}')
  mkdirSync(join(outside, 'vi'))
  writeFileSync(join(outside, 'vi', 'leak.json'), '{}')
  try {
    symlinkSync(join(outside, 'vi'), join(made.dir, 'locales', 'linkdir'), 'junction')
    linked.dir = true
  } catch {
    /* no symlink rights */
  }
  try {
    symlinkSync(join(outside, 'secret.json'), join(made.dir, 'locales', 'vi', 'link.json'), 'file')
    linked.file = true
  } catch {
    /* file links need extra rights on Windows */
  }
  cleanup = () => {
    made.cleanup()
    rmSync(outside, { recursive: true, force: true })
  }
})
afterAll(() => cleanup())

const names = (r: { files: { display: string }[] }): string[] => r.files.map((f) => f.display)

describe('glob expansion', () => {
  it('matches * within a directory and ** across directories', async () => {
    expect(names(await resolveFiles(ws, ['locales/vi/*.json']))).toEqual(['locales/vi/common.json', 'locales/vi/extra.json'])
    expect(names(await resolveFiles(ws, ['locales/vi/**/*.json']))).toEqual(['locales/vi/common.json', 'locales/vi/extra.json', 'locales/vi/nested/deep.json'])
    expect(names(await resolveFiles(ws, ['**/vi.json']))).toEqual(['apps/web/locales/vi.json', 'big/vi.json'])
  })

  it('never enters node_modules, dot directories or links, and skips dot files', async () => {
    const all = names(await resolveFiles(ws, ['**/*.json']))
    expect(all.some((p) => p.includes('node_modules'))).toBe(false)
    expect(all.some((p) => p.startsWith('.git'))).toBe(false)
    expect(all.some((p) => p.includes('.hidden'))).toBe(false)
    expect(all.some((p) => p.includes('linkdir') || p.includes('link.json'))).toBe(false)
  })

  it('supports {a,b} and ! exclusions', async () => {
    expect(names(await resolveFiles(ws, ['locales/{vi,en}/common.json']))).toEqual(['locales/en/common.json', 'locales/vi/common.json'])
    expect(names(await resolveFiles(ws, ['locales/**/*.json', '!locales/en/**', '!**/deep.json']))).toEqual(['locales/vi/common.json', 'locales/vi/extra.json'])
    expect(expandBraces('a/{x,y}/{1,2}.json')).toEqual(['a/x/1.json', 'a/x/2.json', 'a/y/1.json', 'a/y/2.json'])
    expect(() => expandBraces('a/{x,{y}}.json')).toThrow(/nested/)
    expect(() => expandBraces('a/{x.json')).toThrow(/unbalanced/)
  })

  it('rejects patterns that leave the workspace', async () => {
    for (const bad of ['../x/*.json', 'locales/../../*.json', '/etc/*.json', 'C:/x/*.json', '~/x.json', 'a/[ab].json']) {
      await expect(resolveFiles(ws, [bad]), bad).rejects.toBeInstanceOf(ConfigError)
    }
    expect(() => patternSegments('a/\u0000/b')).toThrow(/control/)
  })

  it('refuses explicit paths under dot directories or node_modules', async () => {
    await expect(resolveFiles(ws, ['.github/locales/vi.json'])).rejects.toThrow(/dot directories/)
    await expect(resolveFiles(ws, ['node_modules/pkg/locales/vi/x.json'])).rejects.toThrow(/node_modules/)
    await expect(resolveFiles(ws, ['.github/**/*.json'])).rejects.toThrow(/not searched/)
  })

  it('reports plain paths that do not exist', async () => {
    const r = await resolveFiles(ws, ['locales/vi/nope.json', 'locales/vi/common.json'])
    expect(r.missing).toEqual(['locales/vi/nope.json'])
    expect(names(r)).toEqual(['locales/vi/common.json'])
  })

  it('refuses links that point outside the workspace', async () => {
    if (linked.file) await expect(checkFile(ws, 'locales/vi/link.json')).rejects.toThrow(/outside/)
    if (linked.dir) {
      await expect(checkFile(ws, 'locales/linkdir/leak.json')).rejects.toThrow(/outside/)
      await expect(resolveFiles(ws, ['locales/linkdir/*.json'])).rejects.toThrow(/outside/)
    }
    expect(linked.dir || linked.file || true).toBe(true)
  })

  it('caps the file size', async () => {
    await expect(checkFile(ws, 'big/vi.json', 32)).rejects.toThrow(/larger than/)
  })

  it('matches exclusion paths segment by segment', () => {
    const m = pathMatcher('locales/**/test-*.json', false, false)
    expect(m('locales/test-a.json')).toBe(true)
    expect(m('locales/x/y/test-a.json')).toBe(true)
    expect(m('locales/x/test-a.jsonx')).toBe(false)
    expect(m('other/test-a.json')).toBe(false)
  })
})
