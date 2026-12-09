// The benchmark (bench/run.js) as a guard: indexing, matching and recall must keep finding the
// facts, add nothing to unrelated prompts, and stay far below re-sending the earlier sessions.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { formatBench, runBench } from '../bench/run.js'

test('the benchmark: most facts found, nothing for unrelated prompts, far fewer tokens than re-sending', async () => {
  const r = await runBench()
  const s = r.summary
  assert.ok(s.hitRate >= 0.8, `hit rate ${s.hitRate}`)
  assert.equal(s.unrelatedTokens, 0)
  assert.ok(s.savedVsAllFull >= 0.9, `saved ${s.savedVsAllFull} against re-sending every session`)
  assert.ok(s.memoryAvg < 1000, `memory tokens per question ${s.memoryAvg}`)
  assert.match(formatBench(r), /\| Questions answered from memory \| \d+ of 16/)
})
