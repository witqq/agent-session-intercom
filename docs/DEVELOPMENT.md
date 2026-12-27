# Development

## Prerequisites

- Node.js 24.18 or newer
- pnpm 11.21
- Git

## Setup and build

```bash
pnpm install
pnpm build
```

The package is a CLI/library and does not have a development server. To exercise it locally, build and
link the executable:

```bash
npm link
agent-session-intercom --help
```

The CLI connects only to an existing Unix socket. Do not start an extra app-server as an implicit fallback.
The local link is for source development only; release verification installs the published package into a
fresh temporary npm prefix without this checkout or its `node_modules`.

## Configuration

Production source reads environment variables only in `src/config/environment.ts`:

- `CODEX_APP_SERVER_SOCKET`: explicit existing Unix socket path.
- `CODEX_HOME`: Codex data directory used to derive the default control socket.
- `CODEX_THREAD_ID`: current Codex thread, used automatically as sender identity and reply address.
- `AGENT_SESSION_INTERCOM_SOURCE_ENDPOINT`: stable endpoint id for `CODEX_THREAD_ID` when automatic source
  discovery would be ambiguous.
- `AGENT_SESSION_INTERCOM_TIMEOUT_MS`: positive JSON-RPC request timeout in milliseconds; default
  `20000`. This budget applies to each `thread/list` page after the endpoint connects.
- `AGENT_SESSION_INTERCOM_DISCOVERY_TIMEOUT_MS`: positive per-endpoint discovery connection and
  initialize-handshake timeout; default `2000`. It does not shorten the request budget for a healthy
  connected endpoint.
- `AGENT_SESSION_INTERCOM_DISCOVERY_CONCURRENCY`: concurrent endpoint probe limit from 1 through 16;
  default `4`.

Session discovery always considers the default socket derived from `CODEX_HOME` and additionally considers
`CODEX_APP_SERVER_SOCKET` when set. The endpoint registry is
`$CODEX_HOME/agent-session-intercom/state.json`; production code does not accept a separate state-path
override. Custom endpoints enter it only after `endpoints add` or a successful explicit `--socket`
connection.

The private state schema is upgraded only by writes: endpoint-only state is v1, the first delivery write
produces v2, and the first contact write chains to v3 while preserving endpoints and complete delivery
records. Contact aliases are explicit durable identities; live discovery may refresh descriptive metadata
but must never create, rebind, or rename one.

No credential is required for the local Unix socket. Do not add secrets or machine-specific paths to the
repository.

## Quality commands

```bash
pnpm format
pnpm verify
```

`pnpm format` is explicit and mutating. Git hooks only check staged content and types; they never rewrite
source. `pnpm verify` runs `pnpm pack:check` and reuses its build for the tests. Standalone tests still
build first. `pnpm pack:check` runs the package prepack build, validates the 1.0.0 repository/license/bin/export
metadata, and rejects files outside the distributable allowlist. Tests must be run through the documented
pnpm scripts described in `docs/TESTING.md`.
