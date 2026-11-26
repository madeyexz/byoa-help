// Builds the E2B template `byoa-help`: byoa's own template (Node and the pinned, unmodified harnesses), with rg and
// byoa's repository at the commit that main has now. The job is read-only with no network, so the repository must be in
// the template. Run it after byoa's main changes (the workflow template.yml runs it each day): `npm run template`, with
// E2B_API_KEY set. Its sandboxes have 2 vCPU and 4 GiB (npm install of the three harnesses needs more than the default). The commit is in the command, so E2B's build cache does not keep an old copy.
import { Template } from 'e2b'
import { e2bTemplate } from '@madeyexz/byoa/sandbox/e2b'

const REPO = 'madeyexz/byoa'
const r = await fetch(`https://api.github.com/repos/${REPO}/commits/main`, { headers: { accept: 'application/vnd.github.sha' } })
if (!r.ok) throw new Error(`GitHub: ${r.status}`)
const sha = (await r.text()).trim()

const t = e2bTemplate()
  .aptInstall(['git', 'ripgrep'])
  .runCmd(`git clone --quiet --filter=blob:none https://github.com/${REPO} /home/user/byoa && git -C /home/user/byoa checkout --quiet ${sha}`, { user: 'user' })
await Template.build(t, process.env.E2B_TEMPLATE || 'byoa-help', { cpuCount: 2, memoryMB: 4096, onBuildLogs: (l) => console.log(String(l.message ?? l)) })
console.log(`byoa-help template: ${REPO}@${sha.slice(0, 7)}`)
