/**
 * The reports and switches behind the slash commands (`node scripts/cli.mjs <command> ...`), also
 * usable from a terminal inside a project folder.
 *
 *   status              what is stored, this session's state, how indexing runs, the last error
 *   stats               tokens memory saved and cost, for this session and the project (#8)
 *   map                 every session with its best-connected topics
 *   view [--out <file>] [--no-open]   the memory map as an HTML page, opened in the browser (#7)
 *   find <words>        topics matching the words
 *   recall <id>         what the recall tool returns for an id
 *   save                index this session now (or, in self mode, ask Claude to); in a Claude
 *                       project, also say how to save the whole conversation (import)
 *   import --conversation <name> --file <path> [--title <t>]
 *                       save a conversation Claude read itself (a Claude project's chat or thread)
 *   hub [--all]         put Memory in the claude.ai sidebar (an artifact every chat can read), or send
 *                       it the conversations it does not have yet (hub.js)
 *   off | on            stop or resume memory for this session
 *   private | share     hide this session from other sessions, or share it again
 *   forget [this|cN|all]  delete stored memory
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

import { memoryOn, sharedOn } from './core/chat.js'
import { emptyGraph } from './core/graph.js'
import { renderMap } from './core/render.js'
import { loadConfig, memoryRoot, placeOf } from './config.js'
import { currentSid, sidOfChat } from './current.js'
import { chooseIndexer, findClaude, indexLogPath, indexSession, readIndexerState } from './indexer.js'
import { indexable, loadViews } from './memory.js'
import { selfIndexRequest } from './hooks.js'
import { assignCid, listSessions, locked, readGraph, readMeta, sessionDir, writeGraph, writeMeta, writeMsgs } from './store.js'
import { promptTurns } from './turns.js'
import { addToConversation, conversationOfFile, conversationPath, DROP_SUFFIX, fileHeader, importSid, parseConversation, transcriptOf } from './imported.js'
import { readTranscript, titleOf } from './transcript.js'

/** This script, for commands Claude is told to run. */
export const CLI_PATH = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url))

const inProject = (env) => env.CLAUDE_CODE_PROJECTS_SESSION === '1'

/**
 * How to save a whole Claude project conversation: the session that runs a command there holds
 * only part of it (the project chat's session is restarted often; a thread started for a command
 * holds none of the chat it was typed in), but Claude can read all of it and import it.
 */
export function projectSaveGuide(cli = CLI_PATH, saved = [], where) {
  const already = saved.length > 0
    ? [`Already saved: ${saved.map((x) => `${x.conversation} (c${x.cid}) through ${x.lastAt ?? 'an unknown time'}`).join('; ')}. Messages saved before are skipped, so write only the ones after that time (plus a few before it to be safe).`]
    : []
  const drop = (name) => join(tmpdir(), `${name}${DROP_SUFFIX}`)
  const thread = /^thread:(.+)$/.exec(where ?? '')?.[1]
  const pick = where === 'project-chat'
    ? `1. The person typed the command in the project chat (this thread was started just to run it, so it holds nothing else): save the project chat, not this thread. Read it with read_project_chat, full_bodies true, every page (follow the cursor until has_more is false).`
    : thread
      ? `1. The person typed the command in this thread: save this thread. Read it with read_thread (thread_id ${thread}), full_bodies true, oldest_first, every page.`
      : '1. Pick the conversation the person asked in. In the project chat, or in a thread that was started just to run this command, that is the project chat: read it with read_project_chat. Otherwise it is this thread: read it with read_thread. Use full_bodies true and oldest_first order where offered, and read every page.'
  const target = where === 'project-chat' ? `to ${drop('project-chat')}` : thread ? `to ${drop(`thread-${thread}`)}` : `to ${drop('project-chat')} for the project chat, or ${drop('thread-<the thread id>')} for a thread,`
  return [
    'In a Claude project this session holds only part of the conversation, so also save the whole conversation now. No command is needed:',
    pick,
    `2. With the Write tool, write its messages, oldest first, ${target} as {"title": "<what the conversation is about, a few words>", "messages": [{"who": "person" or "claude", "at": "<the message time>", "id": "<the message id>", "text": "<the words>"}]}. Copy the person\'s messages and Claude\'s replies word for word; leave out status cards, checklists and system notices. For a long conversation, write it in parts, oldest first, one file at a time: each part adds to the same conversation and skips messages it already has.`,
    `3. The plugin saves each file as soon as it is written and tells you the result. Only if it says nothing, run: node "${cli}" import --file <the file>`,
    '4. Tell the person both results in one line each.',
    ...already
  ].join('\n')
}

function argValue(args, name) {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  args.splice(i, 2)
  return v
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Index a session's pending turns now, or (self mode) ask Claude to save them. */
async function saveSession({ root, sid, meta, cfg, env, call, name, turnsOf }) {
  if (!meta) return 'Nothing to save yet: this session has not been recorded (send a message first).'
  if (!memoryOn(meta)) return 'Memory is off in this session; /context-graph:on turns it back on.'
  const { mode } = chooseIndexer(cfg, env, readIndexerState(root, env))
  const turns = await turnsOf(meta)
  const pending = indexable(meta, turns)
  if (pending.length === 0) return `Nothing new to save: all ${plural(turns.length, 'turn')} of ${name} are indexed.`
  if (mode === 'self' || mode === 'off') {
    const marked = await locked(root, async () => {
      const m = await readMeta(root, sid)
      await assignCid(root, sid, m)
      m.askedThrough = pending.at(-1).turn
      await writeMeta(root, sid, m)
      return m
    })
    return selfIndexRequest(marked, await readGraph(root, sid), pending)
  }
  const result = await indexSession({ root, sid, cfg, all: true, env, ...(call ? { call } : {}) })
  if (result.error) return `Indexing failed: ${result.error}`
  if (result.skipped) return `Nothing indexed: ${result.skipped}.`
  return `Indexed turns t${result.indexed[0]}-t${result.indexed[1]} of ${name}${result.mode === 'local' ? ' (without a model)' : ''}: ${plural(result.created, 'new topic')}, ${plural(result.topics, 'topic')} in this session.`
}

/**
 * Save a conversation file (see imported.js) as its own session and index it. The conversation's
 * name comes from `key`, else the file's own `conversation`, else its name
 * (`project-chat.context-graph.json` is "project-chat", `thread-<id>.context-graph.json` "thread:<id>").
 * Returns { ok, text }.
 */
export async function importFile({ root, cfg, env = process.env, cwd = process.cwd(), call, file, key, title }) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    return { ok: false, text: `Cannot read ${file}: ${error?.code ?? error?.message ?? error}` }
  }
  const head = fileHeader(raw)
  const conversation = key || head.conversation || conversationOfFile(file)
  if (!conversation) return { ok: false, text: 'Name the conversation: --conversation project-chat, or thread:<id>.' }
  const messages = parseConversation(raw)
  if (messages.length === 0 && /^thread:/.test(conversation) && /context-graph:/.test(raw)) return { ok: false, text: `Nothing to save in ${conversation}: it holds only the /context-graph command. When save is a thread's first message, it was typed in the project chat: save the project chat instead (read_project_chat, written to ${join(tmpdir(), `project-chat${DROP_SUFFIX}`)}).` }
  if (messages.length === 0) return { ok: false, text: `No messages found in ${file}. Expected {"title": "...", "messages": [{"who": "person" or "claude", "at": "<time>", "text": "<the words>"}]}.` }
  const name = title || head.title
  const isid = importSid(conversation)
  const before = await promptTurns(root, isid, conversationPath(root, isid))
  const added = await addToConversation(root, isid, messages)
  const turns = await promptTurns(root, isid, conversationPath(root, isid))
  const now = new Date().toISOString()
  const m = await locked(root, async () => {
    const cur = (await readMeta(root, isid)) ?? { sid: isid, startedAt: messages.find((x) => x.at)?.at ?? now }
    cur.imported = { conversation, at: now }
    cur.lastActiveAt = now
    cur.turnCount = turns.length
    if (name) cur.title = name
    else cur.title ??= titleOf(turns)
    if (inProject(env)) cur.cwd ??= cwd
    await assignCid(root, isid, cur)
    await writeMeta(root, isid, cur)
    return cur
  })
  const what = `"${m.title}" (c${m.cid}): ${plural(added, 'new message')}, ${plural(turns.length, 'turn')} in all`
  if (!memoryOn(m)) return { ok: true, text: `Saved ${what}. Memory is off for it, so it was not indexed.` }
  // Topics the file brings (a memory file made in a normal chat): its turn numbers count the
  // file's own person messages, which follow the turns this conversation already had.
  let brought = ''
  if (head.topics?.length && added > 0) {
    const { remember } = await import('./tools.js')
    const offset = before.length
    const topics = head.topics.slice(0, 200).map((t) => ({ ...t, id: null, turns: (Array.isArray(t.turns) ? t.turns : []).map((n) => Number(String(n).replace(/^t/i, '')) + offset).filter(Number.isInteger) }))
    const r = await remember(root, isid, { chat: `c${m.cid}`, summary: name, topics }, cfg)
    brought = ` ${r.isError ? `Its topics were not saved: ${r.text}` : `Its own topics: ${r.text.replace(/^\[context-graph\]\s*/, '')}`}`
  }
  const saved = await saveSession({ root, sid: isid, meta: await readMeta(root, isid) ?? m, cfg, env, call, name: `c${m.cid}`, turnsOf: () => turns })
  return { ok: true, sid: isid, text: `Saved ${what}.${brought} ${saved}` }
}

/**
 * A result, followed by the files that add its conversations to the person's Memory artifact in
 * the claude.ai sidebar (hub.js), when there is something new to send. Never fails the result.
 */
export async function withHub(text, { root, projectDir, env, cfg, sids }) {
  if (cfg?.hub === false || !sids?.length) return text
  try {
    const { exportHub } = await import('./hub.js')
    const exported = await exportHub(root, { projectDir, env, sids })
    return exported.text ? `${text}\n\n${exported.text}` : text
  } catch {
    return text
  }
}

export async function runCli(argv, { env = process.env, cwd = process.cwd(), call } = {}) {
  const args = [...argv]
  const explicit = argValue(args, '--session')
  // Where the person typed save in a Claude project (hooks.js): project-chat, or thread:<id>.
  const where = argValue(args, '--where')
  const [command = 'status', ...rest] = args
  const projectDir = env.CLAUDE_PROJECT_DIR || cwd
  const cfg = loadConfig(projectDir, env)
  const root = memoryRoot(projectDir, env, cfg)
  // An unexpanded ${CLAUDE_SESSION_ID} (older Claude Code) is no session id.
  const given = explicit && !/^\$|^\s*$/.test(explicit) ? explicit : undefined
  const sid = given ?? (await currentSid(root, { env }))
  const meta = sid ? await readMeta(root, sid) : undefined
  const turnsOf = (m) => promptTurns(root, sid, transcriptOf(root, sid, m))
  const name = meta?.cid ? `c${meta.cid}` : 'this session'

  switch (command) {
    case 'status': {
      const sessions = (await listSessions(root)).filter((s) => !s.meta.forgotten)
      let topics = 0
      for (const s of sessions) topics += Object.keys((await readGraph(root, s.sid)).nodes).length
      const choice = chooseIndexer(cfg, env, readIndexerState(root, env))
      const place = placeOf(root, env)
      const kept = sessions.reduce((n, s) => n + (s.meta.archive?.turns ?? 0), 0)
      const keptTokens = sessions.reduce((n, s) => n + (s.meta.archive?.tokens ?? 0), 0)
      const lines = [
        `context-graph memory for ${projectDir}`,
        `${plural(sessions.filter((s) => Number.isInteger(s.meta.cid)).length, 'session')}, ${plural(topics, 'topic')}, ${plural(kept, 'turn')} kept word for word (about ${keptTokens} tokens) · stored in ${place.text}`
      ]
      if (!place.lasts) lines.push('Warning: this session\'s home is thrown away when it ends (a Cowork task with no folder of yours to work in), so this memory lasts only until then. Connect a folder and work in it to keep memory.')
      if (meta) {
        const turns = await turnsOf(meta)
        const flags = [memoryOn(meta) ? 'memory on' : 'memory off', sharedOn(meta) ? 'shared' : 'private'].join(', ')
        lines.push(`This session: ${name}, ${plural(turns.length, 'turn')}, ${Math.min(meta.indexedTurns ?? 0, turns.length)} indexed, ${plural(indexable(meta, turns).length, 'turn')} waiting · ${flags}`)
        const st = meta.stats ?? {}
        lines.push(`Sent to Claude here: ${plural(st.blocks ?? 0, 'memory note')} (about ${st.blockTokens ?? 0} tokens) · ${plural(st.recalls ?? 0, 'recall')} (about ${st.recallTokens ?? 0} tokens)`)
      } else lines.push('This session: not seen yet (the hooks record it on its first message).')
      const claude = findClaude(env)
      const every = plural(cfg.indexEveryTurns, 'turn')
      lines.push(choice.mode === 'haiku'
        ? `Indexing: in the background with ${cfg.indexCommand ? cfg.indexCommand.join(' ') : `claude -p --model ${cfg.model}`} every ${every}, before compaction and at session end${claude || cfg.indexCommand ? '' : ' (claude not found on PATH!)'}`
        : choice.mode === 'local' ? `Indexing: on this machine without a model (local), every turn: ${choice.reason}`
          : choice.mode === 'self' ? `Indexing: Claude saves its own turns every ${every} (${choice.reason})` : `Indexing: off (${choice.reason})`)
      const failing = sessions.map((s) => s.meta).filter((m) => m.lastError).sort((a, b) => String(b.lastError.at).localeCompare(String(a.lastError.at)))[0]
      if (failing) lines.push(`Last indexing problem (${failing.cid ? `c${failing.cid}` : 'a session'}, ${failing.lastError.at.slice(0, 16).replace('T', ' ')}): ${failing.lastError.message}`)
      const log = indexLogPath(root, env)
      if (existsSync(log)) {
        const tail = readFileSync(log, 'utf8').trim().split('\n').slice(-3)
        if (tail[0]) lines.push('Index log (last lines):', ...tail.map((l) => `  ${l.slice(0, 200)}`))
      }
      lines.push('Settings: ~/.claude/context-graph/config.json or <project>/.claude/context-graph.json')
      return lines.join('\n')
    }
    case 'stats': {
      const { savingsReport } = await import('./savings.js')
      const sessions = (await listSessions(root)).filter((s) => !s.meta.forgotten)
      return [`context-graph savings for ${projectDir}`, savingsReport(sessions, meta)].join('\n')
    }
    case 'map': {
      const views = (await loadViews(root, sid)).filter((v) => Object.keys(v.graph.nodes).length > 0)
      return renderMap(views).replace('/context-graph build indexes this one now', '/context-graph:save indexes this one now').replace(/ · 1 topics · /g, ' · 1 topic · ')
    }
    case 'view': {
      const { writeView } = await import('./view.js')
      const open = !rest.includes('--no-open')
      const out = argValue(rest, '--out')
      const r = await writeView({ root, projectDir, env, out: out ? resolve(cwd, out) : undefined, open })
      const what = `${plural(r.sessions, 'session')} and ${plural(r.topics, 'topic')}`
      const empty = r.topics === 0 ? ' Nothing is indexed yet, so it is empty for now.' : ''
      if (r.opened) return `Memory map of ${what} opened in your browser: ${r.file}${empty}`
      if (r.shared) return `Memory map of ${what} saved in this Claude project's files: ${r.file} (open it from the project's files; it is redrawn after indexing).${empty}`
      return `Memory map of ${what} saved: ${placeOf(r.file, env).text} (open this file in a browser).${empty}`
    }
    case 'find': {
      const { search } = await import('./tools.js')
      return (await search(root, sid, { query: rest.join(' '), limit: 20 })).text
    }
    case 'recall': {
      const { recall } = await import('./tools.js')
      return (await recall(root, sid, { id: rest.join(' '), depth: 1 }, cfg)).text
    }
    case 'hub': {
      const { exportHub, hubSetupGuide, readHub } = await import('./hub.js')
      const hub = await readHub(root)
      const exported = await exportHub(root, { projectDir, env, all: rest.includes('--all') })
      return hubSetupGuide(hub, exported)
    }
    case 'save': {
      const result = await saveSession({ root, sid, meta, cfg, env, call, name, turnsOf })
      if (!inProject(env) || meta?.imported) return withHub(result, { root, projectDir, env, cfg, sids: sid ? [sid] : [] })
      const saved = []
      for (const { sid: s, meta: m } of await listSessions(root)) {
        if (!m.imported || m.forgotten) continue
        const last = readTranscript(conversationPath(root, s)).at(-1)
        saved.push({ conversation: m.imported.conversation, cid: m.cid, lastAt: last?.timestamp })
      }
      return `${result}\n\n${projectSaveGuide(CLI_PATH, saved, where)}`
    }
    case 'import': {
      const file = argValue(rest, '--file')
      const key = (argValue(rest, '--conversation') ?? argValue(rest, '--key'))?.trim()
      const title = argValue(rest, '--title')?.trim()
      if (!file) return 'Usage: import --file <messages.json> [--conversation <name, e.g. project-chat or thread:<id>>] [--title <title>]'
      const r = await importFile({ root, cfg, env, cwd, call, file: resolve(cwd, file), key, title })
      return r.ok ? withHub(r.text, { root, projectDir, env, cfg, sids: r.sid ? [r.sid] : [] }) : r.text
    }
    case 'off':
    case 'on':
    case 'private':
    case 'share': {
      if (!sid) return 'No session recorded yet: send a message first, then run this again.'
      const turns = await turnsOf(meta)
      const after = await locked(root, async () => {
        const m = (await readMeta(root, sid)) ?? { sid, startedAt: new Date().toISOString() }
        if (command === 'off' && memoryOn(m)) Object.assign(m, { memoryOff: true, offFrom: turns.length + 1 })
        if (command === 'on' && !memoryOn(m)) {
          const from = m.offFrom ?? 1
          if (turns.length >= from) m.gaps = [...(m.gaps ?? []), [from, turns.length]]
          delete m.memoryOff
          delete m.offFrom
          m.ctx = { shown: m.ctx?.shown ?? [], listed: false, toldSelf: false, hinted: [] }
        }
        if (command === 'private') m.private = true
        if (command === 'share') delete m.private
        await writeMeta(root, sid, m)
        return m
      })
      if (command === 'off') return `Memory is off for ${name}: from now on it gets no notes from earlier sessions, cannot read them, and nothing it says is indexed (also after /context-graph:on). Earlier turns stay as they were.`
      if (command === 'on') return `Memory is on again for ${name}. What was typed while it was off stays out of memory.${after.private ? ' The session is still private.' : ''}`
      if (command === 'private') return `${name} is private: other sessions no longer see its topics or turns. It still gets notes from shared sessions.`
      return `${name} is shared again: other sessions can find its topics.`
    }
    case 'forget': {
      const target = rest[0]?.trim() || 'this'
      let sids
      if (target === 'all') sids = (await listSessions(root)).map((s) => s.sid)
      else if (target === 'this') sids = sid ? [sid] : []
      else {
        const other = await sidOfChat(root, target)
        if (!other) return `No session ${target} in this project's memory.`
        sids = [other]
      }
      if (sids.length === 0) return 'Nothing to forget.'
      let removed = 0
      for (const s of sids) {
        await locked(root, async () => {
          const m = await readMeta(root, s)
          if (!m) return
          const count = (await promptTurns(root, s, transcriptOf(root, s, m))).length || (m.turnCount ?? 0)
          removed += Object.keys((await readGraph(root, s)).nodes).length
          await writeMsgs(root, s, { v: 1, t: {} })
          await writeGraph(root, s, emptyGraph())
          // Its turns so far are never indexed or served again; later turns are remembered as usual.
          const gaps = count > 0 ? [...(m.gaps ?? []), [1, count]] : m.gaps
          for (const k of ['summary', 'title', 'subject', 'type', 'project', 'parts', 'lastError']) delete m[k]
          Object.assign(m, { gaps, indexedTurns: Math.max(m.indexedTurns ?? 0, count), askedThrough: count, archive: { turns: 0, tokens: 0, through: count }, forgottenAt: new Date().toISOString(), ctx: { shown: [], listed: false, toldSelf: false, hinted: [] } })
          await writeMeta(root, s, m)
        })
      }
      return `Forgot ${plural(removed, 'topic')} from ${target === 'all' ? plural(sids.length, 'session') : target === 'this' ? name : target}. Their stored text is deleted; Claude Code's own transcripts are untouched (claude purge removes those).`
    }
    case 'where':
      return sid ? sessionDir(root, sid) : root
    default:
      return `Unknown command "${command}". Commands: status, stats, map, view, find, recall, save, import, hub, off, on, private, share, forget.`
  }
}
