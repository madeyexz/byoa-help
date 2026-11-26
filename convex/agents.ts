'use node'
// The help agent's byoa calls that need a sandbox, as Node actions (the E2B SDK needs Node): a job that answers one
// message, forgetting a visitor, and the owner's sign-in. help.ts decides whether a job may run.
import { createHash } from 'node:crypto'
import { e2b } from '@madeyexz/byoa/sandbox/e2b'
import { v } from 'convex/values'
import { internal } from './_generated/api.js'
import type { Doc } from './_generated/dataModel.js'
import { internalAction, type ActionCtx } from './_generated/server.js'
import { agentsFor, OWNER } from './lib.ts'
import { AGENTS_MD } from './prompt.ts'

/** The template with byoa's repository in it (scripts/template.ts). */
const sandbox = () => e2b({ template: process.env.E2B_TEMPLATE || 'byoa-help' })
const agents = (ctx: ActionCtx) => agentsFor(ctx, sandbox())
/** A visitor's conversation id: a hash, so the visitor id (the key to their chat) is not in byoa's keys or E2B. */
const conversation = (visitor: string) => createHash('sha256').update(`byoa-help:${visitor}`).digest('hex').slice(0, 32)
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)
const OFFLINE = 'The help agent is offline right now. The docs have the answers too: https://byoa.rippling.computer/docs'

/** What the page shows while the agent works: what it reads and runs, and its words, clipped. Tool output stays here. */
function forPage(e: any): unknown | undefined {
  if (e.type === 'tool_call') return { type: e.type, name: e.name, server: e.server, input: clip(JSON.stringify(e.input ?? ''), 300) }
  if (e.type === 'text') return { type: e.type, text: clip(e.text, 2000) }
  if (e.type === 'start' || e.type === 'error') return { type: e.type, ...(e.message ? { message: clip(e.message, 300) } : {}) }
}

/** One job that help.pump started: Codex answers the visitor's message in their conversation, read-only, with
 *  log_feedback as its only tool. */
export const runJob = internalAction({
  args: { job: v.id('jobs') },
  handler: async (ctx, { job }): Promise<void> => {
    const j: Doc<'jobs'> | null = await ctx.runQuery(internal.help.job, { job })
    if (!j || j.state !== 'running') return
    let n = 0, ok = false, answer = '', last = '', offline = false, usage: unknown
    const task = `${j.page ? `(The visitor is on ${j.page}.)\n\n` : ''}${j.text}`
    try {
      for await (const e of agents(ctx).run(OWNER, { harness: 'codex', task, conversation: conversation(j.visitor), mcp: ['help'], access: 'read-only', setup: { agentsMd: AGENTS_MD } })) {
        const p = forPage(e)
        if (p) await ctx.runMutation(internal.help.event, { job, n: n++, e: JSON.stringify(p) })
        if (e.type === 'text') last = e.text
        if (e.type === 'error' && (e.code === 'signed-out' || e.code === 'expired')) offline = true
        if (e.type === 'end') { ok = e.ok; answer = e.result ?? ''; usage = e.usage }
      }
    } catch (e) {
      console.error('job', (e as Error).message)
    }
    if (offline) await ctx.runMutation(internal.help.setOffline, { offline: true })
    answer = (answer || last).trim()
    if (!ok || !answer) answer = offline ? OFFLINE : 'Sorry, something went wrong while I worked on that. Please ask again.'
    await ctx.runMutation(internal.help.endJob, { job, ok: ok && !offline, answer: clip(answer, 12_000) })
    await ctx.scheduler.runAfter(0, internal.track.send, { visitor: j.visitor, event: 'help_answer', properties: { ok, offline, page: j.page, seconds: Math.round((Date.now() - (j.started ?? j.at)) / 1000), waitedSeconds: Math.round(((j.started ?? j.at) - j.at) / 1000), usage } })
  },
})

/** An hour after the visitor's last request, or a new chat: deletes their conversation (its sandbox, session and
 *  transcript), then their rows. */
export const forget = internalAction({
  args: { visitor: v.string(), keepRows: v.optional(v.boolean()) },
  handler: async (ctx, { visitor, keepRows }): Promise<void> => {
    await agents(ctx).deleteConversation(OWNER, conversation(visitor)).catch((e) => console.error('forget', (e as Error).message))
    if (!keepRows) await ctx.runMutation(internal.help.drop, { visitor })
  },
})

// ---- the owner's sign-in, from the CLI (`npx convex run agents:signIn`, then `agents:finishSignIn` until it is not
// pending). It is Codex's own device-code sign-in on OpenAI's page.

export const signIn = internalAction({
  args: {},
  handler: async (ctx): Promise<{ url: string; code?: string }> => {
    const s = await agents(ctx).connectLogin(OWNER, 'codex')
    return { url: s.url, code: s.code }
  },
})

export const finishSignIn = internalAction({
  args: {},
  handler: async (ctx): Promise<{ state: string; error?: string }> => {
    const r = await agents(ctx).finishLogin(OWNER, 'codex', { waitMs: 60_000 })
    if (r.state === 'signed-in') await ctx.runMutation(internal.help.setOffline, { offline: false })
    return r
  },
})

export const loginState = internalAction({ args: {}, handler: async (ctx): Promise<string> => agents(ctx).loginState(OWNER, 'codex') })

/** The models that the owner's plan has in Codex, to check MODEL and EFFORT. */
export const models = internalAction({ args: {}, handler: async (ctx): Promise<unknown> => agents(ctx).listModels(OWNER, 'codex') })
