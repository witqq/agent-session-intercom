# agent-session-intercom

`agent-session-intercom` is a local CLI and typed ESM API for communicating with agents in sessions owned
by an already-running Codex app-server. It connects through the app-server WebSocket Unix control socket;
it does not start Codex or create a parallel resumed CLI session.

## Requirements

- Node.js 24.18 or newer
- pnpm 11.21
- a running Codex app-server with its Unix control socket enabled

## Local installation

```bash
pnpm install
pnpm build
npm link
agent-session-intercom --help
```

Session discovery checks the default control socket under `CODEX_HOME`, an optional
`CODEX_APP_SERVER_SOCKET`, and previously registered custom sockets. Pass `--socket <path>` for a
single-endpoint query. A successful explicit connection registers its canonical endpoint for later
discovery; an environment-only endpoint stays ephemeral.

## List sessions

```bash
agent-session-intercom sessions
agent-session-intercom sessions --search "report" --json
agent-session-intercom sessions --cwd "$PWD" --ndjson
```

The listing probes candidate endpoints concurrently with bounded connection timeouts. One stale socket is
reported as unreachable without hiding sessions from healthy endpoints. Each session contains a stable
endpoint id and composite address such as `ep_xxx:thread-id`, plus thread id, title, status, timestamp, and
only the basename of the project directory. It does not return socket paths, transcript contents, or the
absolute working directory. The CLI and typed APIs accept integer limits from 1 through 500 and reject
invalid values before issuing a `thread/list` request.
Human output includes a safe endpoint-id/source line for every unreachable candidate, so a partial or
all-failed discovery is not presented as a complete empty result.

## Manage custom endpoints

```bash
agent-session-intercom endpoints add /path/to/app-server.sock --label reports --json
agent-session-intercom endpoints list --json
agent-session-intercom endpoints remove <endpoint-id> --json
```

`endpoints add` verifies the existing app-server before saving it. The private registry is stored under
`CODEX_HOME` with user-only permissions. Default output contains the stable endpoint id, optional label,
and reachability only; the socket mapping remains private. Custom filesystem socket paths cannot be
enumerated automatically, so register each one once or use it successfully through `--socket`. The
registry accepts up to 62 custom endpoints, reserving discovery capacity for the default and environment
sources. If that catalog is full, an explicitly selected live socket remains usable; JSON output reports
`registration: "registry-full"` (or `endpointRegistration` for `send`) and human output warns that the
endpoint was not persisted.

## Send a message

```bash
agent-session-intercom send <target-thread-id> "Please review the report." \
  --from-project <sender-project> \
  --json
```

Use the composite `endpointId:threadId` returned by `sessions` to select an endpoint directly. A bare
thread id is resolved across reachable candidates when it has one match; duplicate matches fail without
delivery and require the composite address or an explicit `--socket`. When complete membership scanning has
no match, the configured single-socket route remains the compatibility fallback.
Bare-id resolution paginates each reachable endpoint to establish membership beyond the ordinary
500-session display limit. If pagination fails, cycles, or reaches its safety ceiling before absence can be
proved, the command rejects and requires a composite address or explicit socket instead of guessing.

Inside Codex, the CLI reads the sender and reply address from `CODEX_THREAD_ID`. Non-Codex callers must
pass `--from-thread <sender-thread-id>`; the option also provides an explicit override. The target receives
a versioned JSON envelope containing the message id and time, sender identity and project, reply address,
and message text. An active target uses `turn/steer` with its exact active turn id. An idle target uses
`turn/start`; a not-loaded target is resumed through app-server before `turn/start`.

### Envelope schema

The model-visible input begins with `[agent-session-intercom/v1]`, followed by JSON with this shape:

```json
{
  "protocol": "agent-session-intercom",
  "version": 1,
  "messageId": "16e66e8a-008c-4f09-86d7-dcaef30c7d36",
  "sentAt": "2026-08-14T17:30:00.000Z",
  "sender": {
    "kind": "codex-agent",
    "threadId": "sender-thread-id",
    "project": { "name": "source-project" },
    "label": "optional-agent-label"
  },
  "replyTo": {
    "scheme": "codex-thread",
    "threadId": "sender-thread-id",
    "appServer": "local-control"
  },
  "content": { "type": "text", "text": "Please review the report." }
}
```

The runtime Zod schema requires a UUID message id, ISO timestamp, non-empty sender thread/project, matching
explicit reply address, and non-empty text. The socket path is not part of the envelope.

## Typed API

```ts
import {
  AppServerClient,
  collectEndpointCandidates,
  discoverSessions,
  listThreads,
  loadEnvironment,
  LocalStateStore,
  resolveTarget,
  sendMessage,
} from 'agent-session-intercom';

const client = new AppServerClient({ socketPath });
await client.connect();
const sessions = await listThreads(client, { limit: 20 });
await sendMessage(client, {
  targetThreadId: sessions[0].id,
  text: 'Ping',
  sender: {
    kind: 'codex-agent',
    threadId: senderThreadId,
    project: { name: 'source-project' },
  },
});
await client.close();

const environment = loadEnvironment();
const store = new LocalStateStore(environment.statePath);
const candidates = await collectEndpointCandidates({ environment, store });
const discovered = await discoverSessions({ candidates, store, limit: 20 });
const firstSession = discovered.flatMap((endpoint) => endpoint.sessions)[0];
if (firstSession === undefined) throw new Error('No session is reachable');
const target = await resolveTarget({
  address: firstSession.address,
  environment,
  store,
});
```

The low-level `listThreads` and `sendMessage` API remains available for callers that already selected one
connection. Multi-endpoint callers use `collectEndpointCandidates`, `discoverSessions`, and `resolveTarget`;
the resolver rejects ambiguous bare thread ids before `sendMessage` is called.

## Machine output and errors

`--json` emits one versioned JSON object. `--ndjson` emits the same object as one JSON line. Diagnostics
and errors go to stderr, and a failed command exits nonzero. Raw WebSocket frames, credentials, transcript
bodies, and absolute home paths are not emitted by default.

| Exit code | Meaning                                                                                                                     |
| --------- | --------------------------------------------------------------------------------------------------------------------------- |
| `0`       | The requested list or delivery was accepted and its result was emitted.                                                     |
| `1`       | Validation, connection, protocol, target-state, or delivery acknowledgment failed. A structured error is written to stderr. |

## Troubleshooting

### Command not found after `npm link`

Use Node.js 24.18 or newer and run `npm link` from this project with that Node version active. Confirm that
the active npm global bin directory is in `PATH`, then run `agent-session-intercom --version`.

### Cannot connect to the Unix socket

Confirm that the Codex app-server is already running and its control socket exists. Set
`CODEX_APP_SERVER_SOCKET`, register it with `endpoints add`, or pass `--socket <path>` for a non-default
existing socket. The CLI will not start a replacement app-server.

### Target is active but has no in-progress turn

This is an inconsistent app-server state. Re-list the session and retry only after its state changes; the
CLI intentionally refuses to guess a turn id or silently start a second turn.

### Target is not listed

Remove title or working-directory filters and inspect `sessions --json`. The CLI requests all official
interactive, app-server, exec, and sub-agent source kinds. Use the exact returned thread id for delivery.

### Safety boundary

Filesystem access to the existing Unix socket is the local authorization boundary. Do not expose or proxy
the socket to untrusted users. The package does not add authentication, remote transport, or broadcast.

## Development

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md), [docs/TESTING.md](docs/TESTING.md), and the authoritative
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Agent-specific usage is intentionally short in
[docs/AGENT-USAGE.md](docs/AGENT-USAGE.md).

## License

MIT
