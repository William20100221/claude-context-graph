# context-graph benchmark

6 earlier sessions (20 turns): 14,736 tokens as transcripts (prompts, answers, tool calls and output), 1,703 as prompts and answers only. Indexed without a model.

| | |
|---|---|
| Questions answered from memory | 14 of 16 (88%): 6 from the note alone, 7 after one recall, 1 after a search |
| Tokens memory added per question | 596 on average, 1,160 at most |
| Saved against re-sending every earlier session | 96% (transcripts), 65% (prompts and answers only) |
| Saved against re-sending just the right session | 78% (transcript), -101% (prompts and answers only) |
| Tokens added to 5 unrelated prompts | 0 |
| Standing cost | the recall, search and remember tools: about 820 tokens of cached input per request (about 82 at cached prices) |

| Question | Found | How | Memory tokens | Right session (transcript) |
|---|---|---|---|---|
| What TTL did we give sessions in Redis? | yes | recall (recall c1n1) | 687 | 5,352 |
| Which Redis client library did we choose and why? | no | missed (search, recall c1n13, recall c1n14) | 859 | 5,352 |
| The login e2e test is failing again after a session change. What was the cookie problem last time? | yes | recall (recall c1n8) | 631 | 5,352 |
| How is the pnpm store cached in our CI workflow? | yes | note | 375 | 2,976 |
| Which Node versions does the CI test matrix run? | yes | note | 504 | 2,976 |
| What did we decide about the flaky Playwright e2e specs? | yes | recall (recall c2n10) | 525 | 2,976 |
| Stripe webhooks fail signature verification again. What fixed it last time? | yes | recall (recall c3n1) | 695 | 2,899 |
| How do we stop a Stripe webhook delivered twice from shipping an order twice? | yes | recall (recall c3n7) | 698 | 2,899 |
| Which index did we add for the slow orders dashboard query? | yes | recall (recall c4n5) | 552 | 438 |
| How fast was the orders query after the index? | yes | note | 383 | 438 |
| What is the health check path in fly.toml? | yes | search + recall (recall c5n9, search, recall c5n3) | 1,160 | 435 |
| Checkout is broken after a deploy, how do I roll back on Fly? | yes | note | 381 | 435 |
| Which secrets does production need on Fly? | yes | note | 365 | 435 |
| Where is the dark mode theme choice stored? | yes | recall (recall c6n1) | 620 | 2,636 |
| Why did the page flash white before going dark? | yes | note | 424 | 2,636 |
| 上次 Redis 会话的过期时间是多少？ | no | missed (search, recall c1n13, recall c1n14) | 669 | 5,352 |
