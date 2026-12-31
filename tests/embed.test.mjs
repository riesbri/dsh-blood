// The packed plugins are what `plugin.mjs` and `catalog_plugin.mjs` say, and `scripts/embed.mjs --check`
// notices when they are not.
// Run: node --test tests/embed.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const root = join(import.meta.dirname, '..')
const parts = [
  'scripts/embed.mjs',
  'src/plugin.mjs', 'src/plugin.blood',
  'src/catalog_plugin.mjs', 'src/catalog_plugin.blood',
]

test('the wrapper loads the plugin', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dshblood-embed-'))
  try {
    const [, code] = /r#"([^]*)"#/.exec(readFileSync(join(root, 'src/plugin.blood'), 'utf8'))
    writeFileSync(join(folder, 'link.mjs'), code)
    const packed = await import(pathToFileURL(join(folder, 'link.mjs')))
    const plain = await import(pathToFileURL(join(root, 'src/plugin.mjs')))
    assert.equal(packed.name, plain.name)
    assert.deepEqual(packed.inject, plain.inject)
    // An error names the file it is in.
    await assert.rejects(async () => packed.apply({}), error => /dshblood\/src\/plugin\.mjs:\d+/.test(error.stack))
  } finally {
    rmSync(folder, { recursive: true })
  }
})

test('the catalog wrapper loads the catalog plugin', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'dshblood-embed-'))
  try {
    const blood = readFileSync(join(root, 'src/catalog_plugin.blood'), 'utf8')
    assert.match(blood, /^namespace dshblood$/m)
    assert.match(blood, /^pub const CATALOG_PLUGIN: str = r#"/m)
    const [, code] = /r#"([^]*)"#/.exec(blood)
    writeFileSync(join(folder, 'link.mjs'), code)
    const packed = await import(pathToFileURL(join(folder, 'link.mjs')))
    const plain = await import(pathToFileURL(join(root, 'src/catalog_plugin.mjs')))
    assert.equal(packed.name, plain.name)
    for (const exported of ['apply', 'probe', 'merge', 'overlay']) assert.equal(typeof packed[exported], 'function')
    // An error names the file it is in.
    await assert.rejects(
      async () => packed.overlay({ anchor: '/nowhere/package.json', file: join(folder, 'missing.json') }),
      error => /dshblood\/src\/catalog_plugin\.mjs:\d+/.test(error.stack),
    )
  } finally {
    rmSync(folder, { recursive: true })
  }
})

test('--check notices every kind of change, and a normal run repairs it', () => {
  const copy = mkdtempSync(join(tmpdir(), 'dshblood-embed-'))
  try {
    for (const part of parts) cpSync(join(root, part), join(copy, part))
    const target = join(copy, 'src/plugin.blood')
    const run = (...args) => spawnSync(process.execPath, [join(copy, 'scripts/embed.mjs'), ...args], { encoding: 'utf8' })
    const whole = readFileSync(target, 'utf8')
    assert.equal(run('--check').status, 0)
    for (const damage of [
      () => writeFileSync(target, whole.replace('export const apply = ctx =>', 'export const apply = () =>')),
      () => writeFileSync(target, whole.replace(/from\('.{40}/, `from('${'A'.repeat(40)}`)),
      () => rmSync(target),
    ]) {
      damage()
      const checked = run('--check')
      assert.equal(checked.status, 1)
      assert.match(checked.stderr, /^src\/plugin\.blood does not match src\/plugin\.mjs: run node scripts\/embed\.mjs\n$/)
      assert.equal(run().status, 0)
      assert.equal(run('--check').status, 0)
    }
  } finally {
    rmSync(copy, { recursive: true })
  }
})

test('--check notices catalog plugin changes, and a normal run repairs them', () => {
  const copy = mkdtempSync(join(tmpdir(), 'dshblood-embed-'))
  try {
    for (const part of parts) cpSync(join(root, part), join(copy, part))
    const target = join(copy, 'src/catalog_plugin.blood')
    const run = (...args) => spawnSync(process.execPath, [join(copy, 'scripts/embed.mjs'), ...args], { encoding: 'utf8' })
    const whole = readFileSync(target, 'utf8')
    assert.equal(run('--check').status, 0)
    for (const damage of [
      () => writeFileSync(target, whole.replace('export const { name, apply, probe, merge, overlay } = plugin', 'export const { name, apply } = plugin')),
      () => writeFileSync(target, whole.replace(/from\('.{40}/, `from('${'A'.repeat(40)}`)),
      () => rmSync(target),
    ]) {
      damage()
      const checked = run('--check')
      assert.equal(checked.status, 1)
      assert.match(checked.stderr, /^src\/catalog_plugin\.blood does not match src\/catalog_plugin\.mjs: run node scripts\/embed\.mjs\n$/)
      assert.equal(run().status, 0)
      assert.equal(run('--check').status, 0)
    }
  } finally {
    rmSync(copy, { recursive: true })
  }
})
