# Changelog

## 1.0.0 (2026-11-26)

First release of the Claude-native rebuild.

- Claude Code plugin: SessionStart, UserPromptSubmit, Stop, PreCompact and SessionEnd hooks; MCP
  server with recall, search and remember; memory skill; memory-scout subagent; ten slash commands.
- One topic graph per session (`c3n12`), matched with dsh-context-graph v0.18.0's unchanged core.
- Background indexing with `claude -p --model haiku` on the user's own sign-in, with flag fallback
  for older CLIs, backoff, catch-up and a `self` mode for setups without the CLI.
- Table of contents after compaction; recall by topic, turn, session or day.
- Memory off / on, private / share, forget, secret masking, fork awareness.
