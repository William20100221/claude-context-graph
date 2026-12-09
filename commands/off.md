---
description: Turn memory off for this session (no notes from other sessions, nothing indexed)
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" off --session "${CLAUDE_SESSION_ID}"`

Tell the user the result above in one or two sentences. From now on, do not call the context-graph recall, search or remember tools in this session unless the user turns memory on again.

If the line above is still a `node` command rather than its output, this is not Claude Code or Cowork: say that this command works there, and stop.
