#!/usr/bin/env node
// Background indexer, started detached by the hooks: node index.mjs --root <memory folder> --sid <session> --project <folder>
import { loadConfig } from '../src/config.js'
import { indexSession } from '../src/indexer.js'
import { refreshView } from '../src/view.js'

const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const root = arg('--root')
const sid = arg('--sid')
const project = arg('--project')
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ')
try {
  if (!root || !sid) throw new Error('usage: index.mjs --root <dir> --sid <session> --project <dir>')
  const cfg = loadConfig(project)
  const result = await indexSession({ root, sid, cfg, all: true })
  const what = result.error ? `error: ${result.error}` : result.skipped ? `skipped: ${result.skipped}` : `indexed t${result.indexed[0]}-t${result.indexed[1]}, ${result.created} new, ${result.topics} topics`
  console.log(`${stamp()} ${sid.slice(0, 8)} ${what}`)
  if (result.indexed) await refreshView({ root, projectDir: project, cfg }).catch(() => {})
} catch (error) {
  console.log(`${stamp()} ${String(sid).slice(0, 8)} failed: ${error?.message ?? error}`)
}
