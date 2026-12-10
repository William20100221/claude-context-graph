/**
 * Indexing: turning a session's new turns into topics.
 *
 * Three indexers (`indexer` setting; `auto` picks one, see chooseIndexer):
 *   haiku  a background `claude -p` on Haiku with the user's own Claude Code sign-in, off the
 *          critical path: a hook starts it detached and returns at once. It reads the turns, asks
 *          for the JSON the core's builder prompt describes, and merges the answer under the
 *          project lock. The prompt is ordered from most to least stable (core builder.js), so
 *          repeated calls share a cached prefix.
 *   local  no model (local-indexer.js): topics read from the turns themselves, inside the hook, in
 *          milliseconds. Used where `claude -p` cannot run: cloud sessions such as Claude project
 *          threads (not signed in), no CLI, or after a sign-in error (#4).
 *   self   the Stop hook asks Claude, in the session, to call the `remember` tool (see hooks.js).
 */
import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, open, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

import { builderPrompt, parseBuilderOutput, planSpan } from './core/builder.js'
import { mergeDelta } from './core/graph.js'
import { mergeParts } from './core/labels.js'
import { isShared, stateDir } from './config.js'
import { localIndex } from './local-indexer.js'
import { charge } from './savings.js'
import { inGap, indexable } from './memory.js'
import { redactSecrets } from './redact.js'
import { memoryOn } from './core/chat.js'
import { estimateTokens } from './core/text.js'
import { addMsgs, assignCid, listSessions, locked, readGraph, readJson, readMeta, readMsgs, sessionDir, writeGraph, writeJson, writeMeta } from './store.js'
import { answerTurns } from './turns.js'
import { transcriptOf } from './imported.js'

/** Set in the indexer's own `claude -p` so this plugin's hooks there do nothing (no loops). */
export const CHILD_ENV = 'CONTEXT_GRAPH_CHILD'

/** Unreadable answers in a row before a span is passed over. */
export const MAX_FAILURES = 4

const SYSTEM ='You are a memory indexer. Read the request and answer with exactly one JSON object as it describes. No prose, no code fences, no tool use.'

/** Where the Claude Code CLI is, or undefined. */
export function findClaude(env = process.env) {
  const win = process.platform === 'win32'
  const names = win ? ['claude.exe', 'claude.cmd', 'claude.bat', 'claude'] : ['claude']
  const dirs = String(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  dirs.push(join(homedir(), '.local', 'bin'), join(homedir(), '.claude', 'local'), join(homedir(), '.claude', 'local', 'node_modules', '.bin'))
  for (const dir of dirs) {
    for (const name of names) {
      const p = join(dir, name)
      try { if (statSync(p).isFile()) return p } catch { /* next */ }
    }
  }
  return undefined
}

/** Errors that mean `claude -p` cannot run here at all (no sign-in, no CLI), not that one call went wrong. */
export const SIGN_IN_ERROR = /not signed in|sign(?:ed)?[ -]?in|log(?:ged)?[ -]?in|authenticat|unauthori[sz]ed|\b401\b|api key|credit balance|not found on PATH/i

/** After a sign-in error, `auto` indexes locally for this long before it tries `claude -p` again. */
export const SIGN_IN_RETRY_MS = 24 * 3600000

const statePath = (root, env) => join(stateDir(root, env), 'indexer.json')

/** Where the background indexer writes what it did: on this machine (config.js stateDir) for a shared memory. */
export const indexLogPath = (root, env = process.env) => (isShared(root, env) ? join(stateDir(root, env), 'index.log') : join(root, 'index.log'))

/** What the project's indexing learned about this machine: { signInFailedAt, signInError }. */
export function readIndexerState(root, env = process.env) {
  if (!root) return {}
  try {
    const value = JSON.parse(readFileSync(statePath(root, env), 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

export async function noteSignInFailure(root, message, at = new Date().toISOString(), env = process.env) {
  const state = await readJson(statePath(root, env), {})
  await writeJson(statePath(root, env), { ...(state && typeof state === 'object' ? state : {}), signInFailedAt: at, signInError: String(message).slice(0, 200) })
}

/**
 * The indexer that will run and why: { mode: 'haiku' | 'local' | 'self' | 'off', reason }.
 * `auto` runs Haiku in the background when it can, and indexes locally (no model) where it cannot:
 * in cloud sessions (Claude project threads, Claude Code on the web), where `claude -p` is not
 * signed in; without the claude CLI; and for a day after `claude -p` failed to sign in.
 */
export function chooseIndexer(cfg, env = process.env, state = {}) {
  if (cfg.indexer === 'off') return { mode: 'off', reason: 'indexer is set to "off"' }
  if (cfg.indexer === 'self') return { mode: 'self', reason: 'indexer is set to "self"' }
  if (cfg.indexer === 'local') return { mode: 'local', reason: 'indexer is set to "local"' }
  if (cfg.indexCommand) return { mode: 'haiku', reason: 'indexCommand is set' }
  if (cfg.indexer === 'haiku') return { mode: 'haiku', reason: 'indexer is set to "haiku"' }
  if (env.CLAUDE_CODE_REMOTE === 'true') return { mode: 'local', reason: 'this is a cloud session, where claude -p is not signed in' }
  if (!findClaude(env)) return { mode: 'local', reason: 'the claude command is not on PATH' }
  const failed = Date.parse(state.signInFailedAt ?? '')
  if (Date.now() - failed < SIGN_IN_RETRY_MS) return { mode: 'local', reason: `claude -p could not sign in on ${String(state.signInFailedAt).slice(0, 16).replace('T', ' ')}; trying it again a day later` }
  return { mode: 'haiku', reason: 'auto' }
}

/** The indexer that will run: 'haiku', 'local', 'self' or 'off'. */
export const indexerMode = (cfg, env = process.env, state = {}) => chooseIndexer(cfg, env, state).mode

/**
 * Flag sets for `claude -p`, newest first: an older CLI that rejects a flag gets the next set.
 * The custom system prompt replaces Claude Code's own, so a call costs little more than its turns.
 */
const FLAG_SETS = (cfg) => [
  ['-p', '--model', cfg.model, '--system-prompt', SYSTEM, '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--max-budget-usd', String(cfg.indexBudgetUsd)],
  ['-p', '--model', cfg.model, '--system-prompt', SYSTEM, '--strict-mcp-config'],
  ['-p', '--model', cfg.model]
]

function run(command, args, input, { timeoutMs, env }) {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
    const quote = (a) => (shell ? `"${String(a).replace(/"/g, '""')}"` : a)
    let child
    try {
      child = spawn(shell ? quote(command) : command, shell ? args.map(quote) : args, { cwd: tmpdir(), env, shell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + String(error?.message ?? error) }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

/** The model call: prompt in, answer text out. Throws with the CLI's own words when it fails. */
export async function callModel(prompt, cfg, env = process.env) {
  const childEnv = { ...env, [CHILD_ENV]: '1' }
  const timeoutMs = cfg.indexTimeoutSec * 1000
  if (cfg.indexCommand) {
    const [cmd, ...args] = cfg.indexCommand
    const r = await run(cmd, args, prompt, { timeoutMs, env: childEnv })
    if (r.code !== 0) throw new Error(`index command failed (${r.code}): ${r.stderr.trim().slice(0, 300)}`)
    return r.stdout
  }
  const claude = findClaude(env)
  if (!claude) throw new Error('the claude command was not found on PATH')
  let last
  for (const args of FLAG_SETS(cfg)) {
    const r = await run(claude, args, prompt, { timeoutMs, env: childEnv })
    if (r.code === 0 && r.stdout.trim()) return r.stdout
    last = r
    // Only a flag this CLI does not know is worth another try; anything else (sign-in, network) is not.
    if (!/unknown option|unknown argument|unrecognized|did you mean/i.test(r.stderr)) break
  }
  throw new Error(`claude -p failed (${last?.code}): ${(last?.stderr || last?.stdout || '').trim().slice(0, 300)}`)
}

/** One indexing run at a time per session: a lock file, taken over when older than the call timeout. */
async function withIndexLock(root, sid, cfg, fn) {
  const dir = sessionDir(root, sid)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'indexing.lock')
  try {
    const age = Date.now() - (await stat(file)).mtimeMs
    if (age < (cfg.indexTimeoutSec + 60) * 1000) return { skipped: 'already indexing' }
    await rm(file, { force: true })
  } catch { /* no lock */ }
  let handle
  try {
    handle = await open(file, 'wx')
  } catch {
    return { skipped: 'already indexing' }
  }
  await handle.writeFile(String(process.pid))
  await handle.close()
  try {
    return await fn()
  } finally {
    await rm(file, { force: true }).catch(() => {})
  }
}

/**
 * One rule the core's prompt does not need in dsh but Claude Code does: Claude quotes recalled
 * memory in its answers, and that must not be filed again as this session's own topic. Added at the
 * end, so the fixed prefix of the prompt (and its cache) stays the same.
 */
export const MEMORY_RULE = 'Also: skip facts this conversation only repeated from memory ([context-graph] notes, recall results, ids like c3n12 or c3t7), unless they were changed or decided anew here.'
const withMemoryRule = (prompt) => prompt.replace(/\nOutput the JSON object now\.$/, `\n${MEMORY_RULE}\nOutput the JSON object now.`)

const clipStored = (text, max = 12000) => (text.length > max ? `${text.slice(0, max)}\n…[${text.length - max} more chars]` : text)
const firstLine = (text) => String(text ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? ''

/** A turn as the archive keeps it (#6): masked, each text capped, with the files it changed and the commands it ran. */
export function archived(t, clean) {
  const entry = { at: t.at, user: clipStored(clean(t.user)), assistant: clipStored(clean(t.assistant)) }
  if (t.files?.length) entry.files = t.files.slice(0, 20).map((f) => clean(f).slice(0, 300))
  const commands = (t.commands ?? []).map((c) => clean(firstLine(c)).slice(0, 200)).filter(Boolean)
  if (commands.length) entry.commands = commands.slice(0, 10)
  return entry
}

const entryTokens = (e) => estimateTokens(`${e.user}\n${e.assistant}`)

/**
 * Keep turns word for word (call under the lock), and count them in the meta: every turn that is
 * indexed is kept, whether or not a topic cites it, so recall works after Claude Code deletes its
 * transcript (after 30 days by default, or with a cloud container). `keepSources: false` keeps none.
 */
export async function archiveTurns(root, sid, cfg, meta, turns) {
  if (!cfg.keepSources || turns.length === 0) return
  const clean = masked(cfg)
  const out = {}
  let tokens = 0
  for (const t of turns) {
    const entry = archived(t, clean)
    out[String(t.turn)] = entry
    tokens += entryTokens(entry)
  }
  await addMsgs(root, sid, out)
  meta.archive = { turns: (meta.archive?.turns ?? 0) + turns.length, tokens: (meta.archive?.tokens ?? 0) + tokens, through: Math.max(meta.archive?.through ?? 0, ...turns.map((t) => t.turn)) }
}

/**
 * Sessions indexed before the archive kept only the turns their topics cite: store the rest of
 * what they indexed while the transcript still has it (once; call under the lock).
 */
async function backfillArchive(root, sid, cfg, meta, turns) {
  if (!cfg.keepSources || meta.archive) return
  const msgs = await readMsgs(root, sid)
  const stored = Object.values(msgs.t)
  meta.archive = { turns: stored.length, tokens: stored.reduce((n, e) => n + entryTokens({ user: String(e.user ?? ''), assistant: String(e.assistant ?? '') }), 0), through: 0 }
  const gaps = [...(meta.gaps ?? []), ...(memoryOn(meta) ? [] : [[meta.offFrom ?? 1, Infinity]])]
  const missing = turns.filter((t) => t.turn > (meta.inherited ?? 0) && t.turn <= (meta.indexedTurns ?? 0) && !inGap(t.turn, gaps) && !msgs.t[String(t.turn)])
  await archiveTurns(root, sid, cfg, meta, missing)
}

/** The subjects other sessions were filed under, so this one reuses their wording. */
async function workspaceSubjects(root, sid) {
  const out = new Set()
  for (const { sid: other, meta } of await listSessions(root)) if (other !== sid && typeof meta.subject === 'string' && meta.subject.trim()) out.add(meta.subject.trim())
  return [...out].slice(0, 40)
}

/**
 * Index a session's pending turns. Returns what happened, for the caller to log or print:
 * { indexed: [first, last], topics, created, mode } | { skipped: reason } | { error }.
 * `mode` is 'haiku' (a model call: `call(prompt)`, callModel by default; tests pass a fake) or
 * 'local' (no model). In `auto`, a model call that fails to sign in switches to local at once,
 * for this span and for a day after (#4).
 */
export async function indexSession({ root, sid, cfg, call, now = () => new Date().toISOString(), all = false, env = process.env, mode, entries }) {
  return withIndexLock(root, sid, cfg, async () => {
    const meta = await readMeta(root, sid)
    if (!meta || meta.forgotten) return { skipped: 'no memory for this session' }
    const transcript = transcriptOf(root, sid, meta)
    const turns = await answerTurns(root, sid, transcript, entries)
    if (turns.length === 0) return { skipped: transcript ? 'no turns in the transcript yet' : 'transcript not found' }
    if (cfg.keepSources && !meta.archive) {
      await locked(root, async () => {
        const m = await readMeta(root, sid)
        if (!m || m.archive) return
        await backfillArchive(root, sid, cfg, m, turns)
        await writeMeta(root, sid, m)
      })
    }
    let pending = indexable(meta, turns)
    if (pending.length === 0) return { skipped: 'nothing new to index' }
    let use = mode ?? (indexerMode(cfg, env, readIndexerState(root, env)) === 'local' ? 'local' : 'haiku')
    const model = call ?? ((p) => callModel(p, cfg, env))
    let rounds = 0
    let last
    // A long backlog is read in several calls, oldest first; `all` keeps going until it is done.
    do {
      const result = await indexSpan({ root, sid, cfg, call: model, now, pending, mode: use, env, fallback: cfg.indexer === 'auto' && !cfg.indexCommand })
      if (result.mode) use = result.mode
      last = result
      if (result.error || !result.indexed) break
      const fresh = await readMeta(root, sid)
      pending = indexable(fresh, turns)
      rounds++
    } while (all && pending.length > 0 && rounds < 50)
    return last
  })
}

/** What the indexers read of a turn: masked, the same for the model and for local indexing. */
const masked = (cfg) => (text) => (cfg.redact ? redactSecrets(String(text ?? '')) : String(text ?? ''))

async function indexSpan({ root, sid, cfg, call, now, pending, mode, env, fallback }) {
  const clean = masked(cfg)
  const meta0 = await readMeta(root, sid)
  const graph0 = await readGraph(root, sid)
  if (mode === 'local') {
    const turns = pending.map((t) => ({ ...t, user: clean(t.user), assistant: clean(t.assistant), final: clean(t.final), commands: (t.commands ?? []).map(clean) }))
    let parsed
    try {
      parsed = localIndex({ turns, graph: graph0, meta: meta0, cwd: meta0.cwd })
    } catch (error) {
      await bumpFailure(root, sid, `local indexing failed: ${error.message}`)
      return { error: `local indexing failed: ${error.message}` }
    }
    return commit({ root, sid, cfg, now, pending, lastTurn: pending.at(-1).turn, parsed, refsOf: (list) => list.filter(Number.isInteger), partsOf: () => [], mode: 'local' })
  }
  const messages = []
  for (const t of pending) {
    messages.push({ role: 'user', text: clean(t.user), turn: t.turn })
    if (t.assistant) messages.push({ role: 'assistant', text: clean(t.assistant), turn: t.turn })
  }
  const plan = planSpan(messages, cfg.maxSpanChars)
  const span = plan.messages
  const lastTurn = plan.rest ? plan.rest.turn - 1 : pending.at(-1).turn
  const prompt = builderPrompt({
    graph: graph0,
    summary: meta0.summary,
    labels: { subject: meta0.subject, type: meta0.type, project: meta0.project },
    subjects: await workspaceSubjects(root, sid),
    messages: span,
    assistantCap: plan.assistantCap
  })
  let answer
  try {
    answer = await call(withMemoryRule(prompt))
  } catch (error) {
    if (fallback && SIGN_IN_ERROR.test(error.message)) {
      // claude -p cannot run here: index this span without a model now, and the next ones too.
      await noteSignInFailure(root, error.message, undefined, env).catch(() => {})
      return indexSpan({ root, sid, cfg, call, now, pending, mode: 'local', env })
    }
    await bumpFailure(root, sid, error.message)
    return { error: error.message }
  }
  const parsed = parseBuilderOutput(answer)
  if (!parsed) {
    // A span the model keeps answering badly is passed over after a few tries, so it cannot
    // block every later turn; the turns stay in the transcript and recall("c<n>t<k>") still reads them.
    if ((meta0.failures ?? 0) + 1 >= MAX_FAILURES) {
      await locked(root, async () => {
        const meta = await readMeta(root, sid)
        if (!meta) return
        // Passed over by the model, still kept word for word.
        await archiveTurns(root, sid, cfg, meta, pending.filter((t) => t.turn <= lastTurn && t.turn > (meta.indexedTurns ?? 0)))
        meta.indexedTurns = Math.max(meta.indexedTurns ?? 0, lastTurn)
        meta.skippedSpans = [...(meta.skippedSpans ?? []), [pending[0].turn, lastTurn]].slice(-20)
        meta.failures = 0
        meta.lastError = { at: new Date().toISOString(), message: `turns t${pending[0].turn}-t${lastTurn} skipped after ${MAX_FAILURES} unreadable answers` }
        await writeMeta(root, sid, meta)
      })
      return { error: `skipped turns t${pending[0].turn}-t${lastTurn} after ${MAX_FAILURES} unreadable answers` }
    }
    await bumpFailure(root, sid, 'the indexer answered without topics JSON')
    return { error: 'the indexer answered without topics JSON' }
  }
  const turnOf = (i) => span[i]?.turn
  return commit({
    root, sid, cfg, now, pending, lastTurn, parsed,
    cost: { indexIn: estimateTokens(prompt), indexOut: estimateTokens(answer) },
    refsOf: (list) => list.map(turnOf).filter(Number.isInteger),
    partsOf: (parts) => parts.map((p) => ({ from: turnOf(p.msgs[0]), to: turnOf(p.msgs[1]), type: p.type, about: p.about })).filter((p) => Number.isInteger(p.from) && Number.isInteger(p.to)),
    mode: 'haiku'
  })
}

/** Merge an indexer's answer under the lock: sources first, then the graph that points at them, then the position. */
async function commit({ root, sid, cfg, now, pending, lastTurn, parsed, refsOf, partsOf, mode, cost }) {
  const at = now()
  return locked(root, async () => {
    // Read again under the lock: a remember call may have written meanwhile.
    const meta = await readMeta(root, sid)
    if (!meta || meta.forgotten) return { skipped: 'memory was forgotten meanwhile' }
    const graph = await readGraph(root, sid)
    const touched = parsed.skip ? [] : mergeDelta(graph, { nodes: parsed.nodes, edges: parsed.edges }, { now: at, refsOf })
    // Every turn of the span, cited or not (#6); a turn indexed meanwhile by another run is not kept twice.
    await archiveTurns(root, sid, cfg, meta, pending.filter((t) => t.turn <= lastTurn && t.turn > (meta.indexedTurns ?? 0)))
    await writeGraph(root, sid, graph)
    await assignCid(root, sid, meta)
    if (parsed.summary) meta.summary = parsed.summary
    if (parsed.subject) meta.subject = parsed.subject
    if (parsed.type) meta.type = parsed.type
    if (parsed.project !== undefined) meta.project = parsed.project ?? undefined
    const parts = partsOf(parsed.parts ?? [])
    if (parts.length > 0) meta.parts = mergeParts(meta.parts, parts.map((p) => ({ ...p, turns: [p.from, p.to] })))
    meta.indexedTurns = Math.max(meta.indexedTurns ?? 0, lastTurn)
    meta.builtAt = at
    meta.indexedBy = mode
    meta.stats = { ...meta.stats, builds: (meta.stats?.builds ?? 0) + 1 }
    if (cost) charge(meta, cost)
    delete meta.lastError
    meta.failures = 0
    await writeMeta(root, sid, meta)
    return { indexed: [pending[0].turn, lastTurn], topics: Object.keys(graph.nodes).length, created: touched.filter((t) => t.isNew).length, mode }
  })
}

async function bumpFailure(root, sid, message) {
  await locked(root, async () => {
    const meta = await readMeta(root, sid)
    if (!meta) return
    meta.lastError = { at: new Date().toISOString(), message: String(message).slice(0, 300) }
    meta.failures = (meta.failures ?? 0) + 1
    meta.stats = { ...meta.stats, buildFailures: (meta.stats?.buildFailures ?? 0) + 1 }
    await writeMeta(root, sid, meta)
  }).catch(() => {})
}

/**
 * Start `scripts/index.mjs` for a session, detached, so the hook returns at once and the indexing
 * outlives it. Its output goes to indexLogPath (`<root>/index.log` on a computer).
 */
export async function spawnIndexer({ pluginRoot, root, sid, projectDir, env = process.env }) {
  const script = join(pluginRoot, 'scripts', 'index.mjs')
  const logPath = indexLogPath(root, env)
  await mkdir(dirname(logPath), { recursive: true })
  const log = await open(logPath, 'a')
  try {
    const child = spawn(process.execPath, [script, '--root', root, '--sid', sid, '--project', projectDir], {
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
      windowsHide: true,
      env: { ...env }
    })
    child.on('error', () => {})
    child.unref()
  } finally {
    await log.close()
  }
}
