import { oneLine, md, num } from './sanitize.js'
import { VERSION } from './version.js'

export type FindingSeverity = 'error' | 'warning' | 'info'
export const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = { error: 3, warning: 2, info: 1 }

/** One problem in one file: an issue from the API, or a pairing problem found locally. */
export interface Finding {
  /** Workspace-relative path the finding points at (the source file for a missing translation). */
  file: string
  line?: number
  ruleId: string
  severity: FindingSeverity
  message: string
  key?: string
  segmentId?: string
  layer?: string
  found?: string
  expected?: string
  suggestion?: string
  /** Found by the action (pairing), not by the API. */
  local?: boolean
}

export const LOCAL_RULES: Readonly<Record<string, { title: string; severity: FindingSeverity }>> = {
  'local/missing-translation': { title: 'Missing translation', severity: 'warning' },
  'local/untranslated': { title: 'Untranslated string', severity: 'warning' },
  'local/extra-key': { title: 'Key not in the source file', severity: 'info' },
}

export interface FileReport {
  path: string
  source?: string
  format: string
  segments: number
  characters: number
  missing: number
  untranslated: number
  extra: number
  errors: number
  warnings: number
  notes: number
}

export type Verdict = 'pass' | 'warn' | 'fail' | 'skipped'

export interface Outcome {
  files: FileReport[]
  skipped: { path: string; reason: string }[]
  findings: Finding[]
  /** Local findings beyond the per-file cap: counted (they decide the verdict) but not listed. */
  omitted?: Counts
  requestIds: string[]
  rulesetVersion?: string
  characters: number
}

export interface Counts {
  error: number
  warning: number
  info: number
}

export function countFindings(findings: readonly Finding[]): Counts {
  const c: Counts = { error: 0, warning: 0, info: 0 }
  for (const f of findings) c[f.severity]++
  return c
}

/** Every finding of a run: the listed ones plus those omitted beyond the per-file cap. */
export function outcomeCounts(outcome: Pick<Outcome, 'findings' | 'omitted'>): Counts {
  const c = countFindings(outcome.findings)
  const o = outcome.omitted
  if (o) {
    c.error += o.error
    c.warning += o.warning
    c.info += o.info
  }
  return c
}

function omittedTotal(outcome: Pick<Outcome, 'omitted'>): number {
  const o = outcome.omitted
  return o ? o.error + o.warning + o.info : 0
}

export function verdictOf(counts: Counts): Verdict {
  return counts.error > 0 ? 'fail' : counts.warning > 0 ? 'warn' : 'pass'
}

/** Whether the step fails: a finding at or above fail-on. */
export function shouldFail(counts: Counts, failOn: 'error' | 'warning' | 'none'): boolean {
  if (failOn === 'none') return false
  if (failOn === 'warning') return counts.error + counts.warning > 0
  return counts.error > 0
}

/** Most severe first, then by file, line and rule: the order of annotations and of the summary table. */
export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0),
  )
}

/* ------------------------------------------------------------------ job summary */

export const SUMMARY_MAX_FINDINGS = 50
export const SUMMARY_MAX_FILES = 100
/**
 * Most local (pairing) findings listed per file. A file with 150,000 extra or missing keys would otherwise hold
 * 150,000 finding objects; the rest are counted (they still decide the verdict) but not listed.
 */
export const MAX_LOCAL_FINDINGS_PER_FILE = 1_000
const SEVERITY_LABEL: Readonly<Record<FindingSeverity, string>> = { error: 'Error', warning: 'Warning', info: 'Note' }

function plural(n: number, one: string, many: string): string {
  return `${num(n)} ${n === 1 ? one : many}`
}

/**
 * The job summary as Markdown. Every piece of text from a file or the API goes through md(), which escapes Markdown,
 * HTML and @mentions and keeps it on one line; the result is far below the 1 MiB summary limit.
 */
export function renderSummary(outcome: Outcome, opts: { failOn: string; reportPath?: string }): string {
  const counts = outcomeCounts(outcome)
  const verdict = verdictOf(counts)
  const segments = outcome.files.reduce((n, f) => n + f.segments, 0)
  const lines: string[] = []
  lines.push('## FAS Vietnamese Translation QA', '')
  lines.push(
    `**Verdict: ${verdict}** · ${plural(counts.error, 'error', 'errors')} · ${plural(counts.warning, 'warning', 'warnings')} · ` +
      `${plural(counts.info, 'note', 'notes')} · ${plural(outcome.files.length, 'file', 'files')} · ` +
      `${plural(segments, 'segment', 'segments')} · ${num(outcome.characters)} characters audited (fail-on: ${md(opts.failOn, 20)})`,
    '',
  )
  if (outcome.files.length > 0) {
    lines.push('| File | Format | Segments | Errors | Warnings | Notes | Missing | Untranslated |', '|---|---|---:|---:|---:|---:|---:|---:|')
    for (const f of outcome.files.slice(0, SUMMARY_MAX_FILES)) {
      lines.push(
        `| ${md(f.path, 200)} | ${md(f.format, 20)} | ${num(f.segments)} | ${num(f.errors)} | ${num(f.warnings)} | ${num(f.notes)} | ${num(f.missing)} | ${num(f.untranslated)} |`,
      )
    }
    if (outcome.files.length > SUMMARY_MAX_FILES) lines.push('', `…and ${num(outcome.files.length - SUMMARY_MAX_FILES)} more files.`)
    lines.push('')
  }
  const sorted = sortFindings(outcome.findings)
  if (sorted.length > 0) {
    const shown = sorted.slice(0, SUMMARY_MAX_FINDINGS)
    const total = sorted.length + omittedTotal(outcome)
    lines.push(total > shown.length ? `### Findings (first ${num(shown.length)} of ${num(total)})` : '### Findings', '')
    lines.push('| Severity | File | Line | Rule | Key | Message |', '|---|---|---:|---|---|---|')
    for (const f of shown) {
      lines.push(
        `| ${SEVERITY_LABEL[f.severity]} | ${md(f.file, 160)} | ${f.line ?? ''} | ${md(f.ruleId, 80)} | ${md(f.key ?? '', 80)} | ${md(findingText(f), 300)} |`,
      )
    }
    if (sorted.length > shown.length) {
      lines.push('', opts.reportPath ? `The full list is in the JSON report: ${md(opts.reportPath, 200)}.` : 'Set the report-path input to get the full list as JSON.')
    }
    if (omittedTotal(outcome) > 0) {
      lines.push(
        '',
        `${num(omittedTotal(outcome))} more missing, untranslated or extra keys are counted but not listed (at most ${num(MAX_LOCAL_FINDINGS_PER_FILE)} per file).`,
      )
    }
    lines.push('')
  }
  if (outcome.skipped.length > 0) {
    lines.push(`Skipped ${plural(outcome.skipped.length, 'file', 'files')}: ${outcome.skipped.slice(0, 20).map((s) => `${md(s.path, 120)} (${md(s.reason, 60)})`).join(', ')}`, '')
  }
  const meta: string[] = []
  if (outcome.rulesetVersion) meta.push(`Ruleset ${md(outcome.rulesetVersion, 40)}`)
  if (outcome.requestIds.length > 0) meta.push(`Request ids: ${outcome.requestIds.slice(0, 10).map((id) => md(id, 80)).join(', ')}`)
  meta.push(`Action ${VERSION}`)
  lines.push(
    `<sub>${meta.join(' · ')} · Rules-based audit: no translation is made. ` +
      `[Data and privacy](https://faslocalize.com/privacy#api) · [Plans](https://faslocalize.com/developers) · Support: business&#64;faslocalize.com</sub>`,
    '',
  )
  return lines.join('\n')
}

/** The message of a finding with its found / expected / suggestion, on one line. Untrusted; escape where shown. */
export function findingText(f: Finding): string {
  const parts = [oneLine(f.message, 400)]
  if (f.found) parts.push(`found: "${oneLine(f.found, 80)}"`)
  if (f.expected) parts.push(`expected: "${oneLine(f.expected, 80)}"`)
  if (f.suggestion) parts.push(`suggestion: "${oneLine(f.suggestion, 120)}"`)
  return parts.filter((p) => p !== '').join(' · ')
}

/* ------------------------------------------------------------------ JSON report */

export function buildReport(outcome: Outcome, opts: { failOn: string }): Record<string, unknown> {
  const counts = outcomeCounts(outcome)
  const omitted = outcome.omitted
  const clean = (v: string | undefined, max = 1000): string | undefined => (v === undefined ? undefined : oneLine(v, max))
  return {
    tool: 'faslocalize/vietnamese-qa-action',
    version: VERSION,
    verdict: verdictOf(counts),
    failOn: opts.failOn,
    counts: { errors: counts.error, warnings: counts.warning, notes: counts.info },
    ...(omitted && omittedTotal(outcome) > 0 ? { omitted: { errors: omitted.error, warnings: omitted.warning, notes: omitted.info } } : {}),
    characters: outcome.characters,
    ...(outcome.rulesetVersion ? { rulesetVersion: clean(outcome.rulesetVersion, 80) } : {}),
    requestIds: outcome.requestIds,
    files: outcome.files,
    skipped: outcome.skipped,
    findings: sortFindings(outcome.findings).map((f) => ({
      file: f.file,
      ...(f.line !== undefined ? { line: f.line } : {}),
      ruleId: clean(f.ruleId, 120),
      severity: f.severity,
      message: clean(f.message),
      ...(f.key !== undefined ? { key: clean(f.key, 300) } : {}),
      ...(f.segmentId !== undefined ? { segmentId: clean(f.segmentId, 300) } : {}),
      ...(f.layer !== undefined ? { layer: clean(f.layer, 10) } : {}),
      ...(f.found !== undefined ? { found: clean(f.found) } : {}),
      ...(f.expected !== undefined ? { expected: clean(f.expected) } : {}),
      ...(f.suggestion !== undefined ? { suggestion: clean(f.suggestion) } : {}),
      ...(f.local ? { local: true } : {}),
    })),
  }
}
