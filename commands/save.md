---
description: Index this session's new turns into project memory now
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/cli.mjs" save --session "${CLAUDE_SESSION_ID}"`

If the text above asks you to save turns with the remember tool, do exactly that, then tell the user the tool's result in one line. If it asks you to save the whole conversation (in a Claude project), follow its steps, then tell the user both results in one line each. Otherwise tell the user the result above in one line.

If the step above was blocked or printed nothing, and this is a Claude project (a project chat or thread), save the whole conversation without it: read it with read_project_chat (in the project chat, or in a thread started just for this command) or read_thread (in any other thread), with full_bodies true, every page. Then, with the Write tool, write `/tmp/project-chat.context-graph.json` (or `/tmp/thread-<the thread id>.context-graph.json`) as {"title": "<a few words>", "messages": [{"who": "person" or "claude", "at": "<time>", "id": "<message id>", "text": "<the words, word for word>"}]}, leaving out status cards and system notices. The plugin saves the file as soon as it is written and tells you the result: tell the person that result in one line.

If the line above is still a `node` command rather than its output, this is a normal claude.ai chat, where the plugin has no hooks or tools and stores nothing. Save this chat as a memory file instead:

1. Pick the topics worth recalling later: one per decision, fact, task, artifact (file, command, link) or open question; skip chit-chat. Each has a label (at most 6 words someone would search for), a gist (one line: what is true now and why), a kind (decision, fact, task, artifact or open-question), aliases (other words for it, in every language the person writes) and turns (the numbers of the person's messages it comes from, counting their first message as 1).
2. Create a file named `<a-short-title>.context-graph.json` (with your file tools, so the person can download it; if you cannot create files, give it as one `json` code block) holding `{"format": "context-graph-chat/1", "conversation": "chat:<a-short-title>-<today's date>", "title": "<a few words>", "messages": [{"who": "person" or "claude", "text": "<the words>"}], "topics": [...]}`. Copy every message of this chat word for word, oldest first, but never secrets (passwords, keys, tokens: write [secret] instead) or the contents of attached files.
3. Tell the person in two short lines that the chat is saved as that file, and how to use it: upload it to a Claude project and it is merged into that project's memory on the next message there; attach it to a later chat to carry this one on; or, in Claude Code, `node <plugin folder>/scripts/cli.mjs import --file <the file>` adds it to that project's memory.
