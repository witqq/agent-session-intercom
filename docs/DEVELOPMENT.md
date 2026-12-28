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

## Pair two profiles

Use this checkout's build for paired mode. Use two trusted profiles of the same OS user, each with
an existing local app-server. The first profile owns the shared Intercom state. Before pairing, check
that the second has no independent Intercom state file. If it does, pairing stops. Keep the profiles
independent until the records have been reviewed. There is no automatic merge.

Set the same ordered pair in both CLI environments or in their common launcher. With these two
profile directories, run the following export in your verification shell and place it before the
launcher invokes the built CLI.

```sh
export AGENT_SESSION_INTERCOM_PROFILES="$HOME/.codex:$HOME/.codex2"
```

Keep each caller's existing `CODEX_HOME` and `CODEX_THREAD_ID`. From the checkout verify discovery
in both directions without sending a message.

```sh
CODEX_HOME="$HOME/.codex" node dist/cli.js who --json
CODEX_HOME="$HOME/.codex2" node dist/cli.js who --json
```

Both outputs should show reachable `current` and `peer` endpoints with the roles reversed.
Use the same configured build on both sides. Running an older client against the second home can
create a separate ledger. To unpair, remove the setting on both sides. The first profile keeps the
shared file, and the second returns to its own state. Do not replay messages across independent
ledgers. No Codex credentials, histories or usage limits are transferred.

## Configuration

Production source reads environment variables only in `src/config/environment.ts`:

- `CODEX_APP_SERVER_SOCKET`: explicit existing Unix socket path.
- `CODEX_HOME`: Codex data directory used to derive the default control socket.
- `AGENT_SESSION_INTERCOM_PROFILES` takes two distinct absolute profile directories separated by
  a colon on Unix. Only a matching home participates. If `CODEX_HOME` is unset it defaults to
  `$HOME/.codex`.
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

Discovery combines the current control socket, the paired socket when configured, the environment
socket and registered endpoints. `sessions --socket` selects only the specified socket. Intercom
stores the registry, contacts and delivery records in `agent-session-intercom/state.json` under the
first home of a pair or under the current home outside a pair. Explicit registration, successful
explicit list/send connections and adding contacts can persist endpoints. Automatic discovery alone
does not register them.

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
