/**
 * What memory costs and what it saves (#8), kept per session in `meta.ledger` with the core's
 * counters (core/ledger.js) and turned into an estimate the same way context-graph does:
 *
 *   history   the old total: for each earlier session whose memory this session USED, that
 *             session's whole kept conversation (its archive, #6), once per using session. That is
 *             what would otherwise have to be pasted back in, or re-explained, to bring it back.
 *             A session is used when Claude recalls from it, or when an answer says two words of a
 *             topic it was shown that the prompt did not (core usedIn).
 *   sent      memory notes added to prompts and the session-start note, once
 *   recalled  recall results, once
 *   resent    notes and recall results stay in context: every later request of the session reads
 *             them again as cached input
 *   tool      the MCP tools' definitions, cached input on every request
 *   indexIn / indexOut   the background Haiku calls (estimated from prompt and answer); local
 *             indexing costs none; `self` mode counts the remember call's output
 * Saved = history - (indexing + notes + recalls + their cached re-reads + the tools), in
 * input-token equivalents at Claude's prices: cached input x0.1, output x5. Model requests per turn
 * are counted from the transcript (one per tool call, plus one).
 */
import { addCounters, approx, balance, counters, emptyCounters, usedIn } from './core/ledger.js'
import { estimateTokens } from './core/text.js'

export const CLAUDE_WEIGHTS = Object.freeze({ cached: 0.1, output: 5 })

/** The recall, search and remember definitions and the server's instructions, as the model reads them (a test keeps this in step). */
export const TOOL_TOKENS = 820

/** Add counters to a meta's ledger (in place). */
export function charge(meta, delta) {
  meta.ledger = addCounters(counters(meta.ledger), { ...emptyCounters(), ...delta })
  return meta
}

/**
 * Credit an earlier session as used by this one, once: its whole kept conversation is the history
 * memory stood in for.
 */
export function credit(meta, source) {
  const key = `c${source?.cid}`
  if (!Number.isInteger(source?.cid) || source.cid === meta.cid) return false
  const credited = new Set(meta.credited ?? [])
  if (credited.has(key)) return false
  credited.add(key)
  meta.credited = [...credited]
  charge(meta, { history: source.archive?.tokens ?? 0, used: 1 })
  return true
}

/** Memory tokens now in the session's context, and the part added since the last Stop. */
export function addToContext(meta, tokens) {
  meta.ctx ??= { shown: [], listed: false, toldSelf: false, hinted: [] }
  meta.ctx.memTokens = (meta.ctx.memTokens ?? 0) + tokens
  meta.ctx.turnAdded = (meta.ctx.turnAdded ?? 0) + tokens
  return meta
}

/**
 * At the end of a turn: every request of the turn read the memory already in context as cached
 * input (the first read of what this turn added was counted when it was sent), and the tools'
 * definitions with it.
 */
export function endTurn(meta, requests) {
  const n = Math.max(1, requests)
  const mem = meta.ctx?.memTokens ?? 0
  const added = meta.ctx?.turnAdded ?? 0
  charge(meta, { resent: (mem - added) * n + added * (n - 1), tool: TOOL_TOKENS * n, requests: n })
  if (meta.ctx) meta.ctx.turnAdded = 0
  return meta
}

/** Which of the topics shown with this turn's prompt the answer used: [{ cid, id }]. */
export function usedTopics(answer, prompt, shown) {
  return shown.filter(({ node }) => node && usedIn(answer, node, prompt))
}

const said = (n) => (n >= 0 ? `saved about ${approx(n)} tokens` : `cost about ${approx(-n)} tokens more than it saved`)

/** The report behind /context-graph:stats. `sessions`: [{ meta }]; `here`: this session's meta or undefined. */
export function savingsReport(sessions, here) {
  const total = sessions.reduce((sum, s) => addCounters(sum, counters(s.meta.ledger)), emptyCounters())
  const lines = []
  const detail = (c, who) => {
    const b = balance(c, CLAUDE_WEIGHTS)
    lines.push(`${who}: ${c.history === 0 && b.cost === 0 ? 'nothing measured yet' : `${said(b.net)} (estimate)`}`)
    if (c.history === 0 && b.cost === 0) return
    lines.push(`  old total ${approx(b.history)}: the whole kept conversations of the ${c.used} earlier ${c.used === 1 ? 'session' : 'sessions'} memory stood in for`)
    lines.push(`  memory making ${approx(b.making)}: indexing (${c.indexIn || c.indexOut ? `Haiku in ${approx(c.indexIn)} / out ${approx(c.indexOut)}` : 'without a model: free'})`)
    lines.push(`  searching ${approx(b.searching)}: notes ${approx(c.sent)} + recalls ${approx(c.recalled)} + cached re-reads ${approx(c.resent)} + tool definitions ${approx(c.tool)} over ${c.requests} requests`)
  }
  if (here) detail(counters(here.ledger), `This session (c${here.cid ?? '?'})`)
  detail(total, `This project (${sessions.length} ${sessions.length === 1 ? 'session' : 'sessions'})`)
  const ranked = sessions.map((s) => ({ meta: s.meta, net: balance(counters(s.meta.ledger), CLAUDE_WEIGHTS).net })).filter((s) => s.meta.ledger).sort((a, b) => b.net - a.net).slice(0, 5)
  if (ranked.length > 1) {
    lines.push('Sessions that gained most:')
    for (const s of ranked) lines.push(`  c${s.meta.cid ?? '?'} ${String(s.meta.title ?? s.meta.summary ?? '').slice(0, 50)}: ${said(s.net)}`)
  }
  const kept = sessions.reduce((n, s) => n + (s.meta.archive?.tokens ?? 0), 0)
  lines.push(`Kept word for word: about ${approx(kept)} tokens of conversation, ready to recall instead of re-sending.`)
  lines.push(`Prices as input-token equivalents: cached input x${CLAUDE_WEIGHTS.cached}, output x${CLAUDE_WEIGHTS.output}. npm run bench measures the same on a fixed set of sessions.`)
  return lines.join('\n')
}

export { estimateTokens }
