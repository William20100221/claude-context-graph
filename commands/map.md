---
description: Show every remembered session of this project with its main topics
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" map --session "${CLAUDE_SESSION_ID}"`

Show the map above to the user in a code block, exactly as printed. Add nothing else.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools of its own. If you can read the person's Memory artifact (titled "Memory", about context-graph, pinned in their sidebar; claude-artifacts' db_query, or the Artifact tool's read_db), list its conversations from collection `chats` (newest `savedAt` per `key`), one line each: title, where it was (kind, place), date, and its main topic labels, and give the artifact's link for the drawn map. Otherwise list the person's recent chats with claude.ai's own past-chats tools (`conversation_search`, `recent_chats`), if you have them, plus the topics of any `*.context-graph.json` memory file attached here. If none is available, say in one sentence that `/context-graph:hub` puts the map of every chat in their sidebar.
