import { posix } from 'node:path'
import {
  detectFormat,
  isBilingual,
  isParseError,
  localeFromPath,
  pairFiles,
  sourcePathCandidates,
  type PairResult,
} from '@faslocalize/locale-files'
import { ConfigError } from './errors.js'
import { findFile, printable, readChecked, type SafeFile, type Workspace } from './files.js'
import type { SourceMode } from './inputs.js'
import { num, oneLine } from './sanitize.js'

/** Most bytes read across all files of one run (targets and sources), whatever max-chars says. */
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024

export interface PlanLimits {
  /** The max-chars quota guard: planning stops as soon as the files read so far hold more. */
  maxChars?: number
  /** Total bytes read across files; defaults to the larger of MAX_TOTAL_BYTES and 4 bytes per max-chars character. */
  maxTotalBytes?: number
}

/** The refusal when the audit would send more than max-chars. Nothing has been sent when it is thrown. */
export function maxCharsError(characters: number, maxChars: number, partial = false): ConfigError {
  return new ConfigError(
    `the audit would send ${partial ? 'at least ' : ''}${num(characters)} characters, more than max-chars (${num(maxChars)}). Raise max-chars or narrow the files input; nothing was sent.`,
  )
}

export interface PairedFile {
  target: SafeFile
  source?: SafeFile
  result: PairResult
  /** Source + target characters of the segments that will be audited. */
  characters: number
}

export interface Skipped {
  display: string
  reason: string
}

export interface Plan {
  files: PairedFile[]
  skipped: Skipped[]
  characters: number
}

const isVietnamese = (locale: string | null | undefined): boolean => typeof locale === 'string' && /^vi(?:[-_]|$)/i.test(locale)

/** Fills a source path template: {dir}, {file}, {name}, {ext}, {source-locale}. */
export function renderTemplate(template: string, targetDisplay: string, sourceLocale: string): string {
  const dir = posix.dirname(targetDisplay)
  const file = posix.basename(targetDisplay)
  const ext = posix.extname(file)
  const name = ext === '' ? file : file.slice(0, -ext.length)
  return template
    .replace(/\{dir\}/g, dir === '' ? '.' : dir)
    .replace(/\{file\}/g, file)
    .replace(/\{name\}/g, name)
    .replace(/\{ext\}/g, ext)
    .replace(/\{source-locale\}/g, sourceLocale)
}

async function findSource(ws: Workspace, target: SafeFile, source: SourceMode, sourceLocale: string): Promise<{ file: SafeFile | null; tried: string[] }> {
  const candidates = source.mode === 'template' ? [renderTemplate(source.template, target.display, sourceLocale)] : sourcePathCandidates(target.display, sourceLocale)
  for (const candidate of candidates) {
    const file = await findFile(ws, candidate)
    if (file && file.real !== target.real) return { file, tried: candidates }
  }
  return { file: null, tried: candidates }
}

/**
 * Reads and pairs every target file before the first request, so bad input never costs anything. Files whose path
 * or content names a language other than Vietnamese are skipped (a pattern such as locales/** matches the English
 * files too). Reading stops as soon as the files read so far exceed max-chars or the total-bytes cap, so a pull
 * request with many large files cannot exhaust the runner's memory before the quota guard applies.
 */
export async function planFiles(
  ws: Workspace,
  targets: readonly SafeFile[],
  source: SourceMode,
  sourceLocale: string,
  limits: PlanLimits = {},
): Promise<Plan> {
  const plan: Plan = { files: [], skipped: [], characters: 0 }
  const maxChars = limits.maxChars ?? Number.POSITIVE_INFINITY
  const maxBytes = limits.maxTotalBytes ?? Math.max(MAX_TOTAL_BYTES, Number.isFinite(maxChars) ? maxChars * 4 : 0)
  let bytesRead = 0
  const read = async (file: SafeFile): Promise<Uint8Array> => {
    const bytes = await readChecked(file)
    bytesRead += bytes.length
    if (bytesRead > maxBytes) {
      throw new ConfigError(`the files to audit hold more than ${num(Math.floor(maxBytes / 1024 / 1024))} MB in total; narrow the files input. Nothing was sent.`)
    }
    return bytes
  }
  for (const [index, target] of targets.entries()) {
    const pathLocale = localeFromPath(target.display)
    if (pathLocale !== null && !isVietnamese(pathLocale)) {
      plan.skipped.push({ display: target.display, reason: `not a Vietnamese file (${oneLine(pathLocale, 40)})` })
      continue
    }
    const bytes = await read(target)
    const format = detectFormat(target.display, bytes)
    if (format === null) throw new ConfigError(`${printable(target.display)}: unknown locale file format`)
    const bilingual = isBilingual(format)
    let sourceFile: SafeFile | null = null
    if (!bilingual || source.mode === 'template') {
      const found = await findSource(ws, target, source, sourceLocale)
      sourceFile = found.file
      if (!sourceFile && !bilingual) {
        const tried = found.tried.length > 0 ? ` (looked for ${found.tried.slice(0, 3).map((c) => printable(c)).join(', ')})` : ''
        throw new ConfigError(`cannot find the ${sourceLocale} source file for ${printable(target.display)}${tried}; set the source input to a path template such as locales/{source-locale}/{file}`)
      }
    }
    let result: PairResult
    try {
      result = pairFiles({
        target: { path: target.display, content: bytes },
        ...(sourceFile ? { source: { path: sourceFile.display, content: await read(sourceFile) } } : {}),
        sourceLocale,
      })
    } catch (err) {
      if (isParseError(err)) throw new ConfigError(`cannot read ${printable(target.display)}: ${oneLine(err.message, 300)}`)
      throw err
    }
    if (!isVietnamese(result.targetLocale)) {
      plan.skipped.push({ display: target.display, reason: `not a Vietnamese file (${oneLine(result.targetLocale, 40)})` })
      continue
    }
    let characters = 0
    for (const s of result.segments) characters += s.source.length + s.target.length
    plan.characters += characters
    if (plan.characters > maxChars) throw maxCharsError(plan.characters, maxChars, index < targets.length - 1)
    plan.files.push({ target, ...(sourceFile ? { source: sourceFile } : {}), result, characters })
  }
  return plan
}
