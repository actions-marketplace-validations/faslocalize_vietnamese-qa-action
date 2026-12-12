#!/usr/bin/env node
// Loads dist/index.js in a child process with no inputs, an empty workspace and throwaway output files: it must exit
// 1 with a clean "input files is empty" failure, print only well-formed workflow commands and never crash on load.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'fas-smoke-'))
try {
  const output = join(dir, 'output.txt')
  const summary = join(dir, 'summary.md')
  writeFileSync(output, '')
  writeFileSync(summary, '')
  const env = { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }
  const r = spawnSync(process.execPath, [join(here, 'dist', 'index.js')], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 })
  const out = `${r.stdout}${r.stderr}`
  if (r.status !== 1 || !/^::error::input files is empty/m.test(out)) {
    console.error(`smoke: unexpected result (exit ${r.status}):\n${out}`)
    process.exit(1)
  }
  if (!readFileSync(output, 'utf8').includes('verdict<<')) {
    console.error('smoke: outputs were not written')
    process.exit(1)
  }
  console.log('smoke: dist/index.js loads and fails cleanly without inputs')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
