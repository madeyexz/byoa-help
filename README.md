# byoa-help

The help agent in the corner of [byoa.rippling.computer](https://byoa.rippling.computer). A visitor asks a question, and Codex
answers it in an E2B sandbox, run by [byoa](https://github.com/madeyexz/byoa). Codex reads byoa's docs and code there, and it
can log the visitor's feedback, and the questions it could not answer, for byoa's maintainer. While the chat is closed, the robot
says so in a speech bubble.

- **Backend:** Convex (`convex/`). Jobs and the owner's sign-in run as Node actions (`agents.ts`). byoa's MCP proxy is an HTTP
  action (`http.ts`), and it serves the agent's one tool, `log_feedback`. The rules and limits are in `help.ts`, and the agent's
  instructions are in `prompt.ts`.
- **Chat:** `site/help.html` in madeyexz/byoa. The site's build adds it to every page, and it calls `help:view`, `help:ask` and
  `help:clear` through Convex's HTTP API.
- **Sandbox:** the E2B template `byoa-help` (`scripts/template.ts`). It is byoa's own template plus `rg` and a clone of
  madeyexz/byoa. The workflow `template.yml` rebuilds it each day. Each job is read-only (`access: 'read-only'`), so Codex can
  read files but cannot change them or reach the network.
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
| `MAX_SANDBOXES` | 5 | Jobs at the same time. Other jobs wait in line, oldest first. The mail demo uses the other 5 of the E2B account's 10. |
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
npm run template    # E2B_API_KEY: build the sandbox template
npx convex deploy   # CONVEX_DEPLOY_KEY
```

The deployment needs `BYOA_KEY` (32 random bytes as base64) and `E2B_API_KEY`. `POSTHOG_KEY` is optional.

To sign the owner in (again):

```sh
npx convex run agents:signIn        # prints OpenAI's page and a code
npx convex run agents:finishSignIn  # repeat while it says pending; it checks in and keeps the sign-in alive
```

Read the feedback in the Convex dashboard (table `feedback`), or with `npx convex data feedback`.

Apache-2.0.
