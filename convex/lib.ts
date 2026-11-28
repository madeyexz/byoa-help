// byoa for the help agent: one `agents` object for each action or HTTP action, with byoa's state in this deployment
// (convexStore) and the agent's one tool, log_feedback. The Node actions (agents.ts) give it the Sprites sandbox; byoa's
// proxy (http.ts) needs no sandbox.
// Every visitor's chat runs on the owner's ChatGPT plan: one byoa user (OWNER), signed in to Codex once with
// `codex login --device-auth` (admin.ts). Each visitor's chat is a byoa conversation, with its own kept sandbox.
import { createAgents, type Agents, type SandboxProvider } from '@madeyexz/byoa'
import { convexStore } from '@madeyexz/byoa/store/convex'
import { ConvexError } from 'convex/values'
import { internal } from './_generated/api.js'
import type { ActionCtx } from './_generated/server.js'
import { JOB_MS } from './help.ts'
import { FEEDBACK_TOOL, KINDS } from './prompt.ts'

/** The model and effort of every job: MODEL and EFFORT on the deployment, else gpt-6-luna at low effort. */
export const modelChoice = () => ({ model: process.env.MODEL || 'gpt-6-luna', effort: process.env.EFFORT || 'low' })

/** The byoa user whose ChatGPT login every job uses. */
export const OWNER = 'owner'

const str = (x: unknown, n: number) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, n) : undefined)

export function agentsFor(ctx: Pick<ActionCtx, 'runQuery' | 'runMutation'>, sandbox: SandboxProvider): Agents {
  const site = process.env.CONVEX_SITE_URL!
  const key = process.env.BYOA_KEY
  if (!key) throw new Error('Set BYOA_KEY on the deployment: 32 random bytes as base64')
  return createAgents({
    app: 'byoa-help',
    sandbox,
    store: convexStore(ctx, internal.byoa),
    encryptionKey: key,
    proxyUrl: `${site}/byoa/mcp`,
    oauth: { redirectUrl: `${site}/byoa/callback`, clientName: 'byoa help agent' },
    jobTimeoutMs: JOB_MS,
    models: { codex: modelChoice() },
    // one job of a visitor at a time (help.ask), so a job never waits long for its conversation's sandbox
    waitMs: 60_000,
    tools: {
      help: {
        log_feedback: {
          ...FEEDBACK_TOOL,
          run: (a, { job }): Promise<string> => {
            const text = str(a.text, 2000)
            if (!text) throw new ConvexError('text: the feedback, please')
            return ctx.runMutation(internal.help.logFeedback, {
              job, text, kind: KINDS.includes(a.kind) ? a.kind : 'other', page: str(a.page, 200), contact: str(a.contact, 200),
            })
          },
        },
      },
    },
  })
}
