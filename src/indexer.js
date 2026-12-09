/**
 * Indexing: turning a session's new turns into topics.
 *
 * The default runs a background `claude -p` on Haiku, with the user's own Claude Code sign-in (no
 * API key, no extra setup), off the critical path: a hook starts it detached and returns at once.
 * It reads the turns from the transcript, asks for the JSON the core's builder prompt describes,
 * and merges the answer under the project lock. The prompt is ordered from most to least stable
 * (core builder.js), so repeated calls share a cached prefix.
 *
 * `self` mode asks Claude, in the session, to call the `remember` tool instead (see hooks.js).
 */
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, open, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { builderPrompt, parseBuilderOutput, planSpan } from './core/builder.js'
import { mergeDelta } from './core/graph.js'
import { mergeParts } from './core/labels.js'
import { indexable } from './memory.js'
import { redactSecrets } from './redact.js'
import { cidFor, listSessions, locked, readGraph, readMeta, readMsgs, sessionDir, writeGraph, writeMeta, writeMsgs } from './store.js'
import { readTranscript, turnsWithAnswers } from './transcript.js'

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

/** The indexer that will run: 'haiku', 'self' or 'off'. */
export function indexerMode(cfg, env = process.env) {
  if (cfg.indexer === 'off' || cfg.indexer === 'self') return cfg.indexer
  if (cfg.indexCommand || cfg.indexer === 'haiku') return 'haiku'
  return findClaude(env) ? 'haiku' : 'self'
}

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

/** The subjects other sessions were filed under, so this one reuses their wording. */
async function workspaceSubjects(root, sid) {
  const out = new Set()
  for (const { sid: other, meta } of await listSessions(root)) if (other !== sid && typeof meta.subject === 'string' && meta.subject.trim()) out.add(meta.subject.trim())
  return [...out].slice(0, 40)
}

/**
 * Index a session's pending turns. Returns what happened, for the caller to log or print:
 * { indexed: [first, last], topics, created } | { skipped: reason } | { error }.
 * `call(prompt)` is the model (callModel by default; tests pass a fake).
 */
export async function indexSession({ root, sid, cfg, call = (p) => callModel(p, cfg), now = () => new Date().toISOString(), all = false }) {
  return withIndexLock(root, sid, cfg, async () => {
    const meta = await readMeta(root, sid)
    if (!meta || meta.forgotten) return { skipped: 'no memory for this session' }
    if (!meta.transcript || !existsSync(meta.transcript)) return { skipped: 'transcript not found' }
    const turns = turnsWithAnswers(readTranscript(meta.transcript))
    let pending = indexable(meta, turns)
    if (pending.length === 0) return { skipped: 'nothing new to index' }
    let rounds = 0
    let last
    // A long backlog is read in several calls, oldest first; `all` keeps going until it is done.
    do {
      const result = await indexSpan({ root, sid, cfg, call, now, pending })
      last = result
      if (result.error || !result.indexed) break
      const fresh = await readMeta(root, sid)
      pending = indexable(fresh, turns)
      rounds++
    } while (all && pending.length > 0 && rounds < 20)
    return last
  })
}

async function indexSpan({ root, sid, cfg, call, now, pending }) {
  const clean = (text) => (cfg.redact ? redactSecrets(text) : text)
  const messages = []
  for (const t of pending) {
    messages.push({ role: 'user', text: clean(t.user), turn: t.turn })
    if (t.assistant) messages.push({ role: 'assistant', text: clean(t.assistant), turn: t.turn })
  }
  const plan = planSpan(messages, cfg.maxSpanChars)
  const span = plan.messages
  const lastTurn = plan.rest ? plan.rest.turn - 1 : pending.at(-1).turn
  const meta0 = await readMeta(root, sid)
  const graph0 = await readGraph(root, sid)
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
  const at = now()
  const turnOf = (i) => span[i]?.turn
  const byTurn = new Map(pending.map((t) => [t.turn, t]))
  return locked(root, async () => {
    // Read again under the lock: a remember call may have written meanwhile.
    const meta = await readMeta(root, sid)
    if (!meta || meta.forgotten) return { skipped: 'memory was forgotten meanwhile' }
    const graph = await readGraph(root, sid)
    const msgs = await readMsgs(root, sid)
    const touched = parsed.skip ? [] : mergeDelta(graph, { nodes: parsed.nodes, edges: parsed.edges }, { now: at, refsOf: (list) => list.map(turnOf).filter(Number.isInteger) })
    // Text first, then the graph that points at it, then the position (commit order).
    if (cfg.keepSources) {
      for (const { id } of touched) {
        for (const turn of graph.nodes[id].refs ?? []) {
          const t = byTurn.get(turn)
          if (t && !msgs.t[String(turn)]) msgs.t[String(turn)] = { at: t.at, user: clipStored(clean(t.user)), assistant: clipStored(clean(t.assistant)) }
        }
      }
      await writeMsgs(root, sid, msgs)
    }
    await writeGraph(root, sid, graph)
    if (!Number.isInteger(meta.cid)) meta.cid = await cidFor(root, sid)
    if (parsed.summary) meta.summary = parsed.summary
    if (parsed.subject) meta.subject = parsed.subject
    if (parsed.type) meta.type = parsed.type
    if (parsed.project !== undefined) meta.project = parsed.project ?? undefined
    const parts = (parsed.parts ?? []).map((p) => ({ from: turnOf(p.msgs[0]), to: turnOf(p.msgs[1]), type: p.type, about: p.about })).filter((p) => Number.isInteger(p.from) && Number.isInteger(p.to))
    if (parts.length > 0) meta.parts = mergeParts(meta.parts, parts.map((p) => ({ ...p, turns: [p.from, p.to] })))
    meta.indexedTurns = Math.max(meta.indexedTurns ?? 0, lastTurn)
    meta.builtAt = at
    meta.stats = { ...meta.stats, builds: (meta.stats?.builds ?? 0) + 1 }
    delete meta.lastError
    meta.failures = 0
    await writeMeta(root, sid, meta)
    return { indexed: [pending[0].turn, lastTurn], topics: Object.keys(graph.nodes).length, created: touched.filter((t) => t.isNew).length }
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
 * outlives it. Its output goes to `<root>/index.log`.
 */
export async function spawnIndexer({ pluginRoot, root, sid, projectDir, env = process.env }) {
  const script = join(pluginRoot, 'scripts', 'index.mjs')
  await mkdir(root, { recursive: true })
  const log = await open(join(root, 'index.log'), 'a')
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
