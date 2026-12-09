#!/usr/bin/env node
// npm test: node --test on the test files, named one by one. Node 20 does not expand a glob itself,
// and on Windows npm's shell does not either, so `node --test test/*.test.js` finds nothing there.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const dirs = process.argv.length > 2 ? process.argv.slice(2) : ['test', join('test', 'upstream')]
const files = dirs.flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort().map((f) => join(dir, f)))
const run = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' })
process.exit(run.status ?? 1)
