---
description: Turn memory back on for this session
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" on --session "${CLAUDE_SESSION_ID}"`

Tell the user the result above in one sentence.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Say in one sentence that the plugin keeps nothing from normal chats on its own; `/context-graph:save` saves a chat as a memory file when they want one.
