// Spare Sprites, so that a new visitor's first answer does not wait for a Sprite's setup (about 10 s: the pinned Codex
// and byoa's repository). agents.ts makes them ahead of time (fillSpare), SPARES of them (default 20), one at a time,
// and each sleeps, which costs only its disk. A new chat's job gets one (help.pump), and its Sprite only wakes and
// gets the repository again. Then the next one is made. Here is their state: one transaction gives a spare to one
// chat only.
//   making: fillSpare makes the Sprite now
//   ready:  the Sprite sleeps, with its setup done
//   taken:  a chat has it; the row stays until the Sprite is gone, so that fillSpare can tell it from a Sprite that
//           no row knows (an action that died while it made one left it), which it deletes
// One at a time, because a Sprite's setup writes about 600 MB (Codex is a 300 MB program), and Fly.io's disks gave
// errors and became slow when several new Sprites did that at the same time, also beside jobs (measured 2026-11-28:
// 2 of 6 jobs on new Sprites failed; jobs on spares did not). So a new chat always gets a spare: help.pump gives the
// oldest one to the chat's job, and when none is ready, the job waits in line for the next, which it gets awake, at
// once (at most SPARE_WAIT_MS with no new spare; then it makes its own Sprite, as with SPARES=0).
// A spare that is being made has one of the places that the jobs have (MAX_SANDBOXES, help.ts). When no chat waits
// for one, the last two places stay free for jobs, and PAUSE_MS go by between two spares. When Fly.io refuses a spare
// (it runs at most 10 Sprites of the organization at the same time and makes at most 10 a minute), the next one is
// not begun for REFUSED_MS.
// SPARES=0 on the deployment turns the spares off.
import { PINS } from '@madeyexz/byoa'
import { v } from 'convex/values'
import { internal } from './_generated/api.js'
import type { Id } from './_generated/dataModel.js'
import { internalMutation, type QueryCtx } from './_generated/server.js'
import { setup } from './prompt.ts'

/** An action that makes a spare takes about 15 s; after this long, it died. */
const MAKING_MS = 5 * 60_000
/** A spare is made again after this long, so that its Sprite is of a new image: one at a time, with the pool full,
 *  so that the pool is never empty for it. */
const AGE_MS = 12 * 3_600_000
/** A chat has its Sprite until an hour after its last message. A taken spare that is there after a day belongs to a
 *  chat whose action died before byoa knew the Sprite: it is deleted. */
const TAKEN_MS = 24 * 3_600_000
/** After Fly.io refused a spare (10 Sprites run, or it made 10 in the last minute), no spare is begun for this long. */
const REFUSED_MS = 20_000
/** With no chat that waits for a spare, this long goes by after one spare was made and before the next is begun, so
 *  their setups do not load Fly.io's disks back to back. */
export const PAUSE_MS = 20_000
/** A spare that no chat took at once goes to sleep; for this long, no chat gets it. */
export const REST_MS = 30_000
/** A new chat's job waits for a spare while spares come. With none made or taken for this long, Fly.io makes none,
 *  and the job starts and makes its own Sprite: the last thing to try, because the Sprites that several jobs make at
 *  the same time are the ones that fail. */
export const SPARE_WAIT_MS = 3 * 60_000

const num = (k: string, d: number) => { const n = Number(process.env[k]); return process.env[k] && Number.isFinite(n) ? n : d }
/** How many spares there are when no one takes one. */
const pool = () => Math.max(0, Math.min(50, Math.floor(num('SPARES', 20))))
/** The Sprites that run at the same time, at most: the jobs, and the spare that is being made. Each is an action that
 *  the scheduler runs, and a Convex deployment of the Free or Starter plan (class S16) runs 8 scheduled functions at
 *  the same time: the ninth waits for one to end. 7 leaves one for the short ones (help.kick, track.send, forget).
 *  On the Professional plan (256 at a time), Fly.io's 10 Sprites are the limit: set 9. */
export const maxSprites = () => num('MAX_SANDBOXES', 7)
/** The setup of every Sprite of the help agent (prompt.ts). */
export const spriteSetup = () => setup(process.env.GITHUB_CONNECTOR, PINS.codex)
/** A short name for that setup: a spare with another setup (another connector or Codex pin) is not used. */
export const setupVersion = () => {
  const s = spriteSetup()
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

const good = (r: { state: string; v: string }) => r.state === 'ready' && r.v === setupVersion()
const beingMade = (r: { state: string; at: number }, now: number) => r.state === 'making' && r.at > now - MAKING_MS
/** A chat can get it now: it does not go to sleep at this moment (rest). */
const takeable = (r: { state: string; v: string; at: number; sprite?: string }, now: number) => good(r) && r.at <= now && !!r.sprite
/** A ready spare that is too old. */
const aged = (r: { state: string; v: string; at: number }, now: number) => good(r) && r.at < now - AGE_MS
/** A row to delete: a taken one that no chat has, a spare with another setup, or one whose action died. */
const gone = (r: { state: string; v: string; at: number }, now: number) => (r.state === 'taken' ? r.at < now - TAKEN_MS : !good(r) && !beingMade(r, now))

/** The spares that are being made now: each has one of the places of help.ts. */
export async function sparesBeingMade(ctx: QueryCtx, now: number): Promise<number> {
  return (await ctx.db.query('spares').collect()).filter((r) => beingMade(r, now)).length
}

/** For help.ts, every minute and after each job: fillSpare has something to do. */
export async function spareWanted(ctx: QueryCtx, now: number): Promise<boolean> {
  const rows = await ctx.db.query('spares').collect()
  if (rows.some((r) => gone(r, now) || aged(r, now))) return true
  return rows.filter((r) => good(r) || beingMade(r, now)).length < pool()
}

/** For help.pump, which gives a spare to each new chat's job. `ready`: the spares that a job can get now, the oldest
 *  first. `none`: there are no spares (SPARES=0), so a job does not wait for one. `flow`: a spare was made or taken
 *  in the last SPARE_WAIT_MS, so the next one comes. */
export async function sparesFor(ctx: QueryCtx, now: number) {
  const rows = await ctx.db.query('spares').collect()
  return {
    ready: rows.filter((r) => takeable(r, now)).sort((a, b) => a.at - b.at),
    none: !pool(),
    flow: rows.some((r) => r.state !== 'making' && r.at > now - SPARE_WAIT_MS),
  }
}

/** One more spare for a chat whose spare did not wake (agents.ts): the oldest, if there is one. */
export const take = internalMutation({
  args: {},
  handler: async (ctx): Promise<string | null> => {
    if (!pool()) return null
    const now = Date.now()
    const r = (await ctx.db.query('spares').collect()).filter((x) => takeable(x, now)).sort((a, b) => a.at - b.at)[0]
    await ctx.scheduler.runAfter(0, internal.agents.fillSpare, {})
    if (!r?.sprite) return null
    await ctx.db.patch(r._id, { state: 'taken', at: now })
    return r.sprite
  },
})

/** fillSpare's start. `row`: it has to make a spare (one is made at a time). `old`: the Sprites to delete, of spares
 *  that are too old or have another setup, and of taken ones that no chat has. */
export const begin = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ row: Id<'spares'> | null; old: string[] }> => {
    const now = Date.now(), old: string[] = []
    const rows = await ctx.db.query('spares').collect()
    const drop = async (r: (typeof rows)[number]) => { if (r.sprite) old.push(r.sprite); await ctx.db.delete(r._id) }
    for (const r of rows) if (gone(r, now)) await drop(r)
    if (rows.some((r) => beingMade(r, now))) return { row: null, old }
    const have = rows.filter((r) => good(r))
    if (have.length >= pool()) {
      // the pool is full: the oldest spare that is too old goes, and this one is made for it
      const r = have.filter((x) => aged(x, now)).sort((a, b) => a.at - b.at)[0]
      if (!r) return { row: null, old }
      await drop(r)
      if (have.length - 1 >= pool()) return { row: null, old }
    }
    const running = (await ctx.db.query('jobs').withIndex('by_state', (q) => q.eq('state', 'running')).collect()).length
    const max = maxSprites()
    if (running >= max) return { row: null, old }
    // a job in line with a place free waits for a spare (help.pump): this one is for it. With no such job, the last
    // two places stay free for jobs, and a pause goes by after the last spare
    const waiting = (await ctx.db.query('jobs').withIndex('by_state', (q) => q.eq('state', 'queued')).collect()).some((j) => !j.notBefore || j.notBefore <= now)
    if (!waiting && (running >= max - Math.min(2, max - 1) || rows.some((r) => good(r) && r.at - REST_MS > now - PAUSE_MS))) return { row: null, old }
    return { row: await ctx.db.insert('spares', { state: 'making', v: setupVersion(), at: now }), old }
  },
})

/** The spare is made. False: its row is gone (the action took too long), so the Sprite is not a spare. */
export const ready = internalMutation({
  args: { row: v.id('spares'), sprite: v.string() },
  handler: async (ctx, { row, sprite }): Promise<boolean> => {
    const r = await ctx.db.get(row)
    if (r?.state !== 'making') return false
    await ctx.db.patch(row, { state: 'ready', sprite, at: Date.now() })
    return true
  },
})

/** The spare was not made. `refused`: Fly.io had no place for it, so its row stays for REFUSED_MS, as one that is
 *  being made: no other spare is begun meanwhile, and one place less goes to a job. */
/** The spare that fillSpare made goes to sleep now. False: a chat took it already, so it stays awake. True: no chat
 *  gets it for REST_MS. */
export const rest = internalMutation({
  args: { row: v.id('spares') },
  handler: async (ctx, { row }): Promise<boolean> => {
    if ((await ctx.db.get(row))?.state !== 'ready') return false
    await ctx.db.patch(row, { at: Date.now() + REST_MS })
    return true
  },
})

export const failed = internalMutation({
  args: { row: v.id('spares'), refused: v.optional(v.boolean()) },
  handler: async (ctx, { row, refused }) => {
    if ((await ctx.db.get(row))?.state !== 'making') return
    if (refused) await ctx.db.patch(row, { at: Date.now() - MAKING_MS + REFUSED_MS })
    else await ctx.db.delete(row)
  },
})

/** `alive`: the Sprites at Fly.io now. Forgets the taken spares that are gone, and returns the Sprites of the rows
 *  that stay: a spare Sprite at Fly.io that is not among them belongs to no row. */
export const known = internalMutation({
  args: { alive: v.array(v.string()) },
  handler: async (ctx, { alive }): Promise<string[]> => {
    const ids: string[] = []
    for (const r of await ctx.db.query('spares').collect()) {
      if (r.state === 'taken' && r.sprite && !alive.includes(r.sprite)) await ctx.db.delete(r._id)
      else if (r.sprite) ids.push(r.sprite)
    }
    return ids
  },
})

/** For a check from the CLI (`npx convex run spare:state`): how many spares are in each state. */
export const state = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now(), n: Record<string, number> = {}
    for (const r of await ctx.db.query('spares').collect()) { const k = good(r) ? (r.at > now ? 'resting' : 'ready') : beingMade(r, now) ? 'making' : r.state === 'taken' ? 'taken' : 'old'; n[k] = (n[k] ?? 0) + 1 }
    return { ...n, pool: pool(), max: maxSprites() }
  },
})
