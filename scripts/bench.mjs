#!/usr/bin/env node
// npm run bench: the token benchmark (bench/run.js). --json prints the raw results.
import { formatBench, runBench } from '../bench/run.js'

const result = await runBench()
console.log(process.argv.includes('--json') ? JSON.stringify(result, null, 2) : formatBench(result))
