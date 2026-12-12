import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ConfigError } from './errors.js'
import { isAbsoluteLike } from './inputs.js'
import { oneLine } from './sanitize.js'

/** Largest locale file the action reads. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024
export const MAX_FILES = 1_000
const MAX_VISITS = 100_000
const MAX_DEPTH = 32
const MAX_EXPANSIONS = 64
/** Directories never searched by a pattern (dot directories such as .git are skipped too). */
export const SKIPPED_DIRS: ReadonlySet<string> = new Set(['node_modules'])

/** The repository checkout: GITHUB_WORKSPACE as written and after links are resolved. */
export interface Workspace {
  path: string
  real: string
  /** Case-insensitive file names (Windows and macOS runners). */
  caseInsensitive: boolean
}

export async function openWorkspace(dir: string, platform: NodeJS.Platform = process.platform): Promise<Workspace> {
  const path = resolve(dir)
  let real: string
  try {
    real = await realpath(path)
    if (!(await stat(real)).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new ConfigError('GITHUB_WORKSPACE is not a readable directory; run actions/checkout before this step')
  }
  return { path, real, caseInsensitive: platform === 'win32' || platform === 'darwin' }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

function blockedSegment(child: string, parent: string): string | undefined {
  const rel = relative(parent, child)
  if (rel === '') return undefined
  return rel.split(sep).find((part) => part.startsWith('.') || SKIPPED_DIRS.has(part))
}

/** A workspace-relative path with `/` separators, for annotations, the summary and the report. */
export function displayPath(ws: Workspace, abs: string): string {
  return relative(ws.path, abs).split(sep).join('/')
}

/** A path made safe for messages. */
export function printable(path: string): string {
  return oneLine(path, 200)
}

export interface SafeFile {
  /** Absolute path as written (links not resolved). */
  abs: string
  /** The checked target after links: what is read. */
  real: string
  /** Workspace-relative, `/` separators. */
  display: string
  size: number
}

/**
 * Checks that a workspace-relative path may be read: inside the workspace as written and after links, no dot or
 * node_modules segment, a regular file, within the size cap.
 */
export async function checkFile(ws: Workspace, path: string, maxBytes = MAX_FILE_BYTES): Promise<SafeFile> {
  const shown = printable(path)
  if (isAbsoluteLike(path)) throw new ConfigError(`${shown}: paths must be relative to the repository root`)
  const abs = resolve(ws.path, path)
  if (!isInside(abs, ws.path)) throw new ConfigError(`${shown} is outside the repository checkout`)
  const blocked = blockedSegment(abs, ws.path)
  if (blocked !== undefined) throw new ConfigError(`${shown}: files under dot directories or node_modules are not read`)
  let real: string
  try {
    real = await realpath(abs)
  } catch {
    throw new ConfigError(`${shown}: no such file`)
  }
  if (!isInside(real, ws.real)) throw new ConfigError(`${shown} is a link that points outside the repository checkout`)
  if (blockedSegment(real, ws.real) !== undefined) throw new ConfigError(`${shown} is a link into a dot directory or node_modules`)
  const info = await stat(real)
  if (info.isDirectory()) throw new ConfigError(`${shown} is a directory; use a pattern such as ${shown}/*.json`)
  if (!info.isFile()) throw new ConfigError(`${shown} is not a regular file`)
  if (info.size > maxBytes) throw new ConfigError(`${shown} is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB`)
  return { abs, real, display: displayPath(ws, abs), size: info.size }
}

/** checkFile() that returns null instead of throwing (used to look for a source file). */
export async function findFile(ws: Workspace, path: string): Promise<SafeFile | null> {
  try {
    return await checkFile(ws, path)
  } catch {
    return null
  }
}

/**
 * Reads a checked file through one handle: the resolved path (so a link swapped in afterwards cannot redirect the
 * read), its type and size checked again, at most maxBytes + 1 bytes read.
 */
export async function readChecked(file: SafeFile, maxBytes = MAX_FILE_BYTES): Promise<Uint8Array> {
  const tooLarge = (): ConfigError => new ConfigError(`${printable(file.display)} is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB`)
  const handle = await open(file.real, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new ConfigError(`${printable(file.display)} is not a regular file`)
    if (info.size > maxBytes) throw tooLarge()
    const buffer = new Uint8Array(Math.min(info.size, maxBytes) + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length > maxBytes) throw tooLarge()
    return buffer.subarray(0, length)
  } finally {
    await handle.close()
  }
}

/* ------------------------------------------------------------------ patterns */

const GLOB_CHARS = /[*?{}]/

export function isGlob(pattern: string): boolean {
  return GLOB_CHARS.test(pattern)
}

/** Expands {a,b} alternatives (not nested), at most MAX_EXPANSIONS patterns. */
export function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{')
  if (open === -1) {
    if (pattern.includes('}')) throw new ConfigError(`${printable(pattern)}: unbalanced }`)
    return [pattern]
  }
  const close = pattern.indexOf('}', open)
  if (close === -1) throw new ConfigError(`${printable(pattern)}: unbalanced {`)
  const inner = pattern.slice(open + 1, close)
  if (inner.includes('{')) throw new ConfigError(`${printable(pattern)}: nested {…} is not supported`)
  const head = pattern.slice(0, open)
  const tail = pattern.slice(close + 1)
  const out: string[] = []
  for (const alt of inner.split(',')) {
    for (const rest of expandBraces(tail)) {
      out.push(`${head}${alt}${rest}`)
      if (out.length > MAX_EXPANSIONS) throw new ConfigError(`${printable(pattern)} expands to more than ${MAX_EXPANSIONS} patterns`)
    }
  }
  return out
}

/** Splits a pattern into segments; rejects absolute patterns, `..`, `[...]` and empty results. */
export function patternSegments(pattern: string, windows = process.platform === 'win32'): string[] {
  const shown = printable(pattern)
  if (isAbsoluteLike(pattern)) throw new ConfigError(`${shown}: patterns must be relative to the repository root`)
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(pattern)) throw new ConfigError(`${shown}: control characters are not allowed in patterns`)
  if (/[[\]]/.test(pattern)) throw new ConfigError(`${shown}: patterns support *, ?, ** and {a,b} (no [...])`)
  const parts = pattern.split(windows ? /[\\/]+/ : /\/+/).filter((p) => p !== '' && p !== '.')
  if (parts.length === 0) throw new ConfigError(`${shown} is not a file pattern`)
  if (parts.some((p) => p === '..')) throw new ConfigError(`${shown}: .. is not allowed; patterns stay inside the repository`)
  return parts
}

function segmentMatcher(segment: string, caseInsensitive: boolean): RegExp {
  let re = ''
  for (const ch of segment) {
    if (ch === '*') re += '[^/\\\\]*'
    else if (ch === '?') re += '[^/\\\\]'
    else re += ch.replace(/[.+^$()|\\{}]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, caseInsensitive ? 'i' : '')
}

/** Workspace-relative path tester for exclusion patterns (`!pattern`). */
export function pathMatcher(pattern: string, caseInsensitive: boolean, windows = process.platform === 'win32'): (display: string) => boolean {
  const alternatives = expandBraces(pattern).map((p) => {
    const parts = patternSegments(p, windows)
    let re = ''
    parts.forEach((part, i) => {
      if (part === '**') re += i === parts.length - 1 ? '.*' : '(?:[^/]+/)*'
      else re += segmentMatcher(part, caseInsensitive).source.slice(1, -1) + (i === parts.length - 1 ? '' : '/')
    })
    return new RegExp(`^${re}$`, caseInsensitive ? 'i' : '')
  })
  return (display) => alternatives.some((re) => re.test(display))
}

/**
 * Expands one pattern (no braces) under the workspace. `*` and `?` stay within a name, `**` spans directories.
 * Dot entries, node_modules and symbolic links are never entered or matched; the walk is capped.
 */
async function expandOne(ws: Workspace, pattern: string, windows: boolean, budget: { visits: number }): Promise<string[]> {
  const parts = patternSegments(pattern, windows)
  const firstGlob = parts.findIndex((p) => isGlob(p))
  if (firstGlob === -1) {
    const file = await findFile(ws, parts.join('/'))
    return file ? [file.abs] : []
  }
  const baseParts = parts.slice(0, firstGlob)
  if (baseParts.some((p) => p.startsWith('.') || SKIPPED_DIRS.has(p))) {
    throw new ConfigError(`${printable(pattern)}: dot directories and node_modules are not searched`)
  }
  const base = resolve(ws.path, ...baseParts)
  // The base directory as written must resolve inside the workspace too (a linked directory is not followed).
  try {
    const realBase = await realpath(base)
    if (!isInside(realBase, ws.real)) throw new ConfigError(`${printable(pattern)} points outside the repository checkout`)
    if ((await lstat(base)).isSymbolicLink()) return []
  } catch (err) {
    if (err instanceof ConfigError) throw err
    return []
  }
  const rest = parts.slice(firstGlob)
  const matchers = rest.map((p) => (p === '**' ? null : segmentMatcher(p, ws.caseInsensitive)))
  if (matchers[matchers.length - 1] === null) matchers.push(segmentMatcher('*', ws.caseInsensitive))
  const out = new Set<string>()

  const walk = async (dir: string, index: number, depth: number): Promise<void> => {
    if (index >= matchers.length || depth > MAX_DEPTH) return
    const matcher = matchers[index]
    if (matcher === undefined) return
    if (matcher === null) await walk(dir, index + 1, depth) // ** matching no directory
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (++budget.visits > MAX_VISITS) throw new ConfigError(`${printable(pattern)} visits more than ${MAX_VISITS} entries; narrow the pattern`)
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const path = join(dir, entry.name)
      if (matcher === null) {
        if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) await walk(path, index, depth + 1) // ** one level deeper
        continue
      }
      if (!matcher.test(entry.name)) continue
      const last = index === matchers.length - 1
      if (last && entry.isFile()) {
        out.add(path)
        if (out.size > MAX_FILES) throw new ConfigError(`${printable(pattern)} matches more than ${MAX_FILES} files`)
      } else if (!last && entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) {
        await walk(path, index + 1, depth + 1)
      }
    }
  }
  await walk(base, 0, 0)
  return [...out]
}

export interface Resolved {
  files: SafeFile[]
  /** Plain paths (no wildcard) that do not exist. */
  missing: string[]
}

/**
 * Resolves the files input: patterns and plain paths, `!pattern` to exclude. Every result is checked with
 * checkFile(), sorted and unique. Plain paths that are not files are reported in `missing`; any other unsafe path
 * fails.
 */
export async function resolveFiles(ws: Workspace, patterns: readonly string[], windows = process.platform === 'win32'): Promise<Resolved> {
  const include = patterns.filter((p) => !p.startsWith('!'))
  const exclude = patterns.filter((p) => p.startsWith('!')).map((p) => pathMatcher(p.slice(1), ws.caseInsensitive, windows))
  const budget = { visits: 0 }
  const found = new Map<string, SafeFile>()
  const missing: string[] = []
  for (const pattern of include) {
    for (const expanded of expandBraces(pattern)) {
      if (!isGlob(expanded)) {
        // A plain path: unsafe paths fail loudly, absent files are reported.
        const parts = patternSegments(expanded, windows)
        const rel = parts.join('/')
        const abs = resolve(ws.path, rel)
        let exists = true
        try {
          await lstat(abs)
        } catch {
          exists = false
        }
        if (!exists) {
          if (!missing.includes(rel)) missing.push(rel)
          continue
        }
        const file = await checkFile(ws, rel)
        found.set(file.abs, file)
        continue
      }
      for (const abs of await expandOne(ws, expanded, windows, budget)) {
        if (found.has(abs)) continue
        const file = await findFile(ws, relative(ws.path, abs))
        if (file) found.set(file.abs, file)
        if (found.size > MAX_FILES) throw new ConfigError(`the files input matches more than ${MAX_FILES} files`)
      }
    }
  }
  const files = [...found.values()].filter((f) => !exclude.some((m) => m(f.display)))
  files.sort((a, b) => (a.display < b.display ? -1 : a.display > b.display ? 1 : 0))
  return { files, missing }
}
