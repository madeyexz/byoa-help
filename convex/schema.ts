// The help agent's tables. byoa keeps its own state (the owner's ChatGPT login, job tokens, sandbox slots, the
// conversations' sessions) in `byoa`, encrypted where it holds a login. The rest is the help agent's: visitors, their
// chat, the jobs that answer it and their events for the page, the feedback that the agent logs, and each day's use.
import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'
import { convexTable } from '@madeyexz/byoa/store/convex'

export default defineSchema({
  byoa: convexTable(),
  // a visitor is a random id that the page keeps; `seen`: the last request, for the cleanup an hour later
  visitors: defineTable({ visitor: v.string(), at: v.number(), seen: v.number() }).index('by_visitor', ['visitor']).index('by_seen', ['seen']),
  // `until`: when a refusal or failure names a time ({time} in the text), the page shows it in the visitor's own time;
  // `timing`: how long the answer took, in ms: in all, until the sandbox was ready, and Codex after that
  messages: defineTable({
    visitor: v.string(), role: v.union(v.literal('visitor'), v.literal('agent')), text: v.string(), at: v.number(), ok: v.optional(v.boolean()),
    until: v.optional(v.number()), timing: v.optional(v.object({ total: v.number(), sandbox: v.optional(v.number()), codex: v.optional(v.number()) })),
  })
    .index('by_visitor', ['visitor', 'at']),
  // one job answers one message of the visitor. `spare`: the spare Sprite that a new chat's job got at its start
  // (help.pump). `tries`, `notBefore`: Fly.io had no place for its Sprite, so it is in line again, and does not start
  // before that time (help.requeue)
  jobs: defineTable({
    visitor: v.string(), text: v.string(), page: v.optional(v.string()),
    state: v.union(v.literal('queued'), v.literal('running'), v.literal('done'), v.literal('failed')),
    at: v.number(), started: v.optional(v.number()), ended: v.optional(v.number()), tries: v.optional(v.number()), notBefore: v.optional(v.number()), spare: v.optional(v.string()),
  }).index('by_state', ['state', 'at']).index('by_visitor', ['visitor', 'at']),
  events: defineTable({ job: v.id('jobs'), n: v.number(), e: v.string() }).index('by_job', ['job', 'n']),
  // what the agent logged with log_feedback; `job`: byoa's job id. No visitor id, so it stays after the visitor goes.
  feedback: defineTable({ kind: v.string(), text: v.string(), page: v.optional(v.string()), contact: v.optional(v.string()), job: v.string(), at: v.number() })
    .index('by_job', ['job']).index('by_at', ['at']),
  // one row per answer, kept TRACE_DAYS (help.ts): the question, each tool call with its input and output (clipped),
  // the answer or why it failed, tokens and the time of each step. `visitor`: a hash of the visitor id, so one chat's
  // rows go together and no row leads back to the visitor's id. The chat itself goes an hour after the visitor's last
  // request; this stays.
  traces: defineTable({
    at: v.number(), visitor: v.string(), page: v.optional(v.string()), question: v.string(), answer: v.string(), ok: v.boolean(),
    failure: v.optional(v.string()), error: v.optional(v.string()), resumed: v.optional(v.boolean()), model: v.optional(v.string()), effort: v.optional(v.string()),
    steps: v.array(v.object({ t: v.number(), name: v.string(), server: v.optional(v.string()), input: v.string(), ok: v.optional(v.boolean()), output: v.optional(v.string()), ms: v.optional(v.number()) })),
    usage: v.optional(v.object({ input: v.number(), output: v.number(), cached: v.optional(v.number()) })),
    timing: v.object({ waited: v.number(), total: v.number(), sandbox: v.optional(v.number()), codex: v.optional(v.number()) }),
  }).index('by_at', ['at']),
  // sandbox time and jobs of each day (UTC)
  days: defineTable({ day: v.string(), ms: v.number(), jobs: v.number() }).index('by_day', ['day']),
  // the spare Sprites that new chats take (spare.ts); `v`: the setup it has
  spares: defineTable({ state: v.union(v.literal('making'), v.literal('ready'), v.literal('taken')), sprite: v.optional(v.string()), v: v.string(), at: v.number() }),
  // `offline`: the owner's ChatGPT login stopped working (signed out or expired); a new sign-in clears it.
  // `restingUntil`: the owner's ChatGPT plan reached its usage limit, which resets then
  status: defineTable({ offline: v.boolean(), restingUntil: v.optional(v.number()), at: v.number() }),
})
