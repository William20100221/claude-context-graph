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

/**
 * Wrappers a Claude project thread puts around every message (#11). Only the person's words in
 * them count: the bodies of `<message>` (the ones marked trigger="true" when any are), `<cited>`
 * and `<note>`. A wrapper with no such body (an event, a reminder) is no prompt at all.
 */
const WRAPPERS = new Set(['wake', 'coordinator-relay', 'relay', 'thread-relay', 'session-context', 'forwarded_user_turns'])
const WRAPPER_OPEN = /^\s*<([a-z][\w-]*)\b[^>]*>/i
const BODY = /<(message|cited|note)\b([^>]*)>([\s\S]*?)<\/\1>/g
const ENTITIES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&amp;': '&' }
const unescapeXml = (text) => text.replace(/&(?:lt|gt|quot|#39|apos|amp);/g, (m) => ENTITIES[m])

/** What the person wrote in a prompt: the prompt itself, or the words inside a thread's wrapper. */
export function promptText(raw) {
  const text = String(raw ?? '')
  const open = WRAPPER_OPEN.exec(text)
  if (!open || !WRAPPERS.has(open[1].toLowerCase())) return text
  const bodies = [...text.matchAll(BODY)].map((m) => ({ tag: m[1], trigger: /\btrigger\s*=\s*["']true["']/.test(m[2]), text: unescapeXml(m[3]).trim() })).filter((b) => b.text)
  const triggered = bodies.filter((b) => b.tag === 'message' && b.trigger)
  const keep = triggered.length > 0 ? [...triggered, ...bodies.filter((b) => b.tag !== 'message')] : bodies
  return keep.map((b) => b.text).join('\n\n')
}

/**
 * A context-graph command the person typed in a Claude project ("/context-graph:save"). It reaches
 * the session inside the thread's wrapper, so Claude Code does not run it as a command: returns
 * { command, args } so the hook can tell Claude to run it, or undefined.
 */
export function wrappedCommand(raw) {
  const text = String(raw ?? '').replace(REMINDERS, '').trim()
  const open = WRAPPER_OPEN.exec(text)
  if (!open || !WRAPPERS.has(open[1].toLowerCase())) return undefined
  for (const m of text.matchAll(BODY)) {
    const person = (m[1] === 'message' && /\btrigger\s*=\s*["']true["']/.test(m[2]) && !/\bfrom\s*=\s*["'](?:system|agent|bot)["']/.test(m[2])) || m[1] === 'cited'
    if (!person) continue
    const hit = /^\/context-graph:([a-z]+)(?:[ \t]+([^\n]*))?$/i.exec(unescapeXml(m[3]).trim())
    if (!hit) continue
    // Where it was typed: a thread's first message (its id is the thread's) started that thread
    // for the command, so it was typed in the project chat; a later message was typed in the thread.
    const thread = /<thread\b[^>]*\bts\s*=\s*["']([^"']+)["']/i.exec(text)?.[1]
    const id = /\bid\s*=\s*["']([^"']+)["']/i.exec(m[2])?.[1]
    const where = m[1] === 'cited' || !thread ? undefined : id && id === thread ? 'project-chat' : `thread:${thread}`
    return { command: hit[1].toLowerCase(), args: (hit[2] ?? '').trim(), ...(where ? { where } : {}) }
  }
  return undefined
}

/** Slash commands typed as a prompt ("/context-graph:status", "/clear"): plumbing, never a turn. */
const SLASH = /^\/[a-z][\w-]*(?::[\w-]+)?(?:\s|$)/i

/** A prompt's own words as a turn holds them, or undefined when it is not a typed message (#11). */
export function promptTurnText(raw) {
  const text = promptText(String(raw ?? '').replace(REMINDERS, '').trim()).replace(REMINDERS, '').trim()
  if (!text || PLUMBING.test(text) || SLASH.test(text) || text.startsWith(`[${SOURCE_KIND}]`)) return undefined
  return text
}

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
  // A thread's wrapper holds the person's words; one that holds none is not a turn (#11).
  text = promptText(text).trim()
  if (!text || PLUMBING.test(text)) return undefined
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

/** Tools that change the file they name (Claude Code's own, and MCP file tools by their verb). */
const CHANGES_FILE = /^(?:Edit|MultiEdit|Write|NotebookEdit)$|(?:^|_|-)(?:write|edit|create|patch|replace|insert|append|move|rename|delete)(?:_|-|$)/i
const READS_FILE = /^Read$|(?:^|_|-)(?:read|view)_?file(?:_|-|$)/i

/** The file a tool call names, if any. */
const fileOf = (input) => [input?.file_path, input?.notebook_path, input?.path].find((p) => typeof p === 'string' && p.trim() && p.length < 400)

/**
 * Every turn with Claude's visible answer: [{ turn, at, uuid, user, assistant, final, tools, files,
 * reads, commands }]. `assistant` is all the text Claude wrote (tool calls and thinking left out),
 * `final` the text after its last tool call (the answer the turn ends with), `tools` the names of
 * the tools it used, `files` the files it changed, `reads` the files it only read, `commands` the
 * shell commands it ran (each capped at 2,000 characters), `calls` how many tool calls it made.
 */
export function turnsWithAnswers(entries) {
  const turns = humanTurns(entries)
  return turns.map((t, i) => {
    const end = turns[i + 1]?.index ?? entries.length
    const said = []
    const tools = []
    const files = []
    const reads = []
    const commands = []
    let calls = 0
    let final = []
    const push = (list, value) => { if (!list.includes(value)) list.push(value) }
    for (const entry of entries.slice(t.index + 1, end)) {
      if (entry?.isSidechain || entry?.type !== 'assistant') continue
      const content = entry.message?.content
      if (typeof content === 'string') {
        said.push(content)
        final.push(content)
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            said.push(b.text.trim())
            final.push(b.text.trim())
          } else if (b?.type === 'tool_use' && typeof b.name === 'string') {
            calls++
            push(tools, b.name)
            final = []
            const file = fileOf(b.input)
            if (file && CHANGES_FILE.test(b.name)) push(files, file)
            else if (file && READS_FILE.test(b.name)) push(reads, file)
            if (typeof b.input?.command === 'string' && b.input.command.trim()) push(commands, b.input.command.trim().slice(0, 2000))
          }
        }
      }
    }
    const answer = said.join('\n\n').trim()
    return { turn: t.turn, at: t.at, uuid: t.uuid, user: t.text, assistant: answer, final: final.join('\n\n').trim() || said.at(-1) || '', tools, files: files.slice(0, 40), reads: reads.filter((f) => !files.includes(f)).slice(0, 40), commands: commands.slice(0, 40), calls }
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
