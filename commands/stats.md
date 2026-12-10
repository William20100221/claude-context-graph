---
description: Show how many tokens memory saved in this session and in this project, and what it cost
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" stats --session "${CLAUDE_SESSION_ID}"`

Show the report above to the user exactly as printed, in a code block. If they ask how it is counted, explain in two sentences: the old total is the earlier sessions' whole kept conversations that memory stood in for (each once, when this session used one of their topics or recalled from them), and the cost is everything memory added (notes, recalls, their cached re-reads, the tool definitions, and indexing).

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Say in one sentence that savings are counted only where the plugin runs (Claude Code, Cowork and Claude projects), not in normal chats.
