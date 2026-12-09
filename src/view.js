/**
 * The memory map (#7): one self-contained HTML file (no network, no build step, no library) that
 * draws the project's sessions and topics as a graph: topics coloured by kind around their session,
 * their links, replaced decisions, search, filters by kind and session, a topic's exact source turns,
 * and what memory saved.
 *
 * Where it goes: next to the memory on a computer, opened in the browser; in a Claude project
 * thread, in the project's files (/mnt/project-files/context-graph/memory-map.html), so it can be
 * opened from there. Text from memory is put in the page as data and only ever shown as text.
 */
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { reachable } from './core/chat.js'
import { counters, balance } from './core/ledger.js'
import { isShared } from './config.js'
import { CLAUDE_WEIGHTS } from './savings.js'
import { listSessions, readGraph, readMsgs } from './store.js'

const clip = (text, max) => {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/**
 * The map's data. `shared`: the page will sit where others can open it (a Claude project's files),
 * so private sessions are left out.
 */
export async function buildViewData(root, { project = '', shared = false, now = new Date(), budget = 4_000_000 } = {}) {
  let room = budget
  const sessions = []
  const topics = []
  const edges = []
  const turns = {}
  let total = counters({})
  // Newest first, so a very large memory leaves out the oldest source text, not the newest.
  const when = (m) => String(m.lastActiveAt ?? m.startedAt ?? '')
  const all = (await listSessions(root)).sort((a, b) => when(b.meta).localeCompare(when(a.meta)))
  for (const { sid, meta } of all) {
    if (meta.forgotten || !Number.isInteger(meta.cid)) continue
    if (shared && !reachable(meta)) continue
    const graph = await readGraph(root, sid)
    const msgs = await readMsgs(root, sid)
    const c = counters(meta.ledger)
    for (const key of Object.keys(total)) total[key] += c[key]
    const cid = meta.cid
    sessions.push({
      cid,
      title: clip(meta.title || meta.summary || '(untitled)', 120),
      summary: clip(meta.summary ?? '', 200),
      project: clip(meta.project ?? '', 60),
      type: meta.type ?? '',
      startedAt: meta.startedAt ?? '',
      lastActiveAt: meta.lastActiveAt ?? meta.startedAt ?? '',
      turns: meta.turnCount ?? 0,
      kept: meta.archive?.turns ?? Object.keys(msgs.t).length,
      private: !reachable(meta),
      indexedBy: meta.indexedBy ?? '',
      saved: balance(c, CLAUDE_WEIGHTS).net
    })
    const cited = new Set()
    for (const [id, node] of Object.entries(graph.nodes)) {
      const refs = (node.refs ?? []).filter(Number.isInteger)
      for (const r of refs.slice(-3)) cited.add(r)
      topics.push({ id: `c${cid}${id}`, cid, label: node.label, gist: node.gist ?? '', kind: node.kind ?? 'fact', aliases: node.aliases ?? [], refs, updated: node.updated ?? node.at ?? '' })
    }
    for (const [a, b, relation] of graph.edges) edges.push([`c${cid}${a}`, `c${cid}${b}`, relation])
    // The turns topics cite, as the archive keeps them (masked), shortened for the page.
    const kept = {}
    for (const t of [...cited].sort((x, y) => y - x)) {
      const m = msgs.t[String(t)]
      if (!m || room <= 0) continue
      kept[t] = { user: clip(m.user, 1500), assistant: clip(m.assistant, 2500), files: (m.files ?? []).slice(0, 8) }
      room -= kept[t].user.length + kept[t].assistant.length
    }
    turns[cid] = kept
  }
  const b = balance(total, CLAUDE_WEIGHTS)
  return {
    project,
    generatedAt: now.toISOString(),
    totals: {
      sessions: sessions.length,
      topics: topics.length,
      links: edges.length,
      kept: sessions.reduce((n, s) => n + s.kept, 0),
      history: b.history,
      cost: b.cost,
      saved: b.net,
      used: total.used
    },
    sessions: sessions.sort((x, y) => x.cid - y.cid),
    topics,
    edges,
    turns
  }
}

const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Data inside a <script> element: nothing in it can close the element or start markup. */
const embed = (value) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

export function renderViewHtml(data) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Memory map · ${escapeHtml(data.project)}</title>
<style>${CSS}</style>
</head>
<body>
<canvas id="graph" aria-label="Graph of remembered sessions and topics"></canvas>
<aside class="panel left" id="left">
  <header>
    <div class="eyebrow">context-graph</div>
    <h1>Memory map</h1>
    <div class="project" id="project"></div>
  </header>
  <div class="stats" id="stats"></div>
  <label class="search"><span>Search</span><input id="search" type="search" placeholder="Search topics  ( / )" autocomplete="off" spellcheck="false"></label>
  <div class="chips" id="kinds" role="group" aria-label="Kinds"></div>
  <div class="sessions-head"><span>Sessions</span><button id="all" type="button">all</button></div>
  <ol class="sessions" id="sessions"></ol>
</aside>
<aside class="panel right hidden" id="detail" aria-live="polite"></aside>
<div class="hint">drag to move · scroll to zoom · click a topic for its source · Esc to clear</div>
<script type="application/json" id="data">${embed(data)}</script>
<script>${JS}</script>
</body>
</html>
`
}

const CSS = `
:root { --bg: #0d1016; --ink: #e8ebf2; --dim: #9aa3b5; --faint: #5c6578; --glass: rgba(22, 27, 38, .62); --line: rgba(255, 255, 255, .1);
  --decision: #7aa2f7; --fact: #9ece6a; --task: #e0af68; --artifact: #bb9af7; --open-question: #f7768e; }
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; background: radial-gradient(1200px 800px at 70% 20%, #172033 0%, var(--bg) 60%); color: var(--ink);
  font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", "PingFang SC", "Microsoft YaHei", sans-serif; overflow: hidden; }
canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; cursor: grab; }
canvas.dragging { cursor: grabbing; }
.panel { position: fixed; top: 16px; bottom: 16px; width: 340px; background: var(--glass); backdrop-filter: blur(18px) saturate(140%); -webkit-backdrop-filter: blur(18px) saturate(140%);
  border: 1px solid var(--line); border-radius: 16px; box-shadow: 0 20px 60px rgba(0, 0, 0, .35); display: flex; flex-direction: column; overflow: hidden; }
.left { left: 16px; padding: 18px 16px 10px; }
.right { right: 16px; width: 400px; padding: 18px; overflow-y: auto; }
.hidden { display: none; }
.eyebrow { font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: var(--faint); }
h1 { margin: 2px 0 0; font-size: 22px; font-weight: 650; letter-spacing: -.01em; }
.project { color: var(--dim); font-size: 13px; margin-top: 2px; word-break: break-all; }
.stats { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin: 14px 0 12px; }
.stat { background: rgba(255, 255, 255, .04); border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; }
.stat b { display: block; font-size: 18px; font-weight: 650; font-variant-numeric: tabular-nums; }
.stat span { color: var(--dim); font-size: 12px; }
.stat.wide { grid-column: 1 / -1; }
.search { display: block; }
.search span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.search input { width: 100%; padding: 9px 12px; border-radius: 10px; border: 1px solid var(--line); background: rgba(0, 0, 0, .25); color: var(--ink); font: inherit; outline: none; }
.search input:focus { border-color: rgba(122, 162, 247, .7); box-shadow: 0 0 0 3px rgba(122, 162, 247, .18); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 12px; }
.chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border-radius: 999px; border: 1px solid var(--line); background: rgba(255, 255, 255, .03);
  color: var(--ink); font: inherit; font-size: 12px; cursor: pointer; }
.chip i { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.chip[aria-pressed="false"] { opacity: .4; }
.chip:focus-visible, button:focus-visible, .sessions li:focus-visible { outline: 2px solid rgba(122, 162, 247, .8); outline-offset: 2px; }
.sessions-head { display: flex; justify-content: space-between; align-items: baseline; color: var(--faint); font-size: 11px; letter-spacing: .12em; text-transform: uppercase; margin-bottom: 6px; }
.sessions-head button { background: none; border: 0; color: var(--dim); font: inherit; font-size: 11px; cursor: pointer; text-transform: none; letter-spacing: 0; }
.sessions { list-style: none; margin: 0; padding: 0 2px 0 0; overflow-y: auto; flex: 1; }
.sessions li { display: grid; grid-template-columns: 12px 1fr auto; gap: 8px; align-items: start; padding: 7px 8px; border-radius: 9px; cursor: pointer; }
.sessions li:hover { background: rgba(255, 255, 255, .05); }
.sessions li.off { opacity: .35; }
.sessions .dot { width: 12px; height: 12px; border-radius: 50%; margin-top: 3px; padding: 0; border: 0; background: var(--c); cursor: pointer; }
.sessions .dot[aria-pressed="false"] { background: transparent; box-shadow: inset 0 0 0 2px var(--c); }
.sessions .name { font-size: 13px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.sessions .meta { color: var(--faint); font-size: 11.5px; }
.sessions .n { color: var(--dim); font-size: 12px; font-variant-numeric: tabular-nums; }
.right h2 { margin: 6px 0 4px; font-size: 18px; line-height: 1.3; }
.right .id { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--dim); font-size: 12px; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; color: #0d1016; font-weight: 600; margin-right: 6px; }
.right .gist { margin: 10px 0; color: var(--ink); }
.right .from { color: var(--dim); font-size: 12.5px; margin-top: 4px; }
.right .sub { color: var(--faint); font-size: 11px; letter-spacing: .12em; text-transform: uppercase; margin: 14px 0 6px; }
.right .aliases { color: var(--dim); font-size: 12.5px; }
.links { display: flex; flex-direction: column; gap: 4px; }
.links button { text-align: left; background: rgba(255, 255, 255, .04); border: 1px solid var(--line); border-radius: 8px; color: var(--ink); font: inherit; font-size: 12.5px; padding: 6px 8px; cursor: pointer; }
.links button:hover { background: rgba(255, 255, 255, .08); }
.links em { color: var(--faint); font-style: normal; }
details.turn { border: 1px solid var(--line); border-radius: 10px; margin: 6px 0; background: rgba(0, 0, 0, .18); }
details.turn summary { cursor: pointer; padding: 7px 10px; font-size: 12.5px; color: var(--dim); }
details.turn pre { margin: 0; padding: 0 10px 10px; white-space: pre-wrap; word-break: break-word; font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: var(--ink); max-height: 320px; overflow: auto; }
details.turn .who { color: var(--faint); }
.close { position: absolute; top: 10px; right: 12px; background: none; border: 0; color: var(--dim); font-size: 20px; cursor: pointer; }
.hint { position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%); color: var(--faint); font-size: 12px; pointer-events: none; }
.empty { position: fixed; inset: 0; display: grid; place-items: center; color: var(--dim); font-size: 15px; pointer-events: none; }
@media (max-width: 900px) { .panel.left { width: auto; right: 16px; bottom: auto; max-height: 45vh; } .right { top: auto; height: 50vh; width: auto; left: 16px; } .hint { display: none; } }
`

const JS = String.raw`
(() => {
  const data = JSON.parse(document.getElementById('data').textContent)
  const KINDS = ['decision', 'fact', 'task', 'artifact', 'open-question']
  const css = getComputedStyle(document.documentElement)
  const kindColor = Object.fromEntries(KINDS.map((k) => [k, css.getPropertyValue('--' + k).trim() || '#9aa3b5']))
  const $ = (id) => document.getElementById(id)
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag)
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v
      else if (k === 'style') n.style.cssText = v
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
      else n.setAttribute(k, v)
    }
    for (const kid of kids) if (kid !== undefined && kid !== null) n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)))
    return n
  }
  const fmt = (n) => Math.round(n).toLocaleString('en-US')
  const day = (iso) => (iso ? String(iso).slice(0, 10) : '')
  const hue = (cid) => (cid * 137.508) % 360
  const sessionColor = (cid) => 'hsl(' + hue(cid) + ', 70%, 68%)'

  // Header and stats.
  $('project').textContent = data.project ? data.project + ' · ' + day(data.generatedAt) : day(data.generatedAt)
  const t = data.totals
  const stat = (value, label, wide) => el('div', { class: 'stat' + (wide ? ' wide' : '') }, el('b', {}, value), el('span', {}, label))
  $('stats').append(
    stat(fmt(t.sessions), t.sessions === 1 ? 'session' : 'sessions'),
    stat(fmt(t.topics), t.topics === 1 ? 'topic' : 'topics'),
    stat(fmt(t.kept), 'turns kept word for word'),
    stat(fmt(t.links), t.links === 1 ? 'link' : 'links'),
    stat(t.history === 0 && t.cost === 0 ? 'not measured yet' : (t.saved >= 0 ? 'saved ≈ ' + fmt(t.saved) : 'cost ≈ ' + fmt(-t.saved)) + ' tokens',
      t.used ? 'estimate: ' + fmt(t.history) + ' tokens of earlier sessions stood in for, ' + fmt(t.cost) + ' spent' : 'grows as later sessions use what earlier ones settled', true)
  )

  // Graph model: one hub per session, its topics around it.
  const nodes = []
  const byId = new Map()
  const hubs = new Map()
  const sessions = data.sessions
  const R = 140 + 34 * sessions.length
  sessions.forEach((s, i) => {
    const a = (i / Math.max(1, sessions.length)) * Math.PI * 2
    const hub = { id: 'c' + s.cid, hub: true, cid: s.cid, label: 'c' + s.cid + ' ' + s.title, x: Math.cos(a) * R, y: Math.sin(a) * R, vx: 0, vy: 0, r: 9 }
    nodes.push(hub)
    hubs.set(s.cid, hub)
    byId.set(hub.id, hub)
  })
  let seed = 7
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  for (const topic of data.topics) {
    const hub = hubs.get(topic.cid)
    const a = rand() * Math.PI * 2
    const d = 30 + rand() * 70
    const n = { ...topic, x: hub.x + Math.cos(a) * d, y: hub.y + Math.sin(a) * d, vx: 0, vy: 0, r: 4.5 }
    nodes.push(n)
    byId.set(n.id, n)
  }
  const links = []
  for (const topic of data.topics) links.push({ a: byId.get(topic.id), b: hubs.get(topic.cid), member: true })
  for (const [a, b, relation] of data.edges) if (byId.has(a) && byId.has(b)) links.push({ a: byId.get(a), b: byId.get(b), relation })
  const degree = new Map()
  for (const l of links) if (!l.member) { degree.set(l.a.id, (degree.get(l.a.id) || 0) + 1); degree.set(l.b.id, (degree.get(l.b.id) || 0) + 1) }
  for (const n of nodes) if (!n.hub) n.r = 4 + Math.min(5, (degree.get(n.id) || 0) * 0.9)
  const neighbours = new Map(nodes.map((n) => [n.id, new Set()]))
  for (const l of links) { neighbours.get(l.a.id).add(l.b.id); neighbours.get(l.b.id).add(l.a.id) }

  // Filters.
  const shownKinds = new Set(KINDS)
  const shownSessions = new Set(sessions.map((s) => s.cid))
  let query = ''
  let selected = null
  let hovered = null
  const matches = (n) => !query || [n.label, n.gist, ...(n.aliases || []), n.id].join(' ').toLowerCase().includes(query)
  const visible = (n) => shownSessions.has(n.cid) && (n.hub || shownKinds.has(n.kind))

  for (const k of KINDS) {
    const count = data.topics.filter((x) => x.kind === k).length
    const chip = el('button', { class: 'chip', type: 'button', 'aria-pressed': 'true', onclick: () => {
      if (shownKinds.has(k)) shownKinds.delete(k); else shownKinds.add(k)
      chip.setAttribute('aria-pressed', String(shownKinds.has(k)))
      wake()
    } }, el('i', { style: 'background:' + kindColor[k] }), k + ' ' + count)
    $('kinds').append(chip)
  }
  // A session row: its dot shows or hides the session, the rest opens it.
  const list = $('sessions')
  const items = new Map()
  function showSession(cid, on) {
    if (on) shownSessions.add(cid); else shownSessions.delete(cid)
    const item = items.get(cid)
    item.li.classList.toggle('off', !on)
    item.dot.setAttribute('aria-pressed', String(on))
    wake()
  }
  for (const s of [...sessions].reverse()) {
    const count = data.topics.filter((x) => x.cid === s.cid).length
    const dot = el('button', { class: 'dot', type: 'button', 'aria-pressed': 'true', 'aria-label': 'Show c' + s.cid + ' on the map', title: 'show or hide on the map', style: '--c:' + sessionColor(s.cid),
      onclick: (e) => { e.stopPropagation(); showSession(s.cid, !shownSessions.has(s.cid)) } })
    const li = el('li', { tabindex: '0', title: s.summary || s.title, onclick: () => {
      if (!shownSessions.has(s.cid)) showSession(s.cid, true)
      const hub = hubs.get(s.cid)
      select(hub)
      focusOn(hub, Math.max(view.k, 1.1))
    }, onkeydown: (e) => { if (e.key === 'Enter' && e.target === li) li.click() } },
      dot,
      el('div', {}, el('div', { class: 'name' }, 'c' + s.cid + ' ' + s.title), el('div', { class: 'meta' }, [day(s.lastActiveAt), s.project, s.private ? 'private' : '', s.turns ? s.turns + ' turns' : ''].filter(Boolean).join(' · '))),
      el('span', { class: 'n', title: count + ' topics' }, count))
    items.set(s.cid, { li, dot })
    list.append(li)
  }
  $('all').addEventListener('click', () => {
    const on = shownSessions.size !== sessions.length
    for (const s of sessions) showSession(s.cid, on)
  })
  $('search').addEventListener('input', (e) => { query = e.target.value.trim().toLowerCase(); wake() })
  // Enter opens the best match: a hit in the label before one in the aliases or the gist.
  const score = (n) => {
    const has = (text) => String(text || '').toLowerCase().includes(query)
    return (has(n.label) ? 4 : 0) + ((n.aliases || []).some(has) ? 2 : 0) + (has(n.gist) ? 1 : 0) + (n.kind === 'decision' ? 0.5 : 0) + Math.min(0.4, (degree.get(n.id) || 0) / 10)
  }
  $('search').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !query) return
    let best = null, bestScore = 0
    for (const n of nodes) if (!n.hub && visible(n) && matches(n) && score(n) > bestScore) { best = n; bestScore = score(n) }
    if (best) { select(best); focusOn(best, Math.max(view.k, 1.3)) }
  })

  // Details of a topic.
  const detail = $('detail')
  function select(n) {
    selected = n
    detail.replaceChildren()
    if (!n) { detail.classList.add('hidden'); wake(); return }
    detail.classList.remove('hidden')
    detail.append(el('button', { class: 'close', type: 'button', 'aria-label': 'Close', onclick: () => select(null) }, '×'))
    if (n.hub) {
      const s = sessions.find((x) => x.cid === n.cid)
      detail.append(el('div', { class: 'id' }, 'c' + s.cid + ' · ' + day(s.startedAt) + (s.lastActiveAt && day(s.lastActiveAt) !== day(s.startedAt) ? ' to ' + day(s.lastActiveAt) : '')),
        el('h2', {}, s.title), s.summary && s.summary !== s.title ? el('div', { class: 'gist' }, s.summary) : null,
        el('div', { class: 'aliases' }, [s.type, s.project, s.turns + ' turns', s.kept + ' kept word for word', s.indexedBy ? 'indexed ' + (s.indexedBy === 'local' ? 'without a model' : 'by ' + s.indexedBy) : '', s.private ? 'private' : ''].filter(Boolean).join(' · ')))
      const own = data.topics.filter((x) => x.cid === s.cid)
      detail.append(el('div', { class: 'sub' }, own.length + ' topics'), el('div', { class: 'links' }, ...own.slice(0, 80).map((x) => linkButton(byId.get(x.id)))))
      wake()
      return
    }
    detail.append(el('div', { class: 'id' }, n.id + ' · updated ' + day(n.updated)),
      el('h2', {}, n.label),
      el('div', { class: 'from' }, el('span', { class: 'badge', style: 'background:' + kindColor[n.kind] }, n.kind), ' from c' + n.cid + ' ' + (sessions.find((x) => x.cid === n.cid)?.title || '')),
      el('div', { class: 'gist' }, n.gist))
    if (n.aliases?.length) detail.append(el('div', { class: 'aliases' }, 'Also: ' + n.aliases.join(', ')))
    const linked = links.filter((l) => !l.member && (l.a === n || l.b === n))
    if (linked.length) {
      detail.append(el('div', { class: 'sub' }, 'Linked topics'), el('div', { class: 'links' }, ...linked.map((l) => {
        const other = l.a === n ? l.b : l.a
        const text = l.a === n ? n.label + ' ' + l.relation + ' → ' : '← ' + l.relation + ' '
        return linkButton(other, text)
      })))
    }
    const turns = data.turns[n.cid] || {}
    const refs = (n.refs || []).filter((r) => turns[r])
    detail.append(el('div', { class: 'sub' }, refs.length ? 'Source, word for word' : 'Source'))
    if (!refs.length) detail.append(el('div', { class: 'aliases' }, 'Not kept here: recall("c' + n.cid + 't' + ((n.refs || []).at(-1) || 1) + '") in Claude Code reads it.'))
    refs.slice(-3).forEach((r, i, all) => {
      const turn = turns[r]
      const box = el('details', { class: 'turn' }, el('summary', {}, 'c' + n.cid + 't' + r + ': ' + turn.user.replace(/\s+/g, ' ').slice(0, 80)),
        el('pre', {}, el('span', { class: 'who' }, 'user\n'), turn.user, el('span', { class: 'who' }, '\n\nclaude\n'), turn.assistant || '(no text answer)', turn.files?.length ? el('span', { class: 'who' }, '\n\nfiles: ' + turn.files.join(', ')) : null))
      if (i === all.length - 1) box.open = true
      detail.append(box)
    })
    wake()
  }
  function linkButton(other, prefix = '') {
    return el('button', { type: 'button', onclick: () => { select(other); focusOn(other, view.k) } }, prefix, other.hub ? other.label : el('span', {}, other.label, el('em', {}, '  ' + other.id)))
  }

  // Canvas, camera and layout.
  const canvas = $('graph')
  const ctx = canvas.getContext('2d')
  const view = { x: 0, y: 0, k: 0.9 }
  let W = 0, H = 0, dpr = 1
  function resize() {
    dpr = window.devicePixelRatio || 1
    W = canvas.clientWidth; H = canvas.clientHeight
    canvas.width = W * dpr; canvas.height = H * dpr
    wake()
  }
  window.addEventListener('resize', resize)
  const toScreen = (n) => [(n.x - view.x) * view.k + W / 2, (n.y - view.y) * view.k + H / 2]
  const toWorld = (sx, sy) => [(sx - W / 2) / view.k + view.x, (sy - H / 2) / view.k + view.y]
  // Centre a node in the space the panels leave free.
  function focusOn(n, k) {
    const wide = W > 900
    const left = wide ? 372 : 0
    const right = W - (wide && !detail.classList.contains('hidden') ? 432 : 0)
    view.k = k
    view.x = n.x - ((left + right) / 2 - W / 2) / k
    view.y = n.y
    wake()
  }

  // Nodes push apart within 400 units; a grid of 400-unit cells keeps that fast for big memories.
  let alpha = 1
  const CELL = 400
  nodes.forEach((n, i) => { n.i = i })
  function tick() {
    const live = nodes.filter(visible)
    const grid = new Map()
    for (const n of live) {
      const key = Math.floor(n.x / CELL) + ',' + Math.floor(n.y / CELL)
      const cell = grid.get(key)
      if (cell) cell.push(n); else grid.set(key, [n])
    }
    for (const a of live) {
      const cx = Math.floor(a.x / CELL), cy = Math.floor(a.y / CELL)
      for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) {
        const cell = grid.get(gx + ',' + gy)
        if (!cell) continue
        for (const b of cell) {
          if (b.i <= a.i) continue
          let dx = b.x - a.x, dy = b.y - a.y
          let d2 = dx * dx + dy * dy
          if (d2 > CELL * CELL) continue
          if (d2 < 1) { dx = rand() - 0.5; dy = rand() - 0.5; d2 = 1 }
          const f = ((a.hub && b.hub ? 2600 : 380) * alpha) / d2
          const fx = dx * f, fy = dy * f
          a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy
        }
      }
    }
    for (const l of links) {
      if (!visible(l.a) || !visible(l.b)) continue
      const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y
      const d = Math.sqrt(dx * dx + dy * dy) || 1
      const want = l.member ? 46 + l.a.r * 4 : l.a.cid === l.b.cid ? 50 : 160
      const s = (l.member ? 0.05 : l.a.cid === l.b.cid ? 0.03 : 0.006) * (d - want) * alpha / d
      l.a.vx += dx * s; l.a.vy += dy * s; l.b.vx -= dx * s; l.b.vy -= dy * s
    }
    for (const n of live) {
      if (n === dragging) continue
      n.vx -= n.x * 0.0009 * alpha; n.vy -= n.y * 0.0009 * alpha
      n.x += n.vx; n.y += n.vy
      n.vx *= 0.62; n.vy *= 0.62
    }
    alpha = Math.max(0, alpha * 0.985 - 0.0008)
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, W, H)
    const focus = selected || hovered
    const near = focus ? neighbours.get(focus.id) : null
    const lit = (n) => (!query || n.hub || matches(n)) && (!near || n === focus || near.has(n.id))
    for (const l of links) {
      if (!visible(l.a) || !visible(l.b)) continue
      const [ax, ay] = toScreen(l.a), [bx, by] = toScreen(l.b)
      const on = lit(l.a) && lit(l.b)
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by)
      if (l.relation === 'supersedes') { ctx.setLineDash([5, 4]); ctx.strokeStyle = on ? 'rgba(247,118,142,.8)' : 'rgba(247,118,142,.15)'; ctx.lineWidth = 1.4 }
      else if (l.member) { ctx.setLineDash([]); ctx.strokeStyle = on ? 'rgba(255,255,255,.07)' : 'rgba(255,255,255,.025)'; ctx.lineWidth = 1 }
      else { ctx.setLineDash([]); ctx.strokeStyle = on ? 'rgba(170,190,255,.42)' : 'rgba(170,190,255,.07)'; ctx.lineWidth = 1.1 }
      ctx.stroke()
    }
    ctx.setLineDash([])
    for (const n of nodes) {
      if (!visible(n)) continue
      const [x, y] = toScreen(n)
      if (x < -40 || y < -40 || x > W + 40 || y > H + 40) continue
      const on = lit(n)
      const r = Math.max(2.5, n.r * Math.min(1.6, Math.max(0.7, view.k)))
      ctx.globalAlpha = on ? 1 : 0.16
      if (n.hub) {
        ctx.beginPath(); ctx.arc(x, y, r + 4, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255,255,255,.06)'; ctx.fill()
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = '#e8ebf2'; ctx.fill()
        ctx.lineWidth = 3; ctx.strokeStyle = sessionColor(n.cid); ctx.stroke()
      } else {
        const c = kindColor[n.kind] || '#9aa3b5'
        if (on && (n === focus || (query && matches(n)))) { ctx.beginPath(); ctx.arc(x, y, r + 6, 0, Math.PI * 2); ctx.fillStyle = c + '33'; ctx.fill() }
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = c; ctx.fill()
      }
      const label = n.hub || n === focus || (near && near.has(n.id)) || (query && matches(n)) || view.k > 1.7
      if (label && on) {
        const max = n.hub ? 38 : 48
        const text = n.label.length > max ? n.label.slice(0, max - 1) + '…' : n.label
        ctx.font = (n.hub ? '600 13px ' : '12px ') + 'ui-sans-serif, system-ui, sans-serif'
        ctx.fillStyle = 'rgba(13,16,22,.75)'
        const w = ctx.measureText(text).width
        ctx.fillRect(x + r + 4, y - 9, w + 8, 18)
        ctx.fillStyle = n.hub ? '#ffffff' : '#dfe4ee'
        ctx.fillText(text, x + r + 8, y + 4)
      }
    }
    ctx.globalAlpha = 1
  }

  let frame = 0
  function loop() {
    frame = 0
    if (alpha > 0.002) tick()
    draw()
    if (alpha > 0.002 || dragging) frame = requestAnimationFrame(loop)
  }
  function wake(heat = 0) {
    alpha = Math.max(alpha, heat)
    if (!frame) frame = requestAnimationFrame(loop)
  }

  // Pointer: pan, drag a node, hover, click.
  let dragging = null, panning = null, moved = false
  const pick = (sx, sy) => {
    const [wx, wy] = toWorld(sx, sy)
    let best = null, bestD = Infinity
    for (const n of nodes) {
      if (!visible(n)) continue
      const d = Math.hypot(n.x - wx, n.y - wy)
      if (d < bestD && d < (n.r + 6) / Math.min(1, view.k)) { best = n; bestD = d }
    }
    return best
  }
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId)
    moved = false
    const n = pick(e.offsetX, e.offsetY)
    if (n) dragging = n
    else panning = { x: e.offsetX, y: e.offsetY, vx: view.x, vy: view.y }
    canvas.classList.add('dragging')
  })
  canvas.addEventListener('pointermove', (e) => {
    if (dragging) {
      const [wx, wy] = toWorld(e.offsetX, e.offsetY)
      dragging.x = wx; dragging.y = wy; dragging.vx = 0; dragging.vy = 0
      moved = true
      wake(0.25)
    } else if (panning) {
      view.x = panning.vx - (e.offsetX - panning.x) / view.k
      view.y = panning.vy - (e.offsetY - panning.y) / view.k
      moved = true
      wake()
    } else {
      const n = pick(e.offsetX, e.offsetY)
      if (n !== hovered) { hovered = n; canvas.title = n ? n.label : ''; wake() }
    }
  })
  canvas.addEventListener('pointerup', (e) => {
    canvas.classList.remove('dragging')
    if (!moved) select(pick(e.offsetX, e.offsetY))
    dragging = null; panning = null
  })
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault()
    const [wx, wy] = toWorld(e.offsetX, e.offsetY)
    view.k = Math.min(6, Math.max(0.15, view.k * Math.exp(-e.deltaY * 0.0015)))
    view.x = wx - (e.offsetX - W / 2) / view.k
    view.y = wy - (e.offsetY - H / 2) / view.k
    wake()
  }, { passive: false })
  window.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== $('search')) { e.preventDefault(); $('search').focus() }
    if (e.key === 'Escape') { select(null); $('search').value = ''; query = ''; wake() }
  })

  if (!data.topics.length) document.body.append(el('div', { class: 'empty' }, 'No topics yet: memory fills in as sessions are indexed.'))
  resize()
  // Settle the layout before the first frame (at most about half a second), then fit it into the
  // space beside the panel.
  const started = performance.now()
  for (let i = 0; i < 300 && alpha > 0.05 && performance.now() - started < 500; i++) tick()
  if (nodes.length) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const n of nodes) { minX = Math.min(minX, n.x); maxX = Math.max(maxX, n.x); minY = Math.min(minY, n.y); maxY = Math.max(maxY, n.y) }
    const side = W > 900 ? 372 : 0
    // Room on the right for the session labels.
    maxX += 220
    view.k = Math.min(1.2, Math.max(0.15, Math.min((W - side - 48) / (maxX - minX + 60), (H - 48) / (maxY - minY + 80))))
    view.x = (minX + maxX) / 2 - side / 2 / view.k
    view.y = (minY + maxY) / 2
  }
  wake()
})()
`

/** Where the page goes: the project's files in a Claude project thread, else next to the memory. */
export function viewPath(root, env = process.env) {
  if (isShared(root, env)) return join(dirname(root), 'context-graph', 'memory-map.html')
  return join(root, 'memory-map.html')
}

/** Open a file in the default browser, when this machine has one to open (not in a cloud session). */
export function openInBrowser(file, env = process.env) {
  if (env.CLAUDE_CODE_REMOTE === 'true' || env.CONTEXT_GRAPH_NO_OPEN) return false
  if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false
  // On Windows, cmd's start opens it; the whole line is quoted for cmd (/s) and the path inside it,
  // so a path with spaces or & stays one path. The empty "" is start's window title.
  const [cmd, args, verbatim] = process.platform === 'win32'
    ? [env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"start "" "${String(file).replace(/"/g, '')}""`], true]
    : process.platform === 'darwin' ? ['open', [file], false] : ['xdg-open', [file], false]
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: verbatim })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

/** Write the map and open it; returns { file, opened, shared, topics, sessions }. */
export async function writeView({ root, projectDir, env = process.env, out, open = true }) {
  const shared = isShared(root, env)
  const data = await buildViewData(root, { project: shared ? 'this Claude project' : basename(String(projectDir ?? '')), shared })
  const file = out || viewPath(root, env)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, renderViewHtml(data), 'utf8')
  const opened = open && existsSync(file) ? openInBrowser(file, env) : false
  return { file, opened, shared, topics: data.totals.topics, sessions: data.totals.sessions }
}

/**
 * Redraw the map without anyone asking, after indexing: in a Claude project's files always (that is
 * where the person opens it), on a computer only once a map has been made there. At most every
 * `mapRefreshMinutes`. Returns writeView's result, or undefined when nothing was drawn.
 */
export async function refreshView({ root, projectDir, env = process.env, cfg, now = Date.now() }) {
  const minutes = Number(cfg?.mapRefreshMinutes ?? 10)
  if (!(minutes > 0)) return undefined
  const file = viewPath(root, env)
  let age = Infinity
  try {
    age = now - statSync(file).mtimeMs
  } catch {
    if (!isShared(root, env)) return undefined
  }
  if (age < minutes * 60_000) return undefined
  return writeView({ root, projectDir, env, open: false })
}
