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
  '/convex/noplace.ts': () => import('./convex/noplace.ts'),
}
const A = 'a'.repeat(32), B = 'b'.repeat(32), C = 'c'.repeat(32), D = 'd'.repeat(32)
// no spare Sprites (convex/spare.ts), but in their own test: a new chat's job would wait for one
process.env.SPARES = '0'
const view = (t: any, visitor: string) => t.query(api.help.view, { visitor })
/** The pump runs in its own transaction (help.kick), after a question and after a job's end: it has run. */
const pumped = async (t: any) => { await t.finishAllScheduledFunctions(() => {}) }
const ask = async (t: any, a: { visitor: string; text: string; page?: string }) => { const r = await t.mutation(api.help.ask, a); await pumped(t); return r }
const endJob = async (t: any, a: { job: string; ok: boolean; answer: string }) => { const r = await t.mutation(internal.help.endJob, a); await pumped(t); return r }
/** The visitor's job, back in line (help.requeue), may not start for a minute. */
const later = async (t: any, visitor: string, at = Date.now() + 60_000) => { const j = await jobOf(t, visitor); await t.run(async (ctx: any) => ctx.db.patch(j._id, { notBefore: at })) }
const jobOf = async (t: any, visitor: string) => t.run((ctx: any) => ctx.db.query('jobs').withIndex('by_visitor', (q: any) => q.eq('visitor', visitor)).order('desc').first())

test('jobs wait in line, one message of a visitor at a time, and the answer ends the chat turn', async () => {
  process.env.MAX_SANDBOXES = '2'
  delete process.env.POSTHOG_KEY
  const t = convexTest(schema, modules)

  for (const v of [A, B, C]) assert.deepEqual(await ask(t, { visitor: v, text: 'What is byoa?', page: '/docs' }), {})
  assert.deepEqual([(await view(t, A)).job.state, (await view(t, B)).job.state], ['running', 'running'])
  assert.deepEqual([(await view(t, C)).job.state, (await view(t, C)).job.ahead], ['queued', 0])
  assert.equal((await view(t, C)).load.queued, 1)
  assert.match((await ask(t, { visitor: A, text: 'and?' })).error, /still answering/)

  // A's answer frees a place: C's job runs, and A sees the answer, not a job
  await endJob(t, { job: (await jobOf(t, A))._id, ok: true, answer: 'A library.' })
  assert.equal((await view(t, C)).job.state, 'running')
  const a = await view(t, A)
  assert.equal(a.job, null)
  assert.deepEqual(a.messages.map((m: any) => [m.role, m.text]), [['visitor', 'What is byoa?'], ['agent', 'A library.']])
  // B sees only B's chat
  assert.deepEqual((await view(t, B)).messages.map((m: any) => m.role), ['visitor'])
  // a page that is not a path of the site does not reach the agent
  await ask(t, { visitor: A, text: 'x', page: 'javascript:alert(1)' })
  assert.equal((await jobOf(t, A)).page, undefined)
})

test('the limits: message length, messages an hour, answers a day, and the owner\'s login', async () => {
  process.env.MAX_SANDBOXES = '5'
  process.env.PER_HOUR = '2'
  process.env.DAILY_JOBS = '3'
  process.env.MAX_CHARS = '10'
  const t = convexTest(schema, modules)
  const end = async (v: string) => endJob(t, { job: (await jobOf(t, v))._id, ok: true, answer: 'ok' })

  assert.match((await ask(t, { visitor: A, text: 'x'.repeat(11) })).error, /under 10/)
  assert.match((await ask(t, { visitor: A, text: '   ' })).error, /question/)
  await ask(t, { visitor: A, text: 'one' }); await end(A)
  await ask(t, { visitor: A, text: 'two' }); await end(A)
  const first = ((await t.run((ctx: any) => ctx.db.query('jobs').collect())) as any[])[0].at
  const hour = await ask(t, { visitor: A, text: 'three' })
  assert.match(hour.error, /2 messages in the last hour.*\{time\}/)
  assert.equal(hour.until, first + 3_600_000)

  // the day's third answer uses up the day, for every visitor
  await ask(t, { visitor: B, text: 'one' }); await end(B)
  const today = await ask(t, { visitor: C, text: 'one' })
  assert.match(today.error, /all I can today/)
  const midnight = new Date(); midnight.setUTCHours(24, 0, 0, 0)
  assert.equal(today.until, midnight.getTime())
  assert.match((await view(t, C)).status.text, /all I can today/)

  // a new day; the owner's login stops working: no new question until a sign-in
  await t.run(async (ctx: any) => { for (const d of await ctx.db.query('days').collect()) await ctx.db.delete(d._id) })
  await t.mutation(internal.help.setOffline, { offline: true })
  assert.match((await ask(t, { visitor: C, text: 'one' })).error, /offline/)
  await t.mutation(internal.help.setOffline, { offline: false })
  assert.deepEqual(await ask(t, { visitor: C, text: 'one' }), {})
  for (const k of ['PER_HOUR', 'DAILY_JOBS', 'MAX_CHARS']) delete process.env[k]
})

test('a used-up plan: the agent rests until the reset, the line gets the reason, and no job starts', async () => {
  process.env.MAX_SANDBOXES = '1'
  const t = convexTest(schema, modules)
  await ask(t, { visitor: A, text: 'one' })
  await ask(t, { visitor: B, text: 'two' })
  assert.equal((await view(t, B)).job.state, 'queued')
  const until = Date.now() + 2 * 3_600_000
  await t.mutation(internal.help.setResting, { until })
  // B waited in line: its answer is the reason, with the reset time
  const b = await view(t, B)
  assert.equal(b.job, null)
  assert.deepEqual([b.messages.at(-1).ok, b.messages.at(-1).until], [false, until])
  assert.match(b.messages.at(-1).text, /usage limit.*\{time\}/)
  const c = await ask(t, { visitor: C, text: 'three' })
  assert.match(c.error, /resting/)
  assert.equal(c.until, until)
  assert.deepEqual((await view(t, C)).status, { text: c.error, until })
  // a new sign-in ends the rest
  await t.mutation(internal.help.setOffline, { offline: false })
  assert.equal((await view(t, C)).status, null)
  assert.deepEqual(await ask(t, { visitor: C, text: 'three' }), {})
  delete process.env.MAX_SANDBOXES
})

test('feedback: a few notes a job, kept when the visitor is forgotten', async () => {
  const t = convexTest(schema, modules)
  await ask(t, { visitor: A, text: 'the docs on MCP confused me' })
  for (let i = 0; i < 3; i++) assert.match(await t.mutation(internal.help.logFeedback, { job: 'j1', kind: 'docs', text: `note ${i}` }), /Logged/)
  await assert.rejects(t.mutation(internal.help.logFeedback, { job: 'j1', kind: 'docs', text: 'one too many' }), /enough feedback/)
  assert.match(await t.mutation(internal.help.logFeedback, { job: 'j2', kind: 'bug', text: 'another job' }), /Logged/)

  // an hour after A's last request, the sweep forgets A; the feedback stays
  await endJob(t, { job: (await jobOf(t, A))._id, ok: true, answer: 'ok' })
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

test('spare Sprites: a new chat gets its own or waits in line for the next, they are made one at a time, and an old one is made again', async () => {
  process.env.SPARES = '4'
  process.env.MAX_SANDBOXES = '9'
  process.env.GITHUB_CONNECTOR = 'c1'
  const t = convexTest(schema, modules)
  const fills = async () => { await t.finishAllScheduledFunctions(() => {}); const n = scheduled.filter((x) => x.startsWith('fillSpare')).length; scheduled.length = 0; return n }
  const state = () => t.mutation(internal.spare.state, {})
  const make = async (sprite: string) => { const b = await t.mutation(internal.spare.begin, {}); if (b.row) await t.mutation(internal.spare.ready, { row: b.row, sprite }); return b }
  // what the tests before this one scheduled has run
  await new Promise((r) => setTimeout(r, 100))
  scheduled.length = 0

  // none: the sweep has them made, one at a time
  await t.mutation(internal.help.sweep, {})
  assert.ok(await fills() >= 1)
  const b = await t.mutation(internal.spare.begin, {})
  assert.ok(b.row)
  assert.equal((await t.mutation(internal.spare.begin, {})).row, null, 'a second is not made at the same time')
  assert.equal(await t.mutation(internal.spare.take, {}), null, 'a spare that is not ready is not taken')
  assert.equal(await t.mutation(internal.spare.ready, { row: b.row, sprite: 'byoa-0' }), true)
  // no chat took it, so it goes to sleep: for 30 s, no chat gets it. The next is not made for 20 s
  assert.equal(await t.mutation(internal.spare.rest, { row: b.row }), true)
  assert.equal(await t.mutation(internal.spare.take, {}), null)
  await t.run(async (ctx: any) => ctx.db.patch(b.row, { at: Date.now() + 30_000 - 19_000 }))
  assert.equal((await t.mutation(internal.spare.begin, {})).row, null, 'no chat waits for one: not back to back')
  await t.run(async (ctx: any) => ctx.db.patch(b.row, { at: Date.now() - 1000 }))
  // Fly.io refused the next one: no spare is begun for 20 s, and then it is
  const refused = await t.mutation(internal.spare.begin, {})
  await t.mutation(internal.spare.failed, { row: refused.row, refused: true })
  assert.equal((await t.mutation(internal.spare.begin, {})).row, null)
  await t.run(async (ctx: any) => ctx.db.patch(refused.row, { at: (await ctx.db.get(refused.row)).at - 21_000 }))
  for (const i of [1, 2, 3]) assert.ok((await make(`byoa-${i}`)).row)
  assert.equal((await make('byoa-none')).row, null)
  assert.deepEqual(await state(), { ready: 4, pool: 4, max: 9 })
  await fills()
  await t.mutation(internal.help.sweep, {})
  assert.equal(await fills(), 0, 'the pool is full')

  // a chat whose spare did not wake takes the next one (agents.ts): the oldest, and each only once
  assert.deepEqual([await t.mutation(internal.spare.take, {}), await t.mutation(internal.spare.take, {})], ['byoa-0', 'byoa-1'])
  await fills()

  // three new chats at the same time, and two spares: two jobs get one each, and the third waits in line for the next
  for (const v of [A, B, C]) await ask(t, { visitor: v, text: 'hi' })
  assert.deepEqual([(await jobOf(t, A)).spare, (await jobOf(t, B)).spare, (await jobOf(t, C)).spare], ['byoa-2', 'byoa-3', undefined])
  assert.deepEqual([(await view(t, B)).job.state, (await view(t, C)).job.state, (await view(t, C)).job.ahead], ['running', 'queued', 0])
  // a follow-up has its Sprite: it does not wait behind C, and gets no spare
  await endJob(t, { job: (await jobOf(t, A))._id, ok: true, answer: 'ok' })
  await ask(t, { visitor: A, text: 'more' })
  assert.deepEqual([(await jobOf(t, A)).state, (await jobOf(t, A)).spare], ['running', undefined])
  // C's spare is made at once, with no pause after the last one, and C starts with it
  assert.ok(await fills() >= 1)
  const c = await t.mutation(internal.spare.begin, {})
  assert.ok(c.row)
  assert.deepEqual(c.old, [], 'a Sprite that a chat has is not deleted')
  await t.mutation(internal.spare.ready, { row: c.row, sprite: 'byoa-4' })
  await t.mutation(internal.help.kick, {})
  assert.deepEqual([(await jobOf(t, C)).state, (await jobOf(t, C)).spare], ['running', 'byoa-4'])
  assert.equal(await t.mutation(internal.spare.rest, { row: c.row }), false, 'C has it: it stays awake')
  // a taken one stays known while its Sprite is there
  assert.deepEqual((await t.mutation(internal.spare.known, { alive: ['byoa-0', 'byoa-4', 'byoa-x'] })).sort(), ['byoa-0', 'byoa-4'])
  // no spare comes for 3 minutes (Fly.io makes none): the chat's job starts, and makes its own Sprite
  await ask(t, { visitor: D, text: 'hi' })
  assert.equal((await jobOf(t, D)).state, 'queued')
  const dJob = (await jobOf(t, D))._id
  await t.run(async (ctx: any) => {
    await ctx.db.patch(dJob, { at: Date.now() - 181_000 })
    for (const r of await ctx.db.query('spares').collect()) await ctx.db.patch(r._id, { at: r.at - 181_000 })
  })
  await t.mutation(internal.help.kick, {})
  assert.deepEqual([(await jobOf(t, D)).state, (await jobOf(t, D)).spare], ['running', undefined])
  for (const v of [A, B, C, D]) await endJob(t, { job: (await jobOf(t, v))._id, ok: true, answer: 'ok' })

  // a spare that is being made has a place
  process.env.MAX_SANDBOXES = '2'
  const making = await t.mutation(internal.spare.begin, {})
  assert.ok(making.row, 'one place of two is for a spare when no job runs')
  for (const v of [A, B]) await ask(t, { visitor: v, text: 'and?' })
  assert.deepEqual([(await view(t, A)).job.state, (await view(t, B)).job.state], ['running', 'queued'], 'the spare has the second place')
  assert.equal((await t.mutation(internal.spare.begin, {})).row, null)
  await t.mutation(internal.spare.ready, { row: making.row, sprite: 'byoa-5' })
  await t.mutation(internal.help.kick, {})
  assert.equal((await view(t, B)).job.state, 'running')
  // with no chat that waits for a spare, the last two places are kept for jobs: with one job, a spare is made when
  // there are four places, not three
  await endJob(t, { job: (await jobOf(t, B))._id, ok: true, answer: 'ok' })
  process.env.MAX_SANDBOXES = '3'
  assert.equal((await t.mutation(internal.spare.begin, {})).row, null)
  process.env.MAX_SANDBOXES = '4'
  const one = await t.mutation(internal.spare.begin, {})
  assert.ok(one.row)
  await t.mutation(internal.spare.failed, { row: one.row })
  await endJob(t, { job: (await jobOf(t, A))._id, ok: true, answer: 'ok' })

  // another setup (a new connector): the spares are not taken, and they are made again
  process.env.GITHUB_CONNECTOR = 'c2'
  assert.equal(await t.mutation(internal.spare.take, {}), null)
  const d = await t.mutation(internal.spare.begin, {})
  assert.deepEqual([!!d.row, d.old], [true, ['byoa-5']])
  // an action that died while it made one: after 5 minutes its row goes, and the late Sprite is not a spare
  await t.run(async (ctx: any) => ctx.db.patch(d.row, { at: Date.now() - 6 * 60_000 }))
  const e = await t.mutation(internal.spare.begin, {})
  assert.ok(e.row)
  assert.equal(await t.mutation(internal.spare.ready, { row: d.row, sprite: 'byoa-late' }), false)
  await t.mutation(internal.spare.ready, { row: e.row, sprite: 'byoa-6' })
  // 12 hours old: with the pool not full, it stays, and a chat can get it; with the pool full, it is made again. A
  // taken one that is there after a day is no chat's: deleted
  await t.run(async (ctx: any) => {
    await ctx.db.patch(e.row, { at: Date.now() - 13 * 3_600_000 })
    const taken = (await ctx.db.query('spares').collect()).find((r: any) => r.sprite === 'byoa-0')
    await ctx.db.patch(taken._id, { at: Date.now() - 25 * 3_600_000 })
  })
  await fills()
  await t.mutation(internal.help.sweep, {})
  assert.ok(await fills() >= 1)
  const f = await t.mutation(internal.spare.begin, {})
  assert.deepEqual([!!f.row, f.old], [true, ['byoa-0']])
  await t.mutation(internal.spare.failed, { row: f.row })
  process.env.SPARES = '1'
  const g = await t.mutation(internal.spare.begin, {})
  assert.deepEqual([!!g.row, g.old], [true, ['byoa-6']])

  // SPARES=0: no spare
  process.env.SPARES = '0'
  const t2 = convexTest(schema, modules)
  await t2.mutation(internal.help.sweep, {})
  assert.equal(await fills(), 0)
  assert.deepEqual(await t2.mutation(internal.spare.begin, {}), { row: null, old: [] })
  assert.equal(await t2.mutation(internal.spare.take, {}), null)
})

test('no place at Fly.io: the job goes back to its place in line, another job gets its place, and it fails only after two minutes of that', async () => {
  process.env.MAX_SANDBOXES = '1'
  const t = convexTest(schema, modules)
  for (const v of [A, B]) await ask(t, { visitor: v, text: 'hi' })
  const a = await jobOf(t, A)
  assert.deepEqual([(await view(t, A)).job.state, (await view(t, B)).job.state], ['running', 'queued'])

  // A's Sprite was refused: A is first in line again, but not before its time, and B runs meanwhile
  assert.equal(await t.mutation(internal.help.requeue, { job: a._id, afterMs: 1 }), true)
  await later(t, A)
  assert.deepEqual([(await view(t, A)).job.state, (await view(t, A)).job.ahead, (await view(t, B)).job.state], ['queued', 0, 'running'])
  assert.match((await ask(t, { visitor: A, text: 'again' })).error, /still answering/)
  await endJob(t, { job: (await jobOf(t, B))._id, ok: true, answer: 'ok' })
  assert.equal((await view(t, A)).job.state, 'queued', 'not before its time')
  await t.run(async (ctx: any) => ctx.db.patch(a._id, { notBefore: Date.now() - 1 }))
  await t.mutation(internal.help.kick, {})
  assert.equal((await view(t, A)).job.state, 'running')
  assert.deepEqual((await view(t, A)).messages.map((m: any) => m.role), ['visitor'], 'no failure in the chat')

  // after 12 times, the job is not in line again: the action ends it as failed
  await t.run(async (ctx: any) => ctx.db.patch(a._id, { tries: 12 }))
  assert.equal(await t.mutation(internal.help.requeue, { job: a._id, afterMs: 1 }), false)
  assert.equal((await view(t, A)).job.state, 'running')
  // a job that the sweep ended is not put in line
  await endJob(t, { job: a._id, ok: false, answer: 'full' })
  assert.equal(await t.mutation(internal.help.requeue, { job: a._id, afterMs: 1 }), false)
  delete process.env.MAX_SANDBOXES
})

test('no place at Fly.io: what the Sprites adapter reports for a refused new Sprite', async () => {
  const { noPlace } = await import('./convex/noplace.ts')
  // Fly.io's own answers (2026-11-28), in the adapter's error
  assert.ok(noPlace('byoa sprites: POST /v1/sprites: 429 {"error":"sprite_creation_rate_limited","message":"Sprite creation rate limit exceeded. You can create 10 sprites per minute.","limit":10,"retry_after_seconds":60}'))
  assert.ok(noPlace('byoa sprites: POST /v1/sprites: 429 {"error":"concurrent_sprite_limit_exceeded","message":"Maximum concurrent sprites limit (10) reached for your organization.","limit":10,"current_count":10}'))
  assert.ok(!noPlace('byoa sprites: POST /v1/sprites: 401 unauthorized'))
  assert.ok(!noPlace('byoa sprites: init failed (1): curl: (22) The requested URL returned error: 429'))
  assert.ok(!noPlace("byoa sprites: the command's connection to the Sprite byoa-1 failed"))
})
