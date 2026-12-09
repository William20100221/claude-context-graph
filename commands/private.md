---
description: Hide this session from other sessions' memory (it still sees shared ones)
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" private --session "${CLAUDE_SESSION_ID}"`

Tell the user the result above in one sentence.

If the line above is still a `node` command rather than its output, this is not Claude Code or Cowork: say that this command works there, and stop.
