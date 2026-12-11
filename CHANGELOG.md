# Changelog

## 2.3.0 (2026-12-11)

Memory in the claude.ai sidebar: one map of every chat's memory that every chat can read.

- `/context-graph:hub` publishes the Memory page (`assets/memory-hub.html`) as an artifact, gives it
  a database only you and its editors can read, and pins it to your sidebar.
- `/context-graph:save` adds the conversation to Memory: from Claude Code, Cowork and Claude
  projects the plugin writes the conversation's card and topics as files and Claude sends them with
  `db_write_files` (no shell step); in a normal claude.ai chat Claude writes them itself. A post-tool
  hook notes what was sent and the artifact's id, so the same content is never offered twice.
- In any chat, `find`, `map` and `view` read Memory when the chat has artifact database tools.
- The Memory page draws every saved conversation with its topics, links conversations that share
  topics, searches all of them, opens a topic's gist and the words it came from, answers questions
  across every chat ("Ask memory"), copies the whole map as text for a chat without artifact tools,
  and takes memory files saved in a chat. It keeps the newest save of each conversation.
- Private sessions never go to Memory. Labels and gists reach it as plain text (no `&#34;`).
- Setting `hub` (default `true`): `false` stops save from offering conversations to Memory.

## 2.2.1 (2026-12-10)

- `/context-graph:save` typed in the project chat starts a thread that holds only the command:
  the plugin now sees that it is the thread's first message and tells Claude to save the project
  chat, by name and file. Typed later in a thread, it names that thread. Before, Claude saved the
  empty thread and got "No messages found".
- A thread file that holds only the command says to save the project chat instead.

## 2.2.0 (2026-12-10)

The plugin does something useful in normal claude.ai chats, where claude.ai loads only its skill
and commands (no hooks, no local tools).

- `/context-graph:save` in a chat saves it as a memory file (`<title>.context-graph.json`, format
  `context-graph-chat/1`): every message word for word, secrets left out, and the topics Claude
  picked with the messages they cite.
- A memory file uploaded to a Claude project is merged into the project's memory on the next
  message there (once per file), with its own topics; `import --file` does the same in Claude
  Code. A file's topics count turns from the person's first message in it.
- In a chat, `find` and `map` search earlier chats with claude.ai's own chat search and any
  attached memory file, `view` draws the chat as an interactive map, and the other commands say
  plainly what applies there.

## 2.1.1 (2026-12-10)

Save in a Claude project no longer needs a shell step, which a project thread can block.

- A `/context-graph:<command>` typed in a project is run by the prompt hook itself; Claude gets
  its output instead of a command to run (`forget` still asks Claude to confirm first).
- The whole conversation is saved from a file: Claude writes the chat or thread to
  `/tmp/project-chat.context-graph.json` (or `thread-<id>.context-graph.json`) with the Write
  tool, and a new PostToolUse hook saves it at once, reports the result and removes the file. A
  file the hook missed is saved when the turn ends. `import --file` still works, and takes the
  conversation's name from the file.
- `/context-graph:save` run as a skill says what to do when its own shell step is blocked.
- Windows: taking the memory lock while another process is just releasing it waits instead of
  failing with EPERM.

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
