import type { FasClient, Issue } from '@faslocalize/client'
import type { PairResult } from '@faslocalize/locale-files'
import type { PairedFile, Plan } from './plan.js'
import {
  LOCAL_RULES,
  MAX_LOCAL_FINDINGS_PER_FILE,
  countFindings,
  type Counts,
  type FileReport,
  type Finding,
  type FindingSeverity,
  type Outcome,
} from './report.js'
import { safeRequestId } from './sanitize.js'

function lineOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}

function severityOf(value: unknown): FindingSeverity {
  return value === 'error' || value === 'warning' ? value : 'info'
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export interface LocalFindings {
  findings: Finding[]
  /** Findings beyond `max`, counted but not listed. */
  omitted: Counts
}

/** Missing, untranslated and extra keys found while pairing: no API call needed. At most `max` are listed. */
export function localFindings(display: string, sourceDisplay: string | undefined, result: PairResult, max = MAX_LOCAL_FINDINGS_PER_FILE): LocalFindings {
  const findings: Finding[] = []
  const omitted: Counts = { error: 0, warning: 0, info: 0 }
  const out = {
    push(f: Finding): void {
      if (findings.length < max) findings.push(f)
      else omitted[f.severity]++
    },
  }
  for (const m of result.missingInTarget) {
    out.push({
      file: sourceDisplay ?? display,
      line: lineOf(m.line),
      ruleId: 'local/missing-translation',
      severity: LOCAL_RULES['local/missing-translation']!.severity,
      message: `Missing from ${display}`,
      key: m.key,
      local: true,
    })
  }
  for (const u of result.untranslated) {
    out.push({
      file: display,
      line: lineOf(u.line),
      ruleId: 'local/untranslated',
      severity: LOCAL_RULES['local/untranslated']!.severity,
      message: u.reason === 'fuzzy' ? 'Translation is marked fuzzy' : u.reason === 'missing' ? 'No translation' : 'Translation is empty',
      key: u.key,
      local: true,
    })
  }
  for (const e of result.extraInTarget) {
    out.push({
      file: display,
      line: lineOf(e.line),
      ruleId: 'local/extra-key',
      severity: LOCAL_RULES['local/extra-key']!.severity,
      message: e.source === '' ? 'The source text is empty, so this translation cannot be audited' : 'Key not found in the source file',
      key: e.key,
      local: true,
    })
  }
  return { findings, omitted }
}

/** Turns API issues into findings with the file and line of their segment. */
export function issueFindings(file: PairedFile, issues: readonly Issue[]): Finding[] {
  const where = new Map(file.result.locations.map((l) => [l.id, l]))
  const out: Finding[] = []
  for (const issue of issues) {
    if (issue === null || typeof issue !== 'object') continue
    const segmentId = typeof issue.segmentId === 'string' || typeof issue.segmentId === 'number' ? String(issue.segmentId) : undefined
    const loc = segmentId === undefined ? undefined : where.get(segmentId)
    const found = textOf(issue.found)
    const expected = textOf(issue.expected)
    const suggestion = textOf(issue.suggestion)
    const layer = textOf(issue.layer)
    out.push({
      file: file.target.display,
      line: lineOf(loc?.line),
      ruleId: textOf(issue.ruleId) ?? 'unknown',
      severity: severityOf(issue.severity),
      message: textOf(issue.message) ?? '',
      ...(segmentId !== undefined ? { segmentId } : {}),
      ...(loc ? { key: loc.key } : {}),
      ...(layer ? { layer } : {}),
      ...(found ? { found } : {}),
      ...(expected ? { expected } : {}),
      ...(suggestion ? { suggestion } : {}),
    })
  }
  return out
}

function addCounts(a: Counts, b: Counts): Counts {
  return { error: a.error + b.error, warning: a.warning + b.warning, info: a.info + b.info }
}

export interface AuditDeps {
  client: Pick<FasClient, 'auditPairs'> | null
  signal?: AbortSignal
  onFile?: (report: FileReport) => void
}

/** Audits file by file (cross-string checks stay within one file); auditPairs chunks to the API's limits. */
export async function auditPlan(plan: Plan, deps: AuditDeps): Promise<Outcome> {
  const outcome: Outcome = {
    files: [],
    skipped: plan.skipped.map((s) => ({ path: s.display, reason: s.reason })),
    findings: [],
    omitted: { error: 0, warning: 0, info: 0 },
    requestIds: [],
    characters: plan.characters,
  }
  for (const file of plan.files) {
    const { result } = file
    const local = localFindings(file.target.display, file.source?.display, result)
    const findings = local.findings
    if (result.segments.length > 0) {
      if (!deps.client) throw new Error('internal: an API client is needed')
      const report = await deps.client.auditPairs(result.segments, {
        sourceLang: result.sourceLocale,
        targetLang: 'vi',
        format: result.apiFormat,
        ...(deps.signal ? { signal: deps.signal } : {}),
      })
      // Never spread a list of unknown length into push(): a huge one overflows the call stack.
      for (const id of Array.isArray(report.requestIds) ? report.requestIds : []) {
        const clean = safeRequestId(id)
        if (clean !== '') outcome.requestIds.push(clean)
      }
      if (typeof report.rulesetVersion === 'string') outcome.rulesetVersion = report.rulesetVersion
      const issues: Issue[] = []
      for (const s of Array.isArray(report.segments) ? report.segments : []) {
        if (Array.isArray(s?.issues)) for (const issue of s.issues) issues.push(issue)
      }
      if (Array.isArray(report.batch)) for (const issue of report.batch) issues.push(issue)
      for (const f of issueFindings(file, issues)) findings.push(f)
    }
    // Counts per file include the source-file findings (missing translations) of this pair, and the omitted ones.
    const counts = addCounts(countFindings(findings), local.omitted)
    const fileReport: FileReport = {
      path: file.target.display,
      ...(file.source ? { source: file.source.display } : {}),
      format: result.format,
      segments: result.segments.length,
      characters: file.characters,
      missing: result.missingInTarget.length,
      untranslated: result.untranslated.length,
      extra: result.extraInTarget.length,
      errors: counts.error,
      warnings: counts.warning,
      notes: counts.info,
    }
    outcome.files.push(fileReport)
    for (const f of findings) outcome.findings.push(f)
    outcome.omitted = addCounts(outcome.omitted ?? { error: 0, warning: 0, info: 0 }, local.omitted)
    deps.onFile?.(fileReport)
  }
  return outcome
}
