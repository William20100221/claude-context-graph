---
description: Search this project's memory of earlier sessions
argument-hint: <words>
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" find "$ARGUMENTS" --session "${CLAUDE_SESSION_ID}"`

Show the matches above to the user as a short list. If one clearly answers what they are looking for, offer to open it with the recall tool. Add nothing else.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Search the person's earlier chats with claude.ai's own past-chats tools (`conversation_search`, `recent_chats`), if you have them, and any `*.context-graph.json` memory file attached to this chat or in its project's knowledge. Show the matches as a short list, with a link to each chat. If none of these is available, say in one sentence that turning on chat search in claude.ai's memory settings lets normal chats find earlier ones, and that the full memory works in Claude Code, Cowork and Claude projects.
