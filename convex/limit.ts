// A used-up ChatGPT plan, from Codex's own error text. byoa gives the app the text only (its error code is `harness`),
// while Codex 0.171.0 says "You've hit your usage limit. … try again at <time>." (from its binary's strings), in the
// sandbox's time zone, UTC on E2B. When the text names no time this module can read, the agent rests for REST_MS.

export const USAGE_LIMIT = /hit your usage limit|usage ?limit ?exceeded/i
const REST_MS = 30 * 60_000
const MAX_MS = 8 * 24 * 3_600_000
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** When the plan's limit resets, read from the error text; `now` + 30 minutes when the text names no time. */
export function resetTime(text: string, now = Date.now()): number {
  const fallback = now + REST_MS
  const m = text.match(/try again (?:at|after) ([^\n]+)/i)
  if (!m) return fallback
  const s = m[1].replace(/\.\s*$/, '').replace(/(\d)(st|nd|rd|th)\b/g, '$1').replace(/,/g, ' ').replace(/\s+/g, ' ').trim()
  const t = s.match(/(\d{1,2}):(\d{2})\s*([ap]\.?m\.?)?/i)
  if (!t) return fallback
  // "3:05 PM", "12:30 AM", or a 24-hour "15:05"
  const h = t[3] ? (Number(t[1]) % 12) + (/^p/i.test(t[3]) ? 12 : 0) : Number(t[1])
  const min = Number(t[2])
  const d = s.match(/([a-z]{3})[a-z]* (\d{1,2})(?: (\d{4}))?/i)
  let at: number
  if (d && MONTHS.includes(d[1].toLowerCase())) {
    const year = d[3] ? Number(d[3]) : new Date(now).getUTCFullYear()
    at = Date.UTC(year, MONTHS.indexOf(d[1].toLowerCase()), Number(d[2]), h, min)
  } else {
    const today = new Date(now)
    at = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), h, min)
    if (at <= now) at += 24 * 3_600_000
  }
  return at > now && at < now + MAX_MS ? at : fallback
}
