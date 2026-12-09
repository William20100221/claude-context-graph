/**
 * The benchmark's fixed corpus (#8): six earlier Claude Code sessions of one web shop project,
 * written like real sessions (requests, Claude's answers, files edited, commands run, their output),
 * and follow-up questions from later sessions, each with the fact the answer needs and the session
 * that holds it. Unrelated prompts must get nothing. The questions were written from the sessions,
 * not from what the indexer finds; a miss stays a miss.
 */

const tool = (name, input, result) => ({ name, input, result })

/**
 * What a Read returns: the file's lines, numbered, as Claude Code shows them. The corpus keeps the
 * first lines that matter and pads the rest with plausible code, so a transcript is about the size
 * of a real one (a typical source file is 100-300 lines). The padding is never what a question asks.
 */
function fileText(file, head, lines = 110) {
  const out = String(head).split('\n')
  const name = file.split('/').at(-1).replace(/\W+/g, '_')
  for (let i = out.length; i < lines; i++) {
    const k = i % 7
    out.push(k === 0 ? `export function ${name}_${i}(input: Input${i}, options: Options = {}): Result${i} {`
      : k === 1 ? `  const value = normalize(input.value ?? defaults.value${i}, options.locale)`
        : k === 2 ? `  if (!value || value.length > LIMITS.max${i}) throw new ValidationError('value ${i} out of range')`
          : k === 3 ? `  const result = await repository.load${i}(value, { cache: options.cache !== false })`
            : k === 4 ? `  logger.debug({ step: ${i}, value, took: Date.now() - started }, 'loaded')`
              : k === 5 ? '  return { ...result, updatedAt: new Date().toISOString() }' : '}')
  }
  return out.map((l, i) => `${String(i + 1).padStart(5)}\t${l}`).join('\n')
}
const read = (file, result) => tool('Read', { file_path: `/work/shop/${file}` }, fileText(file, result))
const edit = (file, result = 'The file has been updated.') => tool('Edit', { file_path: `/work/shop/${file}`, old_string: '…', new_string: '…' }, result)
const bash = (command, result) => tool('Bash', { command }, result)
const T = (user, assistant, tools = []) => ({ user, assistant, tools })

const TEST_OK = (n) => `> shop@1.4.0 test\n> vitest run\n\n ✓ test/session.test.ts (12)\n ✓ test/orders.test.ts (9)\n ✓ test/payments.test.ts (14)\n\n Test Files  ${n} passed (${n})\n      Tests  35 passed (35)\n   Start at  10:42:11\n   Duration  4.31s`

export const SESSIONS = [
  {
    name: 'redis-sessions',
    turns: [
      T('Our login sessions live in Postgres and the sessions table is getting huge. Move session storage to Redis with a 7-day TTL.',
        'Done: sessions now live in Redis. src/session.ts creates the store with connect-redis on top of ioredis, keys are prefixed `sess:` and expire after 7 days (604800 seconds). I chose ioredis instead of node-redis because it reconnects on its own and supports Sentinel, which production uses. The Postgres sessions table is no longer written; I left a migration to drop it later.',
        [read('src/session.ts', "import session from 'express-session'\nimport pgSession from 'connect-pg-simple'\n…"), edit('src/session.ts'), edit('package.json'), bash('pnpm add connect-redis ioredis', 'Packages: +4\nDone in 3.2s'), bash('pnpm test', TEST_OK(3))]),
      T('The login e2e test fails after that change. Why?',
        'The cookie domain was wrong. With Redis the session cookie is now set by the new store options, and they had domain `shop.local`; the e2e server runs on `.shop.test`, so the browser never sent the cookie back. I set `cookie.domain` from `COOKIE_DOMAIN` and use `.shop.test` in the test environment. The login spec passes now.',
        [read('test/e2e/login.spec.ts', "test('logs in', async ({ page }) => { … })"), bash('pnpm e2e -- login.spec.ts', '1 failed\n  login.spec.ts:12 logs in: expected cookie sid'), edit('src/session.ts'), edit('.env.test'), bash('pnpm e2e -- login.spec.ts', '1 passed (3.1s)')]),
      T('Should sessions survive a Redis restart?',
        'Yes, if Redis persists to disk. Production Redis has AOF on (appendfsync everysec), so at most one second of sessions is lost on a crash. Locally it does not matter. No code change needed.'),
      T('ok, drop the old Postgres sessions table then',
        'Added migration 0042_drop_sessions.sql that drops the `sessions` table, and removed connect-pg-simple from package.json. Run `pnpm db:migrate` to apply it.',
        [edit('migrations/0042_drop_sessions.sql'), edit('package.json'), bash('pnpm remove connect-pg-simple', 'Packages: -2')]),
      T('thanks!', 'You are welcome.')
    ]
  },
  {
    name: 'ci-pipeline',
    turns: [
      T('Set up GitHub Actions CI for the repo: install, lint, test on every push and PR.',
        'Added .github/workflows/ci.yml. It runs on push and pull_request, uses pnpm with the store cached by actions/cache keyed on the hash of pnpm-lock.yaml, then runs `pnpm lint` and `pnpm test`. Concurrency is grouped per ref with cancel-in-progress, so a new push stops the old run.',
        [edit('.github/workflows/ci.yml'), bash('git add -A && git commit -m "CI: lint and test on push and PR"', '[ci 3f2a1b9] CI: lint and test on push and PR')]),
      T('Test on several Node versions, but keep it cheap.',
        'The test job now has a matrix: Node 18, 20 and 22 on ubuntu-latest, and Windows only on Node 20 to save minutes. Lint runs once on Node 20.',
        [edit('.github/workflows/ci.yml')]),
      T('The Playwright e2e tests keep failing randomly in CI. What can we do?',
        'Three specs are flaky because they race the dev server start. I tagged them @flaky and run them with two retries in CI (`--grep @flaky --retries 2`), while every other spec runs with no retries so real failures still show. Tracked in issue #142 so we fix the race properly later.',
        [read('playwright.config.ts', 'export default defineConfig({ retries: 0 … })'), edit('playwright.config.ts'), edit('.github/workflows/ci.yml'), bash('gh issue create --title "Flaky e2e specs race the dev server start" --body "…"', 'https://github.com/acme/shop/issues/142')]),
      T('Also make CI fail when coverage drops.',
        'vitest now collects coverage with the v8 provider and fails under 80% of lines; the report is uploaded to Codecov from the Node 20 job only.',
        [edit('vitest.config.ts'), edit('.github/workflows/ci.yml'), bash('pnpm test -- --coverage', 'All files | 84.2 | 79.1 | 88.0 | 84.2')])
    ]
  },
  {
    name: 'stripe-webhooks',
    turns: [
      T('Stripe webhooks return 400 "No signatures found matching the expected signature". Fix it.',
        'The cause was the JSON body parser: express.json() runs before the webhook route, so stripe.webhooks.constructEvent gets a re-serialised body and the signature check fails. The fix is to give /webhooks/stripe the raw body: I mounted `express.raw({ type: "application/json" })` on that route before the global JSON parser. Verified with `stripe listen --forward-to localhost:3000/webhooks/stripe`.',
        [read('src/app.ts', 'app.use(express.json())\napp.use(\'/webhooks\', webhooks)'), edit('src/app.ts'), edit('src/webhooks/stripe.ts'), bash('stripe trigger payment_intent.succeeded', 'Trigger succeeded! Check dashboard for event details.')]),
      T('Can the same webhook be delivered twice? We must not ship an order twice.',
        'Yes, Stripe retries and can deliver an event more than once. I store each processed event id in a processed_events table with a unique index, inside the same transaction as the order update, so a repeat is skipped. Outgoing calls to Stripe now send an Idempotency-Key header built from the order id, so our own retries cannot charge twice.',
        [edit('src/webhooks/stripe.ts'), edit('migrations/0043_processed_events.sql'), edit('src/payments/charge.ts'), bash('pnpm test -- payments', TEST_OK(1))]),
      T('Where does the webhook secret come from?',
        'From STRIPE_WEBHOOK_SECRET, which differs per environment: the stripe CLI prints a whsec_ value for local use, and production uses the endpoint secret from the Stripe dashboard. It is read in src/config.ts and the app refuses to start without it.')
    ]
  },
  {
    name: 'orders-performance',
    turns: [
      T('The admin orders dashboard takes over 2 seconds to load. Find out why.',
        'The slow part is the orders list query: it filters by customer and sorts by created_at, and there is no index for that, so Postgres scans the whole orders table (1.8M rows). I enabled pg_stat_statements to confirm: that query is 92% of total time.',
        [bash('psql $DATABASE_URL -c "EXPLAIN ANALYZE SELECT * FROM orders WHERE customer_id = 42 ORDER BY created_at DESC LIMIT 50"', 'Seq Scan on orders (cost=0.00..48211.00) (actual time=2103.551..2104.012 rows=50)\nPlanning Time: 0.2 ms\nExecution Time: 2104.1 ms')]),
      T('Add the index then.',
        'Added migration 0044_orders_customer_created.sql with `CREATE INDEX CONCURRENTLY orders_customer_created_idx ON orders (customer_id, created_at DESC)`. The dashboard query went from 2.1 s to 40 ms (index scan). CONCURRENTLY keeps the table writable while it builds.',
        [edit('migrations/0044_orders_customer_created.sql'), bash('pnpm db:migrate', 'Applied 0044_orders_customer_created.sql'), bash('psql $DATABASE_URL -c "EXPLAIN ANALYZE SELECT * FROM orders WHERE customer_id = 42 ORDER BY created_at DESC LIMIT 50"', 'Index Scan using orders_customer_created_idx on orders (actual time=0.031..0.402 rows=50)\nExecution Time: 40.2 ms')]),
      T('Should we also cache the dashboard?',
        'Not yet: at 40 ms the query is fine, and caching would need invalidation on every order change. If it grows, the next step is a read replica for reports rather than a cache.')
    ]
  },
  {
    name: 'deploy',
    turns: [
      T('Write a Dockerfile and deploy the app to Fly.io.',
        'Added a multi-stage Dockerfile (node:20-slim; build stage runs pnpm install and pnpm build, the runtime stage copies dist and prod node_modules only, image is 142 MB). fly.toml defines the app `shop-api` in region ams with a health check on GET /healthz every 15 s. Deployed with `fly deploy`; it is live at shop-api.fly.dev.',
        [edit('Dockerfile'), edit('fly.toml'), edit('src/routes/healthz.ts'), bash('fly deploy', '==> Building image\n…\n--> v1 deployed successfully')]),
      T('Which secrets does production need?',
        'DATABASE_URL, REDIS_URL, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and COOKIE_DOMAIN. Set them with `fly secrets set NAME=value`; they are never in fly.toml or the image.'),
      T('A deploy broke checkout. How do I roll back fast?',
        'Roll back to the previous release with `fly releases rollback` (or `fly deploy --image` with the last good image tag from `fly releases`). It takes about 30 seconds. I also added a smoke test of /checkout/health to the deploy so a broken release fails its health check and is not promoted.',
        [edit('fly.toml'), edit('src/routes/checkout-health.ts')])
    ]
  },
  {
    name: 'dark-mode',
    turns: [
      T('Add a dark mode with a toggle on the settings page.',
        'Dark mode follows the system by default through prefers-color-scheme; the toggle on the settings page (src/pages/Settings.tsx) can force light or dark, and the choice is saved in localStorage under the key `theme`. Colours are CSS variables in src/styles/theme.css with a [data-theme="dark"] block.',
        [read('src/pages/Settings.tsx', 'export function Settings() { … }'), edit('src/pages/Settings.tsx'), edit('src/styles/theme.css'), edit('src/main.tsx')]),
      T('The page flashes white before going dark on reload.',
        'That flash happened because the theme was applied after React mounted. A tiny inline script in index.html now reads localStorage.theme and sets data-theme on <html> before the first paint, so there is no flash.',
        [edit('index.html')])
    ]
  }
]

/** Follow-up questions: `expect` must appear in what memory gives (the note, or one recall of a hit). */
export const QUESTIONS = [
  { prompt: 'What TTL did we give sessions in Redis?', expect: '7 days', source: 'redis-sessions' },
  { prompt: 'Which Redis client library did we choose and why?', expect: 'ioredis', source: 'redis-sessions' },
  { prompt: 'The login e2e test is failing again after a session change. What was the cookie problem last time?', expect: '.shop.test', source: 'redis-sessions' },
  { prompt: 'How is the pnpm store cached in our CI workflow?', expect: 'pnpm-lock.yaml', source: 'ci-pipeline' },
  { prompt: 'Which Node versions does the CI test matrix run?', expect: '18, 20 and 22', source: 'ci-pipeline' },
  { prompt: 'What did we decide about the flaky Playwright e2e specs?', expect: '@flaky', source: 'ci-pipeline' },
  { prompt: 'Stripe webhooks fail signature verification again. What fixed it last time?', expect: 'raw', source: 'stripe-webhooks' },
  { prompt: 'How do we stop a Stripe webhook delivered twice from shipping an order twice?', expect: 'processed_events', source: 'stripe-webhooks' },
  { prompt: 'Which index did we add for the slow orders dashboard query?', expect: 'customer_id, created_at', source: 'orders-performance' },
  { prompt: 'How fast was the orders query after the index?', expect: '40 ms', source: 'orders-performance' },
  { prompt: 'What is the health check path in fly.toml?', expect: '/healthz', source: 'deploy' },
  { prompt: 'Checkout is broken after a deploy, how do I roll back on Fly?', expect: 'fly releases rollback', source: 'deploy' },
  { prompt: 'Which secrets does production need on Fly?', expect: 'STRIPE_WEBHOOK_SECRET', source: 'deploy' },
  { prompt: 'Where is the dark mode theme choice stored?', expect: 'localStorage', source: 'dark-mode' },
  { prompt: 'Why did the page flash white before going dark?', expect: 'before the first paint', source: 'dark-mode' },
  { prompt: '上次 Redis 会话的过期时间是多少？', expect: '7 days', source: 'redis-sessions' }
]

/** Everyday prompts that are about none of it: memory must add nothing. */
export const UNRELATED = [
  'Write a haiku about autumn leaves.',
  'What is the capital of Australia?',
  'Explain big-O notation with a simple example.',
  'Translate "good morning" into French and Spanish.',
  'Tell me a short joke about cats.'
]
