/**
 * Files under one project's memory folder (see config.js for where it is):
 *
 *   project.json                 { path, createdAt }: which folder this memory belongs to
 *   cids.json                    { next, bySid: { <session id>: n } }: session numbers handed out, c1, c2, ...
 *                                (each session's meta.json holds its own number, which is what counts)
 *   sessions/<sid>/meta.json     one session: number, title, summary, dates, progress, privacy flags
 *   sessions/<sid>/topics.json   its topic graph (core/graph.js, version 2; refs are turn numbers)
 *   sessions/<sid>/turns.jsonl   every indexed turn word for word (masked), one JSON line each, appended as
 *                                it is indexed: { n, at, user, assistant, files?, commands? }; a later line
 *                                for the same turn replaces an earlier one (#6)
 *   sessions/<sid>/msgs.json     the same as one object { v: 1, t: { "<turn>": ... } }, as 1.x wrote it
 *                                (only the turns topics cited); still read, folded into turns.jsonl on rewrite
 *   state/current.json           the session the hooks saw last (slash commands and the MCP server fall back to it);
 *                                for a shared memory this lives on the machine (config.js stateDir)
 *   .lock-<host>                 held while a write is in progress on that machine
 *
 * Rules kept from context-graph: text is written before the graph that points at it; a damaged file
 * is set aside (never overwritten blind); writes are atomic (temp file, then rename).
 */
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'

import { emptyGraph, normalizeGraph } from './core/graph.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A JSON file, or `fallback` when it is missing. A file that does not parse is moved aside as `.corrupt-<time>`. */
export async function readJson(path, fallback) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
  try {
    return JSON.parse(raw)
  } catch {
    // A write cut short leaves trailing junk after a complete object: keep the object.
    const end = raw.lastIndexOf('}')
    if (end > 0) {
      try { return JSON.parse(raw.slice(0, end + 1)) } catch { /* read again below */ }
    }
    // A network folder can serve a file that is still arriving: read once more before giving up on it.
    await sleep(60)
    try { return JSON.parse(await readFile(path, 'utf8')) } catch { /* set aside */ }
    await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => {})
    return fallback
  }
}

export async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  await writeFile(tmp, JSON.stringify(value), 'utf8')
  // Windows refuses a rename over a file another process is reading for a moment: retry briefly.
  for (let i = 0; ; i++) {
    try {
      await rename(tmp, path)
      return
    } catch (error) {
      if (i >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
        await rm(tmp, { force: true }).catch(() => {})
        throw error
      }
      await sleep(25 * (i + 1))
    }
  }
}

/**
 * The lock's name. One per machine: every process on it takes the same lock, while machines that
 * share one memory folder (threads of a Claude project) never wait on each other's, nor on one a
 * machine that went away left behind. They write different files anyway: each session its own.
 */
const lockName = `.lock-${hostname().replace(/[^\w.-]/g, '_').slice(0, 60) || 'host'}`

/**
 * Run `fn` while holding the project's lock (a directory, created atomically). A lock older than
 * `staleMs` was left by a process that died and is taken over.
 */
export async function locked(root, fn, { staleMs = 30000, waitMs = 10000 } = {}) {
  const lock = join(root, lockName)
  await mkdir(root, { recursive: true })
  const start = Date.now()
  for (;;) {
    try {
      await mkdir(lock)
      break
    } catch (error) {
      // On Windows a lock another process is just removing cannot be made again for a moment
      // (EPERM, sometimes EACCES): it is busy, the same as one that exists.
      const busy = error?.code === 'EEXIST' || (process.platform === 'win32' && (error?.code === 'EPERM' || error?.code === 'EACCES'))
      if (!busy) throw error
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0)
      if (age > staleMs) {
        await rm(lock, { recursive: true, force: true }).catch(() => {})
        continue
      }
      if (Date.now() - start > waitMs) throw new Error('context-graph: memory is busy (lock held); try again')
      await sleep(30 + Math.random() * 40)
    }
  }
  try {
    return await fn()
  } finally {
    await rm(lock, { recursive: true, force: true }).catch(() => {})
  }
}

const safe = (sid) => String(sid).replace(/[^\w.-]/g, '_').slice(0, 120)
export const sessionDir = (root, sid) => join(root, 'sessions', safe(sid))

export async function ensureProject(root, projectDir) {
  const file = join(root, 'project.json')
  if (!existsSync(file)) await writeJson(file, { path: projectDir, createdAt: new Date().toISOString() })
  // Memory kept inside a project folder (Cowork, #12) is never committed by accident.
  const ignore = join(root, '.gitignore')
  if (!existsSync(ignore)) await writeFile(ignore, '# context-graph memory: kept out of git\n*\n', 'utf8').catch(() => {})
}

export async function readMeta(root, sid) {
  const meta = await readJson(join(sessionDir(root, sid), 'meta.json'), undefined)
  return meta && typeof meta === 'object' ? meta : undefined
}

export const writeMeta = (root, sid, meta) => writeJson(join(sessionDir(root, sid), 'meta.json'), meta)

/** Change a session's meta under the lock; `fn` gets the current meta (or a fresh one) and returns the new one. */
export function updateMeta(root, sid, fn) {
  return locked(root, async () => {
    const before = (await readMeta(root, sid)) ?? { sid }
    const after = await fn(structuredClone(before))
    if (after) await writeMeta(root, sid, after)
    return after ?? before
  })
}

export async function readGraph(root, sid) {
  return normalizeGraph(await readJson(join(sessionDir(root, sid), 'topics.json'), emptyGraph()))
}

export const writeGraph = (root, sid, graph) => writeJson(join(sessionDir(root, sid), 'topics.json'), graph)

const archivePath = (root, sid) => join(sessionDir(root, sid), 'turns.jsonl')

/** The session's stored turns: { v: 1, t: { "<turn>": { at, user, assistant, files?, commands? } } }. */
export async function readMsgs(root, sid) {
  const value = await readJson(join(sessionDir(root, sid), 'msgs.json'), undefined)
  const out = value?.v === 1 && value.t && typeof value.t === 'object' ? value : { v: 1, t: {} }
  let raw = ''
  try {
    raw = await readFile(archivePath(root, sid), 'utf8')
  } catch { /* none yet */ }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const { n, ...turn } = JSON.parse(line)
      if (Number.isInteger(n) && typeof turn.user === 'string') out.t[String(n)] = turn
    } catch { /* a line cut short by a crash */ }
  }
  return out
}

/** Store turns word for word: `turns` is { "<turn>": { at, user, assistant, ... } }, appended (call under the lock). */
export async function addMsgs(root, sid, turns) {
  const lines = Object.entries(turns).map(([n, t]) => JSON.stringify({ n: Number(n), ...t }))
  if (lines.length === 0) return
  await mkdir(sessionDir(root, sid), { recursive: true })
  await appendFile(archivePath(root, sid), lines.join('\n') + '\n', 'utf8')
}

/** Replace every stored turn with `msgs` (forget empties it); the 1.x msgs.json is folded in and removed. */
export async function writeMsgs(root, sid, msgs) {
  const dir = sessionDir(root, sid)
  await mkdir(dir, { recursive: true })
  const lines = Object.entries(msgs?.t ?? {}).map(([n, t]) => JSON.stringify({ n: Number(n), ...t }))
  const tmp = `${archivePath(root, sid)}.${process.pid}.tmp`
  await writeFile(tmp, lines.length ? lines.join('\n') + '\n' : '', 'utf8')
  await rename(tmp, archivePath(root, sid))
  await rm(join(dir, 'msgs.json'), { force: true })
}

/**
 * A new session number (call under the lock): the next after every number handed out, whether
 * cids.json recorded it or only the session's own meta did. In a shared memory two machines can
 * write cids.json at the same moment and one write is lost; the metas still hold both numbers.
 */
export async function cidFor(root, sid, { fresh = false } = {}) {
  const file = join(root, 'cids.json')
  let cids = await readJson(file, { next: 1, bySid: {} })
  if (!cids || typeof cids !== 'object' || Array.isArray(cids)) cids = { next: 1, bySid: {} }
  if (!cids.bySid || typeof cids.bySid !== 'object') cids.bySid = {}
  if (!fresh && Number.isInteger(cids.bySid[sid])) return cids.bySid[sid]
  const taken = Object.entries(cids.bySid).filter(([other]) => other !== sid).map(([, n]) => n)
  for (const { sid: other, meta } of await listSessions(root)) if (other !== sid && Number.isInteger(meta.cid)) taken.push(meta.cid)
  if (fresh && Number.isInteger(cids.bySid[sid])) taken.push(cids.bySid[sid])
  const used = taken.filter(Number.isInteger)
  const n = Math.max(Number.isInteger(cids.next) ? cids.next : 1, used.length ? Math.max(...used) + 1 : 1)
  cids.bySid[sid] = n
  cids.next = n + 1
  await writeJson(file, cids)
  return n
}

/** Give a meta its session number if it has none (call under the lock). */
export async function assignCid(root, sid, meta) {
  if (!Number.isInteger(meta.cid)) {
    meta.cid = await cidFor(root, sid)
    meta.cidAt = new Date().toISOString()
  }
  return meta
}

const firstTaken = (a, b) => String(a.cidAt ?? a.startedAt ?? '').localeCompare(String(b.cidAt ?? b.startedAt ?? '')) || String(a.sid).localeCompare(String(b.sid))

/** The live session that holds number `cid`: when two took it at once, the one that took it first. */
export async function sessionWithCid(root, cid, sessions) {
  const holders = (sessions ?? (await listSessions(root))).filter((s) => s.meta.cid === cid && !s.meta.forgotten)
  return holders.sort((a, b) => firstTaken(a.meta, b.meta))[0]
}

/**
 * Two sessions that took the same number at once (threads of a Claude project write the shared
 * folder at the same moment): the one that took it first keeps it and the other takes the next
 * free number. Returns { from, to } when this session's number changed.
 */
export async function settleCid(root, sid) {
  const sessions = await listSessions(root)
  const me = sessions.find((s) => s.sid === sid)?.meta
  if (!Number.isInteger(me?.cid)) return undefined
  if ((await sessionWithCid(root, me.cid, sessions))?.sid === sid) return undefined
  return locked(root, async () => {
    const m = await readMeta(root, sid)
    if (!m || m.cid !== me.cid) return undefined
    const from = m.cid
    m.cid = await cidFor(root, sid, { fresh: true })
    m.cidAt = new Date().toISOString()
    m.renumbered = { from, to: m.cid, at: m.cidAt }
    // The new number is announced with the next memory note.
    if (m.ctx) m.ctx.toldSelf = false
    await writeMeta(root, sid, m)
    return { from, to: m.cid }
  })
}

/** Every stored session: [{ sid, meta }], skipping folders without a readable meta. */
export async function listSessions(root) {
  let names
  try {
    names = await readdir(join(root, 'sessions'))
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const out = []
  for (const name of names) {
    const meta = await readJson(join(root, 'sessions', name, 'meta.json'), undefined)
    if (meta && typeof meta === 'object' && meta.sid) out.push({ sid: meta.sid, meta })
  }
  return out
}

export async function deleteSession(root, sid) {
  await rm(sessionDir(root, sid), { recursive: true, force: true })
}
