/**
 * Indexing without a model (#4): topics read straight from the turns. It needs no sign-in, no
 * network and no money, so memory works where `claude -p` cannot run (Claude project threads and
 * other cloud sessions are not signed in; a machine may not have the CLI), and it never fails or
 * skips a span.
 *
 * For each turn it files:
 *   request   what the person asked, with the first line of Claude's answer as its gist (a question
 *             nobody answered is an open question); trivial prompts ("thanks", "go on") file nothing
 *   files     each file Claude changed, one topic per file for the whole session, its turns as refs
 *   commands  tests, builds, installs, commits, pull requests and issues Claude ran or opened
 *   sentences decisions ("we'll use", "switched to", "the fix was", "Fixed …"), facts the person
 *             states about their setup ("I'm on Windows", "my repo …") and tasks left ("next step",
 *             "TODO"), from the person's words and Claude's final answer
 * Labels are the content words a later message would use; aliases carry file names and
 * identifiers, which is what the matcher's word-overlap gate looks for. Each file, command and
 * sentence topic is linked to the turn's request. The answer has the shape of the model's
 * (parseBuilderOutput), with `msgs` holding turn numbers.
 */
import { STOPWORDS, sliceChars } from './core/text.js'

/** Caps: topics per turn of each kind, and per call. */
export const LOCAL_LIMITS = { files: 6, commands: 3, sentences: 4, perCall: 400 }

const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim()
const clip = (text, max) => {
  const f = flat(text)
  return f.length > max ? `${sliceChars(f, max - 1)}…` : f
}
const keyOf = (label) => flat(label).toLowerCase().slice(0, 80)
const CJK = /[぀-ヿ㐀-鿿가-힯]/

/** Sentences of prose, code blocks taken out, inline code kept as words. */
export function sentences(text) {
  const prose = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/`([^`\n]{1,120})`/g, '$1')
  return prose
    .split(/\n+|(?<=[.!?])\s+(?=[^a-z])|(?<=[。！？])/)
    .map((s) => s.replace(/^(?:\s*(?:[>*#+•–-]+|\d{1,2}[.)])\s+)+/, '').replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 8 && s.length <= 500)
}

const WORD = /[\p{L}\p{N}][\p{L}\p{N}_./\\:+#-]*/gu

/** Words that carry no topic on their own, beyond the core's stopwords. */
const FILLER = new Set(('decided decide use using used going settled chose choose switch switched instead fix fixed fixes ' +
  'works work working final prefer always usually need needs needed still todo next step steps let\'s we\'ll i\'m i\'ll i\'ve ' +
  'it\'s that\'s there\'s don\'t doesn\'t can\'t won\'t didn\'t isn\'t really just think maybe actually please can could would should ' +
  'want wanted like also done added add adding made make makes updated update updating check checked checking run ran running ' +
  'will sure okay yes yeah oh hmm well then sorry thanks thank claude let lets here heres what\'s whats why how now able ' +
  'everything nothing someone somebody stuff via etc going gonna wanna fine cool nice perfect awesome change changed changes ' +
  'create created new old same different another other own part whole currently able happen happens happened ' +
  'through across oki okie ok ty thx pls plz lol').split(/\s+/))

const shortWord = (w) => {
  if (/[\\/]/.test(w) && w.length > 24) w = w.split(/[\\/]/).filter(Boolean).at(-1) ?? w
  if (CJK.test(w) && w.length > 16) w = sliceChars(w, 16)
  return w.length > 40 ? sliceChars(w, 40) : w
}

/** A short label made of the text's content words, in their order: what someone would search for. */
export function labelOf(text, max = 6) {
  const words = []
  const seen = new Set()
  for (const raw of String(text ?? '').match(WORD) ?? []) {
    const w = raw.replace(/[.:,;\\/]+$/, '')
    const lower = w.toLowerCase()
    if (w.length < 2 || seen.has(lower) || STOPWORDS.has(lower) || FILLER.has(lower)) continue
    // Short numbers, links and stretched words ("soooo", "hmmmm") name nothing.
    if ((/^\d+$/.test(w) && w.length < 3) || /^https?:/i.test(w) || /(\p{L})\1{3,}/u.test(w)) continue
    seen.add(lower)
    words.push(shortWord(w))
    if (words.length >= max) break
  }
  return words.join(' ')
}

const wordCount = (label) => (label ? label.split(' ').length : 0)

const PATH = /(?:[\w.-]+[\\/])+[\w.-]+\.[A-Za-z0-9]{1,8}\b|\b[\w-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|ipynb|json|jsonl|ya?ml|toml|md|html|css|scss|java|kt|go|rs|cpp|cc|c|h|hpp|cs|rb|php|sql|sh|ps1|bat|cmd|xml|gradle|swift|vue|svelte|lock|ini|cfg|csv)\b/g
const CODEISH = /\b[a-z]+[A-Z]\w*\b|\b[A-Za-z][A-Za-z0-9]*_\w+\b|\b[A-Z][a-z]+[A-Z]\w*\b/g
const TICKS = /`([^`\n]{2,40})`/g

export const baseName = (path) => String(path).replace(/\\/g, '/').replace(/\/+$/, '').split('/').at(-1) ?? String(path)

/** File names and identifiers in a text: the aliases a later message is likely to name exactly. */
export function identifiers(text, max = 8) {
  const out = []
  const push = (value) => {
    const s = flat(value)
    if (!s || s.length > 40 || out.some((x) => x.toLowerCase() === s.toLowerCase())) return
    out.push(s)
  }
  const raw = String(text ?? '')
  // Inline code counts only when it looks like code or a command, not a plain word in backticks.
  for (const m of raw.matchAll(TICKS)) if (/[._/\\:-]|[a-z][A-Z]|\d|\s\S/.test(m[1])) push(m[1].length > 40 ? baseName(m[1]) : m[1])
  for (const m of raw.match(PATH) ?? []) push(baseName(m))
  for (const m of raw.match(CODEISH) ?? []) push(m)
  return out.slice(0, max)
}

/** A path as a label: inside the session's folder relative to it, otherwise the end of it. */
export function shortPath(path, cwd) {
  let p = String(path).replace(/\\/g, '/')
  const base = cwd ? String(cwd).replace(/\\/g, '/').replace(/\/+$/, '') : ''
  const windows = /^[a-z]:\//i.test(p)
  const inside = base && (windows ? p.toLowerCase().startsWith(`${base.toLowerCase()}/`) : p.startsWith(`${base}/`))
  if (inside) p = p.slice(base.length + 1)
  if (p.length > 70) {
    const parts = p.split('/').filter(Boolean)
    p = `…/${parts.slice(-3).join('/')}`
    if (p.length > 78) p = `…/${parts.at(-1)}`
  }
  return p
}

/** Narration Claude writes before it acts ("Let me check…"): never a gist or a decision. */
const NARRATION = /^(?:now,? )?(?:let me|let's (?:check|look|see|run|start|read|verify|test|try)|i'll (?:check|look|start|read|run|now|first|begin|verify|test|try)|i will (?:check|look|start|read|run)|first,? (?:i|let)|looking at|checking|reading|running|next,? i)\b/i
const MEMORY_IDS = /\bc\d+(?:n|t)\d+\b|\[context-graph\]/

/** The first sentence of an answer that says something (not narration, not a bare "Here is what I did:"). */
export function answerLead(text) {
  const all = sentences(text)
  return all.find((s) => !NARRATION.test(s) && !(s.endsWith(':') && s.length < 60) && !MEMORY_IDS.test(s)) ?? all[0] ?? ''
}

const DECISION = /\b(?:decided|decide to|(?:we|i)(?:'ll| will) (?:use|go with|keep|switch)|let'?s (?:use|go with|keep|switch|stick)|going with|settled on|(?:i|we) chose|chose to|switch(?:ed)? (?:to|from)|instead of|replac(?:e|ed|ing) .{1,40} with|the (?:fix|solution|cause|root cause|answer|problem|issue|bug|reason) (?:is|was)|root cause|fixed (?:it |this |that )?by|that fixed|works now|now works|in the end|final (?:choice|decision|answer)|from now on|(?:always|never) use|don'?t use|stick with)\b/i
const DONE = /^(?:fixed|added|removed|renamed|moved|replaced|switched|changed|updated|created|wrote|implemented|refactored|merged|released|published|deployed|bumped|raised|opened|closed|resolved|kept|dropped|disabled|enabled)\b/i
const FACT = /\b(?:i (?:prefer|always|usually|never|use|am|work|study|live|teach|run|own|have)\b|i'm (?:a|an|using|working|studying|learning|building|in|on|at)\b|my (?:name|setup|project|goal|school|job|laptop|computer|pc|os|stack|course|class|teacher|deadline|budget|team|repo|app|website|screen|phone|machine)\b|we (?:use|prefer|always|never)\b|our (?:app|repo|stack|team|project|setup|server|database|api|users)\b)/i
const TASK = /\b(?:todo|to-do|next steps?|remind me|(?:i|we|you) (?:still )?need to|still need|later (?:i|we)(?:'ll| will)|plan is to|left to do|not (?:yet )?done|follow[- ]up|remaining|still open|waiting on)\b/i

/**
 * A sentence of an answer that pins something down: a file, a command or identifier, or a number
 * with a unit ("expire after 7 days", "from 2.1 s to 40 ms", "keyed on pnpm-lock.yaml").
 */
const CONCRETE = /`[^`\n]+`|(?:[\w.-]+\/)+[\w.-]+|\b[\w-]+\.(?:js|mjs|ts|tsx|py|json|ya?ml|toml|md|sql|css|html|sh|env|lock)\b|\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\b[a-z]+[A-Z]\w*\b|\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds?|minutes?|hours?|days?|weeks?|months?|years?|%|kb|mb|gb|tb|px|rows|requests|users|tokens|x)\b/i

const isQuestion = (text) => /[?？]\s*$/.test(text.trim()) || /^(?:how|what|why|when|where|which|who|can|could|should|is|are|do|does|did|explain|help|tell me)\b/i.test(text.trim())

/** Verbs a request starts with ("Move session storage to Redis", "please add …"). */
const ASK = /^(?:please |pls |now |then |ok,? |also,? |and )?(?:add|fix|move|make|create|write|set|update|remove|delete|drop|change|implement|build|refactor|explain|find|check|run|deploy|test|use|rename|show|tell|help|investigate|debug|migrate|install|configure|upgrade|replace|split|merge|review|document|optimi[sz]e|speed up|clean up|look into|figure out|switch|convert|port|release|publish|ship|can you|could you|would you)\b/i

/**
 * The sentence of a prompt that asks for something: people often give context first ("Our sessions
 * live in Postgres and the table is huge. Move them to Redis."). The first question or request,
 * else the first sentence.
 */
export function askOf(prompt) {
  const all = sentences(prompt)
  const i = all.findIndex((s) => isQuestion(s) || ASK.test(s))
  if (i < 0) return all[0] ?? clip(prompt, 200)
  // "The dashboard takes 2 seconds to load. Find out why.": an ask that names nothing takes the
  // sentence next to it, which says what it is about.
  if (substance(all[i]) === 0) {
    if (i > 0) return `${all[i - 1]} ${all[i]}`
    if (all[1]) return `${all[0]} ${all[1]}`
  }
  return all[i]
}

/** Words of an ask beyond the asking itself ("find out", "look into it", "fix this"). */
const ASKING = new Set('find out look into figure fix check explain tell show help investigate debug review test run do it this that again me us for please try see same'.split(' '))
const substance = (text) => labelOf(text).split(' ').filter((w) => w && !ASKING.has(w.toLowerCase())).length

/** Commands worth remembering: tests, builds, installs, releases, commits, pull requests, issues. */
const NOTABLE = [
  /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+[\w:.-]+|test|t|install|i|ci|add|build|publish|start|version)\b/,
  /^npx\s+[\w@/.-]+/,
  /^node\s+(?:--test\b|[\w./-]+\.m?js\b)/,
  /^(?:pytest|tox|nox|ruff|mypy|eslint|prettier|tsc|vite|webpack|jest|vitest|playwright|electron-builder)\b/,
  /^python3?\s+(?:-m\s+[\w.]+|[\w./-]+\.py)\b/,
  /^(?:pip3?|uv|pipx|poetry)\s+(?:install|add|sync|run)\b/,
  /^cargo\s+(?:build|test|run|add|publish|check|clippy)\b/,
  /^go\s+(?:build|test|run|get|mod\s+\w+)\b/,
  /^(?:dotnet|gradle|\.\/gradlew|gradlew|mvn|make|cmake|terraform|kubectl|helm|docker(?:\s+compose|-compose)?)\s+[\w:.-]+/,
  /^gh\s+(?:pr|issue|release|repo|workflow)\s+\w+/,
  /^git\s+(?:commit|push|merge|rebase|tag|cherry-pick|revert|am|clone|checkout\s+-b|switch\s+-c)\b/,
  /^(?:winget|brew|choco|scoop)\s+install\b/,
  /^(?:sudo\s+)?apt(?:-get)?\s+install\b/
]

const firstLine = (text) => String(text ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? ''

function commitMessage(command) {
  const heredoc = /<<-?\s*['"]?(\w+)['"]?\s*\n([\s\S]*?)\n\s*\1\b/.exec(command)
  if (heredoc) return firstLine(heredoc[2])
  const m = /\s(?:-m|--message)\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(command)
  return m ? firstLine((m[1] ?? m[2] ?? m[3]).replace(/\\n/g, '\n')) : undefined
}

const titleArg = (command) => {
  const m = /(?:--title|-t|-f\s+title=|-F\s+title=)\s*=?\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(command)
  return m ? firstLine(m[1] ?? m[2]) : undefined
}

/**
 * The commands of one shell call worth a topic: [{ label, gist }]. A commit is filed by its
 * message, a pull request or issue by its title; anything else by the command itself.
 */
export function notableCommands(command) {
  const out = []
  const text = String(command ?? '')
  const api = /\bgh\s+api\s+(?:-X\s+POST\s+)?\S*\/(issues|pulls)\b/.exec(text)
  if (api && titleArg(text)) out.push({ label: `${api[1] === 'pulls' ? 'PR' : 'issue'}: ${clip(titleArg(text), 70)}`, gist: `opened ${api[1] === 'pulls' ? 'pull request' : 'issue'}` })
  for (const raw of firstLine(text) ? text.split('\n')[0].split(/\s*(?:&&|\|\||;|\|)\s*/) : []) {
    // Without environment assignments in front and redirections behind: `CI=1 npm test 2>&1` is `npm test`.
    const segment = raw.replace(/^(?:\w+=\S+\s+)+/, '').replace(/\s+\d?>>?\s*&?\S+/g, '').trim()
    if (!segment || !NOTABLE.some((re) => re.test(segment))) continue
    if (/^git\s+commit\b/.test(segment)) {
      const message = commitMessage(text)
      if (message) out.push({ label: `commit: ${clip(message, 70)}`, gist: 'committed' })
      continue
    }
    if (/^gh\s+(?:pr|issue)\s+create\b/.test(segment) && titleArg(text)) {
      out.push({ label: `${/^gh\s+pr/.test(segment) ? 'PR' : 'issue'}: ${clip(titleArg(text), 70)}`, gist: 'opened' })
      continue
    }
    let label = flat(segment)
    if (label.length > 50) label = label.slice(0, 50).replace(/\s+\S*$/, '')
    out.push({ label, gist: 'ran' })
  }
  return out
}

const turnList = (turns) => {
  const list = [...new Set(turns)].sort((a, b) => a - b).map((t) => `t${t}`)
  return list.length > 6 ? `${list.slice(0, 2).join(', ')} … ${list.slice(-3).join(', ')}` : list.join(', ')
}

const TYPE_WORDS = [
  ['debugging', /\b(?:bug|bugs|error|errors|fix|fixing|crash|crashes|fail|fails|failing|failed|broken|traceback|exception|regression)\b/gi],
  ['setup', /\b(?:install|installing|setup|set up|configure|config|deploy|deploying|environment)\b/gi],
  ['study', /\b(?:homework|exam|study|revise|revision|assignment|course|lecture|quiz)\b/gi],
  ['writing', /\b(?:essay|draft|rewrite|article|blog|paragraph|proofread|letter)\b/gi],
  ['planning', /\b(?:plan|schedule|roadmap|timeline|milestones?)\b/gi],
  ['research', /\b(?:research|sources|paper|papers|compare|evidence)\b/gi],
  ['data', /\b(?:dataset|spreadsheet|chart|csv|analysis|regression)\b/gi]
]

/** What a span of turns is for, from the words of its prompts (coding when files changed and nothing else stands out). */
export function guessType(turns) {
  const text = turns.map((t) => t.user).join('\n')
  let best
  let most = 0
  for (const [type, re] of TYPE_WORDS) {
    const n = (text.match(re) ?? []).length
    if (n > most) { best = type; most = n }
  }
  if (best && (most >= 2 || !turns.some((t) => t.files?.length))) return best
  if (turns.some((t) => t.files?.length || t.commands?.length)) return 'coding'
  return turns.length === 1 && isQuestion(turns[0].user) ? 'question' : best ?? 'chat'
}

/**
 * Topics for a span of turns.
 * @param turns [{ turn, user, assistant, final, files, commands }], text already masked
 * @param graph the session's topics so far (a file topic lists every turn that changed it)
 * @param meta  the session's meta: its summary, type and project are kept when set
 * @param cwd   the session's folder, so changed files are named by their path inside it
 * @returns { nodes, edges, summary, type, project, parts, skip }, nodes citing turn numbers in `msgs`
 */
export function localIndex({ turns, graph = { nodes: {} }, meta = {}, cwd } = {}) {
  const nodes = []
  const edges = []
  const byKey = new Map()
  const existing = new Map(Object.values(graph.nodes ?? {}).map((n) => [keyOf(n.label), n]))
  const add = (node) => {
    const key = keyOf(node.label)
    if (!key) return undefined
    const same = byKey.get(key)
    if (same) {
      same.msgs = [...new Set([...same.msgs, ...node.msgs])]
      same.gist = node.gist
      same.aliases = [...new Set([...node.aliases, ...same.aliases])].slice(0, 12)
      return same
    }
    if (nodes.length >= LOCAL_LIMITS.perCall) return undefined
    const made = { id: null, ...node, aliases: [...new Set(node.aliases.filter(Boolean))].slice(0, 12) }
    byKey.set(key, made)
    nodes.push(made)
    return made
  }
  const link = (from, to, relation) => {
    if (from && to && from !== to && !edges.some(([a, b]) => a === from.label && b === to.label)) edges.push([from.label, to.label, relation])
  }

  let firstLead
  for (const t of turns) {
    const prompt = String(t.user ?? '')
    const lead = askOf(prompt)
    firstLead ??= wordCount(labelOf(prompt)) >= 2 ? lead : undefined
    const answerText = t.final || t.assistant || ''
    const answer = answerLead(answerText)
    const files = (t.files ?? []).map((f) => shortPath(f, cwd))

    // The request.
    let label = labelOf(lead)
    if (wordCount(label) < 2) label = labelOf(prompt)
    let request
    if (wordCount(label) >= 2) {
      const kind = files.length > 0 ? 'task' : isQuestion(lead) ? (answer ? 'fact' : 'open-question') : 'task'
      const gist = answer ? `${clip(lead, 90)} → ${clip(answer, 105)}` : clip(lead, 200)
      request = add({ label, gist, aliases: [...identifiers(prompt), ...files.map(baseName)], kind, msgs: [t.turn] })
    }

    // Files Claude changed: one topic per file across the session.
    for (const file of files.slice(0, LOCAL_LIMITS.files)) {
      const before = existing.get(keyOf(file))?.refs ?? []
      const inSpan = byKey.get(keyOf(file))?.msgs ?? []
      const name = baseName(file)
      const stem = name.replace(/\.[^.]+$/, '')
      const node = add({ label: file, gist: clip(`changed in ${turnList([...before, ...inSpan, t.turn])}: ${clip(lead, 120)}`, 200), aliases: [name, stem !== name && stem.length > 2 ? stem : ''], kind: 'artifact', msgs: [t.turn] })
      link(node, request, 'relates-to')
    }

    // Commands worth remembering.
    let commands = 0
    for (const command of t.commands ?? []) {
      for (const found of notableCommands(command)) {
        if (commands >= LOCAL_LIMITS.commands) break
        const node = add({ label: found.label, gist: clip(`${found.gist} in t${t.turn}: ${clip(lead, 140)}`, 200), aliases: identifiers(found.label, 4), kind: 'artifact', msgs: [t.turn] })
        if (node) commands++
        link(node, request, 'relates-to')
      }
    }

    // Decisions, facts and tasks the turn states: what the person says first, then Claude's
    // decisions, then the facts its answer pins down (files, identifiers, numbers), then tasks.
    let said = 0
    const classify = (s, user) => {
      if (MEMORY_IDS.test(s) || NARRATION.test(s)) return undefined
      if (user && FACT.test(s)) return { kind: 'fact', rank: 0 }
      if (DECISION.test(s) || (!user && DONE.test(s))) return { kind: 'decision', rank: user ? 0 : 1 }
      if (!user && CONCRETE.test(s) && s !== answer) return { kind: 'fact', rank: 2 }
      if (TASK.test(s)) return { kind: 'task', rank: 3 }
      return undefined
    }
    const candidates = [...sentences(prompt).map((s) => ({ s, user: true })), ...sentences(answerText).map((s) => ({ s, user: false }))]
      .map((c, i) => ({ ...c, i, ...classify(c.s, c.user) }))
      .filter((c) => c.kind)
      .sort((a, b) => a.rank - b.rank || a.i - b.i)
    for (const { s, kind } of candidates) {
      if (said >= LOCAL_LIMITS.sentences) break
      const sl = labelOf(s)
      if (wordCount(sl) < 2) continue
      if (keyOf(sl) === keyOf(label)) {
        // The request is itself the statement ("I prefer pnpm …"): file it as what it is.
        if (request && kind !== 'task') request.kind = kind
        continue
      }
      const node = add({ label: sl, gist: clip(s, 200), aliases: identifiers(s), kind, msgs: [t.turn] })
      if (!node) continue
      said++
      link(node, request, 'part-of')
    }
  }

  const project = meta.project ?? (cwd ? baseName(cwd) : undefined)
  return {
    nodes,
    edges,
    summary: meta.summary || (firstLead ? clip(firstLead, 100) : undefined),
    type: meta.type || guessType(turns),
    project: project || undefined,
    subject: undefined,
    parts: [],
    skip: nodes.length === 0
  }
}
