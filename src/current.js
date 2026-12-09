/**
 * Which session a tool call or slash command belongs to.
 *
 * Hooks are told their session id; the MCP server and slash-command scripts are not. Several
 * Claude Code windows can be open in one project, so the answer is found in this order:
 *   1. an explicit chat number the caller passes (`chat: "c7"`, which Claude knows from its notes),
 *   2. `CLAUDE_CODE_SESSION_ID`, when Claude Code sets it for the process,
 *   3. the session the hooks last saw from the same Claude Code process (`CLAUDE_PID`, else our parent pid),
 *   4. the session the hooks saw last in this project.
 */
import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { stateDir } from './config.js'
import { readJson, sessionWithCid, writeJson } from './store.js'

// The pointers belong to one machine (config.js stateDir): in a Claude project's shared memory,
// another thread's "current session" is not this one's.
const pidFile = (root, pid, env) => join(stateDir(root, env), 'by-pid', `${String(pid).replace(/\D/g, '')}.json`)
const currentFile = (root, env) => join(stateDir(root, env), 'current.json')

export async function noteCurrent(root, { sid, transcript }, env = process.env) {
  const value = { sid, transcript, at: new Date().toISOString() }
  await writeJson(currentFile(root, env), value)
  if (env.CLAUDE_PID && /^\d+$/.test(env.CLAUDE_PID)) await writeJson(pidFile(root, env.CLAUDE_PID, env), value)
}

/** The session id behind `c7`, or undefined. */
export async function sidOfChat(root, chat) {
  const n = Number(/^c?(\d+)$/i.exec(String(chat ?? '').trim())?.[1])
  if (!Number.isInteger(n)) return undefined
  return (await sessionWithCid(root, n))?.sid
}

export async function currentSid(root, { chat, env = process.env, ppid = process.ppid, useEnvSession = true } = {}) {
  if (chat) {
    const sid = await sidOfChat(root, chat)
    if (sid) return sid
  }
  // A long-lived process (the MCP server) outlives /clear, so its environment can name an old session.
  if (useEnvSession && env.CLAUDE_CODE_SESSION_ID) return env.CLAUDE_CODE_SESSION_ID
  for (const pid of [env.CLAUDE_PID, ppid]) {
    if (!pid) continue
    const byPid = await readJson(pidFile(root, pid, env), undefined)
    if (byPid?.sid) return byPid.sid
  }
  return (await readJson(currentFile(root, env), undefined))?.sid
}

/** Drop per-process pointers older than a week, and locks machines that went away left behind. */
export async function sweepPointers(root, maxAgeMs = 7 * 86400000, env = process.env) {
  for (const name of await readdir(root).catch(() => [])) {
    if (!name.startsWith('.lock-')) continue
    const s = await stat(join(root, name)).catch(() => undefined)
    if (s && Date.now() - s.mtimeMs > 86400000) await rm(join(root, name), { recursive: true, force: true }).catch(() => {})
  }
  const dir = join(stateDir(root, env), 'by-pid')
  let names = []
  try { names = await readdir(dir) } catch { return }
  for (const name of names) {
    const p = join(dir, name)
    const s = await stat(p).catch(() => undefined)
    if (s && Date.now() - s.mtimeMs > maxAgeMs) await rm(p, { force: true }).catch(() => {})
  }
}
