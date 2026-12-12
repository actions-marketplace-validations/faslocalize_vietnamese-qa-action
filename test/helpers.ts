import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AnnotationProperties } from '../src/annotations.js'
import type { CoreLike } from '../src/run.js'

/** A throwaway workspace with the given files (paths with `/`). */
export function makeWorkspace(files: Record<string, string>): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'fas-action-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'))
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export interface Call {
  fn: string
  args: unknown[]
}

/** A recording stand-in for @actions/core. */
export function fakeCore(inputs: Record<string, string>): CoreLike & { calls: Call[]; outputs: Record<string, string | number>; summary: string[]; failed: string[] } {
  const calls: Call[] = []
  const outputs: Record<string, string | number> = {}
  const summary: string[] = []
  const failed: string[] = []
  const rec = (fn: string, ...args: unknown[]): void => {
    calls.push({ fn, args })
  }
  return {
    calls,
    outputs,
    summary,
    failed,
    getInput: (name) => {
      rec('getInput', name)
      return inputs[name] ?? ''
    },
    setSecret: (v) => rec('setSecret', v),
    setOutput: (name, value) => {
      rec('setOutput', name, value)
      outputs[name] = value
    },
    setFailed: (message) => {
      rec('setFailed', message)
      failed.push(message)
    },
    info: (m) => rec('info', m),
    error: (m: string, p?: AnnotationProperties) => rec('error', m, p),
    warning: (m: string, p?: AnnotationProperties) => rec('warning', m, p),
    notice: (m: string, p?: AnnotationProperties) => rec('notice', m, p),
    writeSummary: async (md) => {
      rec('writeSummary', md)
      summary.push(md)
    },
  }
}

/** A dummy key in the right format (the leak scan treats repeated characters as a dummy). */
export const DUMMY_KEY = `vl_test_${'A'.repeat(32)}`
