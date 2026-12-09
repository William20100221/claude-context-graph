/**
 * Reading Claude Code's session transcript: the JSONL file a hook gets as `transcript_path`.
 *
 * A turn is one message the person typed, with everything Claude did until the next one. Turn
 * numbers (`t1`, `t2`, ...) count only those messages: not tool results, slash-command plumbing,
 * compaction summaries, hook-injected context or subagent (sidechain) traffic. They stay stable
 * when Claude Code compacts, because the transcript file keeps every earlier entry.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { SOURCE_KIND } from './core/chat.js'

export function readTranscript(path) {
  if (!path) return []
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EISDIR') return []
    throw error
  }
  const entries = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { entries.push(JSON.parse(line)) } catch { /* a line still being written */ }
  }
  return entries
}

const PLUMBING = /^(?:<local-command-|<command-name>|<command-message>|<command-args>|<bash-input>|<bash-stdout>|<bash-stderr>|<system-reminder>|<user-prompt-submit-hook>|<task-notification>|\[Request interrupted|Caveat: The messages below were generated)/

const REMINDERS = /<system-reminder>[\s\S]*?<\/system-reminder>|<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/g

const textBlocks = (content) => (Array.isArray(content) ? content : [])
  .filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')

/** The person's own words in a transcript entry, or undefined when the entry is not a typed message. */
export function humanText(entry) {
  if (entry?.type !== 'user' || entry.isMeta || entry.isCompactSummary || entry.isSidechain || entry.toolUseResult !== undefined) return undefined
  const content = entry.message?.content
  let text
  if (typeof content === 'string') text = content
  else if (Array.isArray(content) && !content.some((b) => b?.type === 'tool_result')) text = textBlocks(content)
  // Claude Code can put reminders (an opened file, a changed todo list) in the same message as the
  // prompt, before it: drop those, so the prompt itself still counts.
  text = text?.replace(REMINDERS, '').trim()
  if (!text || PLUMBING.test(text) || text.startsWith(`[${SOURCE_KIND}]`)) return undefined
  return text
}

/** Every typed message in order: [{ turn, index, text, at, uuid }]. */
export function humanTurns(entries) {
  const turns = []
  entries.forEach((entry, index) => {
    const text = humanText(entry)
    if (text) turns.push({ turn: turns.length + 1, index, text, at: entry.timestamp, uuid: entry.uuid })
  })
  return turns
}

const resultText = (block) => (typeof block?.content === 'string' ? block.content : textBlocks(block?.content))

/**
 * Every turn with Claude's visible answer: [{ turn, at, user, assistant, tools }]. `assistant` is
 * the text Claude wrote (tool calls and thinking left out), `tools` the names of the tools it used.
 */
export function turnsWithAnswers(entries) {
  const turns = humanTurns(entries)
  return turns.map((t, i) => {
    const end = turns[i + 1]?.index ?? entries.length
    const said = []
    const tools = []
    for (const entry of entries.slice(t.index + 1, end)) {
      if (entry?.isSidechain || entry?.type !== 'assistant') continue
      const content = entry.message?.content
      if (typeof content === 'string') said.push(content)
      else if (Array.isArray(content)) {
        const text = textBlocks(content).trim()
        if (text) said.push(text)
        for (const b of content) if (b?.type === 'tool_use' && typeof b.name === 'string' && !tools.includes(b.name)) tools.push(b.name)
      }
    }
    return { turn: t.turn, at: t.at, uuid: t.uuid, user: t.text, assistant: said.join('\n\n').trim(), tools }
  })
}

/** Turn `n` word for word: the prompt, Claude's text, its tool calls and (capped) tool results. */
export function turnText(entries, n, { maxToolChars = 1500 } = {}) {
  const turns = humanTurns(entries)
  const start = turns[n - 1]
  if (!start) return undefined
  const end = turns[n]?.index ?? entries.length
  const out = [`user:\n${start.text}`]
  for (const entry of entries.slice(start.index + 1, end)) {
    if (entry?.isSidechain) continue
    const content = entry.message?.content
    if (entry.type === 'assistant' && Array.isArray(content)) {
      const text = textBlocks(content).trim()
      if (text) out.push(`assistant:\n${text}`)
      for (const b of content) if (b?.type === 'tool_use') out.push(`tool call: ${b.name} ${JSON.stringify(b.input ?? {}).slice(0, 300)}`)
    } else if (entry.type === 'user' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_result') continue
        const text = resultText(b)
        out.push(`tool result:\n${text.length > maxToolChars ? `${text.slice(0, maxToolChars)}\n…[${text.length - maxToolChars} more chars]` : text}`)
      }
    }
  }
  return out.join('\n\n')
}

/**
 * A fingerprint of a conversation's first message. A resumed or forked session copies the earlier
 * transcript, so it starts with the same first message: such sessions are one line of work, and a
 * session never gets topics it already holds from its own past.
 */
export function firstKey(turns) {
  const first = turns[0]
  if (!first) return undefined
  return createHash('sha1').update(`${first.uuid ?? ''}\n${first.at ?? ''}\n${first.text}`).digest('hex').slice(0, 16)
}

/** A one-line title from the first message. */
export function titleOf(turns, width = 60) {
  const text = String(turns[0]?.text ?? '').replace(/\s+/g, ' ').trim()
  return text.length > width ? `${text.slice(0, width - 1)}…` : text
}
