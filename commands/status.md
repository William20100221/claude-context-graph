---
description: Show what context-graph remembers for this project and how this session stands
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" status --session "${CLAUDE_SESSION_ID}"`

Show the report above to the user exactly as printed, in a code block. Add one short sentence only if it shows a problem (for example indexing errors), saying what to check.

If the line above is still a `node` command rather than its output, this is not Claude Code or Cowork: say that this command works there, and stop.
