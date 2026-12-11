---
description: Draw this project's memory as an interactive map (sessions, topics, links, exact sources) and open it in the browser
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" view --session "${CLAUDE_SESSION_ID}"`

Tell the user in one sentence where the memory map was saved and whether it opened, using the line above. If your replies can carry files (for example in a Claude project thread), attach that HTML file. Do not describe what the map shows.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools of its own. If the person has a Memory artifact (titled "Memory", about context-graph, pinned in their sidebar), give its link in one sentence: it draws every saved conversation and the topics they share. Otherwise draw this chat's main topics (decisions, facts, tasks, files, open questions) and how they link, together with the topics of any `*.context-graph.json` memory file attached here, as one interactive HTML artifact: topics as labelled nodes coloured by kind, links between them, and the exact message each came from shown on click. Then tell the person in one sentence what it shows, and that `/context-graph:hub` keeps one map of every chat in their sidebar.
