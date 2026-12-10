# Changelog

## 2.1.0 (2026-12-10)

Saving works in Claude projects.

- `/context-graph:save` (and the other commands) typed in a Claude project now run: the message
  reaches the thread inside the project's markup, where Claude Code does not run it as a command,
  so the prompt hook hands it to Claude with the exact command to run. Before, the thread said it
  could not run it and nothing was saved.
- In a Claude project, save also saves the whole conversation, not only the turns the current
  session holds (the project chat's session is restarted often, so a save there found one turn):
  Claude reads the chat or thread and passes it to the new `import` command, which keeps it as a
  session of its own, indexes it and adds only new messages on later saves.
- `remember` can save topics for an imported conversation by its number (self indexing mode).

## 2.0.0 (2026-12-09)

The Claude-native rebuild moves into this repository (it was context-graph-claude 1.0.0) and
replaces v0.1. Install: marketplace `claude-context-graph`, plugin `context-graph`.

- Works where `claude -p` cannot: a `local` indexer reads topics straight from the turns with no
  model (requests and answers, files changed, notable commands, decisions and facts); `auto` picks
  it in cloud sessions, without the CLI, or for a day after a sign-in failure (#4).
- Claude project threads share one memory in the project's files; threads number themselves and
  settle ties; per-machine state stays on the machine (#5).
- Every indexed turn is kept word for word, and sessions from 1.0 are backfilled (#6).
- `/context-graph:view`: an interactive memory map in one self-contained HTML page, redrawn after
  indexing; in a Claude project it lives in the project's files (#7).
- `/context-graph:stats` and `npm run bench`: what memory saves and costs, in input-token
  equivalents; the benchmark answers 14 of 16 questions with about 600 tokens each, 96% fewer than
  re-sending the earlier sessions (#8).
- Installable from claude.ai (**Customize > Plugins**), which syncs it to Claude Code, Cowork and
  Claude project threads; commands say where they work when claude.ai chat loads them (#9).
- The final answer of each turn is journaled at Stop, before the transcript has it (#10).
- In project threads only the person's own words count as the prompt, not the thread's markup (#11).
- In Cowork, memory is kept in the connected folder, so it outlasts each task (#12).
- A bare ask ("Find out why.") takes its label from the sentence that names the subject.

## 1.0.0 (2026-11-26)

First release of the Claude-native rebuild.

- Claude Code plugin: SessionStart, UserPromptSubmit, Stop, PreCompact and SessionEnd hooks; MCP
  server with recall, search and remember; memory skill; memory-scout subagent; ten slash commands.
- One topic graph per session (`c3n12`), matched with dsh-context-graph v0.18.0's unchanged core.
- Background indexing with `claude -p --model haiku` on the user's own sign-in, with flag fallback
  for older CLIs, backoff, catch-up and a `self` mode for setups without the CLI.
- Table of contents after compaction; recall by topic, turn, session or day.
- Memory off / on, private / share, forget, secret masking, fork awareness.
