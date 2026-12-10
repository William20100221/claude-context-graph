---
description: Index this session's new turns into project memory now
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" save --session "${CLAUDE_SESSION_ID}"`

If the text above asks you to save turns with the remember tool, do exactly that, then tell the user the tool's result in one line. If it asks you to save the whole conversation (in a Claude project), follow its steps, then tell the user both results in one line each. Otherwise tell the user the result above in one line.

If the line above is still a `node` command rather than its output, this is not Claude Code or Cowork: say that this command works there, and stop.
