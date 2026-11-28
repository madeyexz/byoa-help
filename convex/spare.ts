// One spare Sprite, so that a new visitor's first answer does not wait for a Sprite's setup (about 10 s: the pinned
// Codex and byoa's repository). agents.ts makes it ahead of time (fillSpare), and a new chat takes it (take) and gets
// the repository again, which takes a second. Then the next one is made. Here is its state: one transaction gives
// the spare to one chat only.
//   making: fillSpare makes the Sprite now (no second one starts meanwhile)
//   ready:  the Sprite sleeps, with its setup done
//   taken:  a chat has it; the row stays until the Sprite is gone, so that fillSpare can tell it from a Sprite that
//           no row knows (an action that died while it made one left it), which it deletes
// SPARE=0 on the deployment turns the spare off.
import { PINS } from '@madeyexz/byoa'
import { v } from 'convex/values'
import { internal } from './_generated/api.js'
import { internalMutation, type MutationCtx } from './_generated/server.js'
import { setup } from './prompt.ts'

/** An action that makes a spare takes about 15 s; after this long, it died. */
const MAKING_MS = 5 * 60_000
/** A spare is made again after this long, so that its Sprite is of a new image. */
const AGE_MS = 12 * 3_600_000

const on = () => process.env.SPARE !== '0'
/** The setup of every Sprite of the help agent (prompt.ts). */
export const spriteSetup = () => setup(process.env.GITHUB_CONNECTOR, PINS.codex)
/** A short name for that setup: a spare with another setup (another connector or Codex pin) is not used. */
export const setupVersion = () => {
  const s = spriteSetup()
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

const good = (r: { state: string; v: string; at: number }, now: number) => r.state === 'ready' && r.v === setupVersion() && r.at > now - AGE_MS
const beingMade = (r: { state: string; at: number }, now: number) => r.state === 'making' && r.at > now - MAKING_MS

/** For help.sweep, every minute: there is no spare, and none is being made. */
export async function spareWanted(ctx: MutationCtx, now: number): Promise<boolean> {
  if (!on()) return false
  const rows = await ctx.db.query('spares').collect()
  return !rows.some((r) => good(r, now) || beingMade(r, now))
}

/** A new chat's Sprite: the spare, if there is one, and the next one is made. */
export const take = internalMutation({
  args: {},
  handler: async (ctx): Promise<string | null> => {
    if (!on()) return null
    const now = Date.now()
    const r = (await ctx.db.query('spares').collect()).find((x) => good(x, now))
    await ctx.scheduler.runAfter(0, internal.agents.fillSpare, {})
    if (!r?.sprite) return null
    await ctx.db.patch(r._id, { state: 'taken', at: now })
    return r.sprite
  },
})

/** fillSpare's start: `row` when it has to make a spare, and the Sprites of spares that are too old or have another
 *  setup, to delete. */
export const begin = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now(), old: string[] = []
    const rows = await ctx.db.query('spares').collect()
    if (rows.some((r) => beingMade(r, now))) return { row: null, old }
    for (const r of rows) {
      if (r.state === 'taken' || good(r, now)) continue
      if (r.sprite) old.push(r.sprite)
      await ctx.db.delete(r._id)
    }
    if (!on() || rows.some((r) => good(r, now))) return { row: null, old }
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

export const failed = internalMutation({
  args: { row: v.id('spares') },
  handler: async (ctx, { row }) => {
    if ((await ctx.db.get(row))?.state === 'making') await ctx.db.delete(row)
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
