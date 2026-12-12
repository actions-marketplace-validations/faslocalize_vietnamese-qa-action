#!/usr/bin/env node
// Local end-to-end run of the built action, as the runner would start it: `node dist/index.js` with INPUT_* variables
// (hyphens kept: INPUT_API-KEY), GITHUB_WORKSPACE, GITHUB_OUTPUT and GITHUB_STEP_SUMMARY, against a copy of
// test/fixtures/ws. Two runs:
//   1. with the prod.free QA key (one real, tiny audit request; set FAS_E2E_KEY=dev.free and FAS_E2E_API_URL to the
//      dev API's base URL to use the dev API instead: its host is not written in this published folder);
//   2. with an empty key and require-api-key: false (must skip with a notice and exit 0);
//   3. with an empty key and the default require-api-key (must fail: fail closed).
// The key is read from the QA keys file inside this script and passed only through the child's environment. Nothing
// that is printed contains it: ::add-mask:: lines are shown as ***, and the run fails if the key appears anywhere else.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const keysFile = process.env.FAS_QA_KEYS_FILE || join(homedir(), '.secrets', 'fas-integrations-qa.json')
const which = process.env.FAS_E2E_KEY || 'prod.free'
const [env1, plan1] = which.split('.')
const keys = JSON.parse(readFileSync(keysFile, 'utf8'))
const key = keys?.[env1]?.[plan1]
if (typeof key !== 'string' || key === '') {
  console.error(`e2e: no ${which} key in the QA keys file`)
  process.exit(1)
}
const apiUrl = process.env.FAS_E2E_API_URL || (env1 === 'dev' ? '' : 'https://api.faslocalize.com')
if (!/^https:\/\/[^\s/]+\/?$/.test(apiUrl)) {
  console.error('e2e: set FAS_E2E_API_URL to the https base URL of the API to test (needed for a dev key)')
  process.exit(1)
}

let failures = 0
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures++
}
const parseOutputs = (text) => {
  // key<<delimiter\nvalue\ndelimiter
  const out = {}
  const re = /^([^\n<]+)<<(\S+)\r?\n([\s\S]*?)\r?\n\2$/gm
  for (let m = re.exec(text); m; m = re.exec(text)) out[m[1]] = m[3]
  return out
}

function runAction(name, inputs) {
  const ws = mkdtempSync(join(tmpdir(), 'fas-e2e-'))
  cpSync(join(here, 'test', 'fixtures', 'ws'), ws, { recursive: true })
  const output = join(ws, '..', `${name}-output-${process.pid}.txt`)
  const summary = join(ws, '..', `${name}-summary-${process.pid}.md`)
  writeFileSync(output, '')
  writeFileSync(summary, '')
  const env = {
    PATH: process.env.PATH ?? '',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    GITHUB_ACTIONS: 'true',
    GITHUB_WORKSPACE: ws,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    RUNNER_TEMP: tmpdir(),
  }
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v
  const r = spawnSync(process.execPath, [join(here, 'dist', 'index.js')], { cwd: ws, env, encoding: 'utf8', timeout: 120_000 })
  const stdout = r.stdout ?? ''
  const result = {
    status: r.status,
    stdout,
    stderr: r.stderr ?? '',
    outputs: parseOutputs(readFileSync(output, 'utf8')),
    summary: readFileSync(summary, 'utf8'),
    report: existsSync(join(ws, 'fas-report.json')) ? readFileSync(join(ws, 'fas-report.json'), 'utf8') : '',
  }
  rmSync(ws, { recursive: true, force: true })
  rmSync(output, { force: true })
  rmSync(summary, { force: true })
  return result
}

const shown = (text) => text.replace(/^::add-mask::.*$/gm, '::add-mask::***')
const leaks = (r) => {
  const outside = r.stdout.replace(/^::add-mask::.*$/gm, '')
  return [outside, r.stderr, JSON.stringify(r.outputs), r.summary, r.report].some((t) => t.includes(key) || t.includes(key.slice(8)))
}

console.log(`--- run 1: ${which} key against ${apiUrl}`)
const a = runAction('keyed', {
  'api-key': key,
  files: 'locales/vi/*.json\nlocale/vi/LC_MESSAGES/*.po',
  'fail-on': 'error',
  'report-path': 'fas-report.json',
  'api-url': apiUrl,
  'allow-custom-api-url': apiUrl.replace(/\/$/, '') === 'https://api.faslocalize.com' ? 'false' : 'true',
})
console.log(shown(a.stdout).trimEnd())
console.log('outputs:', JSON.stringify({ ...a.outputs, 'report-path': a.outputs['report-path'] ? '<abs>/fas-report.json' : '' }))
console.log('--- summary\n' + a.summary.trimEnd() + '\n---')
check(!leaks(a), 'the key appears nowhere but the ::add-mask:: command')
check(a.stdout.startsWith('::add-mask::'), 'the key is masked before anything else is printed')
check(['pass', 'warn', 'fail'].includes(a.outputs.verdict), `verdict output is set (${a.outputs.verdict})`)
check(a.outputs.files === '2', `files output is 2 (${a.outputs.files})`)
check(Number(a.outputs.segments) > 0, `segments output > 0 (${a.outputs.segments})`)
check(/^\S+$/.test(a.outputs['request-id'] ?? ''), 'request-id output is set')
check(/^::warning title=FAS local\/missing-translation,file=locales\/en\/common\.json,line=\d+::\[farewell\]/m.test(a.stdout), 'missing-translation warning annotated on the source line')
check(/^::warning title=FAS local\/untranslated,file=locales\/vi\/common\.json,line=4::\[cancel\]/m.test(a.stdout), 'untranslated warning annotated on line 4')
check(a.summary.includes('## FAS Vietnamese Translation QA') && a.summary.includes('| locales/vi/common.json | json |'), 'job summary has the file table')
check(a.report !== '' && JSON.parse(a.report).findings.length >= 3, 'JSON report written with the findings')
check((a.outputs.verdict === 'fail') === (a.status === 1), `exit code matches the verdict and fail-on (exit ${a.status})`)

console.log('\n--- run 2: empty key')
const b = runAction('empty', { 'api-key': '', 'require-api-key': 'false', files: 'locales/vi/*.json' })
console.log(shown(b.stdout).trimEnd())
check(b.status === 0, `exit 0 without a key (exit ${b.status})`)
check(/^::notice title=FAS Vietnamese QA skipped::No FAS API key/m.test(b.stdout), 'skip notice printed')
check(b.outputs.verdict === 'skipped', 'verdict output is skipped')
check(b.summary.includes('Skipped'), 'job summary says skipped')

console.log('\n--- run 3: empty key, default require-api-key')
const c = runAction('empty-default', { 'api-key': '', files: 'locales/vi/*.json' })
console.log(shown(c.stdout).trimEnd())
check(c.status === 1, `exit 1 without a key by default (exit ${c.status})`)
check(/^::error::input api-key is empty/m.test(c.stdout), 'the failure says the key is empty')
check(c.outputs.verdict === 'error', 'verdict output is error')

console.log(failures === 0 ? '\ne2e: all checks passed' : `\ne2e: ${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
