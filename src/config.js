/**
 * Where memory lives and the settings that shape it.
 *
 * On a computer, memory is kept outside the project, under `~/.claude/context-graph/projects/<slug>/`,
 * so it is never committed by accident and survives plugin updates. One folder per project folder:
 * every Claude Code session started in that folder (CLI, desktop app, IDE) shares it.
 *
 * In a Claude project (#5), every thread runs in its own cloud container that is thrown away later,
 * and threads clone repositories wherever they like; what they share is the project's files folder.
 * So there, memory is ONE folder for the whole project: `/mnt/project-files/.context-graph/`. Each
 * session writes only its own files in it; what belongs to one machine (which session is current,
 * the lock, the indexer's notes) stays in `~/.claude/context-graph/shared-state/`.
 *
 * In Cowork (#12), each task runs in a VM session whose home (`/sessions/<id>`) is thrown away when
 * the task ends. What lasts is the folder the person connected, mounted at `~/mnt/<folder>`, so
 * there a project's memory is kept in that folder: `<folder>/.claude/context-graph/` (with a
 * .gitignore, so it is never committed). The session's own state stays in the home.
 *
 * `CONTEXT_GRAPH_HOME` moves the local store (tests use it); `CONTEXT_GRAPH_PROJECT_FILES` names the
 * shared folder (default /mnt/project-files); `CONTEXT_GRAPH_SHARED=0`, or `"shareProjectMemory": false`
 * in a config file, keeps a thread's memory to itself; `CONTEXT_GRAPH_EPHEMERAL_HOME=1` (or `0`)
 * says whether the home is thrown away after the session, as in Cowork.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'

export const DEFAULTS = Object.freeze({
  /**
   * auto: a background `claude -p` (Haiku) where it can run, else `local`; haiku; local (no model,
   * topics read from the turns); self (Claude saves its own turns with the remember tool); off.
   */
  indexer: 'auto',
  /** Model the background indexer runs on. */
  model: 'haiku',
  /** Index after this many new turns (and always before compaction and at session end). */
  indexEveryTurns: 4,
  /** Topics per message, at most. */
  maxHits: 5,
  /** Budget of the earlier-sessions list sent once per session. */
  listMaxTokens: 200,
  listMaxChats: 12,
  /** A clearly best, short source is inlined up to this many tokens. */
  inlineMaxTokens: 400,
  /** recall of a topic or a day returns at most this many tokens. */
  sourceMaxTokens: 1500,
  /** recall of a turn returns at most this many tokens. */
  turnMaxTokens: 2000,
  rangeMaxChats: 6,
  rangeMaxTopics: 6,
  /** Mask API keys, tokens, passwords and private keys before anything is stored or sent to the indexer. */
  redact: true,
  /** Characters of conversation one indexing call reads at most; the rest waits for the next call. */
  maxSpanChars: 60000,
  /** Seconds a background indexing call may run. */
  indexTimeoutSec: 240,
  /** Spend cap passed to `claude -p --max-budget-usd` for one indexing call (API-key users). */
  indexBudgetUsd: 0.05,
  /** Overrides the indexer command: an array, the prompt goes to its stdin, the answer comes from its stdout. */
  indexCommand: null,
  /** Store the cited turns word for word, so recall works after Claude Code deletes old transcripts. */
  keepSources: true,
  /** In a Claude project, one memory for all its threads, in the project's files (see above). */
  shareProjectMemory: true,
  /**
   * Keep the memory map (/context-graph:view) current: redrawn after indexing at most this often, in
   * a Claude project's files always, on a computer once a map has been made. 0 turns it off.
   */
  mapRefreshMinutes: 10,
  // Offer each saved conversation to the person's Memory artifact in the claude.ai sidebar (hub.js).
  hub: true
})

export const INDEXERS = ['auto', 'haiku', 'local', 'self', 'off']

export const home = (env = process.env) => env.CONTEXT_GRAPH_HOME || join(homedir(), '.claude', 'context-graph')

/** The same folder written two ways (C:\X vs c:/x/) is one project. */
export function projectKey(dir) {
  const raw = String(dir || '.')
  const windows = /^[a-zA-Z]:[\\/]/.test(raw) || process.platform === 'win32'
  let p = (windows && /^[a-zA-Z]:[\\/]/.test(raw) ? raw : resolve(raw)).replace(/\\/g, '/').replace(/\/+$/, '')
  // Windows paths ignore case.
  if (windows) p = p.toLowerCase()
  return p
}

export function projectSlug(dir) {
  const key = projectKey(dir)
  const name = basename(key).replace(/[^\w.-]+/g, '-').slice(0, 40) || 'root'
  return `${name}-${createHash('sha1').update(key).digest('hex').slice(0, 10)}`
}

export const projectRoot = (dir, env = process.env) => join(home(env), 'projects', projectSlug(dir))

/** The Claude project's files folder, when this session runs in a Claude project thread. */
export function projectFilesDir(env = process.env) {
  if (env.CLAUDE_CODE_PROJECTS_SESSION !== '1') return undefined
  const files = env.CONTEXT_GRAPH_PROJECT_FILES || '/mnt/project-files'
  return existsSync(files) ? files : undefined
}

/** The Claude project's shared memory folder, when this session runs in a Claude project thread. */
export function sharedRoot(env = process.env) {
  if (env.CONTEXT_GRAPH_SHARED === '0') return undefined
  const files = projectFilesDir(env)
  return files ? join(files, '.context-graph') : undefined
}

const userHome = (env) => env.HOME || env.USERPROFILE || homedir()

/** Whether this session's home is thrown away when it ends: a Cowork task's VM session (#12). */
export function ephemeralHome(env = process.env) {
  if (env.CONTEXT_GRAPH_EPHEMERAL_HOME === '1') return true
  if (env.CONTEXT_GRAPH_EPHEMERAL_HOME === '0') return false
  return /^\/sessions\/[^/]+\/?$/.test(userHome(env)) && existsSync('/opt/cowork')
}

/**
 * In a session whose home is thrown away: the folder `dir` lasts in when it is inside one the person
 * connected (`~/mnt/<folder>`), as `{ folder, name }`; not the scratch `outputs` or `uploads`.
 */
export function lastingFolder(dir, env = process.env) {
  if (!dir) return undefined
  const mounts = join(userHome(env), 'mnt')
  const rel = relative(mounts, resolve(String(dir)))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
  const name = rel.split(/[\\/]/)[0]
  if (name === 'outputs' || name === 'uploads') return undefined
  return { folder: resolve(String(dir)), name }
}

/**
 * The memory folder a session in `dir` uses: the project's shared one in a Claude project thread;
 * in Cowork, inside the connected folder it works in; else its own under the home.
 */
export function memoryRoot(dir, env = process.env, cfg) {
  const shared = (cfg?.shareProjectMemory ?? true) ? sharedRoot(env) : undefined
  if (shared) return shared
  const lasting = ephemeralHome(env) ? lastingFolder(dir, env) : undefined
  return lasting ? join(lasting.folder, '.claude', 'context-graph') : projectRoot(dir, env)
}

export const isShared = (root, env = process.env) => Boolean(root) && root === sharedRoot(env)

const inside = (path, dir) => {
  const rel = relative(resolve(dir), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * What belongs to this machine, not to the memory: which session the hooks saw last, the
 * indexer's notes, its log. Inside the memory folder when that is under the local home; on the
 * machine otherwise: a Claude project's shared memory, which other machines write too, or a Cowork
 * folder's (#12).
 */
export function stateDir(root, env = process.env) {
  return inside(root, home(env)) && !isShared(root, env) ? join(root, 'state') : join(home(env), 'shared-state', createHash('sha1').update(root).digest('hex').slice(0, 10))
}

/**
 * Where memory is, said for a person: in Cowork, the connected folder's name and the path inside it
 * (the VM's own path means nothing on their computer); `lasts` is false when it ends with the session.
 */
export function placeOf(path, env = process.env) {
  if (!ephemeralHome(env)) return { text: path, lasts: true }
  const lasting = lastingFolder(path, env)
  if (!lasting) return { text: path, lasts: false }
  const rel = relative(join(userHome(env), 'mnt', lasting.name), resolve(path)).replace(/\\/g, '/')
  return { text: `${lasting.name}/${rel} (in the folder you connected)`, lasts: true }
}

function readJsonSync(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/**
 * Settings, later ones winning: defaults, `~/.claude/context-graph/config.json` (yours, every
 * project), in a Claude project `/mnt/project-files/.context-graph/config.json` (every thread of
 * it), `<project>/.claude/context-graph.json` (the repository's, may be committed). Unknown keys and
 * values of the wrong type are ignored.
 */
export function loadConfig(projectDir, env = process.env) {
  const out = { ...DEFAULTS }
  const shared = sharedRoot(env)
  // In a Claude project, `.context-graph/config.json` in the project's files sets every thread.
  for (const layer of [readJsonSync(join(home(env), 'config.json')), shared ? readJsonSync(join(shared, 'config.json')) : {}, projectDir ? readJsonSync(join(projectDir, '.claude', 'context-graph.json')) : {}]) {
    for (const [key, value] of Object.entries(layer)) {
      if (!Object.hasOwn(DEFAULTS, key)) continue
      const want = DEFAULTS[key] === null ? 'object' : typeof DEFAULTS[key]
      if (key === 'indexCommand' ? Array.isArray(value) && value.every((v) => typeof v === 'string') && value.length > 0 : typeof value === want) out[key] = value
    }
  }
  if (!INDEXERS.includes(out.indexer)) out.indexer = DEFAULTS.indexer
  return out
}

/** The project folder a process works for: Claude's variable, else the hook's cwd, else ours. */
export const projectDirOf = (input = {}, env = process.env) => env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd()
