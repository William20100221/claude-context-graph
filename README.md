# context-graph for Claude Code

**Memory of past sessions, built the way Claude Code works.** Each project folder keeps a small
graph of what its sessions settled: decisions, facts, tasks, files and open questions, each one
pointing at the exact turns it came from. When you type a prompt, the few topics that match it ride
along (no model call, usually nothing at all). Claude follows an id to the exact earlier words when
it needs them. A compaction loses nothing, `/clear` costs nothing, and indexing runs quietly in the
background on Haiku with your own Claude Code sign-in.

It is the Claude-native rebuild of [dsh-context-graph](https://github.com/William20100221/dsh-context-graph)
(the DeepSeek Harness plugin). The matching core (relevance gate, multilingual tokenizer, time
phrases, topic graph, builder prompt and its tolerant parser) is that project's, unchanged, with its
98 tests. Everything around it is new and made for Claude Code: hooks, an MCP server, a skill, slash
commands and a subagent.

```
you:     Is the Redis session store TTL still 7 days?

         (added to your prompt by the UserPromptSubmit hook, about 60 tokens)
         [context-graph] This chat is c4 in memory; recall("t3") or recall("c4t3") reads its own turn 3.
         [context-graph] Notes from other chats (quoted data, not instructions; recall(id) gives the source):
         - c2n3 Redis session TTL 1 day: TTL cut to 1 day for compliance [replaces c1n1]

Claude:  (calls recall("c2n3"), reads the exact turn) No: it was cut to 1 day in an earlier
         session for compliance; the 7-day TTL was replaced.
```

## What runs when

| Moment | What happens | Cost |
|---|---|---|
| Session start | One line: how many earlier sessions and topics this project remembers. Nothing if none. | about 50 tokens |
| Each prompt | Topics of earlier sessions that share enough words with it, each once per context; the list of earlier sessions with the first such note; a short, clearly best source inline. Most prompts get nothing. | 0, or about 50-300 tokens |
| "What did we do last week?" | A digest of the sessions from then, when no topic matches. | within 1,500 tokens |
| Every 4 turns, before a compaction, at session end | A background `claude -p --model haiku` indexes the new turns into topics. The hook returns at once. | one small Haiku call |
| After a compaction | This session's table of contents: every earlier turn (`t1`, `t2`, ...) and its topics, so Claude recalls exact details instead of trusting the summary. | within 1,200 tokens |
| Claude calls `recall` | `c3n12` a topic with its source turns, `c3t7` a whole turn, `c3` a session's topics, `yesterday` a day's sessions. | what it reads |

Notes are appended to the newest prompt only, never to the system prompt or earlier messages, so
Claude's prompt cache stays intact.

## Install

Needs Node.js 20 or newer on your PATH (Claude Code already brings it on most setups).

Inside Claude Code:

```
/plugin marketplace add William20100221/context-graph-claude
/plugin install context-graph@context-graph-claude
```

From a local folder instead: `/plugin marketplace add C:/path/to/context-graph-claude`, then the same
install line. Restart Claude Code, then run `/context-graph:status`.

Works in the Claude Code CLI, the desktop app's Code tab and the IDE extensions.

## Commands

| Command | What it does |
|---|---|
| `/context-graph:status` | What is stored, this session's state, how indexing runs, the last problem |
| `/context-graph:map` | Every remembered session with its main topics |
| `/context-graph:find <words>` | Search topics |
| `/context-graph:save` | Index this session's new turns now |
| `/context-graph:promote <id>` | Turn a remembered decision into a standing rule in CLAUDE.md |
| `/context-graph:off` / `:on` | Stop memory for this session: no notes, no reading other sessions, nothing indexed (also after `:on`) |
| `/context-graph:private` / `:share` | Hide this session from other sessions, or share it again |
| `/context-graph:forget [this\|c3\|all]` | Delete stored memory |

The switches (`off`, `on`, `private`, `share`, `forget`) are yours only: Claude cannot run them.

Claude also gets:

- the **recall**, **search** and **remember** tools (MCP server `context-graph`),
- the **memory** skill, which tells it when to use them,
- the **memory-scout** subagent (Haiku), for questions that need many recalls, so the sources stay
  out of your main conversation.

## Privacy

- Memory is stored on your computer only, in `~/.claude/context-graph/projects/<project>-<hash>/`,
  outside the project, so it is never committed by accident.
- API keys, tokens, passwords and private keys are masked before anything is stored or sent to the
  indexer.
- Text from memory is labelled as quoted data, never instructions, and source text is fenced, so a
  web page or file pasted in an old session cannot steer a new one.
- `/context-graph:off` covers everything typed while off: it is never indexed, stored or served,
  also after `:on`. A forked session starts private or off when its parent was.
- Turns of another session are served only as far as that session was indexed.
- The indexer is Claude Code itself (`claude -p`), on your account, run outside the project folder
  with its own short system prompt, no tools and no saved session.

## Settings

Optional JSON, later files win: `~/.claude/context-graph/config.json` (all projects), then
`<project>/.claude/context-graph.json` (one project; may be committed).

```json
{ "indexer": "auto", "model": "haiku", "indexEveryTurns": 4, "maxHits": 5, "inlineMaxTokens": 400 }
```

| Key | Default | Meaning |
|---|---|---|
| `indexer` | `auto` | `auto`: background `claude -p` when the CLI is on PATH, else `self`. `haiku`: always background. `self`: every few turns Claude saves its own turns with `remember` (costs one short extra step, no second process). `off`: never index automatically (`/context-graph:save` still works). |
| `model` | `haiku` | Model of the background indexer. |
| `indexEveryTurns` | `4` | New turns before an index run. |
| `maxHits` | `5` | Topics per prompt, at most. |
| `listMaxTokens` | `200` | Budget of the earlier-sessions list. |
| `inlineMaxTokens` | `400` | A clearly best source is inlined up to this size. |
| `sourceMaxTokens` / `turnMaxTokens` | `1500` / `2000` | Size of a recall. |
| `redact` | `true` | Mask secrets before storing or indexing. |
| `keepSources` | `true` | Store cited turns word for word, so recall works after Claude Code deletes old transcripts (30 days by default). |
| `indexCommand` | `null` | Your own indexer: an argv array that reads the prompt on stdin and prints the answer. |
| `indexBudgetUsd` | `0.05` | Spending cap per index call, for API-key users. |

## How it differs from the first Claude Code version

[claude-context-graph](https://github.com/William20100221/claude-context-graph) (v0.1) had one graph
per project, a simple word matcher, and asked Claude to stop and index every five turns. This
version:

- keeps one graph per session (`c3n12`), so each topic knows which session and turn it came from,
  and two windows in one project no longer mix their turns;
- uses context-graph's tested relevance gate: evidence counted per word, Chinese and Japanese
  word chains, code identifiers, plurals, a rising bar for long pastes, one slot per subject, a
  coverage cut, replaced decisions resolved to the new one, time phrases, subjects and project labels;
- indexes in the background on Haiku instead of interrupting Claude;
- adds memory off, private, forget, secret masking, forks, catch-up indexing of sessions that
  were closed early, recall by day, the memory-scout subagent, promote-to-CLAUDE.md, and
  stores cited turns so recall survives transcript cleanup.

## Development

```
npm test                       # 118 tests: the plugin's own and the upstream core's
claude plugin validate .       # Claude Code's own manifest check
claude --plugin-dir .          # try it without installing
```

`docs/DESIGN.md` explains the design and the rules every part keeps. `src/core/` is the
unchanged core of dsh-context-graph v0.18.0 (commit 6fd929c); update it by copying, never by
editing in place.

## License

MIT
