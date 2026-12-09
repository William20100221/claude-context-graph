// What memory saves and costs (#8).
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { runCli } from '../src/cli.js'
import { counters } from '../src/core/ledger.js'
import { estimateTokens } from '../src/core/text.js'
import { runHook } from '../src/hooks.js'
import { indexSession } from '../src/indexer.js'
import { INSTRUCTIONS } from '../src/mcp.js'
import { CLAUDE_WEIGHTS, TOOL_TOKENS } from '../src/savings.js'
import { readMeta } from '../src/store.js'
import { recall, TOOLS } from '../src/tools.js'
import { fakeModel, sandbox, writeTranscript } from './helpers.js'

const A = [
  { user: 'Move our session storage from Postgres to Redis with a 7-day TTL', assistant: 'Done: src/session.ts keeps sessions in Redis with a 7-day TTL; ioredis handles reconnects.', tools: [{ name: 'Edit', input: { file_path: '/w/src/session.ts' } }] },
  { user: 'Why did the login test fail after that?', assistant: 'The cookie domain was wrong; it must be .shop.test for the test server.' }
]

async function sessionA(s) {
  const transcript = writeTranscript(s.base, 'a', A)
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  await runHook('prompt', { ...input, prompt: A[1].user }, { env: s.env })
  await runHook('stop', input, { env: s.env })
  return readMeta(s.root, 'sess-a')
}

test('an answer that uses a topic shown with its prompt credits that session, once; requests re-read the memory in context', async () => {
  const s = sandbox({ indexer: 'local' })
  const a = await sessionA(s)
  assert.ok(a.archive.tokens > 30)
  const prompt = 'what TTL does the Redis session storage use?'
  const tb = writeTranscript(s.base, 'b', [{ user: prompt, assistant: '', tools: [{ name: 'Read', input: { file_path: '/w/src/session.ts' } }, { name: 'Read', input: { file_path: '/w/src/app.ts' } }] }])
  const input = { session_id: 'sess-b', transcript_path: tb, cwd: s.project }
  const out = await runHook('prompt', { ...input, prompt }, { env: s.env })
  const note = out.hookSpecificOutput.additionalContext
  await runHook('stop', { ...input, last_assistant_message: 'Sessions stay in Redis for 7 days (src/session.ts), with ioredis reconnecting.' }, { env: s.env })
  const b = await readMeta(s.root, 'sess-b')
  const c = counters(b.ledger)
  assert.equal(c.history, a.archive.tokens, 'the whole kept conversation of c1 is what memory stood in for')
  assert.equal(c.used, 1)
  assert.equal(c.sent, estimateTokens(note))
  assert.equal(c.requests, 3, 'two tool calls and the answer')
  assert.equal(c.resent, estimateTokens(note) * 2, 'the note is read again, cached, by the two later requests')
  assert.equal(c.tool, TOOL_TOKENS * 3)
  // Recalling from c1 again does not count it twice.
  await recall(s.root, 'sess-b', { id: 'c1t2' }, s.cfg)
  const again = counters((await readMeta(s.root, 'sess-b')).ledger)
  assert.equal(again.history, a.archive.tokens)
  assert.ok(again.recalled > 0)
  const stats = await runCli(['stats'], { env: { ...s.env, CLAUDE_CODE_SESSION_ID: 'sess-b' } })
  // Two short turns are not worth much: the estimate says so honestly (npm run bench shows real sizes).
  assert.match(stats, /This session \(c2\): (?:saved|cost) about [\d,]+ tokens/)
  assert.match(stats, /memory making 0: indexing \(without a model: free\)/)
  assert.match(stats, /This project \(2 sessions\)/)
})

test('an answer that ignores the topics shown credits nothing; a recall from another session does', async () => {
  const s = sandbox({ indexer: 'local' })
  const a = await sessionA(s)
  const prompt = 'is the Redis session storage TTL configurable?'
  const tb = writeTranscript(s.base, 'b', [{ user: prompt, assistant: '' }])
  const input = { session_id: 'sess-b', transcript_path: tb, cwd: s.project }
  await runHook('prompt', { ...input, prompt }, { env: s.env })
  await runHook('stop', { ...input, last_assistant_message: 'Let me check the configuration file first.' }, { env: s.env })
  assert.equal(counters((await readMeta(s.root, 'sess-b')).ledger).history, 0)
  await recall(s.root, 'sess-b', { id: 'c1n1' }, s.cfg)
  assert.equal(counters((await readMeta(s.root, 'sess-b')).ledger).history, a.archive.tokens)
})

test('the background model\'s indexing is counted as memory making', async () => {
  const s = sandbox()
  const transcript = writeTranscript(s.base, 'a', A)
  await runHook('prompt', { session_id: 'sess-a', transcript_path: transcript, cwd: s.project, prompt: A[1].user }, { env: s.env, start: async () => {} })
  const answer = { summary: 'Redis sessions', nodes: [{ id: null, label: 'Redis session store', gist: '7-day TTL', aliases: [], kind: 'decision', msgs: [0] }], edges: [] }
  await indexSession({ root: s.root, sid: 'sess-a', cfg: s.cfg, call: fakeModel(answer) })
  const c = counters((await readMeta(s.root, 'sess-a')).ledger)
  assert.ok(c.indexIn > 500, 'the builder prompt')
  assert.equal(c.indexOut, estimateTokens(JSON.stringify(answer)))
})

test('the tool definitions cost is measured, not guessed', () => {
  // What the model reads: each tool's name, description and input schema, and the server's instructions.
  const measured = estimateTokens(JSON.stringify(TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })))) + estimateTokens(INSTRUCTIONS)
  assert.ok(Math.abs(TOOL_TOKENS - measured) / measured < 0.1, `TOOL_TOKENS ${TOOL_TOKENS} vs measured ${measured}`)
  assert.deepEqual(CLAUDE_WEIGHTS, { cached: 0.1, output: 5 })
})
