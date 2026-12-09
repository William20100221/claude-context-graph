// Every indexed turn is kept word for word (#6).
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { runCli } from '../src/cli.js'
import { runHook } from '../src/hooks.js'
import { MAX_FAILURES, indexSession } from '../src/indexer.js'
import { readMeta, readMsgs, sessionDir, writeMeta, writeMsgs } from '../src/store.js'
import { recall } from '../src/tools.js'
import { appendTurns, fakeModel, sandbox, writeTranscript } from './helpers.js'

const TURNS = [
  { user: 'Set up the Redis session store with a 7-day TTL', assistant: 'Done: src/session.ts keeps sessions in Redis.', tools: [{ name: 'Edit', input: { file_path: '/w/app/src/session.ts' } }, { name: 'Bash', input: { command: 'npm test\nnpm run lint' } }] },
  { user: 'thanks', assistant: 'You are welcome.' },
  { user: 'my token is ghp_abcdefghijklmnopqrstuvwxyz123456, keep it safe', assistant: 'I will not repeat it.' }
]

test('every indexed turn is kept, masked, and read back when the transcript is gone', async () => {
  const s = sandbox({ indexer: 'local' })
  const transcript = writeTranscript(s.base, 'a', TURNS)
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  await runHook('prompt', { ...input, prompt: TURNS[2].user }, { env: s.env })
  await runHook('stop', input, { env: s.env })
  const msgs = await readMsgs(s.root, 'sess-a')
  assert.deepEqual(Object.keys(msgs.t), ['1', '2', '3'])
  assert.equal(msgs.t['2'].assistant, 'You are welcome.', 'an uncited turn is kept too')
  assert.match(msgs.t['3'].user, /\[redacted github token\]/)
  assert.deepEqual(msgs.t['1'].files, ['/w/app/src/session.ts'])
  assert.deepEqual(msgs.t['1'].commands, ['npm test'])
  const meta = await readMeta(s.root, 'sess-a')
  assert.equal(meta.archive.turns, 3)
  assert.ok(meta.archive.tokens > 20)
  // Claude Code deleted the transcript (30 days by default, or the container went away).
  rmSync(transcript)
  const tb = writeTranscript(s.base, 'b', [{ user: 'hi', assistant: 'hello' }])
  await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: s.project, prompt: 'hi' }, { env: s.env })
  const turn = await recall(s.root, 'sess-b', { id: 'c1t2' }, s.cfg)
  assert.match(turn.text, /You are welcome/)
  const first = await recall(s.root, 'sess-b', { id: 'c1t1' }, s.cfg)
  assert.match(first.text, /files changed: \/w\/app\/src\/session\.ts/)
  assert.match(first.text, /commands run:\n- npm test/)
  assert.match(await runCli(['status'], { env: { ...s.env, CLAUDE_CODE_SESSION_ID: 'sess-b' } }), /3 turns kept word for word/)
})

test('a span the model passes over is still kept word for word', async () => {
  const s = sandbox()
  const transcript = writeTranscript(s.base, 'a', TURNS)
  await runHook('prompt', { session_id: 'sess-a', transcript_path: transcript, cwd: s.project, prompt: 'x' }, { env: s.env })
  const bad = fakeModel(() => 'no JSON here')
  for (let i = 0; i < MAX_FAILURES; i++) await indexSession({ root: s.root, sid: 'sess-a', cfg: s.cfg, call: bad })
  const meta = await readMeta(s.root, 'sess-a')
  assert.deepEqual(meta.skippedSpans, [[1, 3]])
  assert.deepEqual(Object.keys((await readMsgs(s.root, 'sess-a')).t), ['1', '2', '3'])
})

test('turns typed while memory was off are never kept', async () => {
  const s = sandbox({ indexer: 'local' })
  const transcript = writeTranscript(s.base, 'a', [TURNS[0]])
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  const env = { ...s.env, CLAUDE_CODE_SESSION_ID: 'sess-a' }
  await runHook('prompt', { ...input, prompt: TURNS[0].user }, { env: s.env })
  await runHook('stop', input, { env: s.env })
  await runCli(['off'], { env })
  appendTurns(transcript, [{ user: 'my bank PIN is 4455', assistant: 'ok' }])
  await runHook('stop', input, { env: s.env })
  await runCli(['on'], { env })
  appendTurns(transcript, [{ user: 'back to the Redis session store', assistant: 'ok' }])
  await runHook('stop', input, { env: s.env })
  const msgs = await readMsgs(s.root, 'sess-a')
  assert.deepEqual(Object.keys(msgs.t), ['1', '3'])
  assert.doesNotMatch(readFileSync(join(sessionDir(s.root, 'sess-a'), 'turns.jsonl'), 'utf8'), /4455/)
  // Forget empties the archive.
  await runCli(['forget'], { env })
  assert.deepEqual((await readMsgs(s.root, 'sess-a')).t, {})
})

test('a session an older version indexed keeps the rest of its indexed turns once; its msgs.json is still read', async () => {
  const s = sandbox({ indexer: 'local' })
  const transcript = writeTranscript(s.base, 'a', TURNS)
  await runHook('prompt', { session_id: 'sess-a', transcript_path: transcript, cwd: s.project, prompt: 'x' }, { env: s.env })
  // As 1.x left it: three turns indexed, only the cited one stored, in msgs.json.
  const meta = await readMeta(s.root, 'sess-a')
  await writeMeta(s.root, 'sess-a', { ...meta, indexedTurns: 3, cid: 1 })
  writeFileSync(join(sessionDir(s.root, 'sess-a'), 'msgs.json'), JSON.stringify({ v: 1, t: { 1: { at: 'x', user: 'Set up the Redis session store with a 7-day TTL', assistant: 'Done.' } } }))
  appendTurns(transcript, [{ user: 'one more question about Redis eviction', assistant: 'allkeys-lru' }])
  await indexSession({ root: s.root, sid: 'sess-a', cfg: s.cfg, mode: 'local' })
  const msgs = await readMsgs(s.root, 'sess-a')
  assert.deepEqual(Object.keys(msgs.t), ['1', '2', '3', '4'])
  assert.equal(msgs.t['1'].assistant, 'Done.', 'what 1.x stored stays')
  assert.equal((await readMeta(s.root, 'sess-a')).archive.turns, 4)
  // Rewriting folds msgs.json into turns.jsonl.
  await writeMsgs(s.root, 'sess-a', msgs)
  assert.deepEqual(Object.keys((await readMsgs(s.root, 'sess-a')).t), ['1', '2', '3', '4'])
})
