# Token benchmark

`npm run bench` plays a fixed set of earlier Claude Code sessions through the plugin's real hooks,
then asks follow-up questions from new sessions and counts what memory costs against re-sending the
earlier sessions. It needs no sign-in and no network: sessions are indexed without a model (the
`local` indexer that cloud sessions use), so the numbers are a floor for the Haiku indexer.

How a question is answered, the way Claude uses the tools:

1. the memory note the prompt gets (topics that match it; the session list once per session);
2. if the fact is not in it, `recall` of the hits the note names (and of the first other turn a
   recalled topic names);
3. if there were no hits, `search`, then `recall` of its hits.

Counted for each question: every token memory added (the session-start note, the prompt's note,
search and recall results). Compared with:

- **re-sending every earlier session**: what keeping one long conversation, or pasting the old
  chats back in, puts in front of the model (as transcripts: prompts, answers, tool calls and their
  output; and as prompts and answers only, the smallest it could be);
- **re-sending just the right session**: an oracle that already knows which session holds the
  answer.

Unrelated everyday prompts must get no note at all. Questions were written from the sessions, not
from what the indexer finds, and a miss stays a miss (cross-language questions are a known gap of
the local indexer; the Haiku indexer writes aliases in other languages).

The corpus (`bench/corpus.js`) is small on purpose: six sessions, twenty turns. Memory's cost per
question stays about the same as history grows, while re-sending grows with it, so real projects
save more than this. `test/bench.test.js` keeps the results from getting worse.

The latest run is in [results.md](results.md).
