---
description: Hide this session from other sessions' memory (it still sees shared ones)
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" private --session "${CLAUDE_SESSION_ID}"`

Tell the user the result above in one sentence.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Say in one sentence that the plugin shares nothing from normal chats: a memory file reaches other chats or projects only where the person puts it.
