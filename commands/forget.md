---
description: Delete stored memory: this session (default), one session (c3), or all
argument-hint: [this|c3|all]
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" forget "$ARGUMENTS" --session "${CLAUDE_SESSION_ID}"`

Tell the user the result above in one or two sentences.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Say in one sentence that the plugin stores nothing from normal chats: memory files are theirs to delete, claude.ai's own memory is managed in its settings, and `forget` works in Claude Code, Cowork and Claude projects.
