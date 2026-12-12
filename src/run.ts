import { createClient, isFasApiError, type ClientOptions, type FasClient } from '@faslocalize/client'
import { emitAnnotations, type AnnotationSink } from './annotations.js'
import { auditPlan } from './audit.js'
import { ConfigError } from './errors.js'
import { MAX_FILES, openWorkspace, printable, resolveFiles } from './files.js'
import { readInputs, type Inputs } from './inputs.js'
import { reportTarget, writeReport } from './output.js'
import { maxCharsError, planFiles } from './plan.js'
import { buildReport, outcomeCounts, renderSummary, shouldFail, verdictOf, type Outcome } from './report.js'
import { logLine, num, oneLine, safeRequestId, setOwnKey } from './sanitize.js'
import { VERSION } from './version.js'

export const USER_AGENT = `faslocalize-github-action/${VERSION}`

/** The parts of @actions/core the action uses (injected, so tests can watch them). */
export interface CoreLike extends AnnotationSink {
  getInput(name: string): string
  setSecret(value: string): void
  setOutput(name: string, value: string | number): void
  setFailed(message: string): void
  info(message: string): void
  writeSummary(markdown: string): Promise<void>
}

export interface RunDeps {
  core: CoreLike
  env: Readonly<Record<string, string | undefined>>
  cwd: string
  createClient?: (options: ClientOptions) => Pick<FasClient, 'auditPairs'>
}

export type RunStatus = 'passed' | 'failed' | 'skipped' | 'error'

const OUTPUT_DEFAULTS = { verdict: 'error', errors: 0, warnings: 0, files: 0, segments: 0, 'report-path': '', 'request-id': '' } as const

function setOutputs(core: CoreLike, values: Partial<Record<keyof typeof OUTPUT_DEFAULTS, string | number>>): void {
  for (const [name, fallback] of Object.entries(OUTPUT_DEFAULTS)) {
    core.setOutput(name, values[name as keyof typeof OUTPUT_DEFAULTS] ?? fallback)
  }
}

const API_ERROR_HINTS: ReadonlyMap<string, string> = new Map([
  ['unauthorized', ' Check the FAS_API_KEY secret (keys: https://faslocalize.com/developers).'],
  ['forbidden_scope', ' This key may not call the audit endpoint.'],
  ['quota_exceeded', ' The monthly allowance is used up: see https://faslocalize.com/developers for plans and top-ups.'],
  ['rate_limited', ' Too many requests: try again later.'],
])

/** The message shown when the step fails because of an API error: never the key, always the request id. */
export function apiErrorMessage(err: { status: number; code: string; message: string; requestId?: string }): string {
  const id = err.requestId ? `, request id ${oneLine(err.requestId, 100)}` : ''
  // A Map, not a plain object: a code such as 'constructor' or 'toString' must not pick up an inherited function.
  const hint = typeof err.code === 'string' ? (API_ERROR_HINTS.get(err.code) ?? '') : ''
  return `FAS API error (${oneLine(err.code, 60)}${err.status ? `, HTTP ${err.status}` : ''}${id}): ${oneLine(err.message, 400)}${hint}`
}

/**
 * Masks the key (and its body without the prefix) before anything else can print it, in the log through the runner
 * and, through setOwnKey(), in every text the action writes itself (annotations, summary, outputs, report file).
 */
export function maskKey(core: Pick<CoreLike, 'setSecret'>, raw: string): void {
  setOwnKey(raw)
  const key = raw.trim()
  if (key === '') return
  core.setSecret(key)
  if (raw !== key) core.setSecret(raw)
  const body = key.replace(/^vl_(?:live|test)_/, '')
  if (body !== key && body.length >= 16) core.setSecret(body)
}

export async function run(deps: RunDeps): Promise<RunStatus> {
  const { core } = deps
  maskKey(core, core.getInput('api-key'))
  try {
    return await runChecked(deps)
  } catch (err) {
    setOutputs(core, { verdict: 'error' })
    if (err instanceof ConfigError) core.setFailed(oneLine(err.message, 1000))
    else if (isFasApiError(err)) core.setFailed(apiErrorMessage(err))
    else core.setFailed(`unexpected error: ${oneLine(err instanceof Error ? err.message : String(err), 400)}`)
    return 'error'
  }
}

async function runChecked(deps: RunDeps): Promise<RunStatus> {
  const { core, env } = deps
  const inputs: Inputs = readInputs((name) => core.getInput(name))

  if (inputs.apiKey === '') {
    if (inputs.requireApiKey) {
      throw new ConfigError(
        'input api-key is empty. Pass it with api-key: ${{ secrets.FAS_API_KEY }}. Pull requests from forks and Dependabot runs get no secrets: set require-api-key: false to skip the audit on those runs instead of failing',
      )
    }
    core.notice('No FAS API key: the Vietnamese translation audit was skipped (require-api-key: false). This is expected on pull requests from forks and on Dependabot runs, which get no secrets. The step passes; gate on the verdict output if a skip must not count as a pass.', { title: 'FAS Vietnamese QA skipped' })
    setOutputs(core, { verdict: 'skipped' })
    await safeSummary(core, '## FAS Vietnamese Translation QA\n\nSkipped: no API key was available to this run (fork pull request or Dependabot).\n')
    return 'skipped'
  }

  const ws = await openWorkspace(env.GITHUB_WORKSPACE || deps.cwd)
  const resolved = await resolveFiles(ws, inputs.patterns)
  if (resolved.missing.length > 0) {
    throw new ConfigError(`no such file: ${resolved.missing.slice(0, 5).map((m) => printable(m)).join(', ')}`)
  }
  if (resolved.files.length === 0) {
    throw new ConfigError(`no files match the files input (${inputs.patterns.slice(0, 5).map((p) => printable(p)).join(', ')}); dot directories and node_modules are not searched`)
  }
  if (resolved.files.length > MAX_FILES) throw new ConfigError(`more than ${MAX_FILES} files`)

  // planFiles stops reading as soon as max-chars is exceeded (the check below stays as a second line).
  const plan = await planFiles(ws, resolved.files, inputs.source, inputs.sourceLocale, { maxChars: inputs.maxChars })
  for (const s of plan.skipped) core.info(logLine(`skipped ${s.display}: ${s.reason}`))
  if (plan.files.length === 0) {
    throw new ConfigError(`none of the ${num(resolved.files.length)} matching files is a Vietnamese locale file; name the vi files, e.g. locales/vi/**/*.json`)
  }
  if (plan.characters > inputs.maxChars) throw maxCharsError(plan.characters, inputs.maxChars)

  const needsApi = plan.files.some((f) => f.result.segments.length > 0)
  const make = deps.createClient ?? createClient
  const client = needsApi ? make({ apiKey: inputs.apiKey, baseUrl: inputs.apiUrl, userAgent: USER_AGENT }) : null
  core.info(logLine(`auditing ${plan.files.length} file(s), ${num(plan.characters)} characters`))
  const outcome = await auditPlan(plan, {
    client,
    onFile: (f) => core.info(logLine(`${f.path} (${f.format}): ${num(f.segments)} segments, ${f.errors} errors, ${f.warnings} warnings, ${f.notes} notes`)),
  })
  return finish(deps, inputs, ws, outcome)
}

async function safeSummary(core: CoreLike, markdown: string): Promise<void> {
  try {
    await core.writeSummary(markdown)
  } catch {
    core.info(logLine('could not write the job summary (GITHUB_STEP_SUMMARY is not set or not writable)'))
  }
}

async function finish(deps: RunDeps, inputs: Inputs, ws: Awaited<ReturnType<typeof openWorkspace>>, outcome: Outcome): Promise<RunStatus> {
  const { core, env } = deps
  const counts = outcomeCounts(outcome)
  const annotations = emitAnnotations(outcome.findings, inputs.maxAnnotations, core)
  const suppressed = annotations.suppressed.error + annotations.suppressed.warning + annotations.suppressed.info
  if (suppressed > 0) core.info(logLine(`${suppressed} more findings than max-annotations; see the job summary${inputs.reportPath ? ' and the report' : ''}`))

  let reportAbs = ''
  if (inputs.reportPath !== '') {
    const target = reportTarget(ws, inputs.reportPath, env.RUNNER_TEMP)
    await writeReport(target, buildReport(outcome, { failOn: inputs.failOn }))
    reportAbs = target.abs
    core.info(logLine(`report written to ${inputs.reportPath}`))
  }
  await safeSummary(core, renderSummary(outcome, { failOn: inputs.failOn, ...(inputs.reportPath ? { reportPath: inputs.reportPath } : {}) }))
  setOutputs(core, {
    verdict: verdictOf(counts),
    errors: counts.error,
    warnings: counts.warning,
    files: outcome.files.length,
    segments: outcome.files.reduce((n, f) => n + f.segments, 0),
    'report-path': reportAbs,
    // Only [A-Za-z0-9._:-]: a workflow may paste this output into a run: script.
    'request-id': safeRequestId(outcome.requestIds[0]),
  })
  const line = `${counts.error} errors, ${counts.warning} warnings, ${counts.info} notes in ${outcome.files.length} file(s)`
  if (shouldFail(counts, inputs.failOn)) {
    core.setFailed(`Vietnamese translation QA: ${line} (fail-on: ${inputs.failOn})`)
    return 'failed'
  }
  core.info(logLine(`passed: ${line} (fail-on: ${inputs.failOn})`))
  return 'passed'
}
