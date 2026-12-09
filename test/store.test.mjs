import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const scratch = await mkdtemp(join(tmpdir(), 'ccg-store-'))
process.env.CONTEXT_GRAPH_POINTER = join(scratch, 'pointer.json')

const { loadGraph, saveGraph } = await import('../scripts/store.mjs')
const { emptyGraph } = await import('../scripts/graph.mjs')

test('a damaged graph.json is kept as graph.json.broken before it is replaced', async () => {
  const dir = join(scratch, 'broken')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'graph.json'), '{"version": 1, "nodes": {"auth-flow": {"label": "Auth flow"')
  const graph = await loadGraph(dir)
  assert.deepEqual(graph, emptyGraph())
  await saveGraph(dir, graph)
  assert.match(readFileSync(join(dir, 'graph.json.broken'), 'utf8'), /auth-flow/, 'the old topics can be recovered')
})

test('a missing graph.json is not copied anywhere', async () => {
  const dir = join(scratch, 'fresh')
  await loadGraph(dir)
  assert.equal(existsSync(join(dir, 'graph.json.broken')), false)
})

test('the memory folder stays out of git, unless you delete its .gitignore', async () => {
  const dir = join(scratch, 'git')
  await saveGraph(dir, emptyGraph())
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^\*$/m)
  await rm(join(dir, '.gitignore'))
  await saveGraph(dir, emptyGraph())
  assert.equal(existsSync(join(dir, '.gitignore')), false, 'not written again once you removed it')
})
