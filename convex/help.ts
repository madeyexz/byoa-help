// The help agent's rules, for strangers on the public site: what the page reads (view) and does (ask), and the limits
// that keep the owner's ChatGPT plan and the sandbox cost small:
// - at most MAX_SANDBOXES Sprites run at a time: the jobs, and the spare Sprite that is being made (spare.ts). Convex
//   runs 8 scheduled functions at once (Free and Starter plans), and the Fly.io organization runs at most 10 Sprites
//   at once and makes at most 10 a minute. The other jobs wait in line, first come first served, and the page shows
//   the line. A job whose Sprite Fly.io refused for that reason goes back
//   to its place in line (requeue); it does not fail;
// - at most BUDGET_HOURS of sandbox time and DAILY_JOBS answers each day (UTC); then no new question until the next day;
// - PER_HOUR messages for each visitor each hour, one at a time, each at most MAX_CHARS long;
// - an hour after a visitor's last request, their chat, its sandbox and its session are deleted (sweep). The feedback
//   that the agent logged stays; it has no visitor id.
// A visitor is a random id that the page keeps (128 bits): it is the only key to that visitor's chat.
import { ConvexError, v } from 'convex/values'
import { internal } from './_generated/api.js'
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server.js'
import { maxSprites, SPARE_WAIT_MS, spareWanted, sparesBeingMade, sparesFor } from './spare.ts'

const num = (k: string, d: number) => { const n = Number(process.env[k]); return process.env[k] && Number.isFinite(n) ? n : d }
const limits = () => ({
  max: maxSprites(), budgetHours: num('BUDGET_HOURS', 2), perDay: num('DAILY_JOBS', 300),
  perHour: num('PER_HOUR', 20), maxChars: num('MAX_CHARS', 2000),
})
/** A job's time limit (byoa's jobTimeoutMs); a Node action has 10 minutes. */
export const JOB_MS = 3 * 60_000
/** The most feedback notes one job may log, and all jobs in a day. */
export const FEEDBACK_PER_JOB = 3, FEEDBACK_PER_DAY = 200
const HOUR = 3_600_000, FORGET_MS = HOUR, STALE_JOB_MS = 6 * 60_000
/** A job that Fly.io had no place for goes back in line this many times at most (about 2 minutes), then fails. */
const REQUEUES = 12
/** How long the traces table keeps an answer. */
export const TRACE_DAYS = 90
// What the visitor reads when the help agent cannot answer, and why. `{time}` is a time that the page shows in the
// visitor's own time zone (`until`).
export const SAY = {
  offline: "I'm offline: the developer's ChatGPT sign-in, which I run on, has expired, and they need to sign me in again. Until then, the [docs](https://byoa.rippling.computer/docs) have the answers.",
  resting: "I'm resting: the developer's ChatGPT plan, which pays for my answers, reached its usage limit. I can answer again at {time}. Until then, the [docs](https://byoa.rippling.computer/docs) have the answers.",
  today: "I've answered all I can today: to keep this demo's cost small, I get 2 sandbox-hours and 300 answers a day. I'm back at {time}.",
  hour: "You've sent {n} messages in the last hour, the most for one visitor. You can ask again at {time}.",
}
const nextUtcDay = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime() }

export function checkVisitor(visitor: string) {
  if (!/^[0-9a-f]{32}$/.test(visitor)) throw new ConvexError('bad visitor id')
}
const today = () => new Date().toISOString().slice(0, 10)
const day = (ctx: QueryCtx) => ctx.db.query('days').withIndex('by_day', (q) => q.eq('day', today())).unique()

/** The jobs that run now, the jobs in line, and today's use. */
async function usage(ctx: QueryCtx) {
  const now = Date.now(), l = limits()
  const running = await ctx.db.query('jobs').withIndex('by_state', (q) => q.eq('state', 'running')).collect()
  const queued = await ctx.db.query('jobs').withIndex('by_state', (q) => q.eq('state', 'queued')).collect()
  const d = await day(ctx)
  const ms = (d?.ms ?? 0) + running.reduce((n, j) => n + now - (j.started ?? now), 0)
  const s = await ctx.db.query('status').first()
  const restingUntil = s?.restingUntil && s.restingUntil > now ? s.restingUntil : undefined
  // a spare Sprite that is being made has a place too
  const free = l.max - running.length - (await sparesBeingMade(ctx, now))
  return { ...l, used: running.length, free, queued, busy: ms >= l.budgetHours * HOUR || (d?.jobs ?? 0) >= l.perDay, offline: s?.offline ?? false, restingUntil }
}

async function addUsage(ctx: MutationCtx, ms: number, jobs: number) {
  const d = await day(ctx)
  if (d) await ctx.db.patch(d._id, { ms: d.ms + Math.max(0, ms), jobs: d.jobs + jobs })
  else await ctx.db.insert('days', { day: today(), ms: Math.max(0, ms), jobs })
}

async function seen(ctx: MutationCtx, visitor: string) {
  checkVisitor(visitor)
  const r = await ctx.db.query('visitors').withIndex('by_visitor', (q) => q.eq('visitor', visitor)).unique()
  if (r) await ctx.db.patch(r._id, { seen: Date.now() })
  else await ctx.db.insert('visitors', { visitor, at: Date.now(), seen: Date.now() })
}

/** Starts the jobs in line while places are free; a job's place is free again at endJob. It reads every job that runs
 *  or waits, so it runs in a transaction of its own (kick): a visitor's question (ask) and a job's end (endJob) read
 *  only their own rows, and many of them at the same time do not make each other start again. */
async function pump(ctx: MutationCtx) {
  const u = await usage(ctx), now = Date.now()
  let free = u.free
  // no job starts while the owner's plan cannot answer (setOffline, setResting fail the line instead)
  if (u.offline || u.restingUntil) return
  const spares = await sparesFor(ctx, now)
  for (const j of u.queued) {
    // back in line after Fly.io had no place: not before its time, and the jobs behind it do not wait for it
    if (j.notBefore && j.notBefore > now) continue
    if (free <= 0) break
    // a new chat (no answer yet, so no Sprite) gets a spare Sprite. With none ready, it waits in line for the next
    // one, and a follow-up behind it, which has its Sprite, does not wait for it
    let spare: string | undefined
    if (!spares.none && !(await ctx.db.query('jobs').withIndex('by_visitor', (q) => q.eq('visitor', j.visitor)).filter((q) => q.eq(q.field('state'), 'done')).first())) {
      const s = spares.ready.shift()
      if (s) { spare = s.sprite; await ctx.db.patch(s._id, { state: 'taken', at: now }) }
      else if (spares.flow || now - j.at < SPARE_WAIT_MS) continue
    }
    free--
    await ctx.db.patch(j._id, { state: 'running', started: now, spare })
    await ctx.scheduler.runAfter(0, internal.agents.runJob, { job: j._id })
  }
  // the places that are left are for new spare Sprites: for the chats that wait for one, or to have them ready
  if (free > 0 && await spareWanted(ctx, now)) await ctx.scheduler.runAfter(0, internal.agents.fillSpare, {})
}

// ---- what the page reads and does

/** The visitor's chat, the job that answers their last message (its place in line, its events), and the load. */
export const view = query({
  args: { visitor: v.string() },
  handler: async (ctx, { visitor }) => {
    checkVisitor(visitor)
    const u = await usage(ctx)
    const messages = await ctx.db.query('messages').withIndex('by_visitor', (q) => q.eq('visitor', visitor)).collect()
    const job = await ctx.db.query('jobs').withIndex('by_visitor', (q) => q.eq('visitor', visitor)).order('desc').first()
    const open = job && (job.state === 'queued' || job.state === 'running') ? job : null
    const events = open ? (await ctx.db.query('events').withIndex('by_job', (q) => q.eq('job', open._id)).collect()).map((r) => JSON.parse(r.e)) : []
    return {
      messages: messages.map((m) => ({ role: m.role, text: m.text, at: m.at, ok: m.ok, until: m.until, timing: m.timing })),
      job: open && { state: open.state, ahead: open.state === 'queued' ? u.queued.filter((j) => j.at < open.at).length : 0, started: open.started, events },
      // why the agent cannot answer now, if it cannot: what the page shows in place of the chips
      status: u.offline ? { text: SAY.offline } : u.restingUntil ? { text: SAY.resting, until: u.restingUntil } : u.busy ? { text: SAY.today, until: nextUtcDay() } : null,
      load: { running: u.used, max: u.max, queued: u.queued.length },
    }
  },
})

/** A message to the agent; a job answers it. Returns why the help agent refused it, if it did. */
export const ask = mutation({
  args: { visitor: v.string(), text: v.string(), page: v.optional(v.string()) },
  handler: async (ctx, a): Promise<{ error?: string; until?: number }> => {
    await seen(ctx, a.visitor)
    // not usage(): it reads every job, and ten visitors who ask at the same time would make each other's transaction
    // start again until Convex gives up. So the day's use here is without the jobs that run now.
    const text = a.text.trim(), l = limits(), d = await day(ctx), s = await ctx.db.query('status').first()
    const u = { ...l, offline: s?.offline ?? false, restingUntil: s?.restingUntil && s.restingUntil > Date.now() ? s.restingUntil : undefined, busy: (d?.ms ?? 0) >= l.budgetHours * HOUR || (d?.jobs ?? 0) >= l.perDay }
    if (!text) return { error: 'Write a question first.' }
    if (text.length > u.maxChars) return { error: `Please keep a message under ${u.maxChars} characters.` }
    if (u.offline) return refused(ctx, a.visitor, SAY.offline)
    if (u.restingUntil) return refused(ctx, a.visitor, SAY.resting, u.restingUntil)
    if (u.busy) return refused(ctx, a.visitor, SAY.today, nextUtcDay())
    const mine = await ctx.db.query('jobs').withIndex('by_visitor', (q) => q.eq('visitor', a.visitor).gt('at', Date.now() - HOUR)).collect()
    if (mine.some((j) => j.state === 'queued' || j.state === 'running')) return { error: 'The agent is still answering your last message.' }
    if (mine.length >= u.perHour) return refused(ctx, a.visitor, SAY.hour.replace('{n}', String(u.perHour)), Math.min(...mine.map((j) => j.at)) + HOUR)
    const page = a.page && /^\/[\w\-./#]{0,120}$/.test(a.page) ? a.page : undefined
    await ctx.db.insert('messages', { visitor: a.visitor, role: 'visitor', text, at: Date.now() })
    await ctx.db.insert('jobs', { visitor: a.visitor, text, page, state: 'queued', at: Date.now() })
    await ctx.scheduler.runAfter(0, internal.help.kick, {})
    return {}
  },
})

/** A new chat: the agent forgets the visitor's earlier messages. */
export const clear = mutation({
  args: { visitor: v.string() },
  handler: async (ctx, { visitor }) => {
    await seen(ctx, visitor)
    const open = await ctx.db.query('jobs').withIndex('by_visitor', (q) => q.eq('visitor', visitor)).order('desc').first()
    if (open && (open.state === 'queued' || open.state === 'running')) return { error: 'The agent is still answering your last message.' }
    await dropChat(ctx, visitor)
    await ctx.scheduler.runAfter(0, internal.agents.forget, { visitor, keepRows: true })
    return {}
  },
})

async function refused(ctx: MutationCtx, visitor: string, error: string, until?: number) {
  await ctx.scheduler.runAfter(0, internal.track.send, { visitor, event: 'help_refused', properties: { error } })
  return until ? { error, until } : { error }
}

// ---- for the actions (agents.ts) and byoa's proxy (lib.ts)

export const job = internalQuery({ args: { job: v.id('jobs') }, handler: (ctx, { job }) => ctx.db.get(job) })

export const event = internalMutation({
  args: { job: v.id('jobs'), n: v.number(), e: v.string() },
  handler: async (ctx, a) => { await ctx.db.insert('events', a) },
})

export const endJob = internalMutation({
  args: { job: v.id('jobs'), ok: v.boolean(), answer: v.string(), until: v.optional(v.number()), sandboxMs: v.optional(v.number()), codexMs: v.optional(v.number()) },
  // false when the sweep failed the job already, which then recorded it
  handler: async (ctx, a): Promise<boolean> => {
    const j = await ctx.db.get(a.job)
    if (!j || j.state !== 'running') return false
    const total = Date.now() - (j.started ?? j.at)
    await ctx.db.patch(a.job, { state: a.ok ? 'done' : 'failed', ended: Date.now() })
    await ctx.db.insert('messages', { visitor: j.visitor, role: 'agent', text: a.answer, at: Date.now(), ok: a.ok, until: a.until, timing: { total, sandbox: a.sandboxMs, codex: a.codexMs } })
    for (const e of await ctx.db.query('events').withIndex('by_job', (q) => q.eq('job', a.job)).collect()) await ctx.db.delete(e._id)
    await addUsage(ctx, Date.now() - (j.started ?? Date.now()), 1)
    await ctx.scheduler.runAfter(0, internal.help.kick, {})
    return true
  },
})

/** Fly.io had no place for the job's Sprite (10 run, or it made 10 in the last minute): the job goes back to its place
 *  in line and starts again in `afterMs`, and its place goes to another job meanwhile. False: the job is not in line
 *  again (it went back REQUEUES times, or the sweep failed it), so the action ends it as failed. */
export const requeue = internalMutation({
  args: { job: v.id('jobs'), afterMs: v.number() },
  handler: async (ctx, a): Promise<boolean> => {
    const j = await ctx.db.get(a.job), now = Date.now()
    if (!j || j.state !== 'running' || (j.tries ?? 0) >= REQUEUES) return false
    await ctx.db.patch(a.job, { state: 'queued', started: undefined, spare: undefined, tries: (j.tries ?? 0) + 1, notBefore: now + a.afterMs })
    for (const e of await ctx.db.query('events').withIndex('by_job', (q) => q.eq('job', a.job)).collect()) await ctx.db.delete(e._id)
    await addUsage(ctx, now - (j.started ?? now), 0)
    await ctx.scheduler.runAfter(a.afterMs + 100, internal.help.kick, {})
    // here, not in kick: this happens seldom, and the job's place goes to the next job in the same transaction
    await pump(ctx)
    return true
  },
})

/** Starts the jobs in line: after a question, after a job's end, and when a job's time has come (after requeue). */
export const kick = internalMutation({ args: {}, handler: async (ctx) => { await pump(ctx) } })

/** The trace of one answer (agents.runJob), or of a job that the sweep failed. */
export const trace = internalMutation({
  args: { trace: v.any() },
  handler: async (ctx, { trace }) => { await ctx.db.insert('traces', trace) },
})

/** log_feedback, from byoa's proxy: a note for byoa's maintainer, within the limits. */
export const logFeedback = internalMutation({
  args: { job: v.string(), kind: v.string(), text: v.string(), page: v.optional(v.string()), contact: v.optional(v.string()) },
  handler: async (ctx, a): Promise<string> => {
    const mine = await ctx.db.query('feedback').withIndex('by_job', (q) => q.eq('job', a.job)).collect()
    if (mine.length >= FEEDBACK_PER_JOB) throw new ConvexError('This chat message logged enough feedback already.')
    const todays = await ctx.db.query('feedback').withIndex('by_at', (q) => q.gt('at', Date.now() - 24 * HOUR)).take(FEEDBACK_PER_DAY)
    if (todays.length >= FEEDBACK_PER_DAY) throw new ConvexError('The feedback log is full for today. Ask the visitor to open a GitHub issue.')
    await ctx.db.insert('feedback', { ...a, at: Date.now() })
    await ctx.scheduler.runAfter(0, internal.track.send, { visitor: a.job, event: 'help_feedback', properties: { kind: a.kind, page: a.page } })
    return 'Logged. byoa\'s maintainer reads every note.'
  },
})

/** The jobs in line cannot run while the owner's plan cannot answer: each gets the reason as its answer. */
async function failLine(ctx: MutationCtx, text: string, until?: number) {
  for (const j of await ctx.db.query('jobs').withIndex('by_state', (q) => q.eq('state', 'queued')).collect()) {
    await ctx.db.patch(j._id, { state: 'failed', ended: Date.now() })
    await ctx.db.insert('messages', { visitor: j.visitor, role: 'agent', text, at: Date.now(), ok: false, until })
  }
}
async function setStatus(ctx: MutationCtx, p: { offline?: boolean; restingUntil?: number }) {
  const s = await ctx.db.query('status').first()
  if (s) await ctx.db.patch(s._id, { ...p, at: Date.now() })
  else await ctx.db.insert('status', { offline: false, ...p, at: Date.now() })
}

/** The owner's ChatGPT login works again (a sign-in, which also ends a rest), or stopped working (a job's error). */
export const setOffline = internalMutation({
  args: { offline: v.boolean() },
  handler: async (ctx, { offline }) => {
    await setStatus(ctx, offline ? { offline } : { offline, restingUntil: undefined })
    if (offline) await failLine(ctx, SAY.offline)
    else await pump(ctx)
  },
})

/** The owner's ChatGPT plan reached its usage limit, which resets at `until` (a job's error). */
export const setResting = internalMutation({
  args: { until: v.number() },
  handler: async (ctx, { until }) => {
    await setStatus(ctx, { restingUntil: until })
    await failLine(ctx, SAY.resting, until)
  },
})

async function dropChat(ctx: MutationCtx, visitor: string) {
  for (const m of await ctx.db.query('messages').withIndex('by_visitor', (q) => q.eq('visitor', visitor)).collect()) await ctx.db.delete(m._id)
  for (const j of await ctx.db.query('jobs').withIndex('by_visitor', (q) => q.eq('visitor', visitor)).collect()) {
    for (const e of await ctx.db.query('events').withIndex('by_job', (q) => q.eq('job', j._id)).collect()) await ctx.db.delete(e._id)
    if (j.state !== 'running' && j.state !== 'queued') await ctx.db.delete(j._id)
  }
}

/** Every minute (crons.ts): fails jobs whose action died, forgets visitors after an hour, starts the jobs in line, and
 *  has spare Sprites made when there are too few (pump, spare.ts). */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now()
    for (const j of await ctx.db.query('jobs').withIndex('by_state', (q) => q.eq('state', 'running')).collect()) {
      if ((j.started ?? now) > now - STALE_JOB_MS) continue
      await ctx.db.patch(j._id, { state: 'failed', ended: now })
      await ctx.db.insert('messages', { visitor: j.visitor, role: 'agent', text: "That took too long, and my job stopped. Please ask again.", at: now, ok: false })
      await addUsage(ctx, JOB_MS, 1)
      // the job's action died, so nothing else records it: a trace here and in PostHog
      await ctx.scheduler.runAfter(0, internal.track.timeout, { visitor: j.visitor, job: j._id, page: j.page, question: j.text, waited: (j.started ?? j.at) - j.at, total: now - (j.started ?? now) })
    }
    // traces older than TRACE_DAYS
    for (const t of await ctx.db.query('traces').withIndex('by_at', (q) => q.lt('at', now - TRACE_DAYS * 24 * HOUR)).take(200)) await ctx.db.delete(t._id)
    for (const r of await ctx.db.query('visitors').withIndex('by_seen', (q) => q.lt('seen', now - FORGET_MS)).take(20)) {
      // not again for 10 minutes, while the action runs (it deletes the visitor at the end)
      await ctx.db.patch(r._id, { seen: now - FORGET_MS + 10 * 60_000 })
      await ctx.scheduler.runAfter(0, internal.agents.forget, { visitor: r.visitor })
    }
    await pump(ctx)
  },
})

/** The last step of forgetting a visitor: their rows. The conversation and its sandbox are gone already. */
export const drop = internalMutation({
  args: { visitor: v.string() },
  handler: async (ctx, { visitor }) => {
    await dropChat(ctx, visitor)
    const r = await ctx.db.query('visitors').withIndex('by_visitor', (q) => q.eq('visitor', visitor)).unique()
    if (r) await ctx.db.delete(r._id)
  },
})
