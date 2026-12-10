---
description: Share this session with other sessions again after /context-graph:private
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" share --session "${CLAUDE_SESSION_ID}"`

Tell the user the result above in one sentence.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Say in one sentence that a chat saved with `/context-graph:save` is shared by uploading its memory file to a Claude project, or attaching it to another chat.
