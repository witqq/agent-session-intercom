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

The default socket is resolved from `CODEX_APP_SERVER_SOCKET`, then from `CODEX_HOME`, then from the
current user's Codex data directory. Pass `--socket <path>` to select another existing Unix socket.

## List sessions

```bash
agent-session-intercom sessions
agent-session-intercom sessions --search "report" --json
agent-session-intercom sessions --cwd "$PWD" --ndjson
```

The default listing contains thread id, title, status, timestamp, and only the basename of the project
directory. It does not return transcript contents or the absolute working directory. The CLI and typed API
accept integer limits from 1 through 500. The CLI rejects invalid values before connecting; the typed API
rejects them before issuing a `thread/list` request.

## Send a message

```bash
agent-session-intercom send <target-thread-id> "Please review the report." \
  --from-project <sender-project> \
  --json
```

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
import { AppServerClient, listThreads, sendMessage } from 'agent-session-intercom';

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
```

Callers own target selection and must reject ambiguity before calling `sendMessage`.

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
`CODEX_APP_SERVER_SOCKET` or pass `--socket <path>` for a non-default existing socket. The CLI will not
start a replacement app-server.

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
