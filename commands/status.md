---
description: Show what context-graph remembers for this project and how this session stands
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" status --session "${CLAUDE_SESSION_ID}"`

Show the report above to the user exactly as printed, in a code block. Add one short sentence only if it shows a problem (for example indexing errors), saying what to check.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Tell the person in two or three sentences: in normal chats, `/context-graph:save` adds a chat to their Memory artifact in the sidebar (made once with `/context-graph:hub`), or without artifact tools saves it as a memory file they can download, upload to a Claude project or attach to a later chat, and `/context-graph:find` searches earlier chats with claude.ai's own past-chats tools (`conversation_search`, `recent_chats`), if you have them. The full memory, with notes on every prompt, runs in Claude Code, Cowork and Claude projects.
