// Run every test file in its own `bun test` process.
//
// bun 1.3.x's `bun test --isolate` runs files sequentially but keeps mock.module
// registrations alive across files: a top-level `mock.module('../plugin/models.js',
// () => ({ ...real, refreshModelCatalog: async () => {} }))` in one file silently
// replaces the module for every file alphabetically after it (reproduced: 36
// model-catalog failures from compaction-handoff alone). Per-file invocation is
// the only leak-free runner available without refactoring every mock.
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const testsDir = join(process.cwd(), 'src', '__tests__')
const files = readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort()

let clean = 0
const failing = []

for (const file of files) {
  const rel = join('src', '__tests__', file)
  const r = spawnSync('bun', ['test', rel], { encoding: 'utf8' })
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
  const failCount = Number(out.match(/(\d+) fail/)?.[1] ?? 0)
  const passCount = Number(out.match(/(\d+) pass/)?.[1] ?? 0)
  const errored = r.status !== 0 && failCount === 0 && !out.includes('error:')

  if (failCount > 0 || errored) {
    failing.push({ file, passCount, failCount, errored })
    console.log(`FAIL ${file}  (${passCount} pass, ${failCount} fail${errored ? ', runner error' : ''})`)
    for (const line of out.split('\n')) {
      const t = line.trim()
      if (t.startsWith('(fail)') || t.startsWith('error:')) console.log(`     ${t.slice(0, 160)}`)
    }
  } else {
    clean++
    console.log(`ok   ${file}  (${passCount} pass)`)
  }
}

console.log(`\n==== ${clean}/${files.length} files clean ====`)
for (const f of failing) console.log(`  ${f.file}: ${f.failCount} fail / ${f.passCount} pass`)
process.exit(failing.length > 0 ? 1 : 0)