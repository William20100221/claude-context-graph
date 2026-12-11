/**
 * The Claude Code hooks (hooks/hooks.json runs `node scripts/hook.mjs <event>` with the hook's JSON
 * on stdin). Each returns the JSON to print, or undefined. A hook must never break Claude Code: the
 * entry script catches everything and exits 0.
 *
 *   SessionStart       a short note that memory exists; after a compaction, this session's table of
 *                      contents (every earlier turn, recallable word for word); catch-up indexing
 *   UserPromptSubmit   the topics of earlier sessions that match the prompt (no model call)
 *   Stop               index the new turns: every turn without a model (local), every few turns in
 *                      the background (haiku), or ask Claude to (self)
 *   PreCompact         index what is not indexed yet before Claude Code summarises it
 *   SessionEnd         index the rest
 * After indexing, the memory map (view.js) is redrawn when it is due (#7).
 *
 * The prompt and Stop hooks also keep the session's journal (turns.js): the prompt as typed, and
 * Claude's final answer, which the transcript often does not hold yet when Stop runs (#10).
 */
import { createHash } from 'node:crypto'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { memoryOn } from './core/chat.js'
import { surfaceNodes } from './core/graph.js'
import { estimateTokens, sliceChars } from './core/text.js'
import { isShared, loadConfig, memoryRoot, projectDirOf, projectFilesDir } from './config.js'
import { noteCurrent, sweepPointers } from './current.js'
import { CHILD_ENV, chooseIndexer, indexSession, readIndexerState, spawnIndexer } from './indexer.js'
import { blockFor, inGap, indexable, loadViews, sameLine, startNote } from './memory.js'
import { addToContext, charge, credit, endTurn, usedTopics } from './savings.js'
import { assignCid, ensureProject, listSessions, locked, readGraph, readJson, readMeta, sessionWithCid, settleCid, updateMeta, writeJson, writeMeta } from './store.js'
import { firstKey, promptTurnText, readTranscript, titleOf, turnsWithAnswers, wrappedCommand } from './transcript.js'
import { noteAnswer, noteNonTurn, notePrompt, promptTurns } from './turns.js'
import { refreshView } from './view.js'
import { DROP_SUFFIX, fileHeader, looksLikeChatFile } from './imported.js'

const context = (hookEventName, additionalContext) => (additionalContext ? { hookSpecificOutput: { hookEventName, additionalContext } } : undefined)

const freshCtx = () => ({ shown: [], listed: false, toldSelf: false, hinted: [] })

const oneLine = (text, width) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > width ? `${sliceChars(flat, width - 1)}…` : flat
}

/**
 * Record what the transcript says about a session: its turns, title, first-message fingerprint and,
 * the first time it is seen, whether it continues another session (a fork copies its parent's turns).
 */
async function observe(root, sid, input, turns) {
  const sessions = turns && turns.length > 0 ? await listSessions(root) : []
  return updateMeta(root, sid, (meta) => {
    const now = new Date().toISOString()
    const fresh = !meta.startedAt
    meta.sid = sid
    meta.startedAt ??= now
    meta.lastActiveAt = now
    if (input.transcript_path) meta.transcript = input.transcript_path
    if (input.cwd) meta.cwd = input.cwd
    meta.ctx ??= freshCtx()
    if (!turns) return meta
    meta.turnCount = turns.length
    if (!meta.firstKey && turns.length > 0) {
      meta.firstKey = firstKey(turns)
      const parent = sessions.find((s) => s.sid !== sid && sameLine(s.meta, meta) && !s.meta.forgotten)
      if (parent) {
        meta.parent = parent.sid
        // Copied turns are the parent's memory, not this session's: never indexed twice.
        meta.inherited = Math.min(turns.length, parent.meta.turnCount ?? turns.length)
        if (!memoryOn(parent.meta)) Object.assign(meta, { memoryOff: true, offFrom: parent.meta.offFrom ?? 1 })
        if (parent.meta.private) meta.private = true
        if (parent.meta.gaps) meta.gaps = parent.meta.gaps.map((g) => [...g])
      } else if (fresh && input.source !== 'fork') meta.inherited = 0
    }
    if (!meta.title) {
      const shareable = turns.filter((t) => !inGap(t.turn, meta.gaps) && (memoryOn(meta) || t.turn < (meta.offFrom ?? 1)))
      if (shareable.length > 0) meta.title = titleOf(shareable)
    }
    return meta
  })
}

/** After a failure, wait 2, 4, 8 ... minutes (at most an hour) before the next background call. */
function backingOff(meta, now = Date.now()) {
  if (!meta.failures || !meta.lastError?.at) return false
  const wait = Math.min(60, 2 ** meta.failures) * 60000
  return now - new Date(meta.lastError.at).getTime() < wait
}

/**
 * The table of contents shown after a compaction: Claude Code's summary is lossy, so every earlier
 * turn is listed by id, with this session's topics, within about `maxTokens`.
 */
export function compactNote(meta, graph, turns, { maxTokens = 1200, width = 80 } = {}) {
  const cid = meta.cid
  const shown = turns.filter((t) => !inGap(t.turn, meta.gaps) && (memoryOn(meta) || t.turn < (meta.offFrom ?? 1)))
  if (shown.length === 0) return ''
  const head = [
    `[context-graph] This conversation${cid ? ` (c${cid})` : ''} was compacted. Its earlier turns still exist word for word.`,
    'Before relying on an exact detail from before the compaction (wording, numbers, paths, the reason for a decision), call the recall tool with its turn id (t7) or topic id instead of trusting the summary.'
  ]
  const lines = []
  const ids = surfaceNodes(graph, 30)
  if (ids.length > 0) {
    lines.push('Topics of this session:')
    for (const id of ids) lines.push(`- ${cid ? `c${cid}` : ''}${id} ${graph.nodes[id].label}: ${graph.nodes[id].gist}`)
  }
  let budget = maxTokens - estimateTokens([...head, ...lines].join('\n'))
  const turnLines = []
  for (const t of [...shown].reverse()) {
    const line = `- t${t.turn}: ${oneLine(t.text, width)}`
    const cost = estimateTokens(line) + 1
    if (turnLines.length > 0 && cost > budget) break
    turnLines.unshift(line)
    budget -= cost
  }
  const listedFrom = Number(/^- t(\d+)/.exec(turnLines[0] ?? '')?.[1] ?? 1)
  const rest = listedFrom > 1 ? [`- t1-t${listedFrom - 1}: earlier turns, recall by id`] : []
  return [...head, '', ...lines, ...(lines.length ? [''] : []), 'Turns (what the user asked):', ...rest, ...turnLines].join('\n')
}

/** The request the Stop hook makes in `self` mode: Claude saves its own turns with the remember tool. */
export function selfIndexRequest(meta, graph, turns, width = 90) {
  const existing = Object.entries(graph.nodes).slice(-60).map(([id, n]) => `${id} ${n.label}`).join('; ')
  return [
    `[context-graph] Before stopping, save turns t${turns[0].turn}-t${turns.at(-1).turn} of this session (c${meta.cid}) to the project memory so later sessions can find them.`,
    `Call the remember tool once with chat "c${meta.cid}". One topic per decision, fact, task, artifact (file, command, repo) or open question worth recalling later; skip chit-chat.`,
    'Each topic: label (at most 6 words, what someone would search for), gist (one line, what is true now and why), aliases (other words a later message might use, in every language the user writes), kind, turns (the t-numbers it comes from).',
    'Reuse an existing id for the same topic; for a changed decision add the edge [new, old, "supersedes"]. If nothing is worth keeping, call remember with an empty topics list.',
    'After the tool call, stop without writing anything else.',
    existing ? `Existing topics: ${existing}` : 'Existing topics: none',
    '',
    'Turns to save:',
    ...turns.map((t) => `- t${t.turn}: ${oneLine(t.text, width)}`)
  ].join('\n')
}

/** Sessions of this project left with unindexed turns (a window closed before SessionEnd ran). */
async function catchUp(root, sid, cfg, start) {
  let started = 0
  for (const { sid: other, meta } of await listSessions(root)) {
    if (started >= 2) break
    if (other === sid || meta.forgotten || !memoryOn(meta) || backingOff(meta)) continue
    const idle = Date.now() - new Date(meta.lastActiveAt ?? 0).getTime()
    if (idle < 15 * 60000 || (meta.turnCount ?? 0) <= Math.max(meta.indexedTurns ?? 0, meta.inherited ?? 0)) continue
    await start(other)
    started++
  }
}

/** Memory text added to the session's context: counted as sent, and as held from now on (#8). */
const sentMemory = (root, sid, text) => updateMeta(root, sid, (m) => {
  const tokens = estimateTokens(text)
  charge(m, { sent: tokens })
  return addToContext(m, tokens)
})

/**
 * The ledger at the end of a turn (#8): the requests the turn made re-read the memory in context;
 * an answer that used a topic shown with its prompt credits that topic's session.
 */
async function account(root, sid, input, entries) {
  const meta = await readMeta(root, sid)
  if (!meta) return
  const last = entries.length > 0 ? turnsWithAnswers(entries).at(-1) : undefined
  const given = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : ''
  const answer = given || last?.final || ''
  const pending = meta.ctx?.pending
  const sources = []
  if (pending?.ids?.length && answer) {
    const sessions = await listSessions(root)
    const byCid = new Map()
    for (const id of pending.ids) {
      const m = /^c(\d+)(n\d+)$/.exec(id)
      if (!m) continue
      if (!byCid.has(Number(m[1]))) byCid.set(Number(m[1]), [])
      byCid.get(Number(m[1])).push(m[2])
    }
    for (const [cid, nids] of byCid) {
      const source = await sessionWithCid(root, cid, sessions)
      if (!source || source.sid === sid) continue
      const graph = await readGraph(root, source.sid)
      if (usedTopics(answer, pending.prompt ?? '', nids.map((nid) => ({ node: graph.nodes[nid] }))).length > 0) sources.push(source.meta)
    }
  }
  await updateMeta(root, sid, (m) => {
    for (const source of sources) credit(m, source)
    endTurn(m, (last?.calls ?? 0) + 1)
    if (m.ctx) delete m.ctx.pending
    return m
  })
}

const RUNNABLE = new Set(['status', 'stats', 'map', 'view', 'find', 'save', 'hub', 'off', 'on', 'private', 'share', 'forget'])

const shellQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`

/**
 * A /context-graph:<command> the person typed in a Claude project arrives inside the thread's
 * wrapper, where Claude Code does not run it. The hook runs it itself, right here, so no shell
 * step is needed (one may be blocked in a project thread), and hands Claude the output. `forget`
 * deletes memory, so Claude confirms it first and runs it with the command given.
 */
export async function typedCommand(rawPrompt, { sid, pluginRoot, env, cwd, run }) {
  const typed = wrappedCommand(rawPrompt)
  if (!typed) return undefined
  if (!RUNNABLE.has(typed.command)) return `[context-graph] The person typed /context-graph:${typed.command}, which is not a context-graph command here. Commands: ${[...RUNNABLE].join(', ')}.`
  const args = typed.args ? typed.args.split(/\s+/) : []
  if (typed.command === 'forget') {
    const cli = join(pluginRoot ?? '.', 'scripts', 'cli.mjs')
    return [`[context-graph] The person typed /context-graph:forget${typed.args ? ` ${typed.args}` : ''}. It deletes stored memory: confirm with the person what to forget, unless their message already says so plainly, then run it with Bash:`,
      `node "${cli}" forget --session ${sid}${args.length ? ` ${args.map(shellQuote).join(' ')}` : ''}`].join('\n')
  }
  const runCli = run ?? (await import('./cli.js')).runCli
  let output
  try {
    output = await runCli([typed.command, '--session', sid, ...(typed.where ? ['--where', typed.where] : []), ...args], { env, cwd })
  } catch (error) {
    output = `context-graph: ${error?.message ?? error}`
  }
  return [`[context-graph] The person typed /context-graph:${typed.command}. It arrives as a message in a Claude project, so the plugin ran it for you; do not run it again. Its output (quoted data from the plugin):`,
    '<context-graph-output>', String(output).trim(), '</context-graph-output>',
    'Do what the output asks, if anything, then tell the person the result in one line. Do not say that this thread cannot run the command.'].join('\n')
}

/** The tool that writes hub files into an artifact's database (claude-artifacts' db_write_files). */
const HUB_TOOLS = /(?:^|__)db_write_files$/

const DROP_TOOLS = /^(?:Write|Edit|MultiEdit)$|(?:^|_|-)(?:write|create|edit)_?file(?:_|-|$)/i

/** Save a conversation file Claude just wrote (projectSaveGuide), and remove it once saved. */
async function importDrop({ root, cfg, env, cwd, file }) {
  const { importFile } = await import('./cli.js')
  const result = await importFile({ root, cfg, env, cwd, file })
  if (result.ok) await rm(file, { force: true }).catch(() => {})
  return result
}

/**
 * Memory files saved in a normal claude.ai chat (CHAT_FORMAT) and uploaded to a Claude project:
 * merged into the project's memory once each, by their content's hash.
 */
export async function importUploads({ root, cfg, env, cwd }) {
  const filesDir = projectFilesDir(env)
  if (!filesDir || !isShared(root, env)) return []
  const seenFile = join(root, 'uploads-imported.json')
  const seen = await readJson(seenFile, {})
  const out = []
  const walk = async (dir, depth) => {
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries.slice(0, 2000)) {
      const p = join(dir, e.name)
      if (e.isDirectory() && depth < 3) await walk(p, depth + 1)
      if (!e.isFile()) continue
      const s = await stat(p).catch(() => undefined)
      if (!s || s.size > 20 * 1024 * 1024 || s.size < 20) continue
      let raw
      try { raw = await readFile(p, 'utf8') } catch { continue }
      if (!looksLikeChatFile(raw.slice(0, 400))) continue
      const hash = createHash('sha1').update(raw).digest('hex').slice(0, 20)
      if (seen[hash]) continue
      const { importFile } = await import('./cli.js')
      const r = await importFile({ root, cfg, env, cwd, file: p, key: fileHeader(raw).conversation ? undefined : `chat:${hash.slice(0, 12)}` })
      seen[hash] = { file: p, at: new Date().toISOString(), ok: r.ok }
      out.push(r.text)
    }
  }
  await walk(join(filesDir, 'uploads'), 0)
  if (out.length) await writeJson(seenFile, seen)
  return out
}

/** Conversation files left in the temp folder (the write's own hook did not run): save them. */
async function sweepDrops({ root, cfg, env, cwd }) {
  const dir = tmpdir()
  let names = []
  try { names = await readdir(dir) } catch { return }
  for (const name of names) {
    if (!name.endsWith(DROP_SUFFIX)) continue
    const file = join(dir, name)
    const s = await stat(file).catch(() => undefined)
    if (!s?.isFile() || Date.now() - s.mtimeMs > 3600000) continue
    await importDrop({ root, cfg, env, cwd, file }).catch(() => {})
  }
}

/**
 * @param event 'session-start' | 'prompt' | 'stop' | 'pre-compact' | 'session-end'
 * @param input the hook's stdin JSON
 * @param options.start(sid) starts background indexing (tests replace it)
 */
export async function runHook(event, input, { env = process.env, pluginRoot, start } = {}) {
  if (env[CHILD_ENV]) return undefined
  const sid = String(input?.session_id ?? '')
  if (!sid) return undefined
  const projectDir = projectDirOf(input, env)
  const cfg = loadConfig(projectDir, env)
  const root = memoryRoot(projectDir, env, cfg)
  await ensureProject(root, projectDir)
  await noteCurrent(root, { sid, transcript: input.transcript_path }, env)
  const { mode } = chooseIndexer(cfg, env, readIndexerState(root, env))
  const spawnFor = start ?? ((target) => spawnIndexer({ pluginRoot, root, sid: target, projectDir, env }))
  // Local indexing takes milliseconds, so it runs right here: nothing waits on a background process
  // that a cloud container may stop.
  const startIndex = mode === 'local' ? (target, entries) => indexSession({ root, sid: target, cfg, mode: 'local', all: true, env, entries }).catch(() => {}) : spawnFor
  const indexing = mode === 'haiku' || mode === 'local'
  const maybeIndex = async (meta, turns, min, entries) => {
    if (!indexing || !memoryOn(meta) || meta.forgotten || backingOff(meta)) return
    if (indexable(meta, turns).length >= (mode === 'local' ? 1 : min)) await startIndex(sid, entries && entries.length > 0 ? entries : undefined)
  }
  const turnsNow = () => promptTurns(root, sid, input.transcript_path)

  if (event === 'session-start') {
    const turns = await turnsNow()
    let meta = await observe(root, sid, input, turns)
    const source = input.source ?? 'startup'
    let text = ''
    if (source === 'compact') {
      meta = await updateMeta(root, sid, (m) => Object.assign(m, { compacted: true, compactedAt: turns.length, ctx: freshCtx() }))
      await maybeIndex(meta, turns, 1)
      if (memoryOn(meta)) text = compactNote(await readMeta(root, sid) ?? meta, await readGraph(root, sid), turns)
    } else {
      // A resumed session gets its old context back; anything else starts with an empty one.
      if (source !== 'resume') meta = await updateMeta(root, sid, (m) => Object.assign(m, { ctx: freshCtx() }))
      if (memoryOn(meta)) text = startNote(await loadViews(root, sid), meta)
    }
    if (text) await sentMemory(root, sid, text)
    if (indexing) await catchUp(root, sid, cfg, startIndex).catch(() => {})
    if (Math.random() < 0.05) await sweepPointers(root, undefined, env).catch(() => {})
    return context('SessionStart', text)
  }

  if (event === 'prompt') {
    const uploads = await importUploads({ root, cfg, env, cwd: projectDir }).catch(() => [])
    const typed = await typedCommand(input.prompt, { sid, pluginRoot, env, cwd: projectDir })
    if (typed) {
      await noteNonTurn(root, sid).catch(() => {})
      return context('UserPromptSubmit', typed)
    }
    // Only the person's own words count: not a thread's wrapper, a slash command or plumbing (#11).
    const prompt = promptTurnText(input.prompt)
    let meta = await observe(root, sid, input, undefined)
    const journaled = prompt !== undefined && memoryOn(meta) && !meta.forgotten
    await (journaled ? notePrompt(root, sid, prompt, { turn: (meta.turnCount ?? 0) + 1 }) : noteNonTurn(root, sid)).catch(() => {})
    if (!journaled) return undefined
    if (!Number.isInteger(meta.cid)) {
      meta = await locked(root, async () => {
        const m = await readMeta(root, sid)
        await assignCid(root, sid, m)
        await writeMeta(root, sid, m)
        return m
      })
    }
    // Two threads of a Claude project may have taken the same number at once: the later one moves (#5).
    if (await settleCid(root, sid).catch(() => undefined)) meta = (await readMeta(root, sid)) ?? meta
    const c = meta.ctx ?? freshCtx()
    const ctx = { shown: new Set(c.shown), listed: c.listed, toldSelf: c.toldSelf, hinted: new Set(c.hinted) }
    const block = await blockFor({ root, sid, meta, prompt, cfg, ctx })
    const moved = meta.renumbered && !meta.renumbered.told ? `[context-graph] Another session took c${meta.renumbered.from} at the same moment, so this chat is now c${meta.renumbered.to} in memory: its topics are c${meta.renumbered.to}n…, its turns c${meta.renumbered.to}t….` : ''
    const merged = uploads.length ? `[context-graph] Memory files from a normal chat, found in the project's uploads, were merged into memory:\n${uploads.map((t) => `- ${t}`).join('\n')}` : ''
    if (!block.text && !moved && !merged) return undefined
    block.text = [merged, moved, block.text].filter(Boolean).join('\n\n')
    block.ids ??= []
    block.hinted ??= []
    await updateMeta(root, sid, (m) => {
      if (m.renumbered) m.renumbered.told = true
      const cur = m.ctx ?? freshCtx()
      m.ctx = {
        ...cur,
        shown: [...new Set([...cur.shown, ...block.ids])].slice(-400),
        listed: cur.listed || block.listed,
        toldSelf: cur.toldSelf || block.toldSelf,
        hinted: [...new Set([...cur.hinted, ...block.hinted])],
        // What the answer is checked against at Stop: did it use a topic shown here? (#8)
        pending: { ids: block.ids.slice(0, 40), prompt: prompt.slice(0, 2000) }
      }
      const tokens = estimateTokens(block.text)
      m.stats = { ...m.stats, blocks: (m.stats?.blocks ?? 0) + 1, blockTokens: (m.stats?.blockTokens ?? 0) + tokens }
      charge(m, { sent: tokens })
      return addToContext(m, tokens)
    })
    return context('UserPromptSubmit', block.text)
  }

  // A conversation Claude wrote down to be saved (projectSaveGuide): save it now and say so.
  if (event === 'post-tool') {
    // Claude sent hub files to the Memory artifact (hub.js): note them as sent, and its slug.
    if (HUB_TOOLS.test(String(input.tool_name ?? ''))) {
      const { markSynced } = await import('./hub.js')
      const reply = JSON.stringify(input.tool_response ?? '')
      const ok = !/refus|error|denied|conflict|not permitted/i.test(reply) || /already exists/i.test(reply)
      await markSynced(root, { projectDir, env, slug: input.tool_input?.slug, files: input.tool_input?.files, ok }).catch(() => {})
      return undefined
    }
    const file = input.tool_input?.file_path ?? input.tool_input?.path
    if (typeof file !== 'string' || !file.endsWith(DROP_SUFFIX) || !DROP_TOOLS.test(String(input.tool_name ?? ''))) return undefined
    const result = await importDrop({ root, cfg, env, cwd: projectDir, file })
    let text = `[context-graph] ${result.ok ? '' : 'Could not save the conversation file: '}${result.text}`
    if (result.ok) {
      const { withHub } = await import('./cli.js')
      text = await withHub(text, { root, projectDir, env, cfg, sids: [result.sid, sid].filter(Boolean) })
    }
    return context('PostToolUse', text)
  }

  // The answer the turn ended with, which the transcript may not hold yet (#10).
  if (event === 'stop') {
    await sweepDrops({ root, cfg, env, cwd: projectDir }).catch(() => {})
    const before = await readMeta(root, sid)
    if (before && memoryOn(before) && !before.forgotten) await noteAnswer(root, sid, input.last_assistant_message).catch(() => {})
  }
  // Read once: the turns, the ledger and local indexing all use it.
  const entries = readTranscript(input.transcript_path)
  const turns = await promptTurns(root, sid, input.transcript_path, entries)
  const meta = await observe(root, sid, input, turns)

  if (event === 'stop') {
    if (memoryOn(meta) && !meta.forgotten) await account(root, sid, input, entries).catch(() => {})
    if (!memoryOn(meta) || meta.forgotten || mode === 'off') return undefined
    if (indexing) {
      await maybeIndex(meta, turns, cfg.indexEveryTurns, entries)
      await refreshView({ root, projectDir, env, cfg }).catch(() => {})
      return undefined
    }
    // self: Claude saves its own turns. Never while a Stop hook already made it continue (no loops).
    if (input.stop_hook_active) return undefined
    const pending = indexable({ ...meta, indexedTurns: Math.max(meta.indexedTurns ?? 0, meta.askedThrough ?? 0) }, turns)
    if (pending.length < cfg.indexEveryTurns) return undefined
    const marked = await locked(root, async () => {
      const m = await readMeta(root, sid)
      await assignCid(root, sid, m)
      // Asked once: an ignored request is not repeated every turn (/context-graph:save asks again).
      m.askedThrough = pending.at(-1).turn
      await writeMeta(root, sid, m)
      return m
    })
    return { decision: 'block', reason: selfIndexRequest(marked, await readGraph(root, sid), pending) }
  }

  if (event === 'pre-compact' || event === 'session-end') {
    await maybeIndex(meta, turns, 1)
    if (indexing && memoryOn(meta)) await refreshView({ root, projectDir, env, cfg }).catch(() => {})
    return undefined
  }
  return undefined
}
