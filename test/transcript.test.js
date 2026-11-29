import assert from 'node:assert/strict'
import { test } from 'node:test'

import { firstKey, humanTurns, readTranscript, titleOf, turnsWithAnswers, turnText } from '../src/transcript.js'
import { sandbox, writeTranscript } from './helpers.js'
import { appendFileSync } from 'node:fs'

test('only typed messages are turns: tool results, plumbing, summaries, sidechains and our own notes are not', () => {
  const { base } = sandbox()
  const path = writeTranscript(base, 's1', [
    { user: 'Set up the Redis session store', assistant: 'Done: sessions live in Redis now.', tools: [{ name: 'Edit', input: { file_path: 'src/session.ts' }, result: 'edited' }] },
    { user: 'Why did the login test fail?', assistant: 'The cookie domain was wrong.' }
  ])
  const extra = [
    { type: 'user', message: { role: 'user', content: '<command-name>/context-graph:status</command-name>' } },
    { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation...' } },
    { type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent prompt' } },
    { type: 'user', isMeta: true, message: { role: 'user', content: 'meta' } },
    { type: 'user', message: { role: 'user', content: '[context-graph] Notes from other chats' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Third turn, with an image' }, { type: 'image', source: {} }] } }
  ]
  appendFileSync(path, extra.map((e) => JSON.stringify(e)).join('\n') + '\n{"truncated":')
  const entries = readTranscript(path)
  const turns = humanTurns(entries)
  assert.deepEqual(turns.map((t) => t.text), ['Set up the Redis session store', 'Why did the login test fail?', 'Third turn, with an image'])
  const answers = turnsWithAnswers(entries)
  assert.equal(answers[0].assistant, 'Done: sessions live in Redis now.')
  assert.deepEqual(answers[0].tools, ['Edit'])
  const t1 = turnText(entries, 1)
  assert.match(t1, /tool call: Edit/)
  assert.match(t1, /tool result:\nedited/)
  assert.equal(turnText(entries, 9), undefined)
  assert.equal(titleOf(turns), 'Set up the Redis session store')
  assert.equal(firstKey(turns), firstKey(humanTurns(readTranscript(path))))
  assert.equal(firstKey([]), undefined)
  assert.deepEqual(readTranscript(`${base}/missing.jsonl`), [])
})

test('a prompt that comes after a reminder in the same message still counts', () => {
  const entries = [
    { type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>The user opened src/app.js in the IDE.</system-reminder>' }, { type: 'text', text: 'Why does the build fail?' }] } },
    { type: 'user', message: { content: '<system-reminder>Only a reminder</system-reminder>' } },
    { type: 'user', message: { content: '<ide_selection>const a = 1</ide_selection>\nexplain this line' } }
  ]
  assert.deepEqual(humanTurns(entries).map((t) => t.text), ['Why does the build fail?', 'explain this line'])
})
