/**
 * Where a session's turns come from: Claude Code's transcript, and what the hooks saw themselves.
 *
 * Claude Code writes its transcript asynchronously, so when the Stop hook runs, the final answer of
 * the turn that just ended is often not in the file yet; the Stop input carries it as
 * `last_assistant_message` (#10). And a session may have no transcript file this process can read
 * at all. So the hooks keep a short journal of their own:
 *
 *   sessions/<sid>/journal.jsonl
 *     {"k":"u","n":7,"at":"...","key":"...","text":"..."}   a prompt (UserPromptSubmit), turn number n
 *     {"k":"a","at":"...","text":"..."}                      the answer it got (Stop); the last one per prompt counts
 *     {"k":"x","at":"..."}                                   a prompt that is no turn (a slash command, plumbing, memory
 *                                                            off): the answer after it belongs to no turn
 *
 * The transcript stays the source of truth when it exists (it also holds tool calls); the journal
 * fills in answers the file does not have yet, matched by the prompt's text. With no transcript,
 * the journal's prompts are the turns. Only the session's own hooks write its journal, one event
 * at a time, so it needs no lock; it keeps about the last 60 prompts.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { sessionDir } from './store.js'
import { humanTurns, readTranscript, turnsWithAnswers } from './transcript.js'

const MAX_TEXT = 12000
const KEEP_PROMPTS = 60
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()
const clipText = (text) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n…[${text.length - MAX_TEXT} more chars]` : text)

/** The same prompt as the transcript and the hook saw it: whitespace aside, the first 500 characters. */
export const promptKey = (text) => createHash('sha1').update(flat(text).slice(0, 500)).digest('hex').slice(0, 12)

const journalPath = (root, sid) => join(sessionDir(root, sid), 'journal.jsonl')

/** The journal's lines, oldest first; a line cut short by a crash is skipped. */
export async function readJournal(root, sid) {
  let raw
  try {
    raw = await readFile(journalPath(root, sid), 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (((e?.k === 'u' || e?.k === 'a') && typeof e.text === 'string') || e?.k === 'x') out.push(e)
    } catch { /* a line still being written */ }
  }
  return out
}

async function append(root, sid, entry, lines) {
  const file = journalPath(root, sid)
  await mkdir(sessionDir(root, sid), { recursive: true })
  if (lines.length > KEEP_PROMPTS * 3) {
    // Keep the newest prompts and their answers; older turns are in the transcript and the archive.
    const firstKept = lines.filter((e) => e.k === 'u').at(-KEEP_PROMPTS)
    const kept = lines.slice(Math.max(0, lines.indexOf(firstKept)))
    await writeFile(file, [...kept, entry].map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
    return
  }
  await appendFile(file, JSON.stringify(entry) + '\n', 'utf8')
}

/**
 * A prompt the UserPromptSubmit hook saw (its own words, see promptTurnText). Its number is the
 * next after the journal's last prompt, or `turn` (the next after the turns the session had at its
 * last Stop) when that is higher, so it matches the transcript's numbering.
 */
export async function notePrompt(root, sid, text, { at = new Date().toISOString(), turn } = {}) {
  const lines = await readJournal(root, sid)
  const last = lines.filter((e) => e.k === 'u').at(-1)
  const n = Math.max((Number.isInteger(last?.n) ? last.n : 0) + 1, Number.isInteger(turn) ? turn : 0)
  await append(root, sid, { k: 'u', n, at, key: promptKey(text), text: clipText(String(text)) }, lines)
  return n
}

/** A prompt that is no turn: whatever answer follows belongs to no turn either. */
export async function noteNonTurn(root, sid, { at = new Date().toISOString() } = {}) {
  const lines = await readJournal(root, sid)
  if (lines.length === 0 || lines.at(-1).k === 'x') return
  await append(root, sid, { k: 'x', at }, lines)
}

/** The answer the Stop hook saw (`last_assistant_message`); it belongs to the last prompt noted. */
export async function noteAnswer(root, sid, text, { at = new Date().toISOString() } = {}) {
  if (typeof text !== 'string' || !text.trim()) return
  const lines = await readJournal(root, sid)
  const owner = lines.findLast((e) => e.k !== 'a')
  if (owner?.k !== 'u') return
  await append(root, sid, { k: 'a', at, text: clipText(text.trim()) }, lines)
}

/** The journal as turns: [{ turn, at, key, user, answer }], each prompt with the last answer after it. */
export function journalTurns(lines) {
  const turns = []
  for (const e of lines) {
    if (e.k === 'u') turns.push({ turn: e.n, at: e.at, key: e.key ?? promptKey(e.text), user: e.text, answer: '' })
    else if (e.k === 'x') turns.push({ none: true })
    else if (e.k === 'a' && turns.length > 0) turns.at(-1).answer = e.text
  }
  // Numbers only grow; a repeated number (a journal written by an older version) keeps the newest.
  const byTurn = new Map()
  for (const t of turns) if (!t.none && Number.isInteger(t.turn)) byTurn.set(t.turn, t)
  return [...byTurn.values()].sort((a, b) => a.turn - b.turn)
}

const empty = (t) => ({ turn: t.turn, at: t.at, uuid: undefined, user: t.user, assistant: t.answer, final: t.answer, tools: [], files: [], reads: [], commands: [], calls: 0 })

/**
 * Give transcript turns the answers the journal has and the file does not yet (#10): the newest
 * journal prompt goes with the newest transcript turn of the same text, and so on back.
 */
export function withJournal(turns, jturns) {
  const answered = jturns.filter((j) => j.answer)
  if (answered.length === 0) return turns
  const byKey = new Map()
  for (const t of turns) {
    const key = promptKey(t.user)
    if (!byKey.has(key)) byKey.set(key, [])
    byKey.get(key).push(t)
  }
  for (const j of [...answered].reverse()) {
    const t = byKey.get(j.key)?.pop()
    if (!t) continue
    const head = flat(j.answer).slice(0, 200)
    if (flat(t.final).includes(head)) continue
    t.final = j.answer
    t.assistant = t.assistant && !flat(t.assistant).includes(head) ? `${t.assistant}\n\n${j.answer}` : j.answer
  }
  return turns
}

const hasTranscript = (path) => Boolean(path) && existsSync(path)

/** The session's turns as the hooks count them: [{ turn, text, at, uuid }]. `entries`: the transcript, when already read. */
export async function promptTurns(root, sid, transcriptPath, entries) {
  if (entries || hasTranscript(transcriptPath)) {
    const turns = humanTurns(entries ?? readTranscript(transcriptPath))
    if (turns.length > 0) return turns
  }
  return journalTurns(await readJournal(root, sid)).map((t) => ({ turn: t.turn, text: t.user, at: t.at, uuid: undefined }))
}

/** The session's turns with Claude's answers, for indexing and the archive (see turnsWithAnswers). */
export async function answerTurns(root, sid, transcriptPath, entries) {
  const jturns = journalTurns(await readJournal(root, sid))
  if (entries || hasTranscript(transcriptPath)) {
    const turns = turnsWithAnswers(entries ?? readTranscript(transcriptPath))
    if (turns.length > 0) return withJournal(turns, jturns)
  }
  return jturns.map(empty)
}
