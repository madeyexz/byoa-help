// Usage events and traces to PostHog, when the deployment has POSTHOG_KEY (a project's public key, which only sends
// events). The visitor id is a secret, so PostHog gets a hash of it, with no person profile and no location lookup
// (the address would be Convex's). The traces are PostHog's LLM analytics events, metadata only: one $ai_trace for each
// answer (its id is the Convex job id), an $ai_generation for the model's turn, an $ai_span for each tool call. The
// text (question, commands, outputs, answer) stays in the Convex table `traces` (help.ts).
import { v } from 'convex/values'
import { internal } from './_generated/api.js'
import { internalAction } from './_generated/server.js'

const hash = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
const base = { app: 'byoa-help', $process_person_profile: false, $geoip_disable: true }

async function post(events: { event: string; distinct_id: string; properties: Record<string, unknown>; timestamp?: string }[]) {
  const key = process.env.POSTHOG_KEY
  if (!key || !events.length) return
  await fetch(`${process.env.POSTHOG_HOST ?? 'https://us.i.posthog.com'}/batch/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ api_key: key, batch: events.map((e) => ({ event: e.event, timestamp: e.timestamp, properties: { distinct_id: e.distinct_id, ...base, ...e.properties } })) }),
  }).catch(() => {})
}

export const send = internalAction({
  args: { visitor: v.string(), event: v.string(), properties: v.any() },
  handler: async (_ctx, a) => post([{ event: a.event, distinct_id: await hash(a.visitor), properties: a.properties }]),
})

/** The PostHog events of one answer's trace (a row of `traces`, without its text). */
export const trace = internalAction({
  args: { visitor: v.string(), job: v.string(), trace: v.any() },
  handler: async (_ctx, { visitor, job, trace: t }) => {
    const id = await hash(visitor), at = (ms: number) => new Date(t.at - t.timing.total + ms).toISOString()
    const common = { $ai_trace_id: job, $ai_session_id: t.visitor }
    const events = [{
      event: '$ai_trace', distinct_id: id, timestamp: at(0), properties: {
        ...common, $ai_span_name: 'help answer', $ai_latency: t.timing.total / 1000, $ai_is_error: !t.ok, ...(t.ok ? {} : { $ai_error: `${t.failure}: ${t.error ?? ''}`.slice(0, 300) }),
        page: t.page, resumed: t.resumed, model: t.model, effort: t.effort, waitedSeconds: t.timing.waited / 1000,
        sandboxSeconds: t.timing.sandbox === undefined ? undefined : t.timing.sandbox / 1000, codexSeconds: t.timing.codex === undefined ? undefined : t.timing.codex / 1000,
        toolCalls: t.steps.length, questionLength: t.question.length, answerLength: t.answer.length,
      },
    }]
    if (t.usage) events.push({
      event: '$ai_generation', distinct_id: id, timestamp: at(t.timing.sandbox ?? 0), properties: {
        ...common, $ai_parent_id: job, $ai_model: t.model, $ai_provider: 'openai', effort: t.effort, $ai_latency: (t.timing.codex ?? t.timing.total) / 1000,
        $ai_input_tokens: t.usage.input, $ai_output_tokens: t.usage.output, $ai_cache_read_input_tokens: t.usage.cached ?? 0, $ai_is_error: !t.ok,
      } as never,
    })
    t.steps.forEach((s: { t: number; name: string; server?: string; ok?: boolean; ms?: number }, i: number) => events.push({
      event: '$ai_span', distinct_id: id, timestamp: at(s.t), properties: {
        ...common, $ai_parent_id: job, $ai_span_id: `${job}-${i}`, $ai_span_name: s.server ? `${s.server}.${s.name}` : s.name,
        $ai_latency: (s.ms ?? 0) / 1000, $ai_is_error: s.ok === false,
      } as never,
    }))
    await post(events)
  },
})

/** A job that the sweep failed after its action died: a trace in Convex and in PostHog, which nothing else records. */
export const timeout = internalAction({
  args: { visitor: v.string(), job: v.string(), page: v.optional(v.string()), question: v.string(), waited: v.number(), total: v.number() },
  handler: async (ctx, a) => {
    const t = {
      at: Date.now(), visitor: await hash(`byoa-help:${a.visitor}`), page: a.page, question: a.question, answer: '', ok: false, failure: 'timeout', error: 'the job\'s action stopped',
      steps: [], timing: { waited: a.waited, total: a.total }, model: process.env.MODEL || 'gpt-6-luna', effort: process.env.EFFORT || 'low',
    }
    await ctx.runMutation(internal.help.trace, { trace: t })
    await ctx.runAction(internal.track.trace, { visitor: a.visitor, job: a.job, trace: t })
  },
})
