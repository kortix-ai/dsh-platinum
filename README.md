# Platinum sandbox for DeepSeek Harness

Run DeepSeek Harness's shell and file tools in a [Platinum](https://platinum.dev) sandbox, a Linux
microVM, instead of on your machine. The harness, the model connection and session storage stay
where `dsh` runs; every command the agent runs and every file it reads or writes is in the sandbox.

```bash
dsh plugin --profile headless add github:kortix-ai/dsh-platinum
export PLATINUM_API_KEY=...   # from your secret store
dsh --profile headless "run uname -a and write hello.py"
```

What you get:

- **One sandbox per `dsh` process.** Created on first use from the `pt-base` template, deleted when
  the process exits. A headless run is one session, so one session gets one sandbox. `keep: true`
  leaves it running instead, and `sandboxId` attaches to an existing one.
- **The harness's own tools, unchanged.** `bash` (foreground, background jobs, timeouts, kills),
  `read`, `write`, `edit`, `apply_patch` and the job tools keep their names, arguments and results.
  The plugin replaces the providers underneath them, not the tools.
- **The harness's own file rules.** Version guards (a write after someone else changed the file is
  refused), CRLF preservation, binary detection, atomic replacement and mode preservation come from
  DeepSeek Harness's shared file operations, run against the sandbox.
- **Output while it runs.** Commands run as Platinum managed processes and their output streams
  back as it is written, so `job_output` on a background command shows progress.
- **A hard lifetime.** New sandboxes get a TTL (default 3600 s), so a sandbox outlives a crashed
  `dsh` by at most that long.

## What runs where

| Runs in the Platinum sandbox | Stays on your machine |
| --- | --- |
| `bash` commands and background jobs | the harness process, plugins and configuration |
| `read`, `write`, `edit`, `apply_patch` | model requests (DeepSeek or another provider) |
| working directory checks and project instruction lookups (they read through the same filesystem) | session logs and storage under `DSH_HOME` |
| saved copies of oversized tool results (`/tmp/dsh-spill`) | MCP servers you configured, web search and fetch |

Turned off by the bundle, because they would start programs on your machine against your
machine's paths: `glob` and `grep` (`tool-fs-search`, it runs the packaged ripgrep), PowerShell,
and the programmatic tool calling runtime with the `workflow` tool built on it. In the sandbox,
`bash` runs `grep` and `find`. The permission presets row is off too: it refuses to load over a
shell that does not confine file effects (see Disclosure).

## Requirements

- DeepSeek Harness `0.3.0-rc.4` or a later `0.3.x` (the peer range is `>=0.3.0-rc.4 <0.4.0-0`).
  Tested with `@deepseek-ai/dsh@0.3.0-rc.4`, the `latest` tag at the time of writing, on Node.js
  24.22.3 with pnpm 11.29.1 (the `dsh plugin` command needs pnpm 11; pnpm 8 refuses to add to the
  profile).
- A Platinum API key with permission to create, run and delete sandboxes.
- A template with bash and GNU coreutils (`stat`, `realpath`, `find`, `base64`). `pt-base` has them.
- A profile built on `@deepseek-ai/dsh-base`. `headless` was tested. The other base profiles were
  not; the web app starts sessions in a directory on your machine, which does not exist in the
  sandbox.

## Install

From GitHub (the package is not on npm yet):

```bash
dsh plugin --profile headless add github:kortix-ai/dsh-platinum
```

The repository commits its built `dist/`, so the install runs no build script. `dsh plugin` turns
the bundle on in the profile's `package.json`; `dsh plugin --profile headless remove dsh-platinum`
takes it out again. To keep your normal profile untouched, install into a second profile made from
the same template.

## Configure

The API key comes only from the environment. It is passed to the Platinum SDK and never written to
a file, a log, or the sandbox.

| Variable | Meaning |
| --- | --- |
| `PLATINUM_API_KEY` | required |
| `PLATINUM_BASE_URL` | API base URL; `PLATINUM_API_URL` is read when it is unset; default `https://api.platinum.dev` |

Settings go in the profile's own `cordis.patch.yml` (`$DSH_HOME/profiles/<name>/cordis.patch.yml`),
which overrides the bundle:

```yaml
- id: platinum
  config:
    template: pt-base
    region: eu-west
    ttlSeconds: 3600
    keep: false
    workdir: /workspace
```

| Row `platinum` | Default | Meaning |
| --- | --- | --- |
| `template` | `pt-base` | Template new sandboxes boot from. |
| `region` | Platinum's choice | Region for new sandboxes. |
| `ttlSeconds` | `3600` | Hard lifetime of a new sandbox (60 to 86400); Platinum deletes it after this. `0` sets none. |
| `keep` | `false` | Leave the sandbox running when `dsh` exits; a warning names it. |
| `sandboxId` | none | Attach to this sandbox instead of creating one. The plugin never deletes it. |
| `workdir` | `/workspace` | Where commands start and relative paths resolve; created if missing. A headless session's working directory is this directory. |
| `cpu`, `ramMb` | template's | Size of a new sandbox. |
| `internet` | `true` | `false` creates the sandbox with no outbound route. |
| `apiUrl` | see above | API base URL. |
| `createTimeoutMs` | `120000` | How long to wait for a new sandbox to reach `running`. |

| Row `platinum-shell` | Default | Meaning |
| --- | --- | --- |
| `timeoutMs` | `120000` | Default command deadline. |
| `maxTimeoutMs` | `600000` | Largest deadline a call may ask for. |
| `maxOutputBytes` | `64000` | Bytes of output kept per stream (the tail). |

`platinum-fs` takes `diffBasisMaxBytes` (default 10 MiB) and `platinum-spill` takes `root`
(default `/tmp/dsh-spill`).

## How it works

DeepSeek Harness reaches files and commands through three services that any plugin can provide:
`ctx.fs` (`@deepseek-ai/dsh-fs`), `ctx.shell` (`@deepseek-ai/dsh-shell`) and `ctx.spillStore`
(`@deepseek-ai/dsh-spill`). The harness's own SSH plugins use the same seam to move them to another
host. This bundle (`cordis.patch.yml`, declared under `dsh.bundle` in `package.json`) disables the
local rows that provide them and inserts four rows:

- `platinum` (`ctx.platinum`) creates the sandbox on first use with the Platinum TypeScript SDK
  (`@platinum-dev/sdk` 0.13.7) and deletes it when the composition shuts down.
- `platinum-shell` runs each command as `bash -c` in a Platinum managed process with the requested
  working directory and environment (`NO_COLOR`, `TERM=dumb`, `PAGER=cat` and the harness's
  `DSH_*` facts; no variable from your machine). Output is read from the process stream into a
  bounded tail buffer per stream. Deadlines and cancellation kill the process group.
- `platinum-fs` runs the harness's shared file operations
  (`@deepseek-ai/dsh-util-file-operations`) over a small `node:fs` subset that reaches the sandbox:
  metadata, `realpath`, `mkdir`, `rename` and `link` as GNU coreutils commands through `exec`,
  contents through the sandbox file API. A directory listing is one command.
- `platinum-spill` writes oversized tool results to the sandbox, so the path the model is given is
  one it can read.

## Disclosure

- **Network.** The plugin calls the Platinum API with your `PLATINUM_API_KEY`. Every command, file
  path and file content the agent's tools handle goes to your sandbox through that API.
- **Billing.** The first tool call of a `dsh` process creates a sandbox in the key's organization,
  billed by Platinum, without a prompt. It is deleted at exit, or by its TTL.
- **Metadata.** New sandboxes carry the metadata `created_by: dsh-platinum`.
- **Approvals.** The shell and filesystem providers do not confine file effects inside the sandbox,
  so the bash tool offers no sandbox escalation and commands run as `root` in the microVM without a
  prompt. DeepSeek Harness's `read-only` and `workspace-write` modes are not enforced inside it.
- **Outbound traffic.** Sandboxes reach the internet unless `internet: false`.
- **Local state.** None besides what the harness already stores. No telemetry.

## Known limitations

- One sandbox per `dsh` process. In a long-running profile that serves several sessions (the web
  app), they share it.
- Your project files are not copied in. The agent starts in an empty `workdir`; clone or fetch what
  it needs from there, or attach to a prepared sandbox with `sandboxId`.
- Output past `maxOutputBytes` keeps only its tail and is not saved to a file. The sandbox's own
  output buffer holds the last 256 KiB per stream, so very fast output can skip bytes; the result
  is then marked truncated.
- A command's background children (`cmd &`) end with the command. Use `run_in_background` for
  servers.
- File watching is not supported (the base provider's refusal applies).
- `--permission-mode` and the permission presets are not available (the row is off).
- Each file operation is a few API round trips: a read is two after the path is resolved, a new
  file five, an edit six. See the measured times below.

## Tests

```bash
npm ci
npm test            # unit tests, no network: the providers against a local stand-in sandbox
npm run typecheck

# Live, against a real API; creates sandboxes and checks they are deleted
export PLATINUM_API_KEY=...                       # from your secret store, not a command argument
export PLATINUM_BASE_URL=https://api.platinum.dev
npm run test:live                                 # the providers alone
node tests/live/e2e.mjs                           # a real dsh headless session, scripted model
```

The unit tests run the same shell scripts and file requests the providers send to Platinum, against
a stand-in that executes them with local bash and GNU tools.

`tests/live/e2e.mjs` installs the plugin with `dsh plugin add` into a fresh `DSH_HOME`, starts a
scripted model endpoint (the Messages streaming protocol the DeepSeek adapter speaks, so no model
provider is called), runs `dsh --profile headless --json`, and checks through the API that the
sandbox is gone afterwards.

## Results

Measured on 2026-12-23 against Platinum's Dev API from a machine in Europe, with
`@deepseek-ai/dsh@0.3.0-rc.4` and `pt-base`.

`DSH_PLATINUM_SPEC=github:kortix-ai/dsh-platinum node tests/live/e2e.mjs`: a
`dsh --profile headless --json` session, the plugin installed from this repository with
`dsh plugin add`, ten scripted model turns. Times are from the harness's `tool_call` event to its
`tool_result` event:

```text
install             exit 0 in 10.4 s (dsh plugin --profile headless add github:kortix-ai/dsh-platinum)
session             exit 0 in 41.6 s, sandbox sbx_01MAJHMNXNRXM7M8C7ZKMDDPE3 (pt-base, TTL 1 h)
bash        0.23 s  Linux aec-sandbox 6.8.0-88-generic ... x86_64 GNU/Linux | Debian GNU/Linux 13 (trixie) | cwd=/workspace user=root
write       0.53 s  /workspace/notes/hello.txt: Created file
read        0.31 s  1: hello from a DeepSeek Harness session
edit        0.46 s  The file /workspace/notes/hello.txt has been updated successfully.
bash        0.19 s  goodbye from a DeepSeek Harness session | f7611863...  notes/hello.txt
bash (bg)   0.12 s  started background job bash-b6541fe64e584947
job_output  0.00 s  tick 1 ... tick 5 | [status: running]
job_output  0.00 s  tick 6 | [status: completed, exit code: 0]
bash        0.24 s  [stderr] about to fail | ls: cannot access '/no/such/path': No such file or directory | [exit code: 7]
after exit          GET /v1/sandboxes/sbx_01MAJHMNXNRXM7M8C7ZKMDDPE3 -> 404
```

`npm run test:live` (the providers alone): sandbox ready in 1.2 s, `uname` 155 ms, write 309 ms,
read 108 ms, edit 340 ms, first output of a 5 s streaming command after 92 ms, a 1.5 s deadline
killed `sleep 30` and returned after 2.2 s; the sandbox returned 404 after shutdown.

## Why a microVM

The agent's commands get their own kernel, filesystem and network interface, so a command that
deletes files, installs packages or leaves processes behind changes the sandbox, not your machine.
Deleting the sandbox at the end removes all of it.

## License

MIT. See [LICENSE](LICENSE).

## See also

- [DeepSeek Harness plugin directory](https://agentharnessguide.com/deepseek-harness-plugins/) and [remote sandbox guide](https://agentharnessguide.com/deepseek-harness-remote-sandbox/)
