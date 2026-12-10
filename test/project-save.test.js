// Saving a whole Claude project conversation: commands typed as a thread's message, and import.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { runCli } from '../src/cli.js'
import { runHook } from '../src/hooks.js'
import { importSid, parseConversation } from '../src/imported.js'
import { listSessions, readGraph, readMeta } from '../src/store.js'
import { recall, remember, search } from '../src/tools.js'
import { wrappedCommand } from '../src/transcript.js'
import { sandbox, writeTranscript } from './helpers.js'

function project(config = {}) {
  const s = sandbox({ indexer: 'local', ...config })
  const files = join(s.base, 'project-files')
  mkdirSync(files)
  const dir = join(s.base, 'thread', 'work')
  mkdirSync(dir, { recursive: true })
  const env = { ...s.env, CLAUDE_PROJECT_DIR: dir, CLAUDE_CODE_PROJECTS_SESSION: '1', CLAUDE_CODE_REMOTE: 'true', CONTEXT_GRAPH_PROJECT_FILES: files }
  return { s, dir, env, root: join(files, '.context-graph') }
}

const wake = (text, attrs = 'trigger="true" from="human" trust="principal"') =>
  `<wake reason="mention" current-time="2026-12-10T19:02:41Z">\n  <project id="chan_1" type="project">\n    <thread ts="cmsg_1">\n      <message ${attrs} author="W" id="cmsg_1">${text}</message>\n    </thread>\n  </project>\n</wake>`

const chat = [
  { id: 'm0', created_at: '2026-12-01T09:00:00Z', author: 'agent', body: JSON.stringify({ kind: 'onboarding', text: 'Hi, welcome to your new project.' }) },
  { id: 'm1', created_at: '2026-12-01T09:01:00Z', author: 'user', author_name: 'W', body: 'Use Postgres 16 for the billing service, not MySQL.' },
  { id: 'm2', created_at: '2026-12-01T09:02:00Z', author: 'agent', body: 'Noted: billing moves to Postgres 16. I will update the migration plan.' },
  { id: 'm3', created_at: '2026-12-01T09:05:00Z', author: 'agent', body: JSON.stringify({ kind: 'device_folder_thread', text: 'Claude is starting a thread.' }) },
  { id: 'm3a', created_at: '2026-12-01T09:05:01Z', author: 'agent', body: JSON.stringify({ kind: 'thread_started', text: 'Created a thread.' }) },
  { id: 'm3b', created_at: '2026-12-01T09:05:02Z', author: 'agent', body: JSON.stringify({ kind: 'widget', family: 'blocks', text: 'Which option? Closed' }) },
  { id: 'm3c', created_at: '2026-12-01T09:05:03Z', author: 'agent', body: JSON.stringify({ kind: 'message_routed', text: 'Routed to a thread.' }) },
  { id: 'm4', created_at: '2026-12-01T09:10:00Z', author: 'user', author_name: 'W', body: 'Deploy the invoice exporter to staging on Fridays only.' },
  { id: 'm5', created_at: '2026-12-01T09:11:00Z', author: 'agent', body: 'Fridays only for staging deploys of the invoice exporter.' },
  { id: 'm6', created_at: '2026-12-01T09:12:00Z', author: 'user', author_name: 'W', body: '/context-graph:save' }
]

test('a /context-graph command typed in a project thread is handed to Claude to run, with the session id', async () => {
  const p = project()
  const out = await runHook('prompt', { session_id: 'thread-1', prompt: wake('/context-graph:save'), cwd: p.dir }, { env: p.env, pluginRoot: '/plugin' })
  const note = out.hookSpecificOutput.additionalContext
  assert.match(note, /typed \/context-graph:save/)
  assert.match(note, /node "[\\/]plugin[\\/]scripts[\\/]cli\.mjs" save --session thread-1/)
  // Not a turn of the thread.
  assert.equal((await readMeta(p.root, 'thread-1'))?.turnCount ?? 0, 0)
  // Only the person's own message counts, not a relay's or the system's.
  assert.equal(wrappedCommand(wake('/context-graph:save', 'trigger="true" from="system"')), undefined)
  assert.equal(wrappedCommand('/context-graph:save'), undefined)
  assert.deepEqual(wrappedCommand(wake('/context-graph:find billing db')), { command: 'find', args: 'billing db' })
  assert.deepEqual(wrappedCommand('<coordinator-relay><relay from="coordinator"><cited author="user">/context-graph:map</cited><note>please</note></relay></coordinator-relay>'), { command: 'map', args: '' })
  // An ordinary message is unchanged.
  assert.equal(wrappedCommand(wake('save the file please')), undefined)
})

test('save in a project also says how to save the whole conversation', async () => {
  const p = project()
  const transcript = writeTranscript(p.s.base, 'coord', [{ user: 'Ship it on Monday.', assistant: 'Monday it is.' }])
  const input = { session_id: 'coord-1', transcript_path: transcript, cwd: p.dir }
  await runHook('prompt', { ...input, prompt: 'Ship it on Monday.' }, { env: p.env })
  await runHook('stop', { ...input, last_assistant_message: 'Monday it is.' }, { env: p.env })
  const out = await runCli(['save', '--session', 'coord-1'], { env: p.env, cwd: p.dir })
  assert.match(out, /read_project_chat/)
  assert.match(out, /import --conversation/)
  // Outside a project, save says nothing about it.
  const plain = await runCli(['save', '--session', 'coord-1'], { env: { ...p.env, CLAUDE_CODE_PROJECTS_SESSION: '' }, cwd: p.dir })
  assert.doesNotMatch(plain, /read_project_chat/)
})

test('import saves a project chat as a session of its own, and a second import adds only new messages', async () => {
  const p = project()
  const file = join(p.s.base, 'chat.json')
  writeFileSync(file, JSON.stringify({ messages: chat.slice(0, 3) }))
  const first = await runCli(['import', '--conversation', 'project-chat', '--title', 'Billing plans', '--file', file], { env: p.env, cwd: p.dir })
  assert.match(first, /Saved "Billing plans" \(c\d+\): 2 new messages, 1 turn in all/)
  assert.match(first, /Indexed turns t1-t1/)

  const sid = importSid('project-chat')
  const meta = await readMeta(p.root, sid)
  assert.equal(meta.imported.conversation, 'project-chat')
  assert.equal(meta.indexedTurns, 1)

  // The whole chat again, now longer: the earlier messages are skipped, the slash command is no turn.
  writeFileSync(file, JSON.stringify(chat))
  const second = await runCli(['import', '--conversation', 'project-chat', '--file', file], { env: p.env, cwd: p.dir })
  assert.match(second, /2 new messages, 2 turns in all/)
  assert.match(second, /Indexed turns t2-t2/)
  assert.equal((await listSessions(p.root)).filter((s) => s.meta.imported).length, 1)
  // The next save says how far the chat is saved, so Claude writes only what came after.
  const transcript = writeTranscript(p.s.base, 'coord2', [{ user: 'And now?', assistant: 'Saved.' }])
  await runHook('prompt', { session_id: 'coord-2', transcript_path: transcript, cwd: p.dir, prompt: 'And now?' }, { env: p.env })
  assert.match(await runCli(['save', '--session', 'coord-2'], { env: p.env, cwd: p.dir }), /Already saved: project-chat \(c\d+\) through 2026-12-01T09:11:00Z/)

  // Later sessions find it and recall it word for word.
  const found = await search(p.root, 'someone-else', { query: 'invoice exporter staging' })
  assert.match(found.text, /invoice|staging/i)
  const turn = await recall(p.root, 'someone-else', { id: `c${meta.cid}t1` }, p.s.cfg)
  assert.match(turn.text, /Postgres 16/)
  assert.match(turn.text, /billing moves to Postgres 16/)
  assert.ok(Object.keys((await readGraph(p.root, sid)).nodes).length > 0)
})

test('import reads the simple form and JSON lines, and refuses a file with no messages', async () => {
  const msgs = parseConversation([
    JSON.stringify({ who: 'person', at: '2026-12-01T10:00:00Z', text: 'Rename the repo to atlas.' }),
    JSON.stringify({ who: 'claude', at: '2026-12-01T10:01:00Z', text: 'Renamed to atlas.' }),
    'not json'
  ].join('\n'))
  assert.deepEqual(msgs.map((m) => m.who), ['person', 'claude'])
  const p = project()
  const file = join(p.s.base, 'empty.json')
  writeFileSync(file, '[]')
  assert.match(await runCli(['import', '--conversation', 'x', '--file', file], { env: p.env, cwd: p.dir }), /No messages found/)
  assert.match(await runCli(['import', '--file', file], { env: p.env, cwd: p.dir }), /Usage: import/)
})

test('in self mode an imported conversation is saved through remember with its own number', async () => {
  const p = project({ indexer: 'self' })
  const file = join(p.s.base, 'chat.json')
  writeFileSync(file, JSON.stringify(chat))
  const out = await runCli(['import', '--conversation', 'thread:cmsg_9', '--file', file], { env: p.env, cwd: p.dir })
  const cid = (await readMeta(p.root, importSid('thread:cmsg_9'))).cid
  assert.match(out, new RegExp(`remember tool once with chat "c${cid}"`))
  const saved = await remember(p.root, 'the-asking-session', { chat: `c${cid}`, topics: [{ label: 'Billing on Postgres 16', gist: 'Billing uses Postgres 16, not MySQL.', kind: 'decision', turns: [1] }] }, p.s.cfg)
  assert.doesNotMatch(saved.text, /Only this session/)
  assert.equal(Object.keys((await readGraph(p.root, importSid('thread:cmsg_9'))).nodes).length, 1)
})
