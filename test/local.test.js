// Indexing without a model (#4), the journal of prompts and answers (#10) and thread markup (#11).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { runCli } from '../src/cli.js'
import { runHook } from '../src/hooks.js'
import { chooseIndexer, indexSession, readIndexerState } from '../src/indexer.js'
import { answerLead, labelOf, localIndex, notableCommands, sentences, shortPath } from '../src/local-indexer.js'
import { readGraph, readMeta, readMsgs } from '../src/store.js'
import { recall, search } from '../src/tools.js'
import { humanTurns, promptText, promptTurnText, turnsWithAnswers } from '../src/transcript.js'
import { answerTurns, journalTurns, readJournal } from '../src/turns.js'
import { appendTurns, fakeModel, sandbox, writeTranscript } from './helpers.js'

const labels = (graph) => Object.values(graph.nodes).map((n) => n.label)

test('labels are the content words a later message would use; narration never becomes a gist', () => {
  assert.equal(labelOf('Can you move our session storage from Postgres to Redis, TTL 7 days?'), 'move session storage Postgres Redis TTL')
  assert.equal(labelOf('thanks!'), '')
  assert.equal(labelOf('ok go on'), '')
  assert.deepEqual(sentences('Done.\n\n- **Fixed** the race in `signOut`.\n```js\nconst x = 1\n```\nNext step: ship 0.4.2.'), ['Fixed the race in signOut.', 'Next step: ship 0.4.2.'])
  assert.equal(answerLead('Let me check the file.\n\nHere is what I changed:\n\nThe cookie domain must be .shop.test, so the login test passes.'), 'The cookie domain must be .shop.test, so the login test passes.')
  assert.equal(shortPath('/home/me/app/src/session.ts', '/home/me/app'), 'src/session.ts')
  assert.equal(shortPath('C:\\Projects\\App\\src\\main.js', 'c:\\projects\\app'), 'src/main.js')
})

test('commands worth remembering: tests and builds by name, commits by message, issues and PRs by title', () => {
  assert.deepEqual(notableCommands('cd /home/me/app && npm test 2>&1 | tail -5').map((c) => c.label), ['npm test'])
  assert.deepEqual(notableCommands('ls -la && cat x.js && grep -n foo src'), [])
  const commit = notableCommands(`git add -A && git commit -q -m "$(cat <<'EOF'\nKeep a damaged state.json as state.json.broken\n\nFixes #4\nEOF\n)"`)
  assert.deepEqual(commit.map((c) => c.label), ['commit: Keep a damaged state.json as state.json.broken'])
  const issue = notableCommands(`gh api repos/me/app/issues -f title='Calendar sign-out restores events' -F body=@/tmp/b.md`)
  assert.deepEqual(issue.map((c) => c.label), ['issue: Calendar sign-out restores events'])
})

test('a span of turns becomes requests, files, commands and decisions, linked; trivial prompts file nothing', () => {
  const turns = [
    { turn: 1, user: 'Move our session storage from Postgres to Redis, TTL 7 days.', final: 'Done: the Redis session store is in src/session.ts with a 7-day TTL. We\'ll use ioredis instead of node-redis.', assistant: '', files: ['/w/app/src/session.ts'], commands: ['npm test'] },
    { turn: 2, user: 'thanks', final: 'You are welcome.', assistant: '', files: [], commands: [] },
    { turn: 3, user: 'Why did the login test fail after that?', final: 'The cookie domain was wrong; it must be .shop.test.', assistant: '', files: ['/w/app/src/session.ts'], commands: [] },
    { turn: 4, user: 'I prefer pnpm over npm in all my repos. What is left to do?', final: 'Next step: add a test for the TTL expiry.', assistant: '', files: [], commands: [] }
  ]
  const out = localIndex({ turns, cwd: '/w/app' })
  const by = Object.fromEntries(out.nodes.map((n) => [n.label, n]))
  const request = by['Move session storage Postgres Redis TTL']
  assert.ok(request, `the request; labels: ${Object.keys(by).join(' | ')}`)
  assert.match(request.gist, /→ Done: the Redis session store is in src\/session\.ts/)
  assert.equal(request.kind, 'task')
  assert.deepEqual(by['src/session.ts'].msgs, [1, 3], 'one topic per file, every turn that changed it')
  assert.match(by['src/session.ts'].gist, /changed in t1, t3/)
  assert.ok(by['src/session.ts'].aliases.includes('session.ts'))
  assert.ok(by['npm test'])
  assert.ok(out.nodes.some((n) => n.kind === 'decision' && /ioredis/.test(n.gist)), 'a decision from the answer')
  assert.ok(out.nodes.some((n) => n.kind === 'fact' && /pnpm/.test(n.gist)), 'a fact the person states (here the request itself)')
  assert.ok(out.nodes.some((n) => n.kind === 'task' && /TTL expiry/.test(n.gist)), 'a task left')
  assert.ok(!out.nodes.some((n) => n.msgs.includes(2)), '"thanks" files nothing')
  assert.ok(out.edges.some(([a, b, r]) => a === 'src/session.ts' && b === 'Move session storage Postgres Redis TTL' && r === 'relates-to'))
  assert.equal(out.summary, 'Move our session storage from Postgres to Redis, TTL 7 days.')
  assert.equal(out.type, 'coding')
  assert.equal(out.project, 'app')
  assert.equal(localIndex({ turns: [turns[1]] }).skip, true)
})

test('auto indexes locally in cloud sessions, without the CLI and for a day after a sign-in error', () => {
  const cfg = { indexer: 'auto', indexCommand: null }
  assert.equal(chooseIndexer(cfg, { CLAUDE_CODE_REMOTE: 'true', PATH: '' }).mode, 'local')
  assert.match(chooseIndexer(cfg, { CLAUDE_CODE_REMOTE: 'true' }).reason, /cloud session/)
  assert.equal(chooseIndexer(cfg, { PATH: '' }).mode, 'local')
  assert.equal(chooseIndexer({ ...cfg, indexer: 'haiku' }, { CLAUDE_CODE_REMOTE: 'true' }).mode, 'haiku', 'an explicit setting wins')
  assert.equal(chooseIndexer({ ...cfg, indexer: 'self' }, {}).mode, 'self')
  // With claude on PATH: Haiku, unless it failed to sign in less than a day ago.
  const { base } = sandbox()
  const bin = join(base, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude'), '')
  const withCli = { PATH: bin }
  assert.equal(chooseIndexer(cfg, withCli).mode, 'haiku')
  const recent = { signInFailedAt: new Date(Date.now() - 3600000).toISOString(), signInError: 'not signed in' }
  const old = { signInFailedAt: new Date(Date.now() - 3 * 86400000).toISOString() }
  assert.equal(chooseIndexer(cfg, withCli, recent).mode, 'local')
  assert.match(chooseIndexer(cfg, withCli, recent).reason, /could not sign in/)
  assert.equal(chooseIndexer(cfg, withCli, old).mode, 'haiku', 'a day later it tries again')
})

test('a model call that cannot sign in indexes the span locally at once and remembers why', async () => {
  const s = sandbox({ indexer: 'auto' })
  const transcript = writeTranscript(s.base, 'a', [
    { user: 'Set up the Redis session store with a 7-day TTL', assistant: 'Done: src/session.ts uses Redis now.', tools: [{ name: 'Edit', input: { file_path: join(s.project, 'src/session.ts') } }] }
  ])
  await runHook('prompt', { session_id: 'sess-a', transcript_path: transcript, cwd: s.project, prompt: 'Set up the Redis session store with a 7-day TTL' }, { env: s.env, start: async () => {} })
  const call = async () => { throw new Error('claude -p failed (1): Authentication error · Claude Code isn\'t signed in inside this container, so a retry won\'t help') }
  const result = await indexSession({ root: s.root, sid: 'sess-a', cfg: { ...s.cfg, indexer: 'auto' }, call, mode: 'haiku' })
  assert.equal(result.mode, 'local')
  assert.deepEqual(result.indexed, [1, 1])
  assert.ok(labels(await readGraph(s.root, 'sess-a')).includes('src/session.ts'))
  assert.match(readIndexerState(s.root).signInError, /signed in/)
  const meta = await readMeta(s.root, 'sess-a')
  assert.equal(meta.indexedBy, 'local')
  assert.equal(meta.lastError, undefined)
})

test('local mode indexes every turn inside the Stop hook, with the final answer the transcript does not hold yet (#10)', async () => {
  const s = sandbox({ indexer: 'local' })
  const transcript = writeTranscript(s.base, 'a', [{ user: 'Why did the login test fail after the Redis move?', assistant: 'Let me look at the test output.' }])
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  await runHook('prompt', { ...input, prompt: 'Why did the login test fail after the Redis move?' }, { env: s.env })
  // Stop runs before Claude Code has written the final answer to the transcript.
  await runHook('stop', { ...input, last_assistant_message: 'The cookie domain was wrong: it must be .shop.test, so I changed the cookie config.' }, { env: s.env })
  const meta = await readMeta(s.root, 'sess-a')
  assert.equal(meta.indexedTurns, 1)
  const graph = await readGraph(s.root, 'sess-a')
  const request = Object.values(graph.nodes).find((n) => n.label === 'login test fail Redis move')
  assert.ok(request, labels(graph).join(' | '))
  assert.match(request.gist, /cookie domain was wrong/, 'the gist has the answer from last_assistant_message')
  assert.match((await readMsgs(s.root, 'sess-a')).t['1'].assistant, /must be \.shop\.test/)
  // A later session finds it by its words.
  const tb = writeTranscript(s.base, 'b', [])
  const out = await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: s.project, prompt: 'the login test fails again after the Redis change' }, { env: s.env })
  assert.match(out.hookSpecificOutput.additionalContext, /c1n\d+ login test fail Redis move/)
})

test('with no transcript file, the prompts and answers the hooks saw are the turns (#10)', async () => {
  const s = sandbox({ indexer: 'local' })
  const input = { session_id: 'sess-j', transcript_path: join(s.base, 'missing.jsonl'), cwd: s.project }
  await runHook('prompt', { ...input, prompt: 'Add dark mode to the settings page' }, { env: s.env })
  await runHook('stop', { ...input, last_assistant_message: 'Done: dark mode lives in settings.css behind a prefers-color-scheme query.' }, { env: s.env })
  await runHook('prompt', { ...input, prompt: '/context-graph:status' }, { env: s.env })
  await runHook('stop', { ...input, last_assistant_message: 'context-graph memory for …' }, { env: s.env })
  await runHook('prompt', { ...input, prompt: 'Which file has the dark mode colours?' }, { env: s.env })
  await runHook('stop', { ...input, last_assistant_message: 'They are in settings.css.' }, { env: s.env })
  const jturns = journalTurns(await readJournal(s.root, 'sess-j'))
  assert.deepEqual(jturns.map((t) => [t.turn, t.answer]), [[1, 'Done: dark mode lives in settings.css behind a prefers-color-scheme query.'], [2, 'They are in settings.css.']], 'a slash command is no turn, and its answer goes nowhere')
  const meta = await readMeta(s.root, 'sess-j')
  assert.equal(meta.indexedTurns, 2)
  assert.equal(meta.title, 'Add dark mode to the settings page')
  const graph = await readGraph(s.root, 'sess-j')
  assert.ok(labels(graph).includes('dark mode settings page'), labels(graph).join(' | '))
  const own = await recall(s.root, 'sess-j', { id: 't1' }, s.cfg)
  assert.match(own.text, /prefers-color-scheme/, 'a turn is recalled from what was stored')
})

test('memory off: the answer of a turn typed while off is never written down', async () => {
  const s = sandbox({ indexer: 'local' })
  const transcript = writeTranscript(s.base, 'a', [{ user: 'first topic about Redis caching', assistant: 'ok' }])
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  await runHook('prompt', { ...input, prompt: 'first topic about Redis caching' }, { env: s.env })
  await runHook('stop', { ...input, last_assistant_message: 'ok' }, { env: s.env })
  await runCli(['off'], { env: { ...s.env, CLAUDE_CODE_SESSION_ID: 'sess-a' } })
  appendTurns(transcript, [{ user: 'my bank PIN is 4455', assistant: 'noted' }])
  await runHook('prompt', { ...input, prompt: 'my bank PIN is 4455' }, { env: s.env })
  await runHook('stop', { ...input, last_assistant_message: 'noted, PIN 4455' }, { env: s.env })
  const raw = readFileSync(join(s.root, 'sessions', 'sess-a', 'journal.jsonl'), 'utf8')
  assert.doesNotMatch(raw, /4455/)
  assert.equal((await readMeta(s.root, 'sess-a')).indexedTurns, 1)
})

test('a Claude project thread\'s markup: only the person\'s words are the prompt (#11)', async () => {
  const wake = '<wake reason="mention" current-time="2026-12-09T09:00:00Z">\n  <project id="chan_1" type="project">\n    <thread ts="cmsg_A">\n      <message trigger="false" from="human" author="W" id="cmsg_B">older context</message>\n      <message trigger="true" from="human" trust="principal" author="W" id="cmsg_C">Is the Redis session store TTL still 7 days &amp; why?</message>\n    </thread>\n  </project>\n</wake>'
  assert.equal(promptText(wake), 'Is the Redis session store TTL still 7 days & why?')
  assert.equal(promptTurnText('<wake reason="pr_event" current-time="2026-12-09T09:00:00Z"></wake>'), undefined, 'an event with no words is no turn')
  assert.equal(promptText('<coordinator-relay><relay from="coordinator"><cited author="user">fix the export button</cited><note>Safari only.</note></relay></coordinator-relay>'), 'fix the export button\n\nSafari only.')
  assert.equal(promptText('<div>my own html</div>'), '<div>my own html</div>', 'markup the person wrote stays as it is')
  assert.deepEqual(humanTurns([{ type: 'user', message: { content: wake } }]).map((t) => t.text), ['Is the Redis session store TTL still 7 days & why?'])
  // In a hook: no time-range block from the wrapper's timestamp, and matching reads only the words.
  const s = sandbox({ indexer: 'local' })
  const ta = writeTranscript(s.base, 'a', [{ user: 'Set up the Redis session store with a 7-day TTL', assistant: 'Done: sessions live in Redis with a 7-day TTL.' }])
  await runHook('prompt', { session_id: 'sess-a', transcript_path: ta, cwd: s.project, prompt: 'Set up the Redis session store with a 7-day TTL' }, { env: s.env })
  await runHook('stop', { session_id: 'sess-a', transcript_path: ta, cwd: s.project }, { env: s.env })
  const tb = writeTranscript(s.base, 'b', [])
  const event = await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: s.project, prompt: '<wake reason="scheduled" current-time="2026-11-20T10:00:00Z"></wake>' }, { env: s.env })
  assert.equal(event, undefined)
  const out = await runHook('prompt', { session_id: 'sess-b', transcript_path: tb, cwd: s.project, prompt: wake }, { env: s.env })
  assert.match(out.hookSpecificOutput.additionalContext, /Redis session store/)
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /2026-12-09/)
})

test('turns carry the files Claude changed, the files it read, its commands and its final answer', () => {
  const { base } = sandbox()
  const path = writeTranscript(base, 't', [{
    user: 'Fix the cookie domain',
    assistant: 'Fixed: the cookie domain is .shop.test now.',
    tools: [
      { name: 'Read', input: { file_path: '/w/app/src/cookie.ts' } },
      { name: 'Edit', input: { file_path: '/w/app/src/session.ts' } },
      { name: 'Bash', input: { command: 'npm test' } }
    ]
  }])
  const { readTranscript } = { readTranscript: (p) => readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) }
  const [t] = turnsWithAnswers(readTranscript(path))
  assert.deepEqual(t.files, ['/w/app/src/session.ts'])
  assert.deepEqual(t.reads, ['/w/app/src/cookie.ts'])
  assert.deepEqual(t.commands, ['npm test'])
  assert.equal(t.final, 'Fixed: the cookie domain is .shop.test now.')
})

test('the journal fills in an answer only for the turn whose prompt it saw', async () => {
  const s = sandbox({ indexer: 'local' })
  const transcript = writeTranscript(s.base, 'a', [{ user: 'same words', assistant: 'first answer' }, { user: 'same words', assistant: '' }])
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  await runHook('prompt', { ...input, prompt: 'same words' }, { env: s.env })
  await runHook('stop', { ...input, last_assistant_message: 'second answer' }, { env: s.env })
  const turns = await answerTurns(s.root, 'sess-a', transcript)
  assert.equal(turns[0].final, 'first answer')
  assert.equal(turns[1].final, 'second answer', 'the newest prompt with those words gets the newest answer')
  assert.ok(existsSync(join(s.root, 'sessions', 'sess-a', 'journal.jsonl')))
  assert.match((await search(s.root, 'sess-a', { query: 'same words' })).text, /No topic|matching/)
})

test('the indexer that runs is shown in status, with the reason', async () => {
  const s = sandbox({ indexer: 'local' })
  const env = { ...s.env, CLAUDE_CODE_SESSION_ID: 'sess-a' }
  assert.match(await runCli(['status'], { env }), /Indexing: on this machine without a model \(local\), every turn: indexer is set to "local"/)
  const model = fakeModel({ nodes: [] })
  assert.equal(model.calls.length, 0)
})
