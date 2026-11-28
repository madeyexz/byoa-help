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
  '/convex/spare.ts': () => import('./convex/spare.ts'),
  '/convex/agents.ts': async () => ({ runJob: stub('runJob'), forget: stub('forget'), fillSpare: stub('fillSpare') }),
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

test('the spare Sprite: one chat gets it, the next one is made, and one that is old or has another setup is made again', async () => {
  delete process.env.SPARE
  process.env.GITHUB_CONNECTOR = 'c1'
  const t = convexTest(schema, modules)
  const fills = async () => { await t.finishAllScheduledFunctions(() => {}); const n = scheduled.filter((x) => x.startsWith('fillSpare')).length; scheduled.length = 0; return n }
  const sprites = async (state: string) => ((await t.run((ctx: any) => ctx.db.query('spares').collect())) as any[]).filter((r) => r.state === state).map((r) => r.sprite)
  // what the tests before this one scheduled has run
  await new Promise((r) => setTimeout(r, 100))
  scheduled.length = 0

  // none: the sweep has one made, and no second one starts while that one is made
  await t.mutation(internal.help.sweep, {})
  assert.equal(await fills(), 1)
  const first = await t.mutation(internal.spare.begin, {})
  assert.ok(first.row)
  assert.equal((await t.mutation(internal.spare.begin, {})).row, null)
  assert.equal(await t.mutation(internal.spare.take, {}), null, 'a spare that is not ready is not taken')
  assert.equal(await fills(), 1)
  assert.equal(await t.mutation(internal.spare.ready, { row: first.row, sprite: 'byoa-1' }), true)
  await t.mutation(internal.help.sweep, {})
  assert.equal(await fills(), 0, 'one spare is enough')

  // two new chats at the same time: one gets the spare, and the next spare is made
  assert.deepEqual([await t.mutation(internal.spare.take, {}), await t.mutation(internal.spare.take, {})], ['byoa-1', null])
  assert.ok(await fills() >= 1)
  const second = await t.mutation(internal.spare.begin, {})
  assert.ok(second.row)
  assert.deepEqual(second.old, [], 'the Sprite that a chat has is not deleted')
  await t.mutation(internal.spare.ready, { row: second.row, sprite: 'byoa-2' })
  // the taken one stays known while its Sprite is there
  assert.deepEqual((await t.mutation(internal.spare.known, { alive: ['byoa-1', 'byoa-2', 'byoa-x'] })).sort(), ['byoa-1', 'byoa-2'])
  assert.deepEqual((await t.mutation(internal.spare.known, { alive: ['byoa-2'] })), ['byoa-2'])

  // another setup (a new connector): the spare is not taken, and it is made again
  process.env.GITHUB_CONNECTOR = 'c2'
  assert.equal(await t.mutation(internal.spare.take, {}), null)
  const third = await t.mutation(internal.spare.begin, {})
  assert.deepEqual([!!third.row, third.old], [true, ['byoa-2']])
  // an action that died while it made one: after 5 minutes, another may start, and the late one is not a spare
  await t.run(async (ctx: any) => ctx.db.patch(third.row, { at: Date.now() - 6 * 60_000 }))
  const fourth = await t.mutation(internal.spare.begin, {})
  assert.ok(fourth.row)
  assert.equal(await t.mutation(internal.spare.ready, { row: third.row, sprite: 'byoa-late' }), false)
  await t.mutation(internal.spare.ready, { row: fourth.row, sprite: 'byoa-4' })
  // 12 hours old: made again
  await t.run(async (ctx: any) => ctx.db.patch(fourth.row, { at: Date.now() - 13 * 3_600_000 }))
  await fills()
  await t.mutation(internal.help.sweep, {})
  assert.equal(await fills(), 1)
  assert.deepEqual((await t.mutation(internal.spare.begin, {})).old, ['byoa-4'])

  // SPARE=0: no spare
  process.env.SPARE = '0'
  const t2 = convexTest(schema, modules)
  await t2.mutation(internal.help.sweep, {})
  assert.equal(await fills(), 0)
  assert.deepEqual(await t2.mutation(internal.spare.begin, {}), { row: null, old: [] })
  delete process.env.SPARE
  assert.deepEqual(await sprites('ready'), [])
})
