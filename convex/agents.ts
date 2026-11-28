'use node'
// The help agent's byoa calls that need a sandbox, as Node actions: a job that answers one message, forgetting a
// visitor, and the owner's sign-in. help.ts decides whether a job may run.
import { createHash } from 'node:crypto'
import type { SandboxProvider } from '@madeyexz/byoa'
import { sprites } from '@madeyexz/byoa/sandbox/sprites'
import { v } from 'convex/values'
import { internal } from './_generated/api.js'
import type { Doc, Id } from './_generated/dataModel.js'
import { internalAction, type ActionCtx } from './_generated/server.js'
import { agentsFor, modelChoice, OWNER } from './lib.ts'
import { JOB_MS, SAY } from './help.ts'
import { AGENTS_MD, refresh } from './prompt.ts'
import { spriteSetup } from './spare.ts'

/** Each visitor's Sprite gets byoa's repository at main, and its commits, through the GitHub connector, and the Codex
 *  that byoa pins (prompt.ts). */
const newSprites = () => sprites({ init: spriteSetup() })
/** The label of a Sprite that fillSpare made. */
const SPARE = 'byoa-spare'

/** byoa's Sprites adapter, where a new chat's Sprite is the spare one when there is one (spare.ts): it had its setup
 *  already, so it only wakes and reads the repository again. A sandbox that is not kept (the owner's sign-in, the list
 *  of models) needs no repository, and is a new Sprite. */
function sandbox(ctx: ActionCtx): SandboxProvider {
  const inner = newSprites()
  return {
    ...inner,
    async create(o) {
      const id: string | null = o?.keep ? await ctx.runMutation(internal.spare.take, {}) : null
      if (id) {
        try {
          const s = await inner.resume(id, { timeoutMs: o?.timeoutMs })
          // the repository again, while byoa prepares the job (about 1.5 s); byoa sets the sandbox's time just before
          // it starts Codex, and that waits for this, so Codex never reads a repository that changes
          const fresh = s.run(refresh(process.env.GITHUB_CONNECTOR), { timeoutMs: 30_000 }).then(
            (r) => { if (r.exitCode !== 0) console.error('spare: the repository is the one from its setup', r.stderr.slice(-300)) },
            (e) => console.error('spare: the repository is the one from its setup', (e as Error).message),
          )
          return { ...s, setTimeout: async (ms: number) => { await fresh; await s.setTimeout?.(ms) } }
        } catch (e) {
          // a spare that is gone or does not answer: a new Sprite, as with no spare
          console.error('spare', (e as Error).message)
          await inner.destroy(id).catch(() => {})
        }
      }
      return inner.create(o)
    },
  }
}
const agents = (ctx: ActionCtx) => agentsFor(ctx, sandbox(ctx))
/** A visitor's conversation id: a hash, so the visitor id (the key to their chat) is not in byoa's keys or Sprites. */
const conversation = (visitor: string) => createHash('sha256').update(`byoa-help:${visitor}`).digest('hex').slice(0, 32)
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s)

/** What the page shows while the agent works: what it reads and runs, and its words, clipped, each with its time in
 *  ms since the job started (`t`). Tool output stays here. `start`: byoa has the sandbox ready and starts Codex. */
function forPage(e: any, t: number): unknown | undefined {
  if (e.type === 'tool_call') return { type: e.type, t, name: e.name, server: e.server, input: clip(JSON.stringify(e.input ?? ''), 300) }
  if (e.type === 'text') return { type: e.type, t, text: clip(e.text, 2000) }
  if (e.type === 'start') return { type: e.type, t, resumed: !!e.resumed }
  if (e.type === 'error') return { type: e.type, t, ...(e.code ? { code: e.code } : {}) }
}

/** What the visitor reads when the job failed, and why; `until` for a {time} in it. `rest`: when byoa runs the
 *  owner's jobs again after a used-up plan (agents.usageLimit). */
function failure(errors: { code?: string; message: string }[], ms: number, rest?: number): { text: string; until?: number; why: string } {
  if (errors.some((e) => e.code === 'signed-out' || e.code === 'expired')) return { text: SAY.offline, why: 'offline' }
  if (errors.some((e) => e.code === 'usage-limit')) return { text: SAY.resting, until: rest ?? Date.now() + 15 * 60_000, why: 'usage-limit' }
  if (errors.some((e) => e.code === 'rate-limited')) return { text: "OpenAI is busy or refused for now (too many requests). Please ask again in a minute.", why: 'rate-limited' }
  if (ms >= JOB_MS - 5_000) return { text: "That took longer than my 3-minute limit, so I stopped. Please try a narrower question.", why: 'timeout' }
  if (errors.some((e) => e.code === 'sandbox')) return { text: "I couldn't get my sandbox running: the sandbox service is full or had an error. Please ask again in a minute.", why: 'sandbox' }
  const m = errors.at(-1)?.message
  return { text: `Something went wrong while I worked on that${m ? ` (${clip(m.replace(/\s+/g, ' '), 160)})` : ''}. Please ask again.`, why: 'harness' }
}

/** One job that help.pump started: Codex answers the visitor's message in their conversation, read-only, with
 *  log_feedback as its only tool. */
export const runJob = internalAction({
  args: { job: v.id('jobs') },
  handler: async (ctx, { job }): Promise<void> => {
    const j: Doc<'jobs'> | null = await ctx.runQuery(internal.help.job, { job })
    if (!j || j.state !== 'running') return
    let n = 0, ok = false, answer = '', last = '', usage: any, ready: number | undefined, resumed: boolean | undefined
    const errors: { code?: string; message: string }[] = []
    const a = agents(ctx)
    // the trace's steps: each tool call, with its result when it comes
    const steps: { t: number; name: string; server?: string; input: string; ok?: boolean; output?: string; ms?: number }[] = []
    const calls = new Map<string, (typeof steps)[number]>()
    const t0 = j.started ?? Date.now()
    const task = `${j.page ? `(The visitor is on ${j.page}.)\n\n` : ''}${j.text}`
    try {
      for await (const e of a.run(OWNER, { harness: 'codex', task, conversation: conversation(j.visitor), mcp: ['help'], access: 'read-only', setup: { agentsMd: AGENTS_MD } })) {
        const t = Date.now() - t0
        if (e.type === 'start') { ready = t; resumed = e.resumed }
        if (e.type === 'tool_call') { const s = { t, name: e.name, server: e.server, input: clip(typeof e.input === 'string' ? e.input : JSON.stringify(e.input ?? ''), 2000) }; steps.push(s); calls.set(e.id, s) }
        if (e.type === 'tool_result') { const s = calls.get(e.id); if (s) Object.assign(s, { ok: e.ok, output: clip(e.output, 2000), ms: t - s.t }) }
        const p = forPage(e, t)
        if (p) await ctx.runMutation(internal.help.event, { job, n: n++, e: JSON.stringify(p) })
        if (e.type === 'text') last = e.text
        if (e.type === 'error') errors.push({ code: e.code, message: e.message })
        if (e.type === 'end') { ok = e.ok; answer = e.result ?? ''; usage = e.usage; if (!e.ok && e.result) errors.push({ message: e.result }) }
      }
    } catch (e) {
      errors.push({ code: 'sandbox', message: (e as Error).message })
      console.error('job', (e as Error).message)
    }
    const ms = Date.now() - t0
    answer = (answer || last).trim()
    // a used-up plan: byoa keeps it until the plan resets (Codex's own time, else 15 minutes) and starts no job until then
    const rest = errors.some((e) => e.code === 'usage-limit') ? (await a.usageLimit(OWNER, 'codex').catch(() => undefined))?.until : undefined
    const failed = !ok || !answer ? failure(errors, ms, rest) : undefined
    if (failed?.why === 'offline') await ctx.runMutation(internal.help.setOffline, { offline: true })
    if (failed?.why === 'usage-limit') await ctx.runMutation(internal.help.setResting, { until: failed.until! })
    const recorded: boolean = await ctx.runMutation(internal.help.endJob, {
      job, ok: !failed, answer: failed ? failed.text : clip(answer, 12_000), until: failed?.until,
      sandboxMs: ready, codexMs: ready === undefined ? undefined : ms - ready,
    })
    if (recorded) {
      const trace = {
        at: Date.now(), visitor: conversation(j.visitor), page: j.page, question: j.text, answer: clip(answer || failed?.text || '', 12_000), ok: !failed,
        failure: failed?.why, error: failed ? clip(errors.at(-1)?.message ?? '', 2000) : undefined, resumed, ...modelChoice(), steps,
        usage: usage ? { input: usage.input, output: usage.output, cached: usage.cached } : undefined,
        timing: { waited: t0 - j.at, total: ms, sandbox: ready, codex: ready === undefined ? undefined : ms - ready },
      }
      await ctx.runMutation(internal.help.trace, { trace })
      await ctx.scheduler.runAfter(0, internal.track.trace, { visitor: j.visitor, job, trace })
    }
    await ctx.scheduler.runAfter(0, internal.track.send, { visitor: j.visitor, event: 'help_answer', properties: {
      ok: !failed, failure: failed?.why, error: failed ? clip(errors.at(-1)?.message ?? '', 300) : undefined, page: j.page,
      seconds: Math.round(ms / 1000), sandboxSeconds: ready === undefined ? undefined : Math.round(ready / 100) / 10,
      codexSeconds: ready === undefined ? undefined : Math.round((ms - ready) / 100) / 10, waitedSeconds: Math.round((t0 - j.at) / 1000), usage,
    } })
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

/** Makes the spare Sprite when there is none (after a new chat took it, and from help.sweep every minute), and deletes
 *  the Sprites of spares that are too old. Then it deletes each spare Sprite at Fly.io that no row knows. */
export const fillSpare = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    const inner = newSprites()
    const { row, old }: { row: Id<'spares'> | null; old: string[] } = await ctx.runMutation(internal.spare.begin, {})
    for (const id of old) await inner.destroy(id).catch((e) => console.error('spare: old', (e as Error).message))
    if (!row) return
    let id: string
    try {
      const s = await inner.create({ labels: { 'byoa-app': 'byoa-help', [SPARE]: '1' }, keep: true, timeoutMs: 2 * 60_000 })
      id = s.id
      // it sleeps now, with its files, until a chat takes it
      await s.pause().catch(() => {})
    } catch (e) {
      await ctx.runMutation(internal.spare.failed, { row })
      throw e
    }
    if (!(await ctx.runMutation(internal.spare.ready, { row, sprite: id }))) { await inner.destroy(id); return }

    // an action that died after it made a Sprite left it with no row: after 10 minutes, it is no one's
    const res = await fetch('https://api.sprites.dev/v1/sprites?prefix=byoa-&max_results=500', { headers: { Authorization: `Bearer ${process.env.SPRITES_TOKEN}` }, signal: AbortSignal.timeout(60_000) })
    if (!res.ok) return
    const all = ((await res.json()) as { sprites?: { name: string; labels?: string[]; created_at: string }[] }).sprites ?? []
    const known: string[] = await ctx.runMutation(internal.spare.known, { alive: all.map((x) => x.name) })
    for (const x of all) {
      if (x.labels?.includes(`${SPARE}=1`) && !known.includes(x.name) && Date.parse(x.created_at) < Date.now() - 10 * 60_000) await inner.destroy(x.name).catch(() => {})
    }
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
