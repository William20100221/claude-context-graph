---
description: Turn a remembered decision into a standing rule in CLAUDE.md
argument-hint: <topic id, e.g. c3n12, or words>
---

The user wants a lasting fact or decision from this project's memory written into the project's CLAUDE.md, so every future session follows it without needing memory at all.

Target: $ARGUMENTS

1. If the target is a topic id (like c3n12), call the context-graph `recall` tool with it. Otherwise call `search` with the words and pick the topic that clearly matches; if several fit, list them and ask which one.
2. Read the recalled source. Check it is still true (a `[replaces ...]` or `supersedes` link means a newer topic wins).
3. Write one or two lines that state the rule plainly, in the style CLAUDE.md already uses. Add them to the most fitting section of `CLAUDE.md` at the project root (create the file with a short heading if it does not exist). Do not copy the whole source; never copy secrets.
4. Show the user the lines you added and the file you changed.

If the context-graph recall and search tools are not available here (a normal claude.ai chat), say that this command works in Claude Code, where the project has a CLAUDE.md, and stop.
