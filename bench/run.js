/**
 * The benchmark (#8): play the corpus's earlier sessions through the plugin's real hooks (local
 * indexer, so it runs anywhere with no sign-in), then ask each follow-up question in a new session
 * the way Claude would: read the memory note; if the fact is not in it, recall the hits it names;
 * if there are none, search and recall. Count the tokens memory added, and compare them with
 * re-sending the earlier sessions instead.
 */
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadConfig, memoryRoot } from '../src/config.js'
import { estimateTokens } from '../src/core/text.js'
import { runHook } from '../src/hooks.js'
import { TOOL_TOKENS } from '../src/savings.js'
import { recall, search } from '../src/tools.js'
import { QUESTIONS, SESSIONS, UNRELATED } from './corpus.js'

let clock = Date.parse('2026-11-02T09:00:00Z')
const stamp = () => new Date((clock += 90000)).toISOString()
let uid = 0

/** One turn as Claude Code writes it to the transcript. */
function turnLines(t) {
  const lines = [{ type: 'user', uuid: `u${++uid}`, timestamp: stamp(), message: { role: 'user', content: t.user } }]
  for (const tool of t.tools) {
    const id = `toolu_${++uid}`
    lines.push({ type: 'assistant', timestamp: stamp(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: tool.name, input: tool.input }] } })
    lines.push({ type: 'user', timestamp: stamp(), toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: tool.result }] } })
  }
  lines.push({ type: 'assistant', timestamp: stamp(), message: { role: 'assistant', content: [{ type: 'text', text: t.assistant }] } })
  return lines
}

/** Tokens of a session as a transcript holds it (prompts, answers, tool calls and their output) and as text only. */
function sizes(session) {
  let full = 0
  let text = 0
  for (const t of session.turns) {
    text += estimateTokens(t.user) + estimateTokens(t.assistant)
    full += estimateTokens(t.user) + estimateTokens(t.assistant)
    for (const tool of t.tools) full += estimateTokens(JSON.stringify(tool.input)) + estimateTokens(tool.result)
  }
  return { full, text }
}

const has = (text, fact) => String(text).toLowerCase().includes(fact.toLowerCase())
const ids = (text) => [...new Set([...String(text).matchAll(/\b(c\d+n\d+)\b/g)].map((m) => m[1]))]

export async function runBench() {
  const base = mkdtempSync(join(tmpdir(), 'cg-bench-'))
  const home = join(base, 'home')
  const project = join(base, 'shop')
  mkdirSync(project, { recursive: true })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'config.json'), JSON.stringify({ indexer: 'local' }))
  const env = { CONTEXT_GRAPH_HOME: home, CLAUDE_PROJECT_DIR: project, PATH: '', CLAUDE_CODE_REMOTE: '', CLAUDE_CODE_PROJECTS_SESSION: '' }
  const cfg = loadConfig(project, env)
  const root = memoryRoot(project, env, cfg)

  // The earlier sessions, turn by turn, through the hooks.
  const bySession = {}
  for (const session of SESSIONS) {
    const path = join(base, `${session.name}.jsonl`)
    writeFileSync(path, '')
    const input = { session_id: session.name, transcript_path: path, cwd: project }
    await runHook('session-start', { ...input, source: 'startup' }, { env })
    for (const t of session.turns) {
      await runHook('prompt', { ...input, prompt: t.user }, { env })
      appendFileSync(path, turnLines(t).map((l) => JSON.stringify(l)).join('\n') + '\n')
      await runHook('stop', { ...input, last_assistant_message: t.assistant }, { env })
    }
    await runHook('session-end', input, { env })
    bySession[session.name] = sizes(session)
  }
  const all = Object.values(bySession).reduce((a, b) => ({ full: a.full + b.full, text: a.text + b.text }), { full: 0, text: 0 })

  // Each question in a fresh session, answered the way Claude uses the tools.
  const questions = []
  for (const [i, q] of QUESTIONS.entries()) {
    const sid = `question-${i + 1}`
    const path = join(base, `${sid}.jsonl`)
    writeFileSync(path, '')
    const input = { session_id: sid, transcript_path: path, cwd: project }
    const start = await runHook('session-start', { ...input, source: 'startup' }, { env })
    const out = await runHook('prompt', { ...input, prompt: q.prompt }, { env })
    const note = out?.hookSpecificOutput?.additionalContext ?? ''
    const startNote = start?.hookSpecificOutput?.additionalContext ?? ''
    let tokens = estimateTokens(startNote) + estimateTokens(note)
    let via = has(note, q.expect) ? 'note' : undefined
    const steps = []
    // Recall a topic; when the fact is not in the turns shown but the result names more turns of
    // the topic ("also from c2t1"), recall the first of those too, as Claude would.
    const follow = async (id) => {
      const r = await recall(root, sid, { id }, cfg)
      tokens += estimateTokens(r.text)
      steps.push(`recall ${id}`)
      if (has(r.text, q.expect)) return true
      const more = /\(also from (c\d+t\d+)/.exec(r.text)?.[1]
      if (!more) return false
      const t = await recall(root, sid, { id: more }, cfg)
      tokens += estimateTokens(t.text)
      steps.push(`recall ${more}`)
      return has(t.text, q.expect)
    }
    for (const id of via ? [] : ids(note).slice(0, 2)) {
      if (await follow(id)) { via = 'recall'; break }
    }
    if (!via) {
      const found = await search(root, sid, { query: q.prompt, limit: 5 })
      tokens += estimateTokens(found.text)
      steps.push('search')
      for (const id of ids(found.text).filter((x) => !steps.includes(`recall ${x}`)).slice(0, 2)) {
        if (await follow(id)) { via = 'search + recall'; break }
      }
    }
    questions.push({ prompt: q.prompt, expect: q.expect, found: Boolean(via), via: via ?? 'missed', steps, tokens, oracle: bySession[q.source] })
  }

  const unrelated = []
  for (const [i, prompt] of UNRELATED.entries()) {
    const sid = `unrelated-${i + 1}`
    const path = join(base, `${sid}.jsonl`)
    writeFileSync(path, '')
    const out = await runHook('prompt', { session_id: sid, transcript_path: path, cwd: project, prompt }, { env })
    unrelated.push({ prompt, tokens: estimateTokens(out?.hookSpecificOutput?.additionalContext ?? '') })
  }

  const found = questions.filter((q) => q.found)
  const avg = (list, f) => (list.length ? list.reduce((n, x) => n + f(x), 0) / list.length : 0)
  const memoryAvg = avg(questions, (q) => q.tokens)
  const oracleFullAvg = avg(questions, (q) => q.oracle.full)
  const oracleTextAvg = avg(questions, (q) => q.oracle.text)
  const pct = (memory, baseline) => (baseline > 0 ? 1 - memory / baseline : 0)
  return {
    sessions: SESSIONS.length,
    turns: SESSIONS.reduce((n, s) => n + s.turns.length, 0),
    history: all,
    questions,
    unrelated,
    summary: {
      hitRate: found.length / questions.length,
      byNote: questions.filter((q) => q.via === 'note').length,
      byRecall: questions.filter((q) => q.via === 'recall').length,
      bySearch: questions.filter((q) => q.via === 'search + recall').length,
      missed: questions.length - found.length,
      memoryAvg,
      memoryMax: Math.max(...questions.map((q) => q.tokens)),
      savedVsAllFull: pct(memoryAvg, all.full),
      savedVsAllText: pct(memoryAvg, all.text),
      savedVsOracleFull: pct(memoryAvg, oracleFullAvg),
      savedVsOracleText: pct(memoryAvg, oracleTextAvg),
      unrelatedTokens: unrelated.reduce((n, u) => n + u.tokens, 0),
      toolTokens: TOOL_TOKENS
    }
  }
}

const p = (x) => `${Math.round(x * 100)}%`
const n = (x) => Math.round(x).toLocaleString('en-US')

/** The report `npm run bench` prints (Markdown). */
export function formatBench(r) {
  const s = r.summary
  const lines = [
    `# context-graph benchmark`,
    '',
    `${r.sessions} earlier sessions (${r.turns} turns): ${n(r.history.full)} tokens as transcripts (prompts, answers, tool calls and output), ${n(r.history.text)} as prompts and answers only. Indexed without a model.`,
    '',
    `| | |`,
    `|---|---|`,
    `| Questions answered from memory | ${s.byNote + s.byRecall + s.bySearch} of ${r.questions.length} (${p(s.hitRate)}): ${s.byNote} from the note alone, ${s.byRecall} after one recall, ${s.bySearch} after a search |`,
    `| Tokens memory added per question | ${n(s.memoryAvg)} on average, ${n(s.memoryMax)} at most |`,
    `| Saved against re-sending every earlier session | ${p(s.savedVsAllFull)} (transcripts), ${p(s.savedVsAllText)} (prompts and answers only) |`,
    `| Saved against re-sending just the right session | ${p(s.savedVsOracleFull)} (transcript), ${p(s.savedVsOracleText)} (prompts and answers only) |`,
    `| Tokens added to ${r.unrelated.length} unrelated prompts | ${n(s.unrelatedTokens)} |`,
    `| Standing cost | the recall, search and remember tools: about ${n(s.toolTokens)} tokens of cached input per request (about ${n(s.toolTokens * 0.1)} at cached prices) |`,
    '',
    '| Question | Found | How | Memory tokens | Right session (transcript) |',
    '|---|---|---|---|---|'
  ]
  for (const q of r.questions) lines.push(`| ${q.prompt} | ${q.found ? 'yes' : 'no'} | ${q.via}${q.steps.length ? ` (${q.steps.join(', ')})` : ''} | ${n(q.tokens)} | ${n(q.oracle.full)} |`)
  return lines.join('\n')
}
