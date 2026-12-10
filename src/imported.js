/**
 * Conversations saved from outside Claude Code's transcript: a Claude project's chat or thread.
 *
 * In a Claude project the session that runs a command holds only part of the conversation: the
 * project chat's session is restarted often, and a thread started for one command holds none of
 * the chat it was typed in. Claude can read the whole conversation there (read_project_chat,
 * read_thread) and hand it to `cli.mjs import`. The messages are kept as a transcript of their own,
 * sessions/<sid>/conversation.jsonl, in Claude Code's format, so the rest of the plugin (indexing,
 * the archive, recall, the map) treats the conversation like any other session. The session id
 * comes from the conversation's name, so importing it again later adds only its new messages.
 *
 * Input: JSON (an array, or an object with `messages`) or JSON lines. Each message:
 *   { who: "person" | "claude", at, text }   (also accepted: from/role/author, body/content,
 *                                             created_at/timestamp, id: read_project_chat's own form)
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { readTranscript } from './transcript.js'
import { sessionDir } from './store.js'

export const CONVERSATION_FILE = 'conversation.jsonl'

/** A file Claude writes for the plugin to save (hooks.js imports it when it is written). */
export const DROP_SUFFIX = '.context-graph.json'

/** The conversation a drop file names: project-chat.context-graph.json, thread-<id>.context-graph.json. */
export function conversationOfFile(file) {
  const base = String(file).split(/[\\/]/).pop() ?? ''
  if (!base.endsWith(DROP_SUFFIX)) return undefined
  const name = base.slice(0, -DROP_SUFFIX.length).trim()
  if (!name) return undefined
  const thread = /^thread[-_:](.+)$/i.exec(name)
  return thread ? `thread:${thread[1]}` : name
}

/** The mark of a memory file saved in a normal claude.ai chat, where the plugin has no hooks or tools. */
export const CHAT_FORMAT = 'context-graph-chat/1'

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/**
 * A file's own title, conversation name and topics, when it is an object
 * { format, title, conversation, messages, topics }. Topics cite turns by the number of the
 * person's message in the file (1 for the first).
 */
export function fileHeader(raw) {
  try {
    const value = JSON.parse(String(raw ?? ''))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const topics = Array.isArray(value.topics) ? value.topics.filter((t) => t && typeof t === 'object' && str(t.label) && str(t.gist)) : []
    return { title: str(value.title), conversation: str(value.conversation), format: str(value.format), topics }
  } catch {
    return {}
  }
}

/** Whether a file's first bytes look like a memory file made in a normal chat. */
export const looksLikeChatFile = (head) => /"format"\s*:\s*"context-graph-chat\//.test(String(head ?? ''))

const PERSON = /^(?:person|user|human|principal|owner|member)$/i
const CLAUDE = /^(?:claude|assistant|agent|coordinator|ai|bot|model)$/i


/** A slash command on its own ("/context-graph:save"): the command, not a turn. */
const ONLY_SLASH = /^\/[a-z][\w-]*(?::[\w-]+)?(?:\s+\S.*)?$/is

const sha = (text) => createHash('sha1').update(text).digest('hex')

/** A stable session id (UUID-shaped) for a conversation's name. */
export function importSid(key) {
  const h = sha(`context-graph import\n${String(key).trim().toLowerCase()}`)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

function bodyText(body) {
  if (typeof body !== 'string') {
    if (Array.isArray(body)) return body.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n')
    return typeof body?.text === 'string' ? body.text : ''
  }
  const t = body.trim()
  if (!t.startsWith('{')) return body
  // A project posts status cards as JSON ({ kind: "thread_started" | "widget" | "onboarding" ...,
  // text }): notices, not part of what was said.
  try {
    const card = JSON.parse(t)
    if (!card || typeof card !== 'object') return body
    if (typeof card.kind === 'string') return ''
    return typeof card.text === 'string' ? card.text : ''
  } catch {
    return body
  }
}

/** One message in the forms we accept, or undefined when it is not one. */
export function normalizeMessage(m) {
  if (!m || typeof m !== 'object') return undefined
  const whoRaw = String(m.who ?? m.from ?? m.role ?? m.author ?? m.speaker ?? '').trim()
  const who = PERSON.test(whoRaw) ? 'person' : CLAUDE.test(whoRaw) ? 'claude' : undefined
  if (!who) return undefined
  const text = bodyText(m.text ?? m.body ?? m.content ?? m.message ?? '').trim()
  if (!text) return undefined
  if (who === 'person' && ONLY_SLASH.test(text) && !text.includes('\n')) return undefined
  const at = [m.at, m.created_at, m.createdAt, m.timestamp, m.time, m.sent_at].find((v) => typeof v === 'string' && v.trim())
  const id = typeof m.id === 'string' && m.id.trim() ? m.id.trim() : undefined
  return { who, text, at: at ? at.trim() : undefined, id }
}

/** The messages in an import file's text (JSON or JSON lines), oldest first as given. */
export function parseConversation(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return []
  let items
  try {
    const value = JSON.parse(text)
    items = Array.isArray(value) ? value : Array.isArray(value?.messages) ? value.messages : [value]
  } catch {
    items = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const value = JSON.parse(line)
        if (Array.isArray(value?.messages)) items.push(...value.messages)
        else if (Array.isArray(value)) items.push(...value)
        else items.push(value)
      } catch { /* not a message */ }
    }
  }
  // A message's replies (read_thread pages put them under `replies`) follow it.
  const flat = []
  for (const item of items) {
    flat.push(item)
    if (Array.isArray(item?.replies)) flat.push(...item.replies)
  }
  return flat.map(normalizeMessage).filter(Boolean)
}

const keyOf = (m) => m.id ?? sha(`${m.who}\n${m.at ?? ''}\n${m.text}`).slice(0, 20)

/** A message as a line of Claude Code's transcript. */
function entryOf(m) {
  const base = { uuid: keyOf(m), timestamp: m.at ?? new Date().toISOString() }
  return m.who === 'person'
    ? { ...base, type: 'user', message: { role: 'user', content: m.text } }
    : { ...base, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: m.text }] } }
}

export const conversationPath = (root, sid) => join(sessionDir(root, sid), CONVERSATION_FILE)

/**
 * Add messages to a conversation's transcript, skipping ones it already has. Returns how many
 * were new. Messages are appended in the order given, after the ones already kept, so turn numbers
 * never move.
 */
export async function addToConversation(root, sid, messages) {
  const file = conversationPath(root, sid)
  const seen = new Set(existsSync(file) ? readTranscript(file).map((e) => e?.uuid).filter(Boolean) : [])
  const fresh = []
  for (const m of messages) {
    const entry = entryOf(m)
    if (seen.has(entry.uuid)) continue
    seen.add(entry.uuid)
    fresh.push(entry)
  }
  if (fresh.length === 0) return 0
  await mkdir(sessionDir(root, sid), { recursive: true })
  await appendFile(file, fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
  return fresh.length
}

/** The transcript a session's turns are read from: its own conversation file when it was imported. */
export const transcriptOf = (root, sid, meta) => (meta?.imported ? conversationPath(root, sid) : meta?.transcript)
