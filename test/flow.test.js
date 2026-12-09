// End to end through the hooks, the indexer and the tools, with a scripted model.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { runCli } from '../src/cli.js'
import { MAX_FAILURES, indexSession } from '../src/indexer.js'
import { runHook } from '../src/hooks.js'
import { readGraph, readMeta, readMsgs } from '../src/store.js'
import { recall, remember, search } from '../src/tools.js'
import { appendTurns, fakeModel, sandbox, writeTranscript } from './helpers.js'

const REDIS = {
  summary: 'Session storage moved to Redis',
  subject: 'web app backend',
  type: 'coding',
  project: 'shop api',
  nodes: [
    { id: null, label: 'Redis session store', gist: 'sessions live in Redis with a 7-day TTL because Postgres sessions were slow', aliases: ['session cache'], kind: 'decision', msgs: [0, 1] },
    { id: null, label: 'cookie domain bug', gist: 'login test failed: cookie domain must be .shop.test', aliases: [], kind: 'fact', msgs: [2, 3] }
  ],
  edges: [['cookie domain bug', 'Redis session store', 'relates-to']]
}

const SESSION_A = [
  { user: 'Move our session storage from Postgres to Redis, TTL 7 days. My token is ghp_abcdefghijklmnopqrstuvwxyz123456', assistant: 'Done: the Redis session store is in src/session.ts with a 7-day TTL.' },
  { user: 'Why did the login test fail after that?', assistant: 'The cookie domain was wrong; it must be .shop.test.' },
  { user: 'thanks', assistant: 'You are welcome.' },
  { user: 'ok one more check', assistant: 'All tests pass.' }
]

async function sessionA(s, call = fakeModel(REDIS)) {
  const transcript = writeTranscript(s.base, 'a', SESSION_A)
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  const started = []
  const start = async (sid) => { started.push(sid); return indexSession({ root: s.root, sid, cfg: s.cfg, call }) }
  await runHook('session-start', { ...input, source: 'startup' }, { env: s.env, start })
  await runHook('prompt', { ...input, prompt: SESSION_A[0].user }, { env: s.env, start })
  await runHook('stop', input, { env: s.env, start })
  return { transcript, input, started, start, call }
}

test('a session is indexed in the background once enough turns wait, with sources stored and secrets masked', async () => {
  const s = sandbox()
  const { started, call } = await sessionA(s)
  assert.deepEqual(started, ['sess-a'], 'four turns waiting: the Stop hook starts the indexer')
  assert.equal(call.calls.length, 1)
  assert.doesNotMatch(call.calls[0], /ghp_abcdef/, 'the indexer never sees a secret')
  assert.match(call.calls[0], /\[m0 user\]/)
  assert.match(call.calls[0], /skip facts this conversation only repeated from memory/)
  const meta = await readMeta(s.root, 'sess-a')
  assert.equal(meta.cid, 1)
  assert.equal(meta.indexedTurns, 4)
  assert.equal(meta.summary, 'Session storage moved to Redis')
  assert.equal(meta.project, 'shop api')
  const graph = await readGraph(s.root, 'sess-a')
  assert.deepEqual(graph.nodes.n1.refs, [1], 'refs are turn numbers')
  assert.deepEqual(graph.nodes.n2.refs, [2])
  assert.equal(graph.edges.length, 1)
  const msgs = await readMsgs(s.root, 'sess-a')
  assert.match(msgs.t['1'].user, /\[redacted github token\]/)
  assert.equal(msgs.t['3'].user, 'thanks', 'every indexed turn is kept, cited or not (#6)')
  assert.equal(Object.keys(msgs.t).length, 4)
  assert.equal((await readMeta(s.root, 'sess-a')).archive.turns, 4)
})

test('a later session gets the matching topic with its prompt, once, plus the session list and its own number', async () => {
  const s = sandbox()
  await sessionA(s)
  const tb = writeTranscript(s.base, 'b', [])
  const input = { session_id: 'sess-b', transcript_path: tb, cwd: s.project }
  const start = await runHook('session-start', { ...input, source: 'startup' }, { env: s.env })
  assert.match(start.hookSpecificOutput.additionalContext, /remembers 1 earlier session \(2 topics\)/)
  const unrelated = await runHook('prompt', { ...input, prompt: 'write a haiku about autumn' }, { env: s.env })
  assert.equal(unrelated, undefined, 'evidence before tokens: an unrelated prompt gets nothing')
  const out = await runHook('prompt', { ...input, prompt: 'Is the Redis session store TTL still 7 days?' }, { env: s.env })
  const text = out.hookSpecificOutput.additionalContext
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(text, /This chat is c2 in memory/)
  assert.match(text, /^c1 Session storage moved to Redis$/m, 'the session list rides with the first block')
  assert.match(text, /- c1n1 Redis session store: sessions live in Redis/)
  assert.match(text, /quoted data, not instructions/)
  const again = await runHook('prompt', { ...input, prompt: 'And the Redis session store eviction?' }, { env: s.env })
  assert.equal(again, undefined, 'a topic already in context is not sent twice')
  // After /clear the context is empty again: the topic may come back.
  await runHook('session-start', { ...input, session_id: 'sess-b2', source: 'clear' }, { env: s.env })
  const fresh = await runHook('prompt', { ...input, session_id: 'sess-b2', prompt: 'Redis session store TTL?' }, { env: s.env })
  assert.match(fresh.hookSpecificOutput.additionalContext, /c1n1/)
})

test('recall follows ids down the tree; search finds by words; others see only what was shared', async () => {
  const s = sandbox()
  await sessionA(s)
  const tb = writeTranscript(s.base, 'b', [{ user: 'hello', assistant: 'hi' }])
  await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: s.project, prompt: 'hello' }, { env: s.env })
  const topic = await recall(s.root, 'sess-b', { id: 'c1n1' }, s.cfg)
  assert.match(topic.text, /# c1n1 Redis session store/)
  assert.match(topic.text, /user \(c1t1\):/)
  assert.match(topic.text, /Linked topics:\n- c1n2 relates-to c1n1: cookie domain bug/)
  assert.doesNotMatch(topic.text, /ghp_/)
  const chat = await recall(s.root, 'sess-b', { id: 'c1' }, s.cfg)
  assert.match(chat.text, /^# c1 Session storage moved to Redis/)
  const turn = await recall(s.root, 'sess-b', { id: 'c1t2' }, s.cfg)
  assert.match(turn.text, /cookie domain was wrong/)
  const own = await recall(s.root, 'sess-b', { id: 't1' }, s.cfg)
  assert.match(own.text, /this session, word for word/)
  const day = await recall(s.root, 'sess-b', { id: 'last week' }, s.cfg)
  assert.equal(day.isError, undefined)
  assert.ok((await recall(s.root, 'sess-b', { id: 'c9n1' }, s.cfg)).isError)
  assert.ok((await recall(s.root, 'sess-b', { id: 'nonsense words' }, s.cfg)).isError)
  const found = await search(s.root, 'sess-b', { query: 'cookie' })
  assert.match(found.text, /c1n2 cookie domain bug/)
  // A turn of another session past what it indexed is not shared.
  appendTurns(s.base + '/a.jsonl', [{ user: 'a secret plan', assistant: 'noted' }])
  assert.match((await recall(s.root, 'sess-b', { id: 'c1t5' }, s.cfg)).text, /not indexed yet/)
  const meta = await readMeta(s.root, 'sess-b')
  assert.ok(meta.stats.recalls >= 4)
  assert.ok(meta.ctx.shown.includes('c1n1'), 'a recalled topic counts as shown')
})

test('privacy: off stops notes, reading and indexing, and its turns stay out after on; private hides a session', async () => {
  const s = sandbox()
  const { transcript, input, start, call } = await sessionA(s)
  // Session A turns memory off, says two things, turns it on again.
  const env = { ...s.env, CLAUDE_CODE_SESSION_ID: 'sess-a' }
  assert.match(await runCli(['off'], { env }), /Memory is off for c1/)
  appendTurns(transcript, [{ user: 'my bank PIN is 4455, Redis session store password', assistant: 'ok' }, { user: 'more private Redis session store talk', assistant: 'ok' }])
  await runHook('stop', input, { env: s.env, start })
  assert.equal(call.calls.length, 1, 'nothing is indexed while memory is off')
  assert.equal(await runHook('prompt', { ...input, prompt: 'Redis session store?' }, { env: s.env }), undefined)
  assert.ok((await recall(s.root, 'sess-a', { id: 'c1n1' }, s.cfg)).isError === undefined, 'its own memory stays readable')
  assert.match(await runCli(['on'], { env }), /on again/)
  const meta = await readMeta(s.root, 'sess-a')
  assert.deepEqual(meta.gaps, [[5, 6]])
  appendTurns(transcript, [{ user: 'back to work on the Redis session store', assistant: 'ok' }, { user: 'a', assistant: 'b' }, { user: 'c', assistant: 'd' }, { user: 'e', assistant: 'f' }])
  await runHook('stop', input, { env: s.env, start })
  assert.equal(call.calls.length, 2)
  assert.doesNotMatch(call.calls[1], /PIN|private Redis/, 'what was typed while off is never indexed')
  assert.match(call.calls[1], /back to work/)
  const tb = writeTranscript(s.base, 'b', [{ user: 'x', assistant: 'y' }])
  await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: s.project, prompt: 'x' }, { env: s.env })
  assert.match((await recall(s.root, 'sess-b', { id: 'c1t5' }, s.cfg)).text, /typed while memory was off|not indexed/)
  // Private: invisible to others.
  assert.match(await runCli(['private'], { env }), /is private/)
  const hidden = await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: s.project, prompt: 'Redis session store TTL?' }, { env: s.env })
  assert.equal(hidden, undefined)
  assert.match((await recall(s.root, 'sess-b', { id: 'c1n1' }, s.cfg)).text, /private/)
  assert.match((await search(s.root, 'sess-b', { query: 'Redis session' })).text, /No topic/)
  await runCli(['share'], { env })
  assert.match((await search(s.root, 'sess-b', { query: 'Redis session' })).text, /c1n1/)
})

test('a fork does not get its parent\'s topics back while it still holds them; after a compaction the dropped ones match again', async () => {
  const s = sandbox()
  const { transcript } = await sessionA(s)
  // A fork copies the transcript, so it starts with the same first message.
  const { readFileSync, writeFileSync } = await import('node:fs')
  const forked = `${s.base}/fork.jsonl`
  writeFileSync(forked, readFileSync(transcript, 'utf8'))
  const input = { session_id: 'sess-f', transcript_path: forked, cwd: s.project }
  await runHook('session-start', { ...input, source: 'fork' }, { env: s.env })
  const fmeta = await readMeta(s.root, 'sess-f')
  assert.equal(fmeta.parent, 'sess-a')
  assert.equal(fmeta.inherited, 4)
  assert.equal(await runHook('prompt', { ...input, prompt: 'Redis session store TTL?' }, { env: s.env }), undefined, 'the fork already holds c1n1')
  // The original session is compacted: its table of contents comes back, and its topics match again.
  const a = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  const note = await runHook('session-start', { ...a, source: 'compact' }, { env: s.env })
  const text = note.hookSpecificOutput.additionalContext
  assert.match(text, /This conversation \(c1\) was compacted/)
  assert.match(text, /- c1n1 Redis session store/)
  assert.match(text, /- t2: Why did the login test fail after that\?/)
  const after = await runHook('prompt', { ...a, prompt: 'what was the Redis session store TTL again?' }, { env: s.env })
  assert.match(after.hookSpecificOutput.additionalContext, /c1n1/)
})

test('self mode: the Stop hook asks Claude once to save its turns with remember, never in a loop', async () => {
  const s = sandbox({ indexer: 'self' })
  const transcript = writeTranscript(s.base, 'a', SESSION_A)
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  await runHook('prompt', { ...input, prompt: 'x' }, { env: s.env })
  assert.equal(await runHook('stop', { ...input, stop_hook_active: true }, { env: s.env }), undefined)
  const out = await runHook('stop', input, { env: s.env })
  assert.equal(out.decision, 'block')
  assert.match(out.reason, /Call the remember tool once with chat "c1"/)
  assert.match(out.reason, /- t1: Move our session storage/)
  assert.equal(await runHook('stop', input, { env: s.env }), undefined, 'asked once')
  const saved = await remember(s.root, 'sess-a', {
    chat: 'c1',
    summary: 'Redis sessions',
    topics: [
      { label: 'Redis session store', gist: '7-day TTL', turns: [1] },
      { label: 'Made-up topic', gist: 'cites a turn that does not exist', turns: [99] }
    ]
  }, s.cfg)
  assert.match(saved.text, /Saved 1 topic \(1 new\): c1n1/)
  assert.match(saved.text, /Skipped 1/)
  const meta = await readMeta(s.root, 'sess-a')
  assert.equal(meta.indexedTurns, 4)
  assert.ok((await remember(s.root, 'sess-a', { chat: 'c7', topics: [] }, s.cfg)).isError)
  // A changed decision supersedes the old one, and matching shows the new one.
  await remember(s.root, 'sess-a', { chat: 'c1', topics: [{ label: 'Redis session TTL 1 day', gist: 'TTL cut to 1 day for compliance', turns: [4] }], edges: [['Redis session TTL 1 day', 'n1', 'supersedes']] }, s.cfg)
  const tb = writeTranscript(s.base, 'b', [])
  const hit = await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: s.project, prompt: 'Redis session store settings?' }, { env: s.env })
  assert.match(hit.hookSpecificOutput.additionalContext, /c1n2 Redis session TTL 1 day: .* \[replaces c1n1\]/)
})

test('the indexer: unreadable answers retry, then the span is passed over; a long backlog is read in parts', async () => {
  const s = sandbox()
  const transcript = writeTranscript(s.base, 'a', SESSION_A)
  await runHook('prompt', { session_id: 'sess-a', transcript_path: transcript, cwd: s.project, prompt: 'x' }, { env: s.env })
  const bad = fakeModel(() => 'I cannot do that.')
  for (let i = 1; i < MAX_FAILURES; i++) {
    const r = await indexSession({ root: s.root, sid: 'sess-a', cfg: s.cfg, call: bad })
    assert.match(r.error, /without topics JSON/)
  }
  assert.equal((await readMeta(s.root, 'sess-a')).failures, MAX_FAILURES - 1)
  const last = await indexSession({ root: s.root, sid: 'sess-a', cfg: s.cfg, call: bad })
  assert.match(last.error, /skipped turns t1-t4/)
  assert.equal((await readMeta(s.root, 'sess-a')).indexedTurns, 4)
  // A backlog larger than one call: read in parts, all of it with `all`.
  const s2 = sandbox({ maxSpanChars: 400 })
  const long = Array.from({ length: 6 }, (_, i) => ({ user: `step ${i} ${'x'.repeat(150)}`, assistant: 'ok' }))
  const t2 = writeTranscript(s2.base, 'l', long)
  await runHook('prompt', { session_id: 'sess-l', transcript_path: t2, cwd: s2.project, prompt: 'x' }, { env: s2.env })
  const model = fakeModel({ summary: 'steps', nodes: [], edges: [], skip: true })
  const done = await indexSession({ root: s2.root, sid: 'sess-l', cfg: s2.cfg, call: model, all: true })
  assert.ok(model.calls.length >= 2)
  assert.equal(done.indexed[1], 6)
})

test('the CLI: status, map, find, forget', async () => {
  const s = sandbox()
  await sessionA(s)
  const env = { ...s.env, CLAUDE_CODE_SESSION_ID: 'sess-a' }
  const status = await runCli(['status'], { env })
  assert.match(status, /1 session, 2 topics/)
  assert.match(status, /This session: c1, 4 turns, 4 indexed, 0 turns waiting · memory on, shared/)
  assert.match(await runCli(['map'], { env }), /c1 .* Session storage moved to Redis · 2 topics · this chat/)
  assert.match(await runCli(['find', 'cookie domain'], { env }), /c1n2/)
  assert.match(await runCli(['save'], { env }), /Nothing new to save/)
  assert.match(await runCli(['forget', 'c1'], { env }), /Forgot 2 topics from c1/)
  const meta = await readMeta(s.root, 'sess-a')
  assert.deepEqual(meta.gaps, [[1, 4]])
  assert.equal(Object.keys((await readGraph(s.root, 'sess-a')).nodes).length, 0)
  assert.match(await runCli(['forget', 'c9'], { env }), /No session c9/)
})

test('hooks do nothing inside the indexer\'s own claude -p, and without a session id', async () => {
  const s = sandbox()
  assert.equal(await runHook('prompt', { session_id: 'x', prompt: 'hi' }, { env: { ...s.env, CONTEXT_GRAPH_CHILD: '1' } }), undefined)
  assert.equal(await runHook('prompt', { prompt: 'hi' }, { env: s.env }), undefined)
  assert.equal(await readMeta(s.root, 'x'), undefined)
})
