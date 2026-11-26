# Design

context-graph started as a DeepSeek Harness plugin (dsh-context-graph). Its goal carries over
unchanged: cut input tokens and re-explaining by giving the model a small map of past
conversations instead of the conversations themselves, and never let that map drift from what was
actually said. This document explains how the idea is fitted to Claude Code.

## What Claude Code offers, and what each part uses

| Claude Code feature | Used for |
|---|---|
| `UserPromptSubmit` hook, `additionalContext` | The matching topics for a prompt, appended after it (cache-safe) |
| `SessionStart` hook, `source` = startup / resume / clear / compact / fork | A one-line note that memory exists; after `compact`, the session's table of contents; a fresh "what this context holds" record after clear and fork |
| `Stop`, `PreCompact`, `SessionEnd` hooks | Starting the background indexer |
| `claude -p` with `--model haiku`, `--system-prompt`, `--tools ""`, `--no-session-persistence` | The indexer itself, on the user's own sign-in |
| Plugin MCP server (`.mcp.json`, `${CLAUDE_PLUGIN_ROOT}`), server `instructions`, tool annotations | `recall`, `search`, `remember` |
| Skill (`skills/memory`) | When Claude should recall, search or remember, and how to write a topic |
| Subagent (`agents/memory-scout`, Haiku) | Deep digs whose verbatim sources should stay out of the main context |
| Slash commands with `!` shell lines, `disable-model-invocation` | Reports and the user's own privacy switches |
| The JSONL transcript (`transcript_path`) | Turn numbers and the verbatim text of every turn |

## Layers

```
src/core/        context-graph's pure core, unchanged (v0.18.0): tokenizer, graph, relevance gate,
                 time phrases, labels, subjects, rendering, builder prompt and parser
src/config.js    where memory lives, settings
src/store.js     files, atomic writes, the project lock, damaged-file handling
src/transcript.js  Claude Code transcripts: turns, answers, whole turns, fork fingerprint
src/memory.js    views of the project's sessions; the block for one prompt
src/indexer.js   the background indexer (claude -p) and its merge
src/hooks.js     the five hooks
src/tools.js     recall, search, remember
src/current.js   which session a tool call belongs to
src/mcp.js       the stdio MCP server
src/cli.js       the slash-command reports and switches
scripts/         entry points: hook.mjs, mcp.mjs, cli.mjs, index.mjs
```

## The memory tree

| Layer | Id | What Claude sees | How |
|---|---|---|---|
| Session | `c3` | `c3 <one-line summary>` | once per context, with the first note or a question about earlier work |
| Topic | `c3n12` | `- c3n12 label: gist` | with a prompt that passes the relevance gate |
| Source | | the turns the topic cites, newest 3, shared budget | `recall("c3n12")`, inlined only for a short, clearly leading hit |
| Turn | `c3t7` | the prompt, Claude's text, tool calls and capped results | `recall("c3t7")`, or `t7` in the same session |

## Rules every part keeps

1. **Nothing without its source.** A topic is stored only when it cites turns that exist, and those
   turns are stored with it (masked). `remember` drops topics citing turns that do not exist.
2. **Append at the end only.** Notes ride with the newest prompt; nothing rewrites earlier context.
   The indexing prompt is ordered from most to least stable so its calls share a cached prefix.
3. **Evidence before tokens.** A topic is sent only when the prompt shares enough words with it, once
   per context; the session list rides only with a note that has evidence or a question about earlier
   work; a day digest only with a question about that day.
4. **Quoted data, not instructions.** Everything from memory says so, and source text is fenced.
5. **Damage stays local.** A file cut short is repaired; an unreadable one is set aside, never
   overwritten blind. Writes are atomic and serialised by a lock.
6. **Commit order.** Stored turns first, then the graph that points at them, then the indexed position.
7. **Opt-out is complete.** With memory off, a session gets no notes, cannot read other sessions and
   is not indexed; what it typed while off is a gap that is never indexed, stored or served, also
   after `on`. A fork inherits its parent's off and private state.
8. **Hooks never break Claude Code.** Every failure is logged to stderr and the hook exits 0;
   indexing runs detached; the indexer's own `claude -p` is marked so this plugin's hooks there do
   nothing.

## What "own" means

A session never gets its own topics back while their text is still in its context. "Own" is the
session itself and any session with the same first message (a fork copies its parent's
transcript). After a compaction, the topics drawn from turns before it become searchable again,
since only the summary is left; topics from later turns stay own.

## Which session a tool call belongs to

Hooks know their session id; the MCP server and command scripts do not, and several windows can be
open in one project. In order: an explicit `chat: "c7"` (Claude learns its number from its first
note), `CLAUDE_CODE_SESSION_ID` for command scripts, the session the hooks last saw from the same
Claude Code process (`CLAUDE_PID`, or the parent pid), then the project's last session.

## Indexing

Every `indexEveryTurns` turns the Stop hook starts `scripts/index.mjs` detached. It takes a
per-session lock file, reads the new turns from the transcript (outside gaps, after inherited
turns), masks secrets, plans a span that fits `maxSpanChars` (prompts kept whole, Claude's text
shortened first), and runs `claude -p` on Haiku with a short system prompt in place of Claude
Code's own. Older CLIs that reject a flag get a smaller flag set. The answer is parsed tolerantly
(fences, prose, thinking, trailing commas, cut-off output). A span answered badly four times is
passed over so it cannot block later turns. Failures back off 2, 4, 8 ... minutes. At session
start, sessions of the project closed before their last turns were indexed are caught up.

## Tests

`npm test` runs the plugin's tests (transcripts, store, privacy, forks, compaction, the indexer with
a scripted model and with a fake `claude` CLI, the MCP protocol over stdio, the entry scripts as
processes, the manifests) and the upstream core's 98 tests against the vendored core.
