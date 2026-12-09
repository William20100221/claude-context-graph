---
description: Show every remembered session of this project with its main topics
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" map --session "${CLAUDE_SESSION_ID}"`

Show the map above to the user in a code block, exactly as printed. Add nothing else.

If the line above is still a `node` command rather than its output, this is not Claude Code or Cowork: say that this command works there, and stop.
