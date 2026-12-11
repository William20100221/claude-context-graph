---
description: Put Memory in your claude.ai sidebar, one map of every chat's memory that every chat can read, or send it the conversations it lacks
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" hub --session "${CLAUDE_SESSION_ID}"`

Do what the text above asks, step by step, then tell the person the result in two lines at most, with the Memory artifact's link.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat. Follow "Memory in the sidebar" in the context-graph memory skill: find the person's Memory artifact (an artifact titled "Memory" about context-graph) with your artifact tools. If there is one, give its link and say it is pinned in the sidebar (pin it if your tools can). If there is none and you can publish artifacts, say that `/context-graph:hub` typed once in Claude Code or a Claude project thread makes it from the plugin's page `assets/memory-hub.html` (or make it from that file yourself if you can read it), then add this chat with `/context-graph:save`. If you have no artifact tools here, say so in one sentence.
