// Cowork (#12): each task's home is thrown away, so memory lives in the folder the person connected.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { runCli } from '../src/cli.js'
import { ephemeralHome, lastingFolder, memoryRoot, projectRoot, stateDir } from '../src/config.js'
import { runHook } from '../src/hooks.js'
import { listSessions, readMeta } from '../src/store.js'
import { sandbox, writeTranscript } from './helpers.js'

/** A Cowork task: its own home under sessions/, the person's folder mounted at ~/mnt/Projects. */
function task(s, id, folder) {
  const home = join(s.base, 'sessions', id)
  mkdirSync(join(home, 'mnt'), { recursive: true })
  const mount = join(home, 'mnt', 'Projects')
  if (!existsSync(mount)) symlinkSync(folder, mount, 'junction')
  const dir = join(mount, 'shop')
  const env = { ...s.env, HOME: home, CONTEXT_GRAPH_HOME: join(home, '.claude', 'context-graph'), CONTEXT_GRAPH_EPHEMERAL_HOME: '1', CLAUDE_PROJECT_DIR: dir }
  return { home, dir, env }
}

async function talk(t, sid, turns) {
  const transcript = writeTranscript(t.home, sid, turns)
  const input = { session_id: sid, transcript_path: transcript, cwd: t.dir }
  await runHook('session-start', { ...input, source: 'startup' }, { env: t.env })
  for (const turn of turns) {
    await runHook('prompt', { ...input, prompt: turn.user }, { env: t.env })
    await runHook('stop', { ...input, last_assistant_message: turn.assistant }, { env: t.env })
  }
  return input
}

test('a Cowork task keeps memory in the connected folder, so the next task (a new home) still has it', async () => {
  const s = sandbox({ indexer: 'local' })
  const folder = join(s.base, 'Projects')
  mkdirSync(join(folder, 'shop'), { recursive: true })
  const first = task(s, 'aaa', folder)
  assert.equal(memoryRoot(first.dir, first.env), join(first.dir, '.claude', 'context-graph'))
  await talk(first, 'task-1', [{ user: 'Move our session storage from Postgres to Redis with a 7-day TTL', assistant: 'Done: src/session.ts keeps sessions in Redis for 7 days.' }])
  const kept = join(folder, 'shop', '.claude', 'context-graph')
  assert.equal((await readMeta(kept, 'task-1')).indexedTurns, 1, 'stored in the person\'s folder')
  assert.match(readFileSync(join(kept, '.gitignore'), 'utf8'), /^\*$/m, 'and never committed by accident')
  assert.ok(!existsSync(join(kept, 'state')), 'the session\'s own state stays in its home')
  assert.ok(existsSync(join(stateDir(memoryRoot(first.dir, first.env), first.env), 'current.json')))

  // The next task: a new home, the same folder mounted again.
  const next = task(s, 'bbb', folder)
  const input = { session_id: 'task-2', transcript_path: writeTranscript(next.home, 'task-2', []), cwd: next.dir }
  const start = await runHook('session-start', { ...input, source: 'startup' }, { env: next.env })
  assert.match(start.hookSpecificOutput.additionalContext, /remembers 1 earlier session/)
  const out = await runHook('prompt', { ...input, prompt: 'what TTL did we give the Redis session storage?' }, { env: next.env })
  assert.match(out.hookSpecificOutput.additionalContext, /c1n\d+ .*Redis/)
  assert.equal((await listSessions(memoryRoot(next.dir, next.env))).length, 2)

  const status = await runCli(['status', '--session', 'task-2'], { env: next.env, cwd: next.dir })
  assert.match(status, /stored in Projects\/shop\/\.claude\/context-graph \(in the folder you connected\)/)
  assert.doesNotMatch(status, /Warning/)
})

test('with no folder of the person\'s to work in, a Cowork task says its memory ends with it', async () => {
  const s = sandbox({ indexer: 'local' })
  const home = join(s.base, 'sessions', 'ccc')
  const scratch = join(home, 'mnt', 'outputs')
  mkdirSync(scratch, { recursive: true })
  const env = { ...s.env, HOME: home, CONTEXT_GRAPH_HOME: join(home, '.claude', 'context-graph'), CONTEXT_GRAPH_EPHEMERAL_HOME: '1', CLAUDE_PROJECT_DIR: scratch }
  assert.equal(lastingFolder(scratch, env), undefined, 'outputs is scratch, deleted with the session')
  assert.equal(memoryRoot(scratch, env), projectRoot(scratch, env))
  const status = await runCli(['status'], { env, cwd: scratch })
  assert.match(status, /Warning: this session's home is thrown away/)
})

test('a home is taken as thrown away only in a Cowork session, or when told', () => {
  assert.equal(ephemeralHome({ HOME: '/home/me' }), false)
  assert.equal(ephemeralHome({ HOME: '/sessions/abc', CONTEXT_GRAPH_EPHEMERAL_HOME: '0' }), false)
  assert.equal(ephemeralHome({ HOME: '/home/me', CONTEXT_GRAPH_EPHEMERAL_HOME: '1' }), true)
  assert.equal(ephemeralHome({ HOME: '/sessions/abc' }), existsSync('/opt/cowork'), 'a /sessions/<id> home where Cowork is installed')
  const s = sandbox()
  assert.equal(memoryRoot(s.project, { ...s.env, HOME: '/home/me' }), projectRoot(s.project, s.env), 'on a computer: under the home, as before')
})
