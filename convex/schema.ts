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
  messages: defineTable({ visitor: v.string(), role: v.union(v.literal('visitor'), v.literal('agent')), text: v.string(), at: v.number(), ok: v.optional(v.boolean()) })
    .index('by_visitor', ['visitor', 'at']),
  // one job answers one message of the visitor
  jobs: defineTable({
    visitor: v.string(), text: v.string(), page: v.optional(v.string()),
    state: v.union(v.literal('queued'), v.literal('running'), v.literal('done'), v.literal('failed')),
    at: v.number(), started: v.optional(v.number()), ended: v.optional(v.number()),
  }).index('by_state', ['state', 'at']).index('by_visitor', ['visitor', 'at']),
  events: defineTable({ job: v.id('jobs'), n: v.number(), e: v.string() }).index('by_job', ['job', 'n']),
  // what the agent logged with log_feedback; `job`: byoa's job id. No visitor id, so it stays after the visitor goes.
  feedback: defineTable({ kind: v.string(), text: v.string(), page: v.optional(v.string()), contact: v.optional(v.string()), job: v.string(), at: v.number() })
    .index('by_job', ['job']).index('by_at', ['at']),
  // sandbox time and jobs of each day (UTC)
  days: defineTable({ day: v.string(), ms: v.number(), jobs: v.number() }).index('by_day', ['day']),
  // `offline`: the owner's ChatGPT login stopped working (signed out or expired); a new sign-in clears it
  status: defineTable({ offline: v.boolean(), at: v.number() }),
})
