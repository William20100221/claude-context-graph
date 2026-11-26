#!/usr/bin/env node
// Claude Code hook entry: node hook.mjs <session-start|prompt|stop|pre-compact|session-end> < hook JSON
// A hook must never break Claude Code: every failure is written to stderr and the exit code is 0.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..')

let data = ''
try {
  for await (const chunk of process.stdin) data += chunk
  const { runHook } = await import('../src/hooks.js')
  const output = await runHook(process.argv[2], JSON.parse(data || '{}'), { pluginRoot })
  if (output) process.stdout.write(JSON.stringify(output))
} catch (error) {
  process.stderr.write(`context-graph hook failed (ignored): ${error?.stack ?? error}\n`)
}
process.exit(0)
