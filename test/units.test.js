import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { loadConfig, projectSlug } from '../src/config.js'
import { redactSecrets } from '../src/redact.js'
import { locked, readJson, updateMeta, readMeta, writeJson } from '../src/store.js'
import { sandbox } from './helpers.js'

test('one project folder written two ways is one memory', () => {
  assert.equal(projectSlug('C:\\Projects\\App'), projectSlug('c:/projects/app/'))
  assert.notEqual(projectSlug('/home/a/app'), projectSlug('/home/b/app'))
  // Windows folder names ignore case, so there the slug is lower case.
  assert.match(projectSlug('/home/a/My App'), process.platform === 'win32' ? /^my-app-[0-9a-f]{10}$/ : /^My-App-[0-9a-f]{10}$/)
})

test('settings layer: defaults, then yours, then the project file; wrong types are ignored', () => {
  const s = sandbox({ maxHits: 3, model: 7 })
  writeFileSync(join(s.project, '.claude-ignore'), '')
  const cfg = loadConfig(s.project, s.env)
  assert.equal(cfg.maxHits, 3)
  assert.equal(cfg.model, 'haiku')
  assert.equal(cfg.indexer, 'haiku')
})

test('secrets are masked before anything is stored', () => {
  const text = 'key sk-ant-api03-abcdefghijklmnopqrstuv and ghp_abcdefghijklmnopqrstuvwxyz123456, password = hunter22x, postgres://bob:s3cret@db/x, author: William'
  const out = redactSecrets(text)
  assert.doesNotMatch(out, /abcdefghijklmnop|hunter22x|s3cret/)
  assert.match(out, /author: William/)
  assert.match(out, /\[redacted api key\]/)
})

test('a damaged file is repaired or set aside, never overwritten blind', async () => {
  const { base } = sandbox()
  const a = join(base, 'a.json')
  writeFileSync(a, '{"x":1}garbage')
  assert.deepEqual(await readJson(a, {}), { x: 1 })
  const b = join(base, 'b.json')
  writeFileSync(b, 'not json')
  assert.deepEqual(await readJson(b, { empty: true }), { empty: true })
  assert.ok(readdirSync(base).some((n) => n.startsWith('b.json.corrupt-')))
  await writeJson(join(base, 'deep', 'c.json'), { ok: true })
  assert.deepEqual(await readJson(join(base, 'deep', 'c.json')), { ok: true })
})

test('the lock serialises writers: twenty parallel updates all land', async () => {
  const { root } = sandbox()
  await Promise.all(Array.from({ length: 20 }, () => updateMeta(root, 's', (m) => ({ ...m, n: (m.n ?? 0) + 1 }))))
  assert.equal((await readMeta(root, 's')).n, 20)
  const order = []
  await Promise.all([locked(root, async () => { order.push('a1'); await new Promise((r) => setTimeout(r, 30)); order.push('a2') }), locked(root, async () => { order.push('b') })])
  assert.ok(order.join() === 'a1,a2,b' || order.join() === 'b,a1,a2')
})
