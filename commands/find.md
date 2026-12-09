---
description: Search this project's memory of earlier sessions
argument-hint: <words>
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" find "$ARGUMENTS" --session "${CLAUDE_SESSION_ID}"`

Show the matches above to the user as a short list. If one clearly answers what they are looking for, offer to open it with the recall tool. Add nothing else.

If the line above is still a `node` command rather than its output, this is not Claude Code or Cowork: say that this command works there, and stop.
