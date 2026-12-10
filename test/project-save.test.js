// Saving a whole Claude project conversation: commands typed as a thread's message, and import.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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

test('a /context-graph command typed in a project thread is run by the hook itself, with no shell step', async () => {
  const p = project()
  const out = await runHook('prompt', { session_id: 'thread-1', prompt: wake('/context-graph:save'), cwd: p.dir }, { env: p.env, pluginRoot: '/plugin' })
  const note = out.hookSpecificOutput.additionalContext
  assert.match(note, /typed \/context-graph:save/)
  assert.match(note, /the plugin ran it for you; do not run it again/)
  assert.match(note, /<context-graph-output>\n[^]*read_project_chat[^]*context-graph\.json/)
  assert.doesNotMatch(note, /run it yourself/)
  const status = (await runHook('prompt', { session_id: 'thread-1', prompt: wake('/context-graph:status'), cwd: p.dir }, { env: p.env, pluginRoot: '/plugin' })).hookSpecificOutput.additionalContext
  assert.match(status, /context-graph memory for/)
  // forget deletes memory: Claude confirms, then runs it.
  const forget = (await runHook('prompt', { session_id: 'thread-1', prompt: wake('/context-graph:forget all'), cwd: p.dir }, { env: p.env, pluginRoot: '/plugin' })).hookSpecificOutput.additionalContext
  assert.match(forget, /confirm with the person/)
  assert.match(forget, /node "[\\/]plugin[\\/]scripts[\\/]cli\.mjs" forget --session thread-1 'all'/)
  // Not a turn of the thread.
  assert.equal((await readMeta(p.root, 'thread-1'))?.turnCount ?? 0, 0)
  // Only the person's own message counts, not a relay's or the system's.
  assert.equal(wrappedCommand(wake('/context-graph:save', 'trigger="true" from="system"')), undefined)
  assert.equal(wrappedCommand('/context-graph:save'), undefined)
  assert.deepEqual(wrappedCommand(wake('/context-graph:find billing db')), { command: 'find', args: 'billing db', where: 'project-chat' })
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
  assert.match(out, /project-chat\.context-graph\.json/)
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
  assert.match(await runCli(['import', '--file', file], { env: p.env, cwd: p.dir }), /Name the conversation/)
  assert.match(await runCli(['import'], { env: p.env, cwd: p.dir }), /Usage: import/)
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

test('a conversation file Claude writes is saved by the hook at once, and removed; one left behind is saved at Stop', async () => {
  const p = project()
  const dir = mkdtempSync(join(tmpdir(), 'cg-drop-'))
  const file = join(dir, 'project-chat.context-graph.json')
  writeFileSync(file, JSON.stringify({ title: 'Billing plans', messages: chat }))
  const input = { session_id: 'writer-1', cwd: p.dir, tool_name: 'Write', tool_input: { file_path: file, content: '...' } }
  const out = await runHook('post-tool', input, { env: p.env })
  assert.match(out.hookSpecificOutput.additionalContext, /Saved "Billing plans" \(c\d+\): 4 new messages, 2 turns in all/)
  assert.equal(existsSync(file), false)
  assert.equal((await readMeta(p.root, importSid('project-chat'))).imported.conversation, 'project-chat')
  // Other files and tools are left alone.
  assert.equal(await runHook('post-tool', { ...input, tool_input: { file_path: join(dir, 'notes.json') } }, { env: p.env }), undefined)
  // A bad file stays, with the reason.
  writeFileSync(file, '[]')
  assert.match((await runHook('post-tool', input, { env: p.env })).hookSpecificOutput.additionalContext, /Could not save[^]*No messages/)
  assert.equal(existsSync(file), true)
  rmSync(file)
  // A thread's file, written where the hook did not see it, is saved when the turn ends.
  const left = join(tmpdir(), `thread-cmsg_${process.pid}.context-graph.json`)
  writeFileSync(left, JSON.stringify(chat.slice(0, 3)))
  await runHook('stop', { session_id: 'writer-1', cwd: p.dir }, { env: p.env })
  assert.equal(existsSync(left), false)
  assert.ok(await readMeta(p.root, importSid(`thread:cmsg_${process.pid}`)))
})

test('a memory file saved in a normal chat brings its own topics, and is merged once when uploaded to a project', async () => {
  const p = project()
  const card = {
    format: 'context-graph-chat/1',
    conversation: 'chat:trip-plans-2026-12-10',
    title: 'Trip plans',
    messages: [
      { who: 'person', text: 'Book the Kyoto ryokan for 12 to 15 March.' },
      { who: 'claude', text: 'Booked: Kyoto ryokan, 12-15 March.' },
      { who: 'person', text: 'Use the rail pass, not domestic flights.' },
      { who: 'claude', text: 'Rail pass it is.' }
    ],
    topics: [
      { label: 'Kyoto ryokan booking', gist: 'Ryokan in Kyoto booked for 12-15 March.', kind: 'decision', turns: [1] },
      { label: 'Rail pass over flights', gist: 'Travel by rail pass, not domestic flights.', kind: 'decision', aliases: ['JR pass'], turns: [2] }
    ]
  }
  const uploads = join(p.env.CONTEXT_GRAPH_PROJECT_FILES, 'uploads', 'hearth')
  mkdirSync(uploads, { recursive: true })
  writeFileSync(join(uploads, 'file_01abc'), JSON.stringify(card))
  writeFileSync(join(uploads, 'file_other'), JSON.stringify({ hello: 'not a memory file' }))
  const out = await runHook('prompt', { session_id: 'proj-1', cwd: p.dir, prompt: 'what did we book in Kyoto?' }, { env: p.env })
  const note = out.hookSpecificOutput.additionalContext
  assert.match(note, /Memory files from a normal chat[^]*Saved "Trip plans" \(c\d+\): 4 new messages, 2 turns in all/)
  const sid = importSid('chat:trip-plans-2026-12-10')
  const nodes = Object.values((await readGraph(p.root, sid)).nodes)
  assert.ok(nodes.some((n) => n.label === 'Rail pass over flights'))
  const found = await search(p.root, 'someone-else', { query: 'JR pass' })
  assert.match(found.text, /Rail pass over flights/)
  // Once only: the next message merges nothing again.
  const again = await runHook('prompt', { session_id: 'proj-1', cwd: p.dir, prompt: 'thanks' }, { env: p.env })
  assert.doesNotMatch(again?.hookSpecificOutput?.additionalContext ?? '', /Memory files from a normal chat/)
  // Outside a Claude project, uploads are not looked at.
  const plain = sandbox({ indexer: 'local' })
  assert.equal(await runHook('prompt', { session_id: 'x', cwd: plain.project, prompt: 'hi' }, { env: plain.env }), undefined)
})

test('save as a thread\'s first message saves the project chat; typed later in a thread, that thread', async () => {
  const p = project()
  const root = '<wake reason="mention"><project id="chan_1" type="project"><thread ts="cmsg_T1"><message trigger="true" from="human" trust="principal" author="W" id="cmsg_T1">/context-graph:save</message></thread></project></wake>'
  const first = (await runHook('prompt', { session_id: 'th-1', prompt: root, cwd: p.dir }, { env: p.env, pluginRoot: '/plugin' })).hookSpecificOutput.additionalContext
  assert.match(first, /typed the command in the project chat[^]*save the project chat, not this thread[^]*read_project_chat/)
  assert.match(first, /project-chat\.context-graph\.json/)
  assert.doesNotMatch(first, /thread-cmsg_T1/)
  const later = root.replace('id="cmsg_T1">', 'id="cmsg_T9">')
  const inThread = (await runHook('prompt', { session_id: 'th-1', prompt: later, cwd: p.dir }, { env: p.env, pluginRoot: '/plugin' })).hookSpecificOutput.additionalContext
  assert.match(inThread, /typed the command in this thread[^]*read_thread \(thread_id cmsg_T1\)/)
  assert.match(inThread, /thread-cmsg_T1\.context-graph\.json/)
  assert.deepEqual(wrappedCommand(later), { command: 'save', args: '', where: 'thread:cmsg_T1' })
  // A thread file that holds only the command says to save the project chat instead.
  const dir = mkdtempSync(join(tmpdir(), 'cg-drop-'))
  const file = join(dir, 'thread-cmsg_T1.context-graph.json')
  writeFileSync(file, JSON.stringify({ messages: [{ who: 'person', text: '/context-graph:save' }] }))
  const out = await runHook('post-tool', { session_id: 'th-1', cwd: p.dir, tool_name: 'Write', tool_input: { file_path: file } }, { env: p.env })
  assert.match(out.hookSpecificOutput.additionalContext, /holds only the \/context-graph command[^]*save the project chat instead/)
})
