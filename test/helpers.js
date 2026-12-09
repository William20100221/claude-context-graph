// Test helpers: a temporary memory home, a project folder, and Claude Code transcripts written the way Claude Code writes them.
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DEFAULTS, projectRoot } from '../src/config.js'

export function sandbox(config = {}) {
  const base = mkdtempSync(join(tmpdir(), 'cg-test-'))
  const home = join(base, 'home')
  const project = join(base, 'project')
  mkdirSync(project, { recursive: true })
  // Hermetic: a test never sees the machine's own cloud or Claude project settings.
  const env = { CONTEXT_GRAPH_HOME: home, CLAUDE_PROJECT_DIR: project, PATH: '', CLAUDE_CODE_REMOTE: '', CLAUDE_CODE_PROJECTS_SESSION: '', CONTEXT_GRAPH_PROJECT_FILES: join(base, 'no-project-files') }
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'config.json'), JSON.stringify({ indexer: 'haiku', ...config }))
  return { base, home, project, env, root: projectRoot(project, env), cfg: { ...DEFAULTS, indexer: 'haiku', ...config } }
}

let clock = Date.parse('2026-11-20T10:00:00Z')
const stamp = () => new Date((clock += 60000)).toISOString()
let uuid = 0

/** A transcript file. `turns`: [{ user, assistant, tools?: [{ name, input, result }] }] */
export function writeTranscript(dir, name, turns) {
  const path = join(dir, `${name}.jsonl`)
  writeFileSync(path, '')
  appendTurns(path, turns)
  return path
}

export function appendTurns(path, turns) {
  const lines = []
  for (const t of turns) {
    lines.push({ type: 'user', uuid: `u${++uuid}`, timestamp: stamp(), message: { role: 'user', content: t.user } })
    for (const tool of t.tools ?? []) {
      const id = `tool${++uuid}`
      lines.push({ type: 'assistant', timestamp: stamp(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: tool.name, input: tool.input ?? {} }] } })
      lines.push({ type: 'user', timestamp: stamp(), toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: tool.result ?? 'ok' }] } })
    }
    if (t.assistant) lines.push({ type: 'assistant', timestamp: stamp(), message: { role: 'assistant', content: [{ type: 'text', text: t.assistant }] } })
  }
  appendFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}

/** A model that answers the builder prompt with fixed topics citing message indices. */
export function fakeModel(answer) {
  const calls = []
  const call = async (prompt) => {
    calls.push(prompt)
    return typeof answer === 'function' ? answer(prompt, calls.length) : JSON.stringify(answer)
  }
  call.calls = calls
  return call
}
