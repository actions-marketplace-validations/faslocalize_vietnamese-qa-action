import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { ConfigError } from './errors.js'
import { SKIPPED_DIRS, printable, type Workspace } from './files.js'

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/**
 * Where the JSON report goes: a `.json` path inside the workspace (relative to it) or inside RUNNER_TEMP (absolute).
 * Never into a dot directory (.git, .github) or node_modules.
 */
export function reportTarget(ws: Workspace, reportPath: string, runnerTemp: string | undefined): { abs: string; root: string } {
  const shown = printable(reportPath)
  if (!/\.json$/i.test(reportPath)) throw new ConfigError(`report-path ${shown} must end in .json`)
  const temp = runnerTemp && isAbsolute(runnerTemp) ? resolve(runnerTemp) : undefined
  let abs: string
  let root: string
  if (isAbsolute(reportPath)) {
    if (!temp || !isInside(resolve(reportPath), temp)) throw new ConfigError(`report-path ${shown} must be relative to the repository root, or inside RUNNER_TEMP`)
    abs = resolve(reportPath)
    root = temp
  } else {
    abs = resolve(ws.path, reportPath)
    root = ws.path
    if (!isInside(abs, ws.path)) throw new ConfigError(`report-path ${shown} is outside the repository checkout`)
  }
  const rel = relative(root, abs)
  if (rel === '' || rel.split(sep).some((p) => p.startsWith('.') || SKIPPED_DIRS.has(p))) {
    throw new ConfigError(`report-path ${shown} may not be in a dot directory or node_modules`)
  }
  return { abs, root }
}

/** Throws unless `real` (a resolved path) is below `realRoot` and outside dot directories and node_modules. */
function checkResolved(real: string, realRoot: string): void {
  if (!isInside(real, realRoot)) throw new ConfigError('report-path resolves outside its directory through a link')
  // The dot-directory rule again, on the RESOLVED path: a committed link (reports -> .git) or a Windows 8.3 short name
  // (GIT~1) passes the check on the path as written but lands in .git.
  const rel = relative(realRoot, real)
  if (rel !== '' && rel.split(sep).some((p) => p.startsWith('.') || SKIPPED_DIRS.has(p.toLowerCase()))) {
    throw new ConfigError('report-path resolves into a dot directory or node_modules through a link')
  }
}

/** The nearest directory of `dir` (itself or an ancestor) that exists, resolved. */
async function realExistingAncestor(dir: string): Promise<string> {
  for (let current = dir; ; ) {
    try {
      return await realpath(current)
    } catch {
      const up = dirname(current)
      if (up === current) throw new ConfigError('report-path: no existing directory above it')
      current = up
    }
  }
}

/**
 * Writes the report without following a link at the target, and only below the real root and outside dot
 * directories after links are resolved (checked before any directory is created, and again after).
 */
export async function writeReport(target: { abs: string; root: string }, data: unknown): Promise<void> {
  const parent = dirname(target.abs)
  const realRoot = await realpath(target.root)
  checkResolved(await realExistingAncestor(parent), realRoot)
  await mkdir(parent, { recursive: true })
  checkResolved(await realpath(parent), realRoot)
  try {
    const info = await lstat(target.abs)
    if (info.isSymbolicLink() || !info.isFile()) throw new ConfigError('report-path exists and is not a regular file')
  } catch (err) {
    if (err instanceof ConfigError) throw err
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(target.abs, flags, 0o644)
  try {
    await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, 'utf8')
  } finally {
    await handle.close()
  }
}
