#!/usr/bin/env node
// Slash-command and terminal entry: node cli.mjs <status|map|find|recall|save|off|on|private|share|forget> [...]
import { runCli } from '../src/cli.js'

try {
  console.log(await runCli(process.argv.slice(2)))
} catch (error) {
  console.log(`context-graph: ${error?.message ?? error}`)
  process.exitCode = 1
}
