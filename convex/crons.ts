import { cronJobs } from 'convex/server'
import { internal } from './_generated/api.js'

const crons = cronJobs()
// jobs whose action died, visitors to forget, and the line of jobs (help.sweep)
crons.interval('sweep', { minutes: 1 }, internal.help.sweep)
export default crons
