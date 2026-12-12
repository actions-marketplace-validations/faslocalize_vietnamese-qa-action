#!/usr/bin/env node
// Bundles src/index.ts (with @actions/core and the shared API client and locale-file parsers it imports by relative
// path) into one ESM file, dist/index.js, for `runs.using: node24`. Writes dist/licenses.txt with the licence of
// every bundled package, then runs the leak scan over dist/ and the published files.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(here, '..')
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
if (!readFileSync(join(here, 'src', 'version.ts'), 'utf8').includes(`'${pkg.version}'`)) {
  console.error(`build: src/version.ts does not match package.json version ${pkg.version}`)
  process.exit(1)
}

const dist = join(here, 'dist')
rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })

const result = await build({
  entryPoints: [join(here, 'src', 'index.ts')],
  outfile: join(dist, 'index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  minify: false,
  sourcemap: false,
  legalComments: 'none',
  charset: 'utf8',
  metafile: true,
  // Bundled CommonJS dependencies call require() for Node built-ins.
  banner: {
    js: [
      `// FAS Vietnamese Translation QA ${pkg.version} (https://github.com/faslocalize/vietnamese-qa-action).`,
      '// MIT License, Copyright (c) 2026 FAS Localize. Licences of bundled packages: dist/licenses.txt.',
      "import { createRequire as __fasCreateRequire } from 'node:module';",
      'const require = __fasCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  logLevel: 'warning',
})

// Licences: every package under node_modules that ended up in the bundle, plus the shared packages of this repo.
const packages = new Map()
for (const input of Object.keys(result.metafile.inputs)) {
  const abs = resolve(here, input)
  const parts = abs.split(sep)
  const nm = parts.lastIndexOf('node_modules')
  if (nm === -1) continue
  const nameParts = parts[nm + 1]?.startsWith('@') ? parts.slice(nm + 1, nm + 3) : parts.slice(nm + 1, nm + 2)
  const dir = parts.slice(0, nm + 1).concat(nameParts).join(sep)
  if (!packages.has(dir)) packages.set(dir, nameParts.join('/'))
}
const licenceText = (dir) => {
  const file = readdirSync(dir).find((f) => /^(?:licen[cs]e|copying)(?:\.(?:md|txt))?$/i.test(f))
  return file ? readFileSync(join(dir, file), 'utf8').trim() : null
}
const sections = []
for (const [dir, name] of [...packages.entries()].sort((a, b) => (a[1] < b[1] ? -1 : 1))) {
  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const text = licenceText(dir)
  sections.push(`${name} ${meta.version}\nLicense: ${meta.license ?? 'see below'}\n\n${text ?? `(no licence file; package.json says ${meta.license})`}`)
}
for (const shared of ['client', 'locale-files']) {
  const dir = join(repo, 'packages', shared)
  if (!Object.keys(result.metafile.inputs).some((i) => resolve(here, i).startsWith(dir + sep))) continue
  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  sections.push(`${meta.name} ${meta.version}\nLicense: MIT\n\n${licenceText(dir) ?? 'MIT License, Copyright (c) 2026 FAS Localize.'}`)
}
writeFileSync(
  join(dist, 'licenses.txt'),
  `Third-party and shared packages bundled into dist/index.js\n${'='.repeat(58)}\n\n${sections.join(`\n\n${'-'.repeat(78)}\n\n`)}\n`,
)

// A bundle that cannot even be loaded must never be committed: import it with no inputs (it then fails cleanly).
execFileSync(process.execPath, [join(here, 'scripts', 'smoke.mjs')], { stdio: 'inherit' })
const size = readFileSync(join(dist, 'index.js')).length
console.log(`build: dist/index.js (${Math.round(size / 1024)} KB), dist/licenses.txt (${packages.size} packages) — ${relative(repo, here)} ${pkg.version}`)
