// The memory map (#7): one self-contained page drawn from the memory, safe to open, kept current.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { runCli } from '../src/cli.js'
import { runHook } from '../src/hooks.js'
import { buildViewData, refreshView, renderViewHtml, viewPath, writeView } from '../src/view.js'
import { sandbox, writeTranscript } from './helpers.js'

const REDIS = [
  { user: 'Move our session storage from Postgres to Redis with a 7-day TTL', assistant: 'Done: src/session.ts now keeps sessions in Redis for 7 days.', tools: [{ name: 'Edit', input: { file_path: 'src/session.ts', old_string: 'pg', new_string: 'redis' } }] },
  { user: 'Which port does the Redis container listen on?', assistant: 'Redis listens on port 6380 in docker-compose.yml, not the default 6379.' }
]
const DEPLOY = [{ user: 'Deploy the API to staging with npm run deploy:staging', assistant: 'Deployed: staging runs commit 4f2a9c1.', tools: [{ name: 'Bash', input: { command: 'npm run deploy:staging' } }] }]

async function talk(s, env, sid, turns) {
  const transcript = writeTranscript(s.base, sid, turns)
  const input = { session_id: sid, transcript_path: transcript, cwd: env.CLAUDE_PROJECT_DIR }
  await runHook('session-start', { ...input, source: 'startup' }, { env })
  for (const turn of turns) {
    await runHook('prompt', { ...input, prompt: turn.user }, { env })
    await runHook('stop', { ...input, last_assistant_message: turn.assistant }, { env })
  }
}

/** The JSON a page carries, read back the way the page reads it. */
const pageData = (html) => JSON.parse(html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1])

test('the map holds each session with its topics, links and source turns; a shared map leaves private sessions out', async () => {
  const s = sandbox({ indexer: 'local' })
  await talk(s, s.env, 'sess-a', REDIS)
  await talk(s, s.env, 'sess-b', DEPLOY)
  await runCli(['private', '--session', 'sess-b'], { env: s.env })

  const data = await buildViewData(s.root, { project: 'shop-api' })
  assert.deepEqual(data.sessions.map((x) => [x.cid, x.private]), [[1, false], [2, true]])
  assert.equal(data.totals.sessions, 2)
  assert.equal(data.totals.topics, data.topics.length)
  assert.ok(data.topics.some((t) => t.cid === 1 && /redis/i.test(`${t.label} ${t.gist}`)), 'the Redis topic is on the map')
  assert.ok(data.topics.every((t) => /^c\d+n\d+$/.test(t.id)), 'topic ids as recall takes them')
  assert.ok(data.edges.length > 0, 'links between topics')
  const ids = new Set(data.topics.map((t) => t.id))
  for (const [a, b] of data.edges) assert.ok(ids.has(a) && ids.has(b), 'every link joins two topics on the map')
  const port = data.topics.find((t) => t.cid === 1 && /6380/.test(`${t.label} ${t.gist}`))
  assert.ok(port, 'the port fact is a topic')
  const source = data.turns[1][port.refs.at(-1)]
  assert.match(source.assistant, /port 6380 in docker-compose\.yml/, 'its source turn, word for word')
  assert.equal(data.totals.kept, 3, 'every indexed turn is kept')

  const shared = await buildViewData(s.root, { shared: true })
  assert.deepEqual(shared.sessions.map((x) => x.cid), [1], 'the private session is not in a map others can open')
  assert.ok(shared.topics.every((t) => t.cid === 1))
  assert.equal(shared.turns[2], undefined)
})

test('the page carries memory as data that cannot end its script element or become markup', () => {
  const evil = '</script><script>alert(1)</script>'
  const data = {
    project: 'p<i>roj',
    generatedAt: '2026-12-09T00:00:00.000Z',
    totals: { sessions: 1, topics: 1, links: 0, kept: 1, history: 0, cost: 0, saved: 0, used: 0 },
    sessions: [{ cid: 1, title: evil, summary: '<!-- open', project: '', type: '', startedAt: '', lastActiveAt: '', turns: 1, kept: 1, private: false, indexedBy: 'local', saved: 0 }],
    topics: [{ id: 'c1n1', cid: 1, label: `a <b>&amp; "q"  ${evil}`, gist: '</SCRIPT >', kind: 'fact', aliases: ['<img src=x onerror=alert(1)>'], refs: [1], updated: '' }],
    edges: [],
    turns: { 1: { 1: { user: '</ScRiPt>', assistant: '<img src=x onerror=alert(1)> ', files: [] } } }
  }
  const html = renderViewHtml(data)
  assert.equal(html.match(/<script/gi).length, 2, 'only the page\'s own two script elements')
  assert.equal(html.match(/<\/script/gi).length, 2)
  assert.ok(!html.includes('<img'), 'no markup from memory')
  assert.deepEqual(pageData(html), JSON.parse(JSON.stringify(data)), 'the page reads back exactly the data')
  assert.match(html, /<title>Memory map · p&#60;i&#62;roj<\/title>/)
  assert.ok(!/https?:\/\//.test(html.replace(/http:\/\/www\.w3\.org[^"]*/g, '')), 'no network: nothing is loaded from anywhere')
})

test('in a Claude project the map is drawn into the project files after indexing, without private sessions', async () => {
  const s = sandbox({ indexer: 'local' })
  const files = join(s.base, 'project-files')
  mkdirSync(files)
  const dir = join(s.base, 'thread-a', 'shop-api')
  mkdirSync(dir, { recursive: true })
  const env = { ...s.env, CLAUDE_PROJECT_DIR: dir, CLAUDE_CODE_PROJECTS_SESSION: '1', CLAUDE_CODE_REMOTE: 'true', CONTEXT_GRAPH_PROJECT_FILES: files }
  await talk(s, env, 'sess-a', REDIS)
  const file = join(files, 'context-graph', 'memory-map.html')
  assert.equal(viewPath(join(files, '.context-graph'), env), file)
  assert.ok(existsSync(file), 'drawn by the Stop hook, nobody asked')
  assert.match(readFileSync(file, 'utf8'), /6380/)
  assert.equal(pageData(readFileSync(file, 'utf8')).project, 'this Claude project')

  const out = await runCli(['view'], { env, cwd: dir })
  assert.match(out, /saved in this Claude project's files: .*memory-map\.html/)
  assert.doesNotMatch(out, /opened in your browser/, 'a cloud thread has no browser to open')
})

test('on a computer the map is drawn on request, opened in the browser, then kept current at most every few minutes', async () => {
  const s = sandbox({ indexer: 'local' })
  await talk(s, s.env, 'sess-a', REDIS)
  const file = viewPath(s.root, s.env)
  assert.equal(file, join(s.root, 'memory-map.html'))
  assert.ok(!existsSync(file), 'not drawn until someone asks for it')

  const out = await runCli(['view', '--no-open'], { env: s.env, cwd: s.project })
  assert.equal(out, `Memory map of 1 session and ${(await buildViewData(s.root)).totals.topics} topics saved: ${file} (open this file in a browser).`)
  assert.ok(existsSync(file))
  const custom = await runCli(['view', '--no-open', '--out', 'map.html'], { env: s.env, cwd: s.project })
  assert.match(custom, /map\.html/)
  assert.ok(existsSync(join(s.project, 'map.html')), '--out is relative to the folder it runs in')

  const cfg = { mapRefreshMinutes: 10 }
  assert.equal(await refreshView({ root: s.root, projectDir: s.project, env: s.env, cfg }), undefined, 'just drawn: not again yet')
  const later = Date.now() + 11 * 60_000
  const redrawn = await refreshView({ root: s.root, projectDir: s.project, env: s.env, cfg, now: later })
  assert.equal(redrawn.file, file)
  assert.equal(redrawn.opened, false, 'a redraw never opens a browser')
  assert.equal(await refreshView({ root: s.root, projectDir: s.project, env: s.env, cfg: { mapRefreshMinutes: 0 }, now: later + 60 * 60_000 }), undefined, '0 turns it off')

  const opened = await writeView({ root: s.root, projectDir: s.project, env: { ...s.env, CONTEXT_GRAPH_NO_OPEN: '1' } })
  assert.equal(opened.opened, false, 'CONTEXT_GRAPH_NO_OPEN keeps the browser closed')
})

// The page itself, in a real browser, where one is installed (Playwright).
let playwright
try {
  playwright = createRequire(import.meta.url)('playwright')
} catch { /* not installed: the browser check is skipped */ }

test('the page draws the graph and opens a topic\'s source in a browser', { skip: !playwright && 'Playwright is not installed' }, async () => {
  const s = sandbox({ indexer: 'local' })
  await talk(s, s.env, 'sess-a', REDIS)
  await talk(s, s.env, 'sess-b', DEPLOY)
  const { file } = await writeView({ root: s.root, projectDir: s.project, env: s.env, open: false })
  const browser = await playwright.chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
    await page.goto(pathToFileURL(file).href)
    await page.waitForTimeout(300)
    assert.deepEqual(errors, [])
    assert.equal(await page.locator('#sessions li').count(), 2)
    assert.match(await page.locator('#stats').innerText(), /2\s+sessions/)
    // Something is drawn: the canvas is not blank.
    const inked = await page.evaluate(() => {
      const c = document.getElementById('graph')
      const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
      let n = 0
      for (let i = 3; i < px.length; i += 4 * 7) if (px[i] > 0) n++
      return n
    })
    assert.ok(inked > 100, `the graph is drawn (${inked} inked samples)`)
    // A session row opens the session; its dot hides it.
    await page.locator('#sessions li').last().click()
    assert.match(await page.locator('#detail').innerText(), /c1 · /)
    await page.locator('#sessions li .dot').first().click()
    assert.equal(await page.locator('#sessions li.off').count(), 1)
    // Search, Enter: the first match opens with its source turn word for word.
    await page.locator('#search').fill('6380')
    await page.locator('#search').press('Enter')
    const detail = await page.locator('#detail').innerText()
    assert.match(detail, /source, word for word/i)
    assert.match(detail, /port 6380 in docker-compose\.yml/)
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#detail').isHidden(), true)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
})
