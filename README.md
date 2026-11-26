# byoa-help

The help agent in the corner of [byoa.rippling.computer](https://byoa.rippling.computer). A visitor asks a question, and Codex
answers it in an E2B sandbox, run by [byoa](https://github.com/madeyexz/byoa). Codex reads byoa's docs and code there, and it
can log the visitor's feedback for byoa's maintainer.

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
visitor's last request, their chat, sandbox and Codex session are deleted. Feedback stays, with no visitor id. When the
owner's login stops working, the chat says that it is offline until the next sign-in.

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
