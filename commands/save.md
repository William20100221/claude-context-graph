---
description: Index this session's new turns into project memory now
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" save --session "${CLAUDE_SESSION_ID}"`

If the text above asks you to save turns with the remember tool, do exactly that, then tell the user the tool's result in one line. If it asks you to save the whole conversation (in a Claude project), follow its steps, then tell the user both results in one line each. Otherwise tell the user the result above in one line.

If the step above was blocked or printed nothing, and this is a Claude project (a project chat or thread), save the whole conversation without it: read it with read_project_chat (in the project chat, or in a thread started just for this command) or read_thread (in any other thread), with full_bodies true, every page. Then, with the Write tool, write `/tmp/project-chat.context-graph.json` (or `/tmp/thread-<the thread id>.context-graph.json`) as {"title": "<a few words>", "messages": [{"who": "person" or "claude", "at": "<time>", "id": "<message id>", "text": "<the words, word for word>"}]}, leaving out status cards and system notices. The plugin saves the file as soon as it is written and tells you the result: tell the person that result in one line.

If the line above is still a `node` command rather than its output, and this is not a Claude project, this is not Claude Code or Cowork: say that this command works there, and stop.
