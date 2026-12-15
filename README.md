<h1 align="center">Experience Engine</h1>

<p align="center">
  <strong>Continual learning infrastructure for AI coding agents.</strong><br>
  Agents don't just remember facts — they learn from mistakes, generalize principles, and get better with every session.
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-yellow">
  <img alt="Node.js 22+" src="https://img.shields.io/badge/node-22%2B-green">
  <img alt="Zero Dependencies" src="https://img.shields.io/badge/runtime%20deps-zero-brightgreen">
  <img alt="Works Offline" src="https://img.shields.io/badge/works-offline-blue">
  <img alt="Agents" src="https://img.shields.io/badge/agents-Claude%20%7C%20Codex%20%7C%20Gemini%20%7C%20OpenCode%20%7C%20Antigravity-purple">
  <img alt="npm" src="https://img.shields.io/npm/v/@muonroi/experience-engine">
</p>

---

> Instead of accumulating facts linearly, knowledge evolves: incidents are captured, promoted to behavioral rules when confirmed, and generalized into principles that fire on novel cases never seen before. Memory shrinks as capability grows.

<p align="center">
  <img src="assets/demo/demo.gif" alt="Experience Engine intercepting a mistake in real time" width="820">
</p>

## Quick Start

**Just want to use it?** One command — any OS (Windows, macOS, Linux), no `git clone`, no Docker, no bash:

```bash
npx @muonroi/experience-engine init
```

`init` auto-detects a brain and wires your coding agent's hooks for you:

1. A local brain already running at `http://localhost:8082` → uses it (no token).
2. Otherwise, if Docker is available, it offers to start the local stack for you.
3. Otherwise it sets up a **thin client** against a remote brain — point it at one:

```bash
npx @muonroi/experience-engine init --server https://your-brain.example.com --token <TOKEN>
```

Add `--yes` for a non-interactive install. Windows is supported natively — no Git Bash required.

On Windows, `experience-engine setup` uses the native Node installer starting
with 0.10.1. With a remote server already configured, use
`experience-engine init --yes` to restore missing runtime files. Version
0.10.0 also supports this repair command in PowerShell. Avoid `--clean`
when repairing an existing client.

### Keep the brain fed — `sync`

`init` wires your agent so it learns *going forward*. To backfill the brain from this
machine's existing agent history (and re-run it periodically), use `sync` — also
cross-platform, no bash:

```bash
npx @muonroi/experience-engine sync
```

It extracts your Claude/Codex/Gemini **sessions** and imports curated **`MEMORY.md`**
files into the configured brain (incremental — only new content each run). Useful flags:

```bash
npx @muonroi/experience-engine sync --max 100        # extract more sessions this run
npx @muonroi/experience-engine sync --sessions-only  # skip curated-memory import
npx @muonroi/experience-engine sync --memory-only    # only import MEMORY.md
npx @muonroi/experience-engine sync --dry-run        # show what would be sent
npx @muonroi/experience-engine sync --upgrade        # refresh the runtime first, then sync
```

This is the cross-platform equivalent of `bash upgrade.sh --sync-only` and honors your
thin-client `config.json` (it POSTs to the configured remote brain). Run it on a schedule
(cron / Task Scheduler) to keep the brain current.

Starting with 0.10.1, remote sync uses the tools bundled with the CLI even
if an older profile is incomplete. Progress markers remain in
`~/.experience`. A dry run skips runtime upgrades and marker updates.
If a sync step fails, the CLI exits nonzero, keeps the previous success
timestamp and retries failed items on the next sync. Accepted background
extraction means the server acknowledged the request. The eventual number
of experiences stored is reported separately by the server.

### Managed thin clients (0.10.0)

On a fresh machine with Node.js 22+ and the agent CLIs installed, run this from a
trusted terminal. Choose a short, non-sensitive device name. For a hosted brain,
decline local Docker startup and enter the URL and credentials locally when prompted.
Use this installer on clients only. It prunes full-brain modules.

```sh
npx --yes @muonroi/experience-engine@latest init --agents claude,codex,agy --auto-update --client-name dev-mac
npx --yes @muonroi/experience-engine@latest client status
```

On an existing remote client, use the same commands with `--remote --yes` added
to `init` to reuse the configured server. Reinstallation preserves the device ID.
An explicit list installs missing registrations. Without a list, an upgrade
preserves opt-outs and a fresh install detects native AGY via the executable,
`~/.gemini/antigravity-cli` or existing native hooks.

Check `agents` for `registered`, then open a new session in each CLI and review
any hook trust prompts. Registration checks files and settings only. Confirm actual
delivery in a session on a repo with known experience. If a hook is disabled, malformed
or conflicts with an existing group, inspect the settings before enabling it manually.

Native AGY uses a named group in `~/.gemini/config/hooks.json`. New registrations
request a short project brief at SessionStart when a Git project can be identified.
The request includes the project slug, session ID, runtime and limit. Existing native
groups keep their behavior. If `~/.experience` is a symlink, run the installer from
the owning profile. PreInvocation and PostToolUse decision checks still
require local project review and opt-in.

Automatic background checks are opt-in. The first eligible remote hook or recall
after 24 hours starts a detached check against the public npm registry. Idle
machines wait for activity. The worker accepts newer stable releases within
the same major version, checks npm SHA-512 integrity before offline installation,
disables lifecycle scripts, checks the file manifest, and smoke-tests the runtime.
It requires npm alongside Node. Local edits stop replacement. A failed activation
restores the previous files and pauses updates. A failed network check leaves the
running client intact. Major upgrades, new agent wiring and file removals require
manual initialization. An interrupted activation is recovered on the next updater run.
Run one of the following commands to manage the current machine.

```sh
npx --yes @muonroi/experience-engine@latest client update
npx --yes @muonroi/experience-engine@latest client rollback
npx --yes @muonroi/experience-engine@latest client disable
npx --yes @muonroi/experience-engine@latest client enable
```

Rollback is available after a managed update. Backups under
`~/.experience/client-rollback-*` contain managed files and their manifest.
The updater leaves credentials, learned data, agent settings and the global CLI alone.

#### Client dashboard

```sh
npx --yes @muonroi/experience-engine@latest clients
npx --yes @muonroi/experience-engine@latest clients --html clients.html
npx --yes @muonroi/experience-engine@latest clients --json
```

The CLI uses the configured brain and its full token. The authenticated
`GET /api/clients` endpoint requires an upgraded server with full-token
authentication. HTML output is a private, offline snapshot. Use a new filename
for each export. Compare client versions against the running CLI, preferably
`@latest`. Each managed client reports a random installation ID, chosen alias,
version, auto-update setting and last update result on existing requests.
A server records successful deliveries, retaining up to 500 clients for 90 days.
The inventory omits addresses, commands, raw tool content, hostnames and secrets.
A dash means no observed delivery. A cached, idle or filtered hook can be silent.
Legacy clients are invisible until bootstrapped. Treat device metadata as
self-reported diagnostics, never as proof of identity.

### Stay current — `check-update` / `update`

Check whether a newer release is on npm, and update in place:

```bash
npx @muonroi/experience-engine check-update   # compare installed vs registry latest (no changes)
npx @muonroi/experience-engine update          # update if behind
npx @muonroi/experience-engine update --force  # re-run even when already current
```

`check-update` exits `0` (up to date), `10` (update available), or `1` (check
failed) — handy in scripts. `update` auto-detects the install mode: a git checkout
runs `bash upgrade.sh`; a plain npm install runs `npm i -g @muonroi/experience-engine@latest`
and then refreshes `~/.experience` (cross-platform, no bash needed for the npm path).

### Self-host the brain (advanced)

To run the full stack (Qdrant + Ollama + API) on your own machine:

```bash
git clone https://github.com/muonroi/experience-engine.git
cd experience-engine
docker compose up -d
```

Starts Qdrant (6333), Ollama (11434), and Experience Engine API (8082). Zero API keys. Zero config files.

```bash
curl http://localhost:8082/health
# {"status":"ok","qdrant":{"status":"ok"},"fileStore":{"status":"ok"}}
```

Running `node server.js` directly: without `server.authToken` in
`~/.experience/config.json` it listens on `127.0.0.1` only; with a token it listens on
all interfaces so thin clients can reach it. Override either way with `server.host`
(env `EXP_SERVER_HOST`). The server logs `server_unauthenticated` at startup if it is
exposed without a token.

The Docker image runs the server as the unprivileged `node` user with its data at
`/home/node/.experience`. Upgrading from an image before 0.9 (root, `/root/.experience`)
needs no manual step with `docker compose`: the `experience_data` volume is remounted at
the new path and its ownership is fixed on first start. If you mount the volume yourself,
point it at `/home/node/.experience`.

Then run `npx @muonroi/experience-engine init` (or `bash .experience/setup.sh` for the full local-install wizard) to wire your agent to it.

## Documentation

Full documentation at **[docs.muonroi.com/docs/experience-engine](https://docs.muonroi.com/docs/experience-engine/overview)**

| Topic | Link |
|---|---|
| Overview & architecture | [Overview](https://docs.muonroi.com/docs/experience-engine/overview) |
| Getting started | [Getting Started](https://docs.muonroi.com/docs/experience-engine/getting-started) |
| How it works | [How It Works](https://docs.muonroi.com/docs/experience-engine/how-it-works) |
| Configuration reference | [Configuration](https://docs.muonroi.com/docs/experience-engine/configuration) |
| REST API reference | [API Reference](https://docs.muonroi.com/docs/experience-engine/api-reference) |
| Observability & stats | [Observability](https://docs.muonroi.com/docs/experience-engine/observability) |
| Python SDK | [Python SDK](https://docs.muonroi.com/docs/experience-engine/python-sdk) |

## Agent instructions (auto-managed)

Install and upgrade write a small **managed block** (delimited by
`<!-- experience-engine:start -->` / `<!-- experience-engine:end -->`) into each
installed agent's config — `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md`,
`~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md` — so agents load the
Experience Engine workflow at session start. The block is refreshed idempotently
on every `upgrade.sh`, so guidance never goes stale.

The block stays concise and points to the full reference shipped at
`~/.experience/AGENT_GUIDE.md` (active recall, the feedback verdict table, and the
noise decision tree). The two commands agents use:

```bash
node ~/.experience/exp-recall.js "<your question>"          # actively query the brain
node ~/.experience/exp-feedback.js followed|ignored|noise <id> <col>   # report the verdict
```

Use the helper for feedback — never raw `curl …:8082/api/feedback`, which
silently no-ops on thin-client installs.

To manage your own agent config instead, set `EXPERIENCE_SKIP_MD_INJECT=1` before
running setup/upgrade and the injection is skipped.

## Requirements

- Node.js 22+
- One of: Docker · Qdrant Cloud (free tier) · VPS with Qdrant
- One of: Ollama (free, local) · API key for any supported provider

## License

MIT © [muonroi](https://github.com/muonroi)
