// byoa's proxy (R3), at <deployment>.convex.site/byoa/mcp/<server>. The job's Codex calls log_feedback here with its
// job token; the tool runs in this HTTP action. The proxy needs no sandbox.
import { httpRouter } from 'convex/server'
import type { SandboxProvider } from '@madeyexz/byoa'
import { httpAction } from './_generated/server.js'
import { agentsFor } from './lib.ts'

const none = (): never => { throw new Error('byoa help: the proxy runs no sandbox') }
const noSandbox: SandboxProvider = { name: 'sprites', capabilities: { volumes: false }, create: none, resume: none, destroy: none, deleteVolume: none }

const http = httpRouter()
const proxy = httpAction((ctx, req) => agentsFor(ctx, noSandbox).proxy(req))
for (const method of ['GET', 'POST', 'DELETE'] as const) http.route({ pathPrefix: '/byoa/mcp/', method, handler: proxy })

export default http
