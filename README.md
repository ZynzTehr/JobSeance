# JobSeance

JobSeance checks a job posting or recruiter message for two risks: **ghost-job risk** (is the role really open?) and **scam risk** (is the recruiter real?). Every score shows the facts and sources behind it. Every check needs an account (username + password, Google or GitHub): the landing page is the login form and the scanner lives at `/scan`.

Built with Next.js 16.4 (App Router), Prisma 7.10, Neon Postgres, Passport.js and Tailwind CSS. Hosted on Vercel.

## Requirements

- Node.js 22 or newer
- A [Neon](https://neon.com) project with two branches: `main` (production) and `dev` (local and previews)

## Set up locally

1. Install dependencies. This also generates the Prisma client.

   ```bash
   npm install
   ```

2. Copy the example environment file and fill it in. Use `.env`, not `.env.local`, because the Prisma CLI reads only `.env`.

   ```bash
   cp .env.example .env
   ```

   | Variable | Local value |
   | --- | --- |
   | `DATABASE_URL` | Neon `dev` branch, pooled URL (host contains `-pooler`) |
   | `DATABASE_URL_UNPOOLED` | Neon `dev` branch, direct URL |
   | `JWT_SECRET`, `OAUTH_COOKIE_SECRET` | Run `openssl rand -base64 32` once for each |
   | `APP_URL` | `http://localhost:3000` |
   | `GOOGLE_*`, `GITHUB_*` | From your OAuth apps; leave empty to hide that sign-in button |
   | `CRON_SECRET`, `USE_FIXTURES` | Optional |
   | `AUTOMATION_BYPASS_SECRET` | Optional, 32+ bytes. Postman and newman send it as `x-automation-key` to skip the form token on log-in, sign-up and problem reports |
   | `EMAIL_ENABLED`, `POSTMARK_SERVER_TOKEN`, `EMAIL_FROM` | Optional; leave empty. Email stays off unless all three are set and `EMAIL_ENABLED` is `1`. See [Turning on email](#turning-on-email) |
   | `DEMO_USER_EMAIL`, `DEMO_USER_PASSWORD` | Optional; used by the database seed |
   | `ADMIN_USER_EMAIL`, `ADMIN_USER_PASSWORD` | Optional, seed only: the only way to get an admin account (username `admin`). `demo` is always seeded as a plain user, since its password is typed on stage |
   | `ANTHROPIC_API_KEY` | Optional; turns on AI reading, board searches and page reads. Use a dedicated key with a monthly spend limit set in the Anthropic console |
   | `AI_MODE`, `AI_MODEL`, `AI_MODEL_LOCATE`, `AI_DAILY_USD` | Optional: `off` disables AI without removing the key; model for reading and board guesses (default `claude-haiku-5-5`); model for web search and page reads (default `claude-sonnet-5-5`); global daily spend cap in USD (default 2) |

3. Start the development server and open http://localhost:3000.

   ```bash
   npm run dev
   ```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Build for production |
| `npm test` | Run the unit tests (Vitest); they never call the network or the database |
| `npm run lint` | Run ESLint |
| `npm run test:e2e` | Run the Playwright end-to-end tests (see below) |

## AI reading (Pasted posting tab)

Anthropic's Claude (`claude-haiku-5-5`, effort `low`) reads the company, role and location from a pasted posting. It never scores: the directory and the employer's own job board verify what it read, and the versioned rubric scores as for any check. Board points from an AI reading count only for an exact title match, a job link found in the text, or a company and role the user confirms. What Claude read is shown on the result and never stored.

- Text is masked before it is sent (`lib/ai/sanitize.ts`): email addresses, phone and ID numbers, long numbers and links. Names are not masked.
- Spend guardrails, outermost first: the console spend limit on the key, `AI_MODE=off`, the admin pause row (`Setting` key `aiPaused` = `1`), a global daily cap (`AI_DAILY_USD`) and 20 AI checks per account per day, both reserved atomically in Postgres (`AiUsage`, `AiUserUsage`). Each call reserves its worst case for the model used (output limit, input ceiling, search fees), so the cap can't be overshot. Web searches and page reads may use at most 60% of the cap. A call refused before anything was billed gives the account its call back. Any failure or cap shows "couldn't verify" and scores 0.
- Logs carry numbers only: `ai extract model=… in=… out=… ms=… stop=… outcome=…`.
- `USE_FIXTURES=1` replays the answers in `fixtures/ai/`: synthetic ones written for the two demo postings and the demo message in `lib/demo-examples.ts`. Record real ones with a key:

  ```bash
  ANTHROPIC_API_KEY=... npx tsx --tsconfig tsconfig.json scripts/record-ai-fixtures.mts
  ```

- `npm test` never calls an AI API: `tests/setup.ts` turns AI off and blocks Anthropic hosts.
- Recruiter message tab: pasted email headers are parsed in memory (`lib/lookups/mail-auth.ts`) for DKIM/SPF/DMARC (`S-AUTH-FAIL`) and Reply-To (`S-REPLY-TO`); the optional "Let Claude read this message" box only suggests the sender and company fields.

## Job boards and hiring systems

Checks read the employer's own system, never a job site. Greenhouse, Lever and Ashby are read in `lib/lookups/boards.ts`; Workday, SmartRecruiters, Workable, Recruitee and amazon.jobs in `lib/lookups/adapters.ts`.

- A Workday company stores `atsBoard` as `tenant/site` and `atsHost` as the career-site host (for example `nvidia.wd5.myworkdayjobs.com`), both copied from a real job link.
- Workday, SmartRecruiters and amazon.jobs are searched for the role, not read in full, so a role missing from the search shows "couldn't verify" and is never marked removed.
- The Workday and amazon.jobs endpoints are public but undocumented. Every block, redirect or error shows "couldn't verify".
- `USE_FIXTURES=1` reads `fixtures/<system>-<board>.json`. Re-record the phase 10 systems without touching the demo boards:

  ```bash
  node scripts/make-fixtures.mjs --adapters
  ```

## Companies we don't list (phase 11)

- **Board discovery** (`lib/lookups/discovery.ts`): free probes of likely identifiers on the boards we read, then Claude's guesses (Haiku 5.5, no tools), then one Anthropic web search limited to job-board hosts (Sonnet 5.5, at most 3 searches). A board counts as found only when its own company name matches. Results are cached in `BoardDiscovery` (30 days found, 7 days not found).
- **Never counted, never linked.** Anyone can open a board under a company's name (a Workable account called "Spotify" exists), so a discovered board and its listing are 0-point info rows that name the board without linking to it. An admin adds the company to the directory to make it count, or dismisses the board so no check shows it for 90 days.
- A failed web search is never cached as "nothing found". A miss from the free probes alone is cached for half a day, and each account can look up 20 unlisted companies an hour, so checks can't flood the job boards with requests.
- **Presence check and page reading** run only on `Company.careersHosts`, an admin-curated allowlist (seeded for Apple, Microsoft and Meta). Page text comes from the fetch tool's own result block; a field the model reports is shown only if it appears word for word on the page. Phrase hits from a page are shown, not counted.
- Web-search and page-read calls are limited to 5 per account per day on top of the 20 AI checks. A search call runs at most 3 searches ($0.01 each plus tokens) and is never resumed. Careers-site search results are cached for 6 hours per company and title.
- Page reads keep a job id from the link's query string and drop tracking parameters. A fact from a page is shown in the page's own wording, and a fetch that landed on a different page than the one pasted is rejected.

## Admin page (phase 12)

`/admin` is for accounts with the `ADMIN` role, which is granted only in the database. Everyone else gets the same 404 as a missing page, and the API endpoints below answer 404 too. Admins see an Admin link in the header.

- **AI spend:** today's and the last 7 days' estimated spend, calls, searches, page reads, refusals and errors. One switch pauses every AI call (the `Setting` row `aiPaused`) within a minute, without a redeploy.
- **Boards found for companies we don't list:** review a discovered board, type the official domains yourself, and add the company to the directory. Board checks then count for it.
- **Official domains and careers hosts:** careers hosts must sit under an official domain and can't be a job site or a hiring system.
- **Open problem reports:** set a flag to under review, upheld (removes a reported outcome or scam report) or rejected (makes a hidden report visible again).

| Endpoint | What it does |
| --- | --- |
| `GET /api/v1/admin/ai-usage` | AI spend and counts, numbers only |
| `POST /api/v1/admin/ai-pause` | `{ "paused": true }` or `false` |
| `GET /api/v1/admin/discoveries` | Found boards not yet in the directory |
| `PATCH /api/v1/companies/:slug` | `officialDomains`, `careersHosts` |
| `PATCH /api/v1/flags/:id` | `status`, `resolutionNote` |

Admin accounts come only from the seed's `ADMIN_USER_*` variables; `demo` is always a plain user, because its password is typed on stage. To seed production:

```bash
ADMIN_USER_EMAIL=... ADMIN_USER_PASSWORD=... DEMO_USER_PASSWORD=... npx prisma db seed --config prisma7.config.ts
```

## Email verification and password reset

Email is off by default. While it is off, the app sends nothing, `/verify-email`, `/forgot-password`, `/reset-password` and their API routes answer 404, and the login form and account settings show no email links or buttons.

With email on:

- Signing up with a password, changing the email address, and the "Send verification email" button in account settings each email a link to `/verify-email`. The page has a button, and only its POST uses the link, so mail scanners that open every link change nothing. The address counts as verified only if the link went to the account's current address, because Google sign-in links itself to an account with a verified address.
- "Forgot password?" on the login form opens `/forgot-password`. `POST /api/auth/forgot-password` answers 202 with the same text whether or not a password account uses the address, and never in under 1.5 seconds, so the reply doesn't reveal which addresses have accounts. Only password accounts get an email, at most 3 an hour per address. Using the reset link sets the new password, signs the account out everywhere (`tokenVersion` goes up by one) and marks the address verified.
- A verification link lasts 24 hours and a reset link 30 minutes. Each works once. `EmailToken` stores a SHA-256 hash of the token, never the token. A new link replaces the account's unused one of the same kind, an email change deletes them all, and the daily cleanup deletes used and expired rows.
- `lib/email.ts` calls Postmark's `/email` endpoint with `fetch`, with open and link tracking off. Logs carry the HTTP status and Postmark's numeric error code, never an address or a token. `USE_FIXTURES=1` and `npm test` never call Postmark.

### Turning on email

1. Create a Postmark account and a server used only for JobSeance.
2. Add the sending domain in Postmark and publish the DKIM TXT record and the Return-Path CNAME it shows; the Return-Path makes SPF pass for your domain. Publish a DMARC record too, for example a `_dmarc` TXT record of `v=DMARC1; p=none; rua=mailto:you@example.com`, and tighten `p` once reports look clean.
3. Until Postmark approves the account, it delivers only to addresses on your own domain. Request approval before turning email on in production.
4. Copy the server's API token. Postmark has no send-only token: a server token can do anything on its server, which is why the server should send nothing else.
5. In Vercel, set `POSTMARK_SERVER_TOKEN` (as a sensitive variable), `EMAIL_FROM` (for example `JobSeance <accounts@yourdomain>`) and `EMAIL_ENABLED=1` for each environment that should send, then redeploy. The privacy notice lists Postmark and the emailed links only while email is on.

Postmark keeps each message, which includes the link, for 45 days by default ([Postmark support](https://postmarkapp.com/support/article/how-long-are-inbound-and-outbound-messages-stored-in-activity)). The links inside expire long before that.

## Warning-sign cues in shadow mode (phase 13)

Our phrase rules catch exact wording ("training fee"); scammers reword it ("cover the onboarding cost"). Phase 13 measures whether a model can spot the reworded versions, without showing or counting anything yet.

- **Off by default.** Set `CUES_PROVIDER=haiku` to turn it on. It runs after the response is sent (Next's `after()`), only on checks that already sent the masked text to Anthropic: pasted postings Claude read, and recruiter messages with "Let Claude read this message" ticked.
- **Numbers only.** `AiShadow` stores the rule id, the sentence number, the model's score and whether our phrase rule fired. It never stores text, and rows are deleted after 30 days. Calls count against the global daily cap, never an account's allowance.
- **Jev (TypeSafe AI)** is a second provider in `lib/ai/cues.ts`, used only by the evaluation script until TypeSafe's data-retention terms are verified and listed on the privacy page.
- **Evaluation:** `fixtures/eval/cues-labelled.jsonl` holds 72 reworded warning signs and 36 honest sentences (21 anti-fraud notices). The script also samples real postings cached from public boards, and prints its estimated cost before spending anything:

  ```bash
  ANTHROPIC_API_KEY=... npx tsx --tsconfig tsconfig.json scripts/eval-cues.mts --yes --postings 100
  ```

  It writes `docs/eval/cues-shadow-report.md`. Showing cues as "AI noticed (not counted)" needs at least 90% precision and at most 2 extra hits per 1,000 real postings. Counting points needs 97% precision and a scoring-version change.
- On the labelled set, today's phrase rules catch 4 of the 72 reworded signs and, since scoring 2026-10-28.2, fire on none of the 21 anti-fraud notices.

## End-to-end tests and CI

`npm run test:e2e` builds the app, serves it on port 3100 with saved job-board copies and scripted AI answers (`USE_FIXTURES=1`), and runs 19 browser tests in Chromium. They cover sign-up, login, the form bot guard, signed-out redirects, the 404 page, the four kinds of check, saved checks, the dashboard, scam reports, Report a problem, username and password changes, account deletion, the admin page, and the email pages staying hidden while email is off. They always run with email off.

- They use the dev database from `.env`; never point them at production. Each run signs up throwaway accounts and deletes them again.
- The admin test runs only when `ADMIN_USER_PASSWORD` is set.
- First run on a machine: `npx playwright install chromium`.

GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, lint, unit tests and the production build on every pull request and push to `main`. It needs no secrets. It doesn't run the end-to-end tests, so run `npm run test:e2e` before merging.

## Environments

| Environment | URL | Neon branch | Sign-in |
| --- | --- | --- | --- |
| Local | http://localhost:3000 | `dev` | Username + password; Google and GitHub once their client IDs are set |
| Preview (one per pull request) | Vercel preview URL | `dev` | Username + password only |
| Production | https://job-seance.vercel.app | `main` | Username + password; Google and GitHub once their client IDs are set |

Set each variable per environment in Vercel. On previews, leave `APP_URL` unset; the app falls back to `https://$VERCEL_URL`. Same-origin checks also trust Vercel's `VERCEL_PROJECT_PRODUCTION_URL`, so production accepts its own domain even if `APP_URL` is unset. Set `CRON_SECRET` in Production so the daily cleanup and board sweep can run. Set `ANTHROPIC_API_KEY` in Preview and Production to turn AI reading on; without it the Pasted posting tab still works and shows "couldn't verify" for the AI step. Set `AUTOMATION_BYPASS_SECRET` wherever you run the Postman collection; without it, log-in from Postman gets a 400 `form_expired`.

Sign-up, log-in, "Report a problem" and, while email is on, "Forgot password" refuse a request that fills the hidden decoy field, has no form token signed when the page rendered, or arrives within two seconds of that render. On Vercel, those forms and browser scans also go through Vercel BotID (basic mode, free). BotID only runs on Vercel deployments, so local development and the end-to-end tests skip it. The code is in `lib/bot-guard.ts`.

## Postman

`postman/jobseance.postman_collection.json` covers the main endpoints in 44 requests (24 of the 38 method and path pairs). It logs in once per seeded user, signs up nobody and cleans up after itself.

```bash
npx newman@6.2.2 run postman/jobseance.postman_collection.json --env-var baseUrl=http://localhost:3000 --env-var automationKey=<AUTOMATION_BYPASS_SECRET from .env>
```

Against production, create a Postman environment with `baseUrl=https://job-seance.vercel.app`, `demoPassword` set to the production demo password (the default is the dev seed's) and `automationKey` set to that environment's `AUTOMATION_BYPASS_SECRET`. Add `adminPassword` (your `ADMIN_USER_PASSWORD`) to run the admin requests as the admin account; without it they expect the 404 everyone else gets. The folder **★ Demo step 6** holds the demo's API step in presenting order: run "0 · Setup › Log in as demo" first.

## Version pins

- **Prisma is pinned to 7.10.0.** `prisma@latest` installs a Prisma 8 pre-release that removes `db push`. Never install Prisma unpinned.
- Prisma reads `prisma7.config.ts`. Do not add a second `prisma.config.ts`.
- Cache Components are off.

## Styling

- **Tailwind is for layout only:** display, flex and grid, gap, padding and margin, width and height, position, overflow, and breakpoints.
- **Custom CSS is for everything visual:** color, typography, borders, backgrounds, shadows, effects and motion. Design tokens and base styles are in `app/globals.css`. Each component's visual styles are in a CSS Module next to it, for example `app/page.module.css`.
- Keep layout properties out of custom CSS. It is unlayered, so it would override Tailwind's utilities.
- Put `@keyframes` in the CSS Module that uses them. CSS Modules rename animations, so a module cannot reach a global `@keyframes`.
- `next.config.ts` runs the Tailwind loader on every `.css` file except `*.module.css`. Without that exclusion, CSS Modules lose their class names.

## Contributing

Work happens on one branch and one pull request per build phase (`phase-0-setup` to `phase-8-polish`, then `phase-9-ai-posting` onward for the AI work). Each pull request lists what was built, how to test it, and the gate checklist for that phase.
