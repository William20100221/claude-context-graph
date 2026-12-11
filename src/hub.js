/**
 * Memory in the claude.ai sidebar (2.3.0): one "Memory" artifact, pinned to the sidebar, holds the
 * topics of every conversation the person saves, from Claude Code, Cowork, Claude projects and
 * normal claude.ai chats, so any chat can read a map of all the others.
 *
 * The plugin cannot reach claude.ai itself: Claude writes the artifact's database with its own
 * artifact tools (db_write_files, db_write, or the Artifact tool's write_db). This module prepares
 * what Claude sends, as files, so no conversation's memory has to pass through Claude's output:
 *
 *   <memory>/hub.json                { id, slug?, synced: { <key>: <docId> } }
 *   <out>/<docId>.chat.json          the conversation's card   -> chats/<docId>
 *   <out>/<docId>.topics.json        its topics and links      -> topics/<docId>
 *
 * <out> is in the folder the session works in, because Claude may attach only files there:
 * <project>/.claude/context-graph-hub/ (git ignores it), or in a Claude project thread
 * <work folder>/.context-graph-hub/ (the project's files folder cannot be attached).
 *
 * Documents are never overwritten (the database refuses a write over a document without its
 * version): each save is a new <docId> (key~content hash), and the Memory page keeps the newest card
 * of each conversation and deletes the older ones. The page's format is HUB_FORMAT; the page itself
 * is assets/memory-hub.html. Private sessions (/context-graph:private) never go to the hub.
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { reachable } from './core/chat.js'
import { ephemeralHome, isShared, lastingFolder } from './config.js'
import { listSessions, readGraph, readJson, readMsgs, writeJson } from './store.js'

export const HUB_FORMAT = 'context-graph-hub/1'
export const HUB_TITLE = 'Memory'
export const HUB_PAGE = fileURLToPath(new URL('../assets/memory-hub.html', import.meta.url))
/** The database rules the page is declared with: only the owner and editors read or write it. */
export const HUB_CAPABILITIES = { db: { rules: [{ path: '', read: 'admin', write: 'admin' }] }, sample: {} }

const MAX_TOPICS = 300
const MAX_LABELS = 150

const clip = (text, max) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** Text the indexer stored with HTML entities (&#34;, &amp;) reads as plain text in the hub. */
export const plain = (text) => String(text ?? '')
  .replace(/&#(\d+);/g, (m, n) => { const c = Number(n); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : m })
  .replace(/&#x([0-9a-f]+);/gi, (m, n) => { const c = parseInt(n, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : m })
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/** A database path segment: letters, digits and _ - . ~ : @ + only. */
export const segment = (text, max = 120) => String(text ?? '').replace(/[^A-Za-z0-9_.~:@+-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, max) || 'x'

const hubFile = (root) => join(root, 'hub.json')
export const hubOutDir = (root, projectDir, env = process.env) => isShared(root, env)
  ? join(projectDir || '.', '.context-graph-hub')
  : join(projectDir || '.', '.claude', 'context-graph-hub')

/** This memory's hub record, with a stable id that keys its conversations in the hub. */
export async function readHub(root) {
  const hub = await readJson(hubFile(root), {})
  if (typeof hub.id !== 'string' || !hub.id) {
    hub.id = randomBytes(4).toString('hex')
    hub.synced = {}
    await writeJson(hubFile(root), hub)
  }
  hub.synced ??= {}
  return hub
}

/** Where this memory's conversations come from, for the hub card. */
export function placeOfMemory(root, projectDir, env = process.env) {
  if (isShared(root, env)) return { kind: 'project', place: 'Claude project' }
  if (ephemeralHome(env)) {
    const lasting = lastingFolder(projectDir, env)
    return { kind: 'cowork', place: lasting?.name ?? 'Cowork' }
  }
  return { kind: 'code', place: basename(String(projectDir || '').replace(/[\\/]+$/, '')) || 'Claude Code' }
}

/** A conversation's hub documents: its card (chats/<docId>) and its topics (topics/<docId>). */
export function hubDocs({ key, title, kind, place, startedAt, lastActiveAt, summary, turns = 0, topics = [], edges = [], now = new Date() }) {
  const list = topics.slice(0, MAX_TOPICS).map((t) => ({
    id: String(t.id),
    label: clip(plain(t.label), 80),
    gist: clip(plain(t.gist), 300),
    kind: ['decision', 'fact', 'task', 'artifact', 'open-question'].includes(t.kind) ? t.kind : 'fact',
    aliases: (Array.isArray(t.aliases) ? t.aliases : []).slice(0, 8).map((a) => clip(plain(a), 40)).filter(Boolean),
    turns: (Array.isArray(t.turns) ? t.turns : []).filter(Number.isInteger).slice(0, 8),
    quote: clip(plain(t.quote), 280)
  }))
  const ids = new Set(list.map((t) => t.id))
  const links = edges.filter(([a, b]) => ids.has(String(a)) && ids.has(String(b))).slice(0, 600).map(([a, b, r]) => [String(a), String(b), String(r ?? 'related')])
  const card = {
    format: HUB_FORMAT,
    key,
    title: clip(plain(title) || '(untitled)', 120),
    kind,
    place: clip(place, 60),
    startedAt: startedAt ?? '',
    lastActiveAt: lastActiveAt ?? startedAt ?? '',
    summary: clip(plain(summary), 240),
    turns,
    topicCount: list.length,
    labels: list.slice(0, MAX_LABELS).map((t) => [t.id, t.label, t.kind])
  }
  const hash = createHash('sha1').update(JSON.stringify([card, list, links])).digest('hex').slice(0, 10)
  const docId = `${segment(key)}~${hash}`
  card.savedAt = now.toISOString()
  card.docId = docId
  return { docId, card, topics: { format: HUB_FORMAT, key, docId, topics: list, edges: links } }
}

/** The hub documents of every shared, indexed session in this memory (or only `sids`). */
export async function memoryHubDocs(root, { projectDir, env = process.env, sids, now = new Date() } = {}) {
  const hub = await readHub(root)
  const { kind, place } = placeOfMemory(root, projectDir, env)
  const out = []
  for (const { sid, meta } of await listSessions(root)) {
    if (sids && !sids.includes(sid)) continue
    if (meta.forgotten || !Number.isInteger(meta.cid) || !reachable(meta)) continue
    const graph = await readGraph(root, sid)
    const nodes = Object.entries(graph.nodes)
    if (nodes.length === 0) continue
    const msgs = await readMsgs(root, sid)
    const topics = nodes.map(([id, node]) => {
      const refs = (node.refs ?? []).filter(Number.isInteger)
      const first = refs.map((r) => msgs.t[String(r)]).find((m) => m?.user)
      return { id, label: node.label, gist: node.gist, kind: node.kind, aliases: node.aliases, turns: refs, quote: first?.user ?? '' }
    })
    const imported = meta.imported?.conversation
    const thisKind = imported && /^chat:/.test(imported) ? 'chat' : kind
    out.push(hubDocs({
      key: `${hub.id}-c${meta.cid}`,
      title: meta.title || meta.summary,
      kind: thisKind,
      place: thisKind === 'chat' ? 'claude.ai chat' : imported === 'project-chat' ? `${place} · project chat` : /^thread:/.test(imported ?? '') ? `${place} · thread` : place,
      startedAt: meta.startedAt,
      lastActiveAt: meta.lastActiveAt,
      summary: meta.summary,
      turns: meta.turnCount ?? 0,
      topics,
      edges: graph.edges,
      now
    }))
  }
  return out
}

/**
 * Write the hub files of conversations not yet in the hub (all of them with `all`), and say what
 * Claude should do with them. Returns { text, files } ('' when there is nothing to send).
 */
export async function exportHub(root, { projectDir, env = process.env, sids, all = false, now = new Date() } = {}) {
  const hub = await readHub(root)
  const docs = (await memoryHubDocs(root, { projectDir, env, sids, now })).filter((d) => all || hub.synced[d.card.key] !== d.docId)
  if (docs.length === 0) return { text: '', files: [] }
  const dir = hubOutDir(root, projectDir, env)
  await mkdir(dir, { recursive: true })
  if (!existsSync(join(dir, '.gitignore'))) await writeFile(join(dir, '.gitignore'), '*\n')
  await pruneHubOut(dir, now.getTime())
  const files = []
  for (const d of docs) {
    const chat = join(dir, `${d.docId}.chat.json`)
    const topics = join(dir, `${d.docId}.topics.json`)
    await writeFile(chat, JSON.stringify(d.card))
    await writeFile(topics, JSON.stringify(d.topics))
    files.push({ docId: d.docId, key: d.card.key, title: d.card.title, chat, topics })
  }
  return { text: hubGuide(hub, files), files }
}

/** What Claude does with the exported files. */
export function hubGuide(hub, files) {
  const where = hub.slug
    ? `The person's Memory artifact is ${hub.slug}.`
    : `Find the person's Memory artifact: list_artifacts with query "${HUB_TITLE}" (or the Artifact tool's list), the one titled "${HUB_TITLE}" that is about context-graph. If there is none, skip this and say once that /context-graph:hub puts Memory in their sidebar.`
  return [
    `[context-graph] Memory in the claude.ai sidebar: also add ${files.length === 1 ? 'this conversation' : `these ${files.length} conversations`} to the person's Memory artifact, so every chat can see it, if you have artifact database tools (db_write_files of claude-artifacts, or the Artifact tool's write_db). ${where}`,
    'Send one conversation per call, with db_write_files: op "set", ifVersion left out, two files each:',
    ...files.map((f) => `- "${f.title}": path chats/${f.docId} from ${f.chat}, and path topics/${f.docId} from ${f.topics}`),
    'If db_write_files is not there, read each file and write its object with db_write (op "set", same paths). A refusal because a document already exists means it is already in Memory: skip it. Mention the result in a few words; do not explain the files.'
  ].join('\n')
}

/**
 * After Claude wrote hub files with db_write_files: note them as synced (and the artifact's slug,
 * so later saves name it), and remove the sent files. `files` are the tool input's entries.
 */
export async function markSynced(root, { projectDir, env = process.env, slug, files = [], ok = true }) {
  const dir = hubOutDir(root, projectDir, env)
  const hub = await readHub(root)
  const sent = files.map((f) => String(f?.file_path ?? f?.path ?? '')).filter((p) => p.startsWith(dir))
  if (!ok || sent.length === 0) return { hub, marked: 0 }
  const id = typeof slug === 'string' ? slug.trim().replace(/[?#].*$/, '').split('/').filter(Boolean).pop() : undefined
  if (id && /^[0-9a-f-]{20,}$/i.test(id)) hub.slug = id
  let marked = 0
  for (const p of sent.filter((x) => x.endsWith('.chat.json'))) {
    const card = await readJson(p, undefined).catch(() => undefined)
    if (card?.key && card?.docId) {
      hub.synced[card.key] = card.docId
      marked++
    }
  }
  await writeJson(hubFile(root), hub)
  for (const p of sent) await rm(p, { force: true }).catch(() => {})
  return { hub, marked }
}

/** Hub files older than a week that were never sent. */
async function pruneHubOut(dir, now = Date.now()) {
  for (const name of await readdir(dir).catch(() => [])) {
    if (!/~[0-9a-f]{10}\.(?:chat|topics)\.json$/.test(name)) continue
    const p = join(dir, name)
    const s = await stat(p).catch(() => undefined)
    if (s && now - s.mtimeMs > 7 * 86400000) await rm(p, { force: true }).catch(() => {})
  }
}

/** The steps that put Memory in the sidebar (/context-graph:hub where the plugin can run). */
export function hubSetupGuide(hub, exported) {
  if (hub.slug) {
    return [`[context-graph] Memory is already in the person's sidebar: artifact ${hub.slug}.`, exported.text || 'Every saved conversation is in it already.'].join('\n')
  }
  return [
    `[context-graph] Put Memory in the person's claude.ai sidebar, if you have artifact tools (publish_files, declare_capabilities and pin_artifact of claude-artifacts, or the Artifact tool):`,
    `1. First look for one already made: list_artifacts with query "${HUB_TITLE}". If one titled "${HUB_TITLE}" is about context-graph, use it and skip to step 4.`,
    `2. Publish the page ${HUB_PAGE} as a new artifact: publish_files with that file as index.html, title "${HUB_TITLE}", icon "brain". Without publish_files, read the file and publish its content as is (publish_version, title "${HUB_TITLE}").`,
    `3. declare_capabilities on it with ${JSON.stringify(HUB_CAPABILITIES)} (the page's database, readable only by the person and editors, and "Ask memory"). Then pin_artifact, so it shows in the sidebar.`,
    '4. Send this memory\'s conversations to it:',
    exported.text || '   (nothing to send yet: no conversation here is indexed)',
    '5. Tell the person in two lines: Memory is pinned in their sidebar, and /context-graph:save in any chat, project or Claude Code session adds that conversation to it.'
  ].join('\n')
}
