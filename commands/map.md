---
description: Show every remembered session of this project with its main topics
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" map --session "${CLAUDE_SESSION_ID}"`

Show the map above to the user in a code block, exactly as printed. Add nothing else.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. List the person's recent chats with claude.ai's own past-chats tools (`conversation_search`, `recent_chats`), if you have them, one line each with its main subject, plus the topics of any `*.context-graph.json` memory file attached here or in the project's knowledge. If none is available, say in one sentence that the full map works in Claude Code, Cowork and Claude projects.
