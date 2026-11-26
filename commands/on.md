---
description: Turn memory back on for this session
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" on --session "${CLAUDE_SESSION_ID}"`

Tell the user the result above in one sentence.
