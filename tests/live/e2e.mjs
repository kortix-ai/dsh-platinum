#!/usr/bin/env node
/**
 * End-to-end run of a real DeepSeek Harness headless session with this plugin installed, against a real Platinum
 * API. The model is the scripted endpoint in `scripted-model.mjs`, so no model provider is called; every tool call it
 * makes runs through the harness's own bash, file and job tools, and from there through this plugin into the sandbox.
 *
 * Environment:
 *   PLATINUM_API_KEY    required; read from the environment only
 *   PLATINUM_BASE_URL   optional API URL (default https://api.platinum.dev)
 *   DSH_BIN             the `dsh` executable (default: `dsh` on PATH)
 *   DSH_PLATINUM_SPEC   what `dsh plugin add` installs (default: this checkout, as file:<dir>)
 *   DSH_E2E_HOME        DSH_HOME to use (default: a new temporary directory)
 *
 * Prints one line per checked behavior and writes the whole transcript under tests/live/out/.
 */

import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Platinum } from '@platinum-dev/sdk'
import { startScriptedModel } from './scripted-model.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..')
if (!process.env.PLATINUM_API_KEY) {
  console.error('PLATINUM_API_KEY is not set')
  process.exit(2)
}
const dsh = process.env.DSH_BIN ?? 'dsh'
const spec = process.env.DSH_PLATINUM_SPEC ?? `file:${repo}`
const home = process.env.DSH_E2E_HOME ?? await mkdtemp(join(tmpdir(), 'dsh-platinum-e2e-'))
const work = await mkdtemp(join(tmpdir(), 'dsh-platinum-cwd-'))

function run(argv, env, { input } = {}) {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    const child = spawn(argv[0], argv.slice(1), { env: { ...process.env, ...env }, cwd: work, stdio: ['pipe', 'pipe', 'pipe'] })
    const out = []
    const err = []
    let pending = ''
    child.stdout.on('data', (chunk) => {
      out.push(chunk)
      pending += chunk.toString('utf8')
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) if (line.trim() !== '') arrivals.push({ atMs: Date.now() - t0, line })
    })
    child.stderr.on('data', chunk => err.push(chunk))
    child.stdin.end(input ?? '')
    child.on('close', code => resolvePromise({ code, ms: Date.now() - started, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }))
  })
}

const jobIdFrom = results => /started background job (\S+)/u.exec(results.at(-1)?.text ?? '')?.[1] ?? /started background job (\S+)/u.exec(results.map(r => r.text).join('\n'))?.[1]

const steps = [
  { tool: 'bash', input: { description: 'Show the machine', command: 'uname -a; . /etc/os-release; echo "$PRETTY_NAME"; echo "cwd=$(pwd) user=$(id -un) nproc=$(nproc)"' } },
  { tool: 'write', input: { file_path: 'notes/hello.txt', content: 'hello from a DeepSeek Harness session\n' } },
  { tool: 'read', input: { file_path: 'notes/hello.txt' } },
  { tool: 'edit', input: { file_path: 'notes/hello.txt', old_string: 'hello', new_string: 'goodbye' } },
  { tool: 'bash', input: { description: 'Check the file from the shell', command: 'cat notes/hello.txt && sha256sum notes/hello.txt' } },
  { tool: 'bash', input: { description: 'Stream for six seconds', command: 'for i in 1 2 3 4 5 6; do echo "tick $i"; sleep 1; done', run_in_background: true } },
  { tool: 'job_output', delayMs: 2500, input: results => ({ job_id: jobIdFrom(results) }) },
  { tool: 'job_output', input: results => ({ job_id: jobIdFrom(results), wait: true, timeout_ms: 30000 }) },
  { tool: 'bash', input: { description: 'Fail on purpose', command: 'echo about to fail >&2; ls /no/such/path; exit 7' } },
  { text: 'All checks ran.' },
]

const timeline = []
const arrivals = []
const t0 = Date.now()
const client = new Platinum({ apiUrl: process.env.PLATINUM_BASE_URL, token: process.env.PLATINUM_API_KEY })
let sandboxId
/** The sandbox the session created: the plugin's newest one, looked up once the first tool call has run. */
async function findSandbox() {
  const page = await client.sandboxes.list({ limit: 200 })
  const mine = page.rows
    .filter(row => row.metadata?.created_by === 'dsh-platinum' && Date.parse(row.createdAt) >= t0 - 60_000)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  return mine[0]
}
const model = await startScriptedModel(steps, {
  onStep: (index, results) => {
    timeline.push({ step: index, atMs: Date.now() - t0, lastResult: results.at(-1) ?? null })
    if (index === 1) findSandbox().then((row) => { sandboxId = row?.id; if (row) console.log(`sandbox during run: ${row.id} ${row.state} template=${row.templateName ?? row.templateId} ttl_until=${row.expires_at ?? 'none'}`) }, (error) => { console.error(`sandbox lookup failed: ${error.message}`) })
  },
})

const env = {
  DSH_HOME: home,
  DEEPSEEK_BASE_URL: model.url,
  DEEPSEEK_API_KEY: 'scripted-model',
}

const install = await run([dsh, 'plugin', '--profile', 'headless', 'add', spec], env)
if (install.code !== 0) {
  console.error(install.stdout, install.stderr)
  process.exit(1)
}
const session = await run([dsh, '--profile', 'headless', '--json', 'Run the Platinum sandbox checks.'], env)
await model.close()

if (sandboxId === undefined) sandboxId = (await findSandbox().catch(() => undefined))?.id
let after = 'unknown'
if (sandboxId !== undefined) {
  try {
    const state = await client.sandboxes.get(sandboxId)
    after = state.state
  } catch (error) {
    after = error?.status === 404 ? 'not found (404)' : `error: ${error?.message}`
  }
}

const calls = new Map()
for (const { atMs, line } of arrivals) {
  let event
  try { event = JSON.parse(line) } catch { continue }
  if (event.type === 'tool_call') calls.set(event.callId, { tool: event.tool, input: event.input, startMs: atMs })
  if (event.type === 'tool_result' && calls.has(event.callId)) calls.get(event.callId).endMs = atMs
}
const toolMs = [...calls.values()].map(call => call.endMs === undefined ? null : call.endMs - call.startMs)
const outDir = join(here, 'out')
await mkdir(outDir, { recursive: true })
const file = join(outDir, `e2e-${new Date().toISOString().replace(/[:.]/gu, '-')}.json`)
await writeFile(file, JSON.stringify({ spec, install: { code: install.code, ms: install.ms }, session: { code: session.code, ms: session.ms }, sandboxId, after, timeline, calls: [...calls.entries()], stdout: session.stdout, stderr: session.stderr }, null, 2))

const show = (label, text) => console.log(`${label.padEnd(22)} ${String(text).trim().replaceAll('\n', ' | ').slice(0, 300)}`)
show('install', `exit ${install.code} in ${(install.ms / 1000).toFixed(1)} s (${spec})`)
show('session', `exit ${session.code} in ${(session.ms / 1000).toFixed(1)} s, sandbox ${sandboxId ?? 'not found'}`)
if (session.stderr.trim() !== '') show('session stderr', session.stderr)
for (let index = 1; index < timeline.length; index += 1) {
  const step = steps[index - 1]
  const took = toolMs[index - 1]
  show(`${step.tool}${step.input?.run_in_background ? ' (background)' : ''}`, `${took === null || took === undefined ? '?' : (took / 1000).toFixed(2)} s: ${timeline[index].lastResult?.text ?? ''}`)
}
show('sandbox after exit', after)
console.log(`transcript: ${file}`)
process.exit(session.code === 0 && (after === 'deleted' || after.startsWith('not found')) ? 0 : 1)
