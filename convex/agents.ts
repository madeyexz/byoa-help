'use node'
// The help agent's byoa calls that need a sandbox, as Node actions: a job that answers one message, forgetting a
// visitor, and the owner's sign-in. help.ts decides whether a job may run.
import { createHash } from 'node:crypto'
import type { Sandbox, SandboxProvider } from '@madeyexz/byoa'
import { sprites } from '@madeyexz/byoa/sandbox/sprites'
import { v } from 'convex/values'
import { internal } from './_generated/api.js'
import type { Doc, Id } from './_generated/dataModel.js'
import { internalAction, type ActionCtx } from './_generated/server.js'
import { agentsFor, modelChoice, OWNER } from './lib.ts'
import { JOB_MS, SAY } from './help.ts'
import { AGENTS_MD, refresh } from './prompt.ts'
import { noPlace } from './noplace.ts'
import { PAUSE_MS, REST_MS, spriteSetup } from './spare.ts'

/** Each visitor's Sprite gets byoa's repository at main, and its commits, through the GitHub connector, and the Codex
 *  that byoa pins (prompt.ts). */
const newSprites = () => sprites({ init: spriteSetup() })
/** The label of a Sprite that fillSpare made: `byoa-spare=<this deployment>`, so that two deployments in one Fly.io
 *  organization do not delete each other's. */
const SPARE = `byoa-spare=${(process.env.CONVEX_CLOUD_URL ?? '').replace(/^https?:\/\//, '').split('.')[0] || '1'}`

/** A mutation that lost to other transactions too often (Convex's OptimisticConcurrencyControlFailure, when many jobs
 *  start or end at the same time) runs again a little later. */
async function sure<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await f() } catch (e) {
      if (i >= 4 || !/OptimisticConcurrencyControl|changed while this mutation was being run/.test((e as Error).message)) throw e
      await new Promise((r) => setTimeout(r, 100 + Math.random() * 300 * (i + 1)))
    }
  }
}

/** byoa's Sprites adapter, where a new chat's Sprite is a spare one (spare.ts): it had its setup already, so it only
 *  wakes and reads the repository again. `spare`: the one that help.pump gave the job. When that spare does not wake,
 *  the chat gets the next one, and after two of them a new Sprite. A sandbox that is not kept (the owner's sign-in,
 *  the list of models) needs no repository, and is a new Sprite. */
function sandbox(ctx: ActionCtx, spare?: string): SandboxProvider {
  const inner = newSprites()
  return {
    ...inner,
    async create(o) {
      for (let i = 0; i < 2 && o?.keep; i++) {
        const id: string | null = (i === 0 && spare) || (await sure(() => ctx.runMutation(internal.spare.take, {})))
        if (!id) break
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
          // a spare that is gone or does not answer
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
    const a = agentsFor(ctx, sandbox(ctx, j.spare))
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
    // Fly.io had no place for a new Sprite: the job goes back to its place in line, and the visitor sees the line
    if (ready === undefined && errors.some((e) => noPlace(e.message)) && (await sure(() => ctx.runMutation(internal.help.requeue, { job, afterMs: 10_000 })))) {
      console.log('job: no place at Fly.io, back in line', errors.at(-1)?.message.slice(0, 200))
      return
    }
    const ms = Date.now() - t0
    answer = (answer || last).trim()
    // a used-up plan: byoa keeps it until the plan resets (Codex's own time, else 15 minutes) and starts no job until then
    const rest = errors.some((e) => e.code === 'usage-limit') ? (await a.usageLimit(OWNER, 'codex').catch(() => undefined))?.until : undefined
    const failed = !ok || !answer ? failure(errors, ms, rest) : undefined
    if (failed?.why === 'offline') await ctx.runMutation(internal.help.setOffline, { offline: true })
    if (failed?.why === 'usage-limit') await ctx.runMutation(internal.help.setResting, { until: failed.until! })
    const recorded: boolean = await sure(() => ctx.runMutation(internal.help.endJob, {
      job, ok: !failed, answer: failed ? failed.text : clip(answer, 12_000), until: failed?.until,
      sandboxMs: ready, codexMs: ready === undefined ? undefined : ms - ready,
    }))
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

/** Deletes each spare Sprite at Fly.io that no row knows (spare.known) and that was made at a time that `stray` says
 *  is no one's. */
async function deleteStrays(ctx: ActionCtx, inner: SandboxProvider, stray: (made: number) => boolean): Promise<void> {
  const all: { name: string; labels?: string[]; created_at: string }[] = []
  for (let token: string | undefined, i = 0; i < 20; i++) {
    const res = await fetch(`https://api.sprites.dev/v1/sprites?prefix=byoa-&max_results=500${token ? `&continuation_token=${encodeURIComponent(token)}` : ''}`, { headers: { Authorization: `Bearer ${process.env.SPRITES_TOKEN}` }, signal: AbortSignal.timeout(60_000) })
    // without the whole list, a Sprite of a row could look gone
    if (!res.ok) return
    const page = (await res.json()) as { sprites?: typeof all; has_more?: boolean; next_continuation_token?: string }
    all.push(...(page.sprites ?? []))
    token = page.has_more ? page.next_continuation_token : undefined
    if (!token) break
    if (i === 19) return
  }
  const known: string[] = await ctx.runMutation(internal.spare.known, { alive: all.map((x) => x.name) })
  for (const x of all) {
    if (x.labels?.includes(SPARE) && !known.includes(x.name) && stray(Date.parse(x.created_at))) await inner.destroy(x.name).catch(() => {})
  }
}

/** A new Sprite's setup takes 10 to 15 s. Some new Sprites have a disk at Fly.io that gives errors or is very slow
 *  (their setup, which ends with `sync`, then took 1 to 3 minutes at 3 MB/s; measured 2026-11-28), and jobs on them
 *  failed. So a spare whose setup is not done after this long is deleted, and the next try makes another. */
const SETUP_MS = 45_000

/** Makes one spare Sprite when there are too few (help.pump asks for it: after a new chat took one, after each job, and
 *  every minute), and deletes the Sprites of spares that are too old. With that one made, it has the pump ask for the
 *  next. Then it deletes each spare Sprite at Fly.io that no row knows. */
export const fillSpare = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    const inner = newSprites()
    const began = Date.now()
    const { row, old }: { row: Id<'spares'> | null; old: string[] } = await sure(() => ctx.runMutation(internal.spare.begin, {}))
    for (const id of old) await inner.destroy(id).catch((e) => console.error('spare: old', (e as Error).message))
    if (!row) return
    let s: Sandbox
    try {
      const [key, value] = SPARE.split('=') as [string, string]
      s = await Promise.race([
        inner.create({ labels: { 'byoa-app': 'byoa-help', [key]: value }, keep: true, timeoutMs: 2 * 60_000 }),
        new Promise<never>((_, no) => setTimeout(() => no(new Error(`spare: the Sprite's setup took more than ${SETUP_MS / 1000} s`)), SETUP_MS)),
      ])
    } catch (e) {
      const refused = noPlace((e as Error).message)
      // the Sprite that was too slow is still at its setup, and loads the disks for the next one: it goes now. Before
      // the row goes, so that no other spare Sprite is as new as this one
      if (!refused) await deleteStrays(ctx, inner, (made) => made > began - 10_000).catch(() => {})
      await ctx.runMutation(internal.spare.failed, { row, refused })
      // no place at Fly.io now: help.pump asks again, within a minute
      if (refused) { console.log('spare: no place at Fly.io now'); return }
      // a new Sprite that failed in its setup, or was too slow: the next try is soon, not at the next minute
      await ctx.scheduler.runAfter(5000, internal.help.kick, {})
      throw e
    }
    const id = s.id
    if (!(await ctx.runMutation(internal.spare.ready, { row, sprite: id }))) { await inner.destroy(id); return }
    // a chat that waits for this one gets it now, awake, and the next one is made
    await ctx.runMutation(internal.help.kick, {})
    // no chat took it: it sleeps, with its files, until one does. While it goes to sleep, none takes it (spare.rest):
    // a Sprite that had to wake at that moment did not answer
    if (await ctx.runMutation(internal.spare.rest, { row })) {
      await s.pause().catch(() => {})
      // the next spare after the pause, and a chat can get this one after its rest
      await ctx.scheduler.runAfter(PAUSE_MS + 500, internal.help.kick, {})
      await ctx.scheduler.runAfter(REST_MS + 500, internal.help.kick, {})
    }

    // an action that died after it made a Sprite left it with no row: after 10 minutes, it is no one's
    await deleteStrays(ctx, inner, (made) => made < Date.now() - 10 * 60_000)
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
