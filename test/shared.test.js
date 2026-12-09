// One memory for every thread of a Claude project, kept in the project's files (#5).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { runCli } from '../src/cli.js'
import { loadConfig, memoryRoot, projectRoot, sharedRoot, stateDir } from '../src/config.js'
import { runHook } from '../src/hooks.js'
import { cidFor, listSessions, readGraph, readMeta, sessionWithCid, settleCid, writeMeta } from '../src/store.js'
import { recall } from '../src/tools.js'
import { sandbox, writeTranscript } from './helpers.js'

/** A Claude project: its files folder, and threads that each clone the repository somewhere else. */
function project(config = {}) {
  const s = sandbox({ indexer: 'local', ...config })
  const files = join(s.base, 'project-files')
  mkdirSync(files)
  const thread = (name) => {
    const dir = join(s.base, `thread-${name}`, 'shop-api')
    mkdirSync(dir, { recursive: true })
    return { dir, env: { ...s.env, CLAUDE_PROJECT_DIR: dir, CLAUDE_CODE_PROJECTS_SESSION: '1', CLAUDE_CODE_REMOTE: 'true', CONTEXT_GRAPH_PROJECT_FILES: files } }
  }
  return { s, files, root: join(files, '.context-graph'), thread }
}

async function talk(t, sid, transcript, turns) {
  const input = { session_id: sid, transcript_path: transcript, cwd: t.dir }
  await runHook('session-start', { ...input, source: 'startup' }, { env: t.env })
  for (const turn of turns) {
    await runHook('prompt', { ...input, prompt: turn.user }, { env: t.env })
    await runHook('stop', { ...input, last_assistant_message: turn.assistant }, { env: t.env })
  }
  return input
}

test('threads of a Claude project share one memory in the project files, whatever folder they work in', async () => {
  const p = project()
  const a = p.thread('a')
  const b = p.thread('b')
  assert.equal(memoryRoot(a.dir, a.env), p.root)
  assert.equal(memoryRoot(b.dir, b.env), p.root)
  assert.equal(sharedRoot({ ...a.env, CONTEXT_GRAPH_SHARED: '0' }), undefined)
  assert.equal(memoryRoot(a.dir, a.env, { shareProjectMemory: false }), projectRoot(a.dir, a.env))
  const turns = [{ user: 'Move our session storage from Postgres to Redis with a 7-day TTL', assistant: 'Done: src/session.ts keeps sessions in Redis for 7 days.' }]
  const ta = writeTranscript(p.s.base, 'a', turns)
  await talk(a, 'sess-a', ta, turns)
  const meta = await readMeta(p.root, 'sess-a')
  assert.equal(meta.indexedTurns, 1)
  assert.equal(meta.project, 'shop-api', 'the repository the thread worked in')
  // Another thread, another container: it finds thread A's topic with its prompt.
  const tb = writeTranscript(p.s.base, 'b', [])
  const input = { session_id: 'sess-b', transcript_path: tb, cwd: b.dir }
  const start = await runHook('session-start', { ...input, source: 'startup' }, { env: b.env })
  assert.match(start.hookSpecificOutput.additionalContext, /remembers 1 earlier session/)
  const out = await runHook('prompt', { ...input, prompt: 'what TTL did we give the Redis session storage?' }, { env: b.env })
  assert.match(out.hookSpecificOutput.additionalContext, /c1n\d+ .*Redis/)
  // What belongs to one machine is not in the shared folder.
  assert.ok(!existsSync(join(p.root, 'state')), 'no per-machine state in the project files')
  assert.ok(existsSync(join(stateDir(p.root, b.env), 'current.json')))
  assert.match(await runCli(['status'], { env: { ...b.env, CLAUDE_CODE_SESSION_ID: 'sess-b' } }), new RegExp(`stored in ${p.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
})

test('two threads that took the same number at once: the first keeps it, the other moves and is told once', async () => {
  const p = project()
  const a = p.thread('a')
  mkdirSync(p.root, { recursive: true })
  // Both wrote c1 before either saw the other's meta (cids.json kept only one of the writes).
  await writeMeta(p.root, 'sess-a', { sid: 'sess-a', cid: 1, cidAt: '2026-12-09T09:00:00.000Z', startedAt: '2026-12-09T09:00:00.000Z', ctx: { shown: [], listed: false, toldSelf: true, hinted: [] } })
  await writeMeta(p.root, 'sess-b', { sid: 'sess-b', cid: 1, cidAt: '2026-12-09T09:00:00.500Z', startedAt: '2026-12-09T09:00:00.500Z', ctx: { shown: [], listed: false, toldSelf: true, hinted: [] } })
  assert.equal((await sessionWithCid(p.root, 1)).sid, 'sess-a', 'c1 is the session that took it first')
  assert.equal(await settleCid(p.root, 'sess-a'), undefined)
  const tb = writeTranscript(p.s.base, 'b', [])
  const out = await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: a.dir, prompt: 'hello there friend' }, { env: a.env })
  assert.match(out.hookSpecificOutput.additionalContext, /Another session took c1 at the same moment, so this chat is now c2/)
  assert.equal((await readMeta(p.root, 'sess-b')).cid, 2)
  assert.equal(await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: a.dir, prompt: 'hello again friend' }, { env: a.env }), undefined, 'told once')
  // A new number never repeats one a meta holds, even when cids.json lost it.
  writeFileSync(join(p.root, 'cids.json'), JSON.stringify({ next: 1, bySid: {} }))
  assert.equal(await cidFor(p.root, 'sess-c'), 3)
})

test('a thread whose container went away: another thread indexes its last turns from its journal', async () => {
  const p = project()
  const a = p.thread('a')
  const b = p.thread('b')
  const ta = join(p.s.base, 'gone.jsonl')
  writeFileSync(ta, '')
  const input = { session_id: 'sess-a', transcript_path: ta, cwd: a.dir }
  await runHook('prompt', { ...input, prompt: 'Add rate limiting to the login endpoint, 5 tries a minute' }, { env: a.env })
  // The container stops before its Stop hook indexes anything: the transcript goes with it.
  rmSync(ta)
  const meta = await readMeta(p.root, 'sess-a')
  await writeMeta(p.root, 'sess-a', { ...meta, turnCount: 1, lastActiveAt: '2026-12-09T08:00:00.000Z' })
  const tb = writeTranscript(p.s.base, 'b', [])
  await runHook('session-start', { session_id: 'sess-b', transcript_path: tb, cwd: b.dir, source: 'startup' }, { env: b.env })
  const after = await readMeta(p.root, 'sess-a')
  assert.equal(after.indexedTurns, 1, 'caught up from the journal in the project files')
  assert.ok(Object.values((await readGraph(p.root, 'sess-a')).nodes).some((n) => /rate limiting/i.test(n.label)))
  const turn = await recall(p.root, 'sess-b', { id: `c${after.cid}t1` }, loadConfig(b.dir, b.env))
  assert.match(turn.text, /5 tries a minute/, 'its turn is readable after its transcript is gone')
})

test('a config file in the project files sets every thread', () => {
  const p = project()
  const a = p.thread('a')
  mkdirSync(p.root, { recursive: true })
  writeFileSync(join(p.root, 'config.json'), JSON.stringify({ indexer: 'off', maxHits: 3 }))
  const cfg = loadConfig(a.dir, a.env)
  assert.equal(cfg.indexer, 'off')
  assert.equal(cfg.maxHits, 3)
  assert.equal(loadConfig(a.dir, p.s.env).maxHits, 5, 'outside a Claude project it is not read')
})

test('sessions listed from the shared folder skip files that other machines are still writing', async () => {
  const p = project()
  mkdirSync(join(p.root, 'sessions', 'half'), { recursive: true })
  writeFileSync(join(p.root, 'sessions', 'half', 'meta.json'), '{"sid":"half","cid"')
  assert.deepEqual((await listSessions(p.root)).map((s) => s.sid), [])
})
