// Memory in the claude.ai sidebar (2.3.0): the hub documents, the files Claude sends, the page.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { runCli } from '../src/cli.js'
import { runHook } from '../src/hooks.js'
import { HUB_CAPABILITIES, HUB_FORMAT, HUB_PAGE, exportHub, hubDocs, hubOutDir, markSynced, plain, readHub, segment } from '../src/hub.js'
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

const chat = [
  { id: 'm1', created_at: '2026-12-01T09:01:00Z', author: 'user', body: 'Use Postgres 16 for the billing service, not MySQL.' },
  { id: 'm2', created_at: '2026-12-01T09:02:00Z', author: 'agent', body: 'Noted: billing moves to Postgres 16. I will update the migration plan.' },
  { id: 'm3', created_at: '2026-12-01T09:10:00Z', author: 'user', body: 'Deploy the invoice exporter to staging on Fridays only.' },
  { id: 'm4', created_at: '2026-12-01T09:11:00Z', author: 'agent', body: 'Fridays only for staging deploys of the invoice exporter.' }
]

test('a conversation becomes a card and a topics document, with plain text and safe ids', () => {
  const d = hubDocs({
    key: 'ab12-c3', title: 'Billing &#34;plans&#34;', kind: 'project', place: 'Claude project',
    topics: [
      { id: 'n1', label: 'Billing on Postgres 16', gist: 'Billing uses &quot;Postgres 16&quot; &amp; not MySQL.', kind: 'decision', turns: [1, 'x'], quote: 'Use Postgres 16' },
      { id: 'n2', label: 'Odd kind', gist: 'g', kind: 'weird' }
    ],
    edges: [['n1', 'n2', 'related'], ['n1', 'n9', 'related']],
    now: new Date('2026-12-11T00:00:00Z')
  })
  assert.equal(d.card.format, HUB_FORMAT)
  assert.equal(d.card.title, 'Billing "plans"')
  assert.equal(d.topics.topics[0].gist, 'Billing uses "Postgres 16" & not MySQL.')
  assert.deepEqual(d.topics.topics[0].turns, [1])
  assert.equal(d.topics.topics[1].kind, 'fact')
  assert.deepEqual(d.topics.edges, [['n1', 'n2', 'related']])
  assert.deepEqual(d.card.labels, [['n1', 'Billing on Postgres 16', 'decision'], ['n2', 'Odd kind', 'fact']])
  assert.match(d.docId, /^ab12-c3~[0-9a-f]{10}$/)
  assert.equal(d.card.docId, d.docId)
  assert.equal(d.card.savedAt, '2026-12-11T00:00:00.000Z')
  // The same content gives the same document; a change gives a new one.
  assert.equal(hubDocs({ key: 'ab12-c3', title: 'Billing &#34;plans&#34;', kind: 'project', place: 'Claude project', topics: [{ id: 'n1', label: 'Billing on Postgres 16', gist: 'Billing uses &quot;Postgres 16&quot; &amp; not MySQL.', kind: 'decision', turns: [1, 'x'], quote: 'Use Postgres 16' }, { id: 'n2', label: 'Odd kind', gist: 'g', kind: 'weird' }], edges: [['n1', 'n2', 'related']] }).docId, d.docId)
  assert.notEqual(hubDocs({ key: 'ab12-c3', title: 'Other', kind: 'project', place: 'p', topics: [] }).docId, d.docId)
  assert.equal(segment('chat: my/odd title!'), 'chat:-my-odd-title')
  assert.equal(plain('a &#8217; b &#x27; c'), 'a ’ b \' c')
})

test('in a Claude project, /context-graph:hub sets Memory up and names the files of every saved conversation', async () => {
  const p = project()
  const file = join(p.s.base, 'chat.json')
  writeFileSync(file, JSON.stringify({ messages: chat }))
  const imported = await runCli(['import', '--conversation', 'project-chat', '--title', 'Billing plans', '--file', file], { env: p.env, cwd: p.dir })
  // The import itself already offers the conversation to Memory.
  assert.match(imported, /Memory in the claude\.ai sidebar/)
  assert.match(imported, /db_write_files/)
  const out = await runCli(['hub', '--all'], { env: p.env, cwd: p.dir })
  assert.match(out, /publish_files/)
  assert.match(out, /memory-hub\.html/)
  assert.match(out, /declare_capabilities/)
  assert.match(out, /pin_artifact/)
  const dir = hubOutDir(p.root, p.dir, p.env)
  // In the folder the thread works in, where Claude may attach files, and ignored by git.
  assert.equal(dir, join(p.dir, '.context-graph-hub'))
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), '*\n')
  const names = readdirSync(dir).filter((n) => n.endsWith('.json'))
  assert.equal(names.length, 2)
  const card = JSON.parse(readFileSync(join(dir, names.find((n) => n.endsWith('.chat.json'))), 'utf8'))
  const topics = JSON.parse(readFileSync(join(dir, names.find((n) => n.endsWith('.topics.json'))), 'utf8'))
  assert.equal(card.title, 'Billing plans')
  assert.equal(card.kind, 'project')
  assert.match(card.place, /project chat/)
  assert.ok(card.topicCount > 0)
  assert.equal(topics.docId, card.docId)
  assert.ok(topics.topics.some((t) => /Postgres 16|invoice/i.test(`${t.label} ${t.gist} ${t.quote}`)))
  assert.match(out, new RegExp(`chats/${card.docId.replace(/[~.]/g, '\\$&')} from`))

  // Claude sends them with db_write_files: the hook notes them as sent, keeps the slug, removes the files.
  const slug = '3e6c079b-2ec4-44e4-bea6-c54249952ec5'
  await runHook('post-tool', {
    session_id: 'thread-1', cwd: p.dir, tool_name: 'mcp__claude-artifacts__db_write_files',
    tool_input: { slug, files: names.map((n) => ({ op: 'set', path: `x/${n}`, file_path: join(dir, n) })) },
    tool_response: { results: [{ version: 1 }, { version: 1 }] }
  }, { env: p.env })
  const hub = await readHub(p.root)
  assert.equal(hub.slug, slug)
  assert.equal(hub.synced[card.key], card.docId)
  assert.equal(readdirSync(dir).filter((n) => n.endsWith('.json')).length, 0)
  // Nothing new to send now, and the next setup names the artifact instead of making one.
  const again = await runCli(['hub'], { env: p.env, cwd: p.dir })
  assert.match(again, /already in the person's sidebar: artifact 3e6c079b/)
  assert.match(again, /Every saved conversation is in it already/)
  assert.equal((await exportHub(p.root, { projectDir: p.dir, env: p.env })).files.length, 0)
})

test('a refused write is not noted as sent, but one refused because it is already there is', async () => {
  const p = project()
  const file = join(p.s.base, 'chat.json')
  writeFileSync(file, JSON.stringify({ messages: chat }))
  await runCli(['import', '--conversation', 'project-chat', '--file', file], { env: p.env, cwd: p.dir })
  const dir = hubOutDir(p.root, p.dir, p.env)
  const files = readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => ({ file_path: join(dir, n) }))
  await markSynced(p.root, { projectDir: p.dir, env: p.env, files, ok: false })
  assert.deepEqual((await readHub(p.root)).synced, {})
  assert.equal(readdirSync(dir).filter((n) => n.endsWith('.json')).length, 2)
  await runHook('post-tool', { session_id: 't', cwd: p.dir, tool_name: 'mcp__claude-artifacts__db_write_files', tool_input: { slug: 'not a slug', files }, tool_response: 'Error: permission denied' }, { env: p.env })
  assert.deepEqual((await readHub(p.root)).synced, {})
  await runHook('post-tool', { session_id: 't', cwd: p.dir, tool_name: 'mcp__claude-artifacts__db_write_files', tool_input: { slug: 'https://claude.ai/code/artifact/3e6c079b-2ec4-44e4-bea6-c54249952ec5', files }, tool_response: { error: { code: 'version_mismatch', message: 'this document already exists and the write carried no ifVersion' } } }, { env: p.env })
  const hub = await readHub(p.root)
  assert.equal(Object.keys(hub.synced).length, 1)
  assert.equal(hub.slug, '3e6c079b-2ec4-44e4-bea6-c54249952ec5')
  // Files outside the hub folder are never touched.
  await markSynced(p.root, { projectDir: p.dir, env: p.env, files: [{ file_path: file }] })
  assert.ok(existsSync(file))
})

test('save in Claude Code offers the session to Memory once, in the project\'s .claude folder; hub: false turns it off', async () => {
  const s = sandbox({ indexer: 'local' })
  const transcript = writeTranscript(s.base, 'a', [
    { user: 'Move our session storage from Postgres to Redis, TTL 7 days.', assistant: 'Done: the Redis session store is in src/session.ts with a 7-day TTL.' },
    { user: 'I prefer pnpm over npm in all my repos.', assistant: 'Noted: pnpm everywhere.' }
  ])
  const input = { session_id: 'sess-a', transcript_path: transcript, cwd: s.project }
  await runHook('prompt', { ...input, prompt: 'Move our session storage from Postgres to Redis, TTL 7 days.' }, { env: s.env })
  await runHook('stop', { ...input, last_assistant_message: 'Noted: pnpm everywhere.' }, { env: s.env })
  const out = await runCli(['save', '--session', 'sess-a'], { env: s.env, cwd: s.project })
  assert.match(out, /Memory in the claude\.ai sidebar/)
  const dir = join(s.project, '.claude', 'context-graph-hub')
  const card = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((n) => n.endsWith('.chat.json'))), 'utf8'))
  assert.equal(card.kind, 'code')
  assert.equal(card.place, 'project')
  // Once sent, the same content is not offered again.
  await markSynced(s.root, { projectDir: s.project, env: s.env, files: readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => ({ file_path: join(dir, n) })) })
  assert.doesNotMatch(await runCli(['save', '--session', 'sess-a'], { env: s.env, cwd: s.project }), /Memory in the claude\.ai sidebar/)

  const off = sandbox({ indexer: 'local', hub: false })
  const t2 = writeTranscript(off.base, 'b', [{ user: 'Use Postgres 16 for billing.', assistant: 'Billing is on Postgres 16.' }])
  await runHook('prompt', { session_id: 'sess-b', transcript_path: t2, cwd: off.project, prompt: 'Use Postgres 16 for billing.' }, { env: off.env })
  await runHook('stop', { session_id: 'sess-b', transcript_path: t2, cwd: off.project, last_assistant_message: 'Billing is on Postgres 16.' }, { env: off.env })
  assert.doesNotMatch(await runCli(['save', '--session', 'sess-b'], { env: off.env, cwd: off.project }), /Memory in the claude\.ai sidebar/)
})

test('a private session never goes to Memory', async () => {
  const s = sandbox({ indexer: 'local' })
  const transcript = writeTranscript(s.base, 'p', [{ user: 'My salary review is on Friday with Dana.', assistant: 'Noted.' }])
  const input = { session_id: 'sess-p', transcript_path: transcript, cwd: s.project }
  await runHook('prompt', { ...input, prompt: 'My salary review is on Friday with Dana.' }, { env: s.env })
  await runCli(['private', '--session', 'sess-p'], { env: s.env, cwd: s.project })
  await runHook('stop', { ...input, last_assistant_message: 'Noted.' }, { env: s.env })
  assert.equal((await exportHub(s.root, { projectDir: s.project, env: s.env, all: true })).files.length, 0)
})

test('typed in a Claude project, /context-graph:hub is run by the hook', async () => {
  const p = project()
  const wake = '<wake reason="mention" current-time="2026-12-10T19:02:41Z">\n  <project id="chan_1" type="project">\n    <thread ts="cmsg_1">\n      <message trigger="true" from="human" trust="principal" author="W" id="cmsg_2">/context-graph:hub</message>\n    </thread>\n  </project>\n</wake>'
  const out = await runHook('prompt', { session_id: 'thread-1', prompt: wake, cwd: p.dir }, { env: p.env, pluginRoot: '/plugin' })
  assert.match(out.hookSpecificOutput.additionalContext, /Put Memory in the person's claude\.ai sidebar/)
})

test('the Memory page reads the hub format, keeps its data as text, and its script parses', () => {
  const html = readFileSync(HUB_PAGE, 'utf8')
  assert.match(html, /^<!DOCTYPE html>/)
  assert.match(html, /<title>Memory<\/title>/)
  assert.match(html, /<meta name="claude:search"/)
  assert.ok(html.includes(`'${HUB_FORMAT}'`))
  assert.match(html, /claude\.use\('db'\)/)
  assert.match(html, /claude\.use\('sample'\)/)
  assert.match(html, /collection\('chats'\)/)
  assert.match(html, /'topics\/' \+/)
  assert.deepEqual(Object.keys(HUB_CAPABILITIES).sort(), ['db', 'sample'])
  const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'))
  assert.doesNotThrow(() => new Function(script))
  // Text from the database goes through esc() or textContent, never straight into markup (the
  // clipboard text and the question for Claude are plain text).
  const markup = script.replace(/function memoryText\(\)[^]*?\n\}\n/, '').replace(/const prompt = `[^\n]*\n/, '')
  assert.doesNotMatch(markup, /\$\{c\.title\}|\$\{t\.label\}|\$\{t\.gist\}|\$\{c\.summary\}/)
})
