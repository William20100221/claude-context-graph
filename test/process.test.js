// The entry scripts as Claude Code runs them: real processes, stdin/stdout, a fake `claude` on PATH.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { callModel, findClaude, indexerMode, spawnIndexer } from '../src/indexer.js'
import { VERSION } from '../src/mcp.js'
import { readGraph, readMeta } from '../src/store.js'
import { sandbox, writeTranscript } from './helpers.js'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const script = (name) => join(plugin, 'scripts', name)
const ANSWER = JSON.stringify({ summary: 'Redis sessions', nodes: [{ id: null, label: 'Redis session store', gist: '7-day TTL', aliases: [], kind: 'decision', msgs: [0] }], edges: [] })

/** A fake `claude` CLI: rejects flags it "does not know" (like an older version), echoes a topics JSON, logs its argv. */
function fakeClaude(dir, { known = 'all' } = {}) {
  const path = join(dir, process.platform === 'win32' ? 'claude.cmd' : 'claude')
  const js = join(dir, 'fake-claude.mjs')
  writeFileSync(js, `
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(join(dir, 'argv.log'))}, JSON.stringify({ args, child: process.env.CONTEXT_GRAPH_CHILD, cwd: process.cwd() }) + '\\n')
if (${JSON.stringify(known)} === 'old' && args.includes('--tools')) { console.error("error: unknown option '--tools'"); process.exit(1) }
let input = ''
process.stdin.on('data', (d) => { input += d })
process.stdin.on('end', () => { if (!input.includes('Conversation to index')) process.exit(2); console.log(${JSON.stringify(ANSWER)}) })
`)
  writeFileSync(path, process.platform === 'win32' ? `@"${process.execPath}" "${js}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`)
  chmodSync(path, 0o755)
  return { log: () => readFileSync(join(dir, 'argv.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) }
}

const run = (file, args, input, env) => spawnSync(process.execPath, [file, ...args], { input, env: { ...process.env, ...env }, encoding: 'utf8' })

test('hook.mjs prints the hook JSON and never fails, even on garbage', () => {
  const s = sandbox()
  const bad = run(script('hook.mjs'), ['prompt'], 'not json', s.env)
  assert.equal(bad.status, 0)
  assert.match(bad.stderr, /context-graph hook failed \(ignored\)/)
  const t = writeTranscript(s.base, 'a', [{ user: 'hi', assistant: 'hello' }])
  const ok = run(script('hook.mjs'), ['session-start'], JSON.stringify({ session_id: 's1', transcript_path: t, cwd: s.project, source: 'startup' }), s.env)
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout, '', 'no memory yet: no output')
})

test('the background indexer finds claude on PATH, runs it on Haiku with its own system prompt, and falls back for an older CLI', async () => {
  const s = sandbox()
  const bin = join(s.base, 'bin')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(bin)
  const fake = fakeClaude(bin, { known: 'old' })
  const env = { ...s.env, PATH: bin }
  assert.ok(findClaude(env))
  assert.equal(indexerMode({ indexer: 'auto' }, env), 'haiku')
  assert.equal(indexerMode({ indexer: 'auto' }, { PATH: '' }), findClaude({ PATH: '' }) ? 'haiku' : 'local')
  assert.equal(indexerMode({ indexer: 'off' }, env), 'off')
  const out = await callModel('Conversation to index:\n[m0 user]\nhi', { model: 'haiku', indexTimeoutSec: 30, indexBudgetUsd: 0.05, indexCommand: null }, env)
  assert.match(out, /Redis session store/)
  const calls = fake.log()
  assert.equal(calls.length, 2, 'the newest flag set failed on --tools, the next one worked')
  assert.deepEqual(calls[0].args.slice(0, 3), ['-p', '--model', 'haiku'])
  assert.ok(calls[0].args.includes('--no-session-persistence'))
  assert.ok(calls[1].args.includes('--system-prompt'))
  assert.equal(calls[1].child, '1', 'the child is marked, so this plugin\'s hooks there do nothing')
  assert.notEqual(calls[1].cwd, s.project, 'the call runs outside the project, so it never lists as a project session')
})

test('a hook starts the indexer detached; it writes topics after the hook has returned', async () => {
  const s = sandbox({ indexEveryTurns: 1 })
  const bin = join(s.base, 'bin')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(bin)
  fakeClaude(bin)
  const env = { ...s.env, PATH: bin }
  const t = writeTranscript(s.base, 'a', [{ user: 'Use the Redis session store', assistant: 'ok' }])
  const input = JSON.stringify({ session_id: 's1', transcript_path: t, cwd: s.project })
  assert.equal(run(script('hook.mjs'), ['prompt'], input, env).status, 0)
  const stop = run(script('hook.mjs'), ['stop'], input, { ...env, CLAUDE_PLUGIN_ROOT: plugin })
  assert.equal(stop.status, 0)
  for (let i = 0; i < 100 && !(await readMeta(s.root, 's1'))?.indexedTurns; i++) await new Promise((r) => setTimeout(r, 100))
  const meta = await readMeta(s.root, 's1')
  assert.equal(meta.indexedTurns, 1)
  assert.equal((await readGraph(s.root, 's1')).nodes.n1.label, 'Redis session store')
  assert.match(readFileSync(join(s.root, 'index.log'), 'utf8'), /indexed t1-t1, 1 new, 1 topics/)
  // spawnIndexer itself, for a session with nothing new: logs a skip.
  await spawnIndexer({ pluginRoot: plugin, root: s.root, sid: 's1', projectDir: s.project, env })
  for (let i = 0; i < 50 && !/nothing new/.test(readFileSync(join(s.root, 'index.log'), 'utf8')); i++) await new Promise((r) => setTimeout(r, 100))
  assert.match(readFileSync(join(s.root, 'index.log'), 'utf8'), /skipped: nothing new to index/)
})

test('the MCP server speaks JSON-RPC over stdio: initialize, tools/list, tools/call', async () => {
  const s = sandbox()
  const child = spawn(process.execPath, [script('mcp.mjs')], { env: { ...process.env, ...s.env }, cwd: s.project })
  const replies = new Map()
  let buffer = ''
  child.stdout.on('data', (d) => {
    buffer += d
    let i
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      const msg = JSON.parse(line)
      replies.set(msg.id, msg)
    }
  })
  const ask = async (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    for (let n = 0; n < 100 && !replies.has(id); n++) await new Promise((r) => setTimeout(r, 20))
    return replies.get(id)
  }
  const init = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  assert.equal(init.result.serverInfo.name, 'context-graph')
  assert.match(init.result.instructions, /recall/)
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const list = await ask(2, 'tools/list', {})
  assert.deepEqual(list.result.tools.map((t) => t.name), ['recall', 'search', 'remember'])
  const call = await ask(3, 'tools/call', { name: 'recall', arguments: { id: 'c1n1' } })
  assert.equal(call.result.isError, true)
  assert.match(call.result.content[0].text, /session number|No session/)
  const guessed = await ask(6, 'tools/call', { name: 'recall', arguments: { query: 'yesterday' } })
  assert.equal(guessed.result.isError, undefined, 'a guessed parameter name still works')
  const unknown = await ask(4, 'tools/call', { name: 'nope', arguments: {} })
  assert.equal(unknown.error.code, -32602)
  const missing = await ask(5, 'resources/list', {})
  assert.equal(missing.error.code, -32601)
  child.stdin.write('garbage\n')
  child.kill()
})

test('the plugin files are complete and consistent', () => {
  const manifest = JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8'))
  const market = JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'marketplace.json'), 'utf8'))
  const pkg = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'))
  assert.equal(manifest.name, market.plugins[0].name)
  assert.ok(market.plugins[0].version === undefined || market.plugins[0].version === manifest.version, 'plugin.json carries the version')
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.version, VERSION, 'the MCP server reports the same version')
  // Merging a new version into main publishes it as a GitHub release with these notes (#14).
  assert.ok(existsSync(join(plugin, 'docs', 'releases', `v${manifest.version}.md`)), `docs/releases/v${manifest.version}.md holds the release notes`)
  // The names v0.1 users already have: /plugin install context-graph@claude-context-graph (#9).
  assert.equal(market.name, 'claude-context-graph')
  assert.equal(manifest.name, 'context-graph')
  for (const url of [manifest.homepage, manifest.repository]) assert.equal(url, 'https://github.com/William20100221/claude-context-graph')
  const hooks = JSON.parse(readFileSync(join(plugin, 'hooks', 'hooks.json'), 'utf8')).hooks
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PreCompact', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit'])
  for (const command of ['status', 'stats', 'map', 'view', 'find', 'save', 'off', 'on', 'private', 'share', 'forget', 'promote']) {
    const text = readFileSync(join(plugin, 'commands', `${command}.md`), 'utf8')
    assert.match(text, /^---\ndescription: /)
    // claude.ai chat loads commands as skills without running their shell line: they say where they work.
    assert.match(text, /this is not Claude Code or Cowork|outside Claude Code and Cowork/, `${command} says where it works`)
  }
  for (const user of ['off', 'on', 'private', 'share', 'forget']) assert.match(readFileSync(join(plugin, 'commands', `${user}.md`), 'utf8'), /disable-model-invocation: true/, `${user} is the user's switch, not Claude's`)
  assert.ok(existsSync(join(plugin, 'skills', 'memory', 'SKILL.md')))
  assert.ok(existsSync(join(plugin, 'agents', 'memory-scout.md')))
})
