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

## Configuration

Production source reads environment variables only in `src/config/environment.ts`:

- `CODEX_APP_SERVER_SOCKET`: explicit existing Unix socket path.
- `CODEX_HOME`: Codex data directory used to derive the default control socket.
- `CODEX_THREAD_ID`: current Codex thread, used automatically as sender identity and reply address.
- `AGENT_SESSION_INTERCOM_TIMEOUT_MS`: positive JSON-RPC request timeout in milliseconds.

No credential is required for the local Unix socket. Do not add secrets or machine-specific paths to the
repository.

## Quality commands

```bash
pnpm format
pnpm verify
```

`pnpm format` is explicit and mutating. Git hooks only check staged content and types; they never rewrite
source. Tests must be run through the documented pnpm scripts described in `docs/TESTING.md`.
