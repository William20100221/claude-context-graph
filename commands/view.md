---
description: Draw this project's memory as an interactive map (sessions, topics, links, exact sources) and open it in the browser
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" view --session "${CLAUDE_SESSION_ID}"`

Tell the user in one sentence where the memory map was saved and whether it opened, using the line above. If your replies can carry files (for example in a Claude project thread), attach that HTML file. Do not describe what the map shows.

If the line above is still a `node` command rather than its output, this is not Claude Code or Cowork: say that this command works there, and stop.
