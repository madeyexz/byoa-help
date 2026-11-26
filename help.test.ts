// The help agent's rules (convex/help.ts) on convex-test, Convex's mock backend: the limits that keep a public agent's
// cost small, on the owner's plan. The actions that run byoa (convex/agents.ts) are stand-ins here; the real ones are
// checked on the deployment.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { anyApi, internalActionGeneric } from 'convex/server'
import { convexTest } from 'convex-test'
import schema from './convex/schema.ts'

const api = anyApi as any, internal = anyApi as any
const scheduled: string[] = []
const stub = (name: string) => internalActionGeneric({ handler: async (_ctx: unknown, a: any) => { scheduled.push(`${name} ${a.visitor ?? a.job}`) } })
const modules = {
  '/convex/_generated/api.js': () => import('./convex/_generated/api.js'),
  '/convex/help.ts': () => import('./convex/help.ts'),
  '/convex/track.ts': () => import('./convex/track.ts'),
  '/convex/limit.ts': () => import('./convex/limit.ts'),
  '/convex/agents.ts': async () => ({ runJob: stub('runJob'), forget: stub('forget') }),
}
const A = 'a'.repeat(32), B = 'b'.repeat(32), C = 'c'.repeat(32)
const view = (t: any, visitor: string) => t.query(api.help.view, { visitor })
const jobOf = async (t: any, visitor: string) => t.run((ctx: any) => ctx.db.query('jobs').withIndex('by_visitor', (q: any) => q.eq('visitor', visitor)).order('desc').first())

test('jobs wait in line, one message of a visitor at a time, and the answer ends the chat turn', async () => {
  process.env.MAX_SANDBOXES = '2'
  delete process.env.POSTHOG_KEY
  const t = convexTest(schema, modules)

  for (const v of [A, B, C]) assert.deepEqual(await t.mutation(api.help.ask, { visitor: v, text: 'What is byoa?', page: '/docs' }), {})
  assert.deepEqual([(await view(t, A)).job.state, (await view(t, B)).job.state], ['running', 'running'])
  assert.deepEqual([(await view(t, C)).job.state, (await view(t, C)).job.ahead], ['queued', 0])
  assert.equal((await view(t, C)).load.queued, 1)
  assert.match((await t.mutation(api.help.ask, { visitor: A, text: 'and?' })).error, /still answering/)

  // A's answer frees a place: C's job runs, and A sees the answer, not a job
  await t.mutation(internal.help.endJob, { job: (await jobOf(t, A))._id, ok: true, answer: 'A library.' })
  assert.equal((await view(t, C)).job.state, 'running')
  const a = await view(t, A)
  assert.equal(a.job, null)
  assert.deepEqual(a.messages.map((m: any) => [m.role, m.text]), [['visitor', 'What is byoa?'], ['agent', 'A library.']])
  // B sees only B's chat
  assert.deepEqual((await view(t, B)).messages.map((m: any) => m.role), ['visitor'])
  // a page that is not a path of the site does not reach the agent
  await t.mutation(api.help.ask, { visitor: A, text: 'x', page: 'javascript:alert(1)' })
  assert.equal((await jobOf(t, A)).page, undefined)
})

test('the limits: message length, messages an hour, answers a day, and the owner\'s login', async () => {
  process.env.MAX_SANDBOXES = '5'
  process.env.PER_HOUR = '2'
  process.env.DAILY_JOBS = '3'
  process.env.MAX_CHARS = '10'
  const t = convexTest(schema, modules)
  const end = async (v: string) => t.mutation(internal.help.endJob, { job: (await jobOf(t, v))._id, ok: true, answer: 'ok' })

  assert.match((await t.mutation(api.help.ask, { visitor: A, text: 'x'.repeat(11) })).error, /under 10/)
  assert.match((await t.mutation(api.help.ask, { visitor: A, text: '   ' })).error, /question/)
  await t.mutation(api.help.ask, { visitor: A, text: 'one' }); await end(A)
  await t.mutation(api.help.ask, { visitor: A, text: 'two' }); await end(A)
  const first = ((await t.run((ctx: any) => ctx.db.query('jobs').collect())) as any[])[0].at
  const hour = await t.mutation(api.help.ask, { visitor: A, text: 'three' })
  assert.match(hour.error, /2 messages in the last hour.*\{time\}/)
  assert.equal(hour.until, first + 3_600_000)

  // the day's third answer uses up the day, for every visitor
  await t.mutation(api.help.ask, { visitor: B, text: 'one' }); await end(B)
  const today = await t.mutation(api.help.ask, { visitor: C, text: 'one' })
  assert.match(today.error, /all I can today/)
  const midnight = new Date(); midnight.setUTCHours(24, 0, 0, 0)
  assert.equal(today.until, midnight.getTime())
  assert.match((await view(t, C)).status.text, /all I can today/)

  // a new day; the owner's login stops working: no new question until a sign-in
  await t.run(async (ctx: any) => { for (const d of await ctx.db.query('days').collect()) await ctx.db.delete(d._id) })
  await t.mutation(internal.help.setOffline, { offline: true })
  assert.match((await t.mutation(api.help.ask, { visitor: C, text: 'one' })).error, /offline/)
  await t.mutation(internal.help.setOffline, { offline: false })
  assert.deepEqual(await t.mutation(api.help.ask, { visitor: C, text: 'one' }), {})
  for (const k of ['PER_HOUR', 'DAILY_JOBS', 'MAX_CHARS']) delete process.env[k]
})

test('a used-up plan: the agent rests until the reset, the line gets the reason, and no job starts', async () => {
  process.env.MAX_SANDBOXES = '1'
  const t = convexTest(schema, modules)
  await t.mutation(api.help.ask, { visitor: A, text: 'one' })
  await t.mutation(api.help.ask, { visitor: B, text: 'two' })
  assert.equal((await view(t, B)).job.state, 'queued')
  const until = Date.now() + 2 * 3_600_000
  await t.mutation(internal.help.setResting, { until })
  // B waited in line: its answer is the reason, with the reset time
  const b = await view(t, B)
  assert.equal(b.job, null)
  assert.deepEqual([b.messages.at(-1).ok, b.messages.at(-1).until], [false, until])
  assert.match(b.messages.at(-1).text, /usage limit.*\{time\}/)
  const c = await t.mutation(api.help.ask, { visitor: C, text: 'three' })
  assert.match(c.error, /resting/)
  assert.equal(c.until, until)
  assert.deepEqual((await view(t, C)).status, { text: c.error, until })
  // a new sign-in ends the rest
  await t.mutation(internal.help.setOffline, { offline: false })
  assert.equal((await view(t, C)).status, null)
  assert.deepEqual(await t.mutation(api.help.ask, { visitor: C, text: 'three' }), {})
  delete process.env.MAX_SANDBOXES
})

test('the reset time from Codex\'s usage-limit text, in UTC', async () => {
  const { resetTime, USAGE_LIMIT } = await import('./convex/limit.ts')
  const now = Date.UTC(2026, 10, 26, 16, 0)
  const text = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again at Nov 27th, 2026 3:05 PM."
  assert.ok(USAGE_LIMIT.test(text))
  assert.equal(resetTime(text, now), Date.UTC(2026, 10, 27, 15, 5))
  // a time that passed today is tomorrow's; 12 AM is midnight; a 24-hour time works too
  assert.equal(resetTime("You've hit your usage limit. Try again at 3:05 PM.", now), Date.UTC(2026, 10, 27, 15, 5))
  assert.equal(resetTime("You've hit your usage limit, try again at 12:30 AM.", now), Date.UTC(2026, 10, 27, 0, 30))
  assert.equal(resetTime("You've hit your usage limit. Try again at 17:45.", now), Date.UTC(2026, 10, 26, 17, 45))
  // no time it can read: 30 minutes
  assert.equal(resetTime("You've hit your usage limit.", now), now + 30 * 60_000)
  assert.ok(!USAGE_LIMIT.test('rate limit exceeded: retry'))
})

test('feedback: a few notes a job, kept when the visitor is forgotten', async () => {
  const t = convexTest(schema, modules)
  await t.mutation(api.help.ask, { visitor: A, text: 'the docs on MCP confused me' })
  for (let i = 0; i < 3; i++) assert.match(await t.mutation(internal.help.logFeedback, { job: 'j1', kind: 'docs', text: `note ${i}` }), /Logged/)
  await assert.rejects(t.mutation(internal.help.logFeedback, { job: 'j1', kind: 'docs', text: 'one too many' }), /enough feedback/)
  assert.match(await t.mutation(internal.help.logFeedback, { job: 'j2', kind: 'bug', text: 'another job' }), /Logged/)

  // an hour after A's last request, the sweep forgets A; the feedback stays
  await t.mutation(internal.help.endJob, { job: (await jobOf(t, A))._id, ok: true, answer: 'ok' })
  await t.run(async (ctx: any) => { const r = await ctx.db.query('visitors').first(); await ctx.db.patch(r._id, { seen: Date.now() - 2 * 3_600_000 }) })
  scheduled.length = 0
  await t.mutation(internal.help.sweep, {})
  await t.finishAllScheduledFunctions(() => {})
  assert.deepEqual(scheduled.filter((s) => s.startsWith('forget')), [`forget ${A}`])
  await t.mutation(internal.help.drop, { visitor: A })
  assert.deepEqual((await view(t, A)).messages, [])
  assert.equal((await t.run((ctx: any) => ctx.db.query('feedback').collect()) as unknown[]).length, 4)

  // traces stay 90 days
  const trace = (days: number) => ({ at: Date.now() - days * 24 * 3_600_000, visitor: 'h', question: 'q', answer: 'a', ok: true, steps: [], timing: { waited: 0, total: 1 } })
  await t.mutation(internal.help.trace, { trace: trace(91) })
  await t.mutation(internal.help.trace, { trace: trace(89) })
  await t.mutation(internal.help.sweep, {})
  assert.deepEqual((await t.run((ctx: any) => ctx.db.query('traces').collect()) as any[]).map((r) => Math.round((Date.now() - r.at) / 86_400_000)), [89])
})
