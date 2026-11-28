# byoa-help

The help agent in the corner of [byoa.rippling.computer](https://byoa.rippling.computer). A visitor asks a question, and Codex
answers it in a [Sprite](https://fly.io/sprites) by Fly.io, run by [byoa](https://github.com/madeyexz/byoa). Codex reads byoa's docs and code there, and it
can log the visitor's feedback, and the questions it could not answer, for byoa's maintainer. While the chat is closed, the robot
says so in a speech bubble.

- **Backend:** Convex (`convex/`). Jobs and the owner's sign-in run as Node actions (`agents.ts`). byoa's MCP proxy is an HTTP
  action (`http.ts`), and it serves the agent's one tool, `log_feedback`. The rules and limits are in `help.ts`, and the agent's
  instructions are in `prompt.ts`.
- **Chat:** `site/help.html` in madeyexz/byoa. The site's build adds it to every page, and it calls `help:view`, `help:ask` and
  `help:clear` through Convex's HTTP API.
- **Sandbox:** a Sprite for each visitor's chat, from byoa's Sprites adapter. When the Sprite is new, its setup (`setup`
  in `prompt.ts`) reads byoa's repository at main and its last 100 commits from GitHub through a Sprites **Custom API
  connector** with a read-only GitHub token, and puts `rg` in it. The connector keeps the token outside the Sprite, and its calls do not share
  GitHub's limit for unsigned calls (60 an hour for each IP address). Without a connector (`GITHUB_CONNECTOR`), or when
  it fails, the setup reads GitHub unsigned; `~/.byoa-source` in the Sprite says which it used. At the same time, the
  setup installs the Codex that byoa pins (a Sprite's own Codex is older), so a new Sprite is ready in about 10 seconds.
  Each job is read-only
  (`access: 'read-only'`), so Codex can read files but cannot change them or reach the network.
- **Spare Sprites:** twenty Sprites (`SPARES`) are made ahead of time, with their setup done, and sleep, which costs
  only their disk (`spare.ts`). A new chat's job gets one, so its Sprite only wakes (1 to 2 seconds, not 10) and reads
  the repository again while byoa prepares the job, and the next spare is made. A new visitor's sandbox is then ready
  in 4 to 8 seconds. When a spare does not wake, the chat gets the next one. A spare is made again after 12 hours, or
  when the setup changes. `SPARES=0` turns them off.
- **One new Sprite at a time:** a Sprite's setup writes about 600 MB (Codex is a 300 MB program). When several new
  Sprites did that at the same time, Fly.io's disks gave errors or became very slow, and the jobs on them failed
  (2 of 6, measured 2026-11-28); jobs on spares did not. So only the spares are new Sprites, and they are made one at
  a time: a spare whose setup takes more than 45 seconds is left, and another is made. With no spare ready, a new
  chat's job waits in line for the next one, which it gets at once, awake (about 15 seconds for each). Only when no
  spare came for 3 minutes does a job make its own Sprite.
- **The line:** two limits decide how many jobs run at the same time. Convex runs 8 scheduled functions at once on the
  Free and Starter plans (256 on Professional), and each job is one. Fly.io runs at most 10 Sprites of an organization
  at the same time, and makes at most 10 new ones a minute (Pay As You Go). So at most `MAX_SANDBOXES` (7) Sprites run
  at once: the jobs, and the spare that is being made. The other jobs wait in line, oldest first,
  and the page shows the visitor's place. When Fly.io refuses a new Sprite all the same (its answer 429), the job goes
  back to its place in line and starts again 10 seconds later, for up to 2 minutes; the visitor sees the line, not an
  error. A Sprite that wakes (a follow-up, or a spare) is never refused. With the twenty spares used up, about 4 new
  visitors a minute get a Sprite; the others wait in line.
- **Model:** gpt-6-luna at low effort (`MODEL`, `EFFORT`).

## Whose plan

Every visitor's question runs on the maintainer's own ChatGPT plan: one byoa user (`owner`), signed in to Codex once with
`codex login --device-auth`. This is not how an app on byoa should work. byoa's rule is that each user brings their own plan,
and OpenAI says that Codex app-server sign-in "has never been permitted for commercial or hosted services". The maintainer
accepted that risk for this one demo (byoa's SPEC.md, "Lab rules"). The mail demo at
[/demo](https://byoa.rippling.computer/demo) shows the normal way, where each visitor uses their own plan.

## Limits

These are deployment settings, with their defaults:

| Setting | Default | What it limits |
|---|---|---|
| `MAX_SANDBOXES` | 7 | Sprites that run at the same time: jobs, and the spare that is being made. Other jobs wait in line, oldest first. Convex runs 8 scheduled functions at once (Free and Starter plans); on Professional, set 9, because the Fly.io organization runs at most 10 Sprites at once. |
| `SPARES` | 20 | Spare Sprites that sleep, ready for new chats (50 at most). `0`: none, and each new chat makes its own Sprite. |
| `BUDGET_HOURS` | 2 | Sandbox hours each day (UTC). |
| `DAILY_JOBS` | 300 | Answers each day. |
| `PER_HOUR` | 20 | Messages per visitor each hour. A visitor has one message in progress at a time. |
| `MAX_CHARS` | 2000 | Length of one message. |

A job runs for 3 minutes at most. Each job may log 3 feedback notes, and all jobs together may log 200 a day. An hour after a
visitor's last request, their chat, sandbox and Codex session are deleted. Feedback and traces stay, with no visitor id.

## When it cannot answer

The chat tells the visitor why, and when it can answer again, in their own time zone:

- **Offline:** the owner's ChatGPT login expired or was signed out. No job starts until the next sign-in.
- **Resting:** the owner's plan reached its usage limit. byoa ends the job with the code `usage-limit` and keeps it
  until the plan resets (Codex's own reset time, else 15 minutes); `agents.usageLimit` gives that time, and no job
  starts until then. A new sign-in also ends it. Jobs in line get the same answer.
- **Busy:** OpenAI refused for now (byoa's `rate-limited`): ask again in a minute.
- **Today's limits** (`BUDGET_HOURS`, `DAILY_JOBS`): back at midnight UTC. **The visitor's limit** (`PER_HOUR`): back an
  hour after their first message of the hour.
- **A full line** waits, and shows how many are ahead. A sandbox that does not start, a job over 3 minutes, and other
  Codex errors each get their own sentence.

While a job runs, the chat shows its steps: starting the sandbox and Codex (with a timer), "Sandbox ready in N s, starting
Codex now", then each command Codex runs. Each answer shows its time: in all, until the sandbox was ready, and Codex's.

## Traces

- **Convex, table `traces`, 90 days** (`TRACE_DAYS`): one row per answer with the question, the page, each tool call with
  its input and output (2000 characters each), the answer or why it failed, tokens, and the time of each step. `visitor`
  is a hash of the visitor id, the same for one chat. Read it in the dashboard or with `npx convex data traces`.
- **PostHog, LLM analytics, metadata only:** an `$ai_trace` per answer (its id is the Convex job id; latency, waiting,
  sandbox and Codex time, page, error, tool calls, lengths), an `$ai_generation` with the tokens, an `$ai_span` per tool
  call, `help_answer`, `help_refused` and `help_feedback`. The distinct id is a hash, with no person profile and no
  location lookup. A job that the sweep fails sends a trace with the error `timeout`.

## Run it

```sh
npm install
npm test            # the rules, on convex-test
npm run typecheck
npx convex deploy   # CONVEX_DEPLOY_KEY
```

The deployment needs `BYOA_KEY` (32 random bytes as base64) and `SPRITES_TOKEN` (a Sprites token of the Fly.io
organization). `GITHUB_CONNECTOR` (the connection id of the Sprites Custom API connector for GitHub) and `POSTHOG_KEY` are optional.

The connector: on GitHub, make a fine-grained token for madeyexz/byoa only, with Contents: Read-only and nothing else.
(Fly's own GitHub connector asks for read and write access to every repository, so it is not used.) In the Fly.io
dashboard, open the organization, then Sprites → Connectors → Add connection → **Custom API**: base URL
`https://api.github.com`, the token in the `Authorization` header with the prefix `Bearer`. On its page, under Access
Configuration, turn off **Allow all sprites**, turn on **Sprite Labels** with `byoa-app=byoa-help` (the label byoa gives
this app's Sprites), and save. Set its connection id as `GITHUB_CONNECTOR`.

To sign the owner in (again):

```sh
npx convex run agents:signIn        # prints OpenAI's page and a code
npx convex run agents:finishSignIn  # repeat while it says pending; it checks in and keeps the sign-in alive
```

Read the feedback in the Convex dashboard (table `feedback`), or with `npx convex data feedback`.

Apache-2.0.
