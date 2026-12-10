---
description: Turn memory off for this session (no notes from other sessions, nothing indexed)
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" off --session "${CLAUDE_SESSION_ID}"`

Tell the user the result above in one or two sentences. From now on, do not call the context-graph recall, search or remember tools in this session unless the user turns memory on again.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Say in one sentence that the plugin keeps nothing from normal chats, so there is nothing to turn off here; claude.ai's own memory is switched in its settings.
