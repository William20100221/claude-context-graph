/**
 * Where memory lives and the settings that shape it.
 *
 * Memory is kept outside the project, under `~/.claude/context-graph/projects/<slug>/`, so it is
 * never committed by accident and survives plugin updates. One folder per project folder: every
 * Claude Code session started in that folder (CLI, desktop app, IDE) shares it.
 * `CONTEXT_GRAPH_HOME` moves the whole store (tests use it).
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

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
  keepSources: true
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
 * project), `<project>/.claude/context-graph.json` (the project's, may be committed). Unknown keys
 * and values of the wrong type are ignored.
 */
export function loadConfig(projectDir, env = process.env) {
  const out = { ...DEFAULTS }
  for (const layer of [readJsonSync(join(home(env), 'config.json')), projectDir ? readJsonSync(join(projectDir, '.claude', 'context-graph.json')) : {}]) {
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
