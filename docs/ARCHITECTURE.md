# Architecture

This document is the authoritative description of `agent-session-intercom`.

## Product boundary

The package is a client of an existing Codex app-server, not an agent runtime or service. It uses the
app-server's JSON-RPC protocol over a WebSocket upgraded on a Unix socket. It never spawns `codex`, listens
on a TCP port, resumes through the Codex CLI, or persists a separate message database.

## Components

- `src/config/environment.ts` is the only production module that reads environment variables. It resolves
  the Unix socket, the current `CODEX_THREAD_ID` sender address when present, and non-secret defaults.
- `src/app-server/client.ts` owns the WebSocket connection, the `initialize`/`initialized` handshake,
  request correlation, timeouts, and JSON-RPC errors.
- `src/app-server/schemas.ts` validates the subset of versioned app-server responses consumed by the
  package.
- `src/app-server/threads.ts` provides read-only thread discovery and inspection.
- `src/domain/primitives.ts` defines shared non-blank address/text and positive-integer validation.
- `src/domain/envelope.ts` validates, creates, and serializes the inter-agent message envelope.
- `src/core/send-message.ts` chooses `turn/steer` or `turn/start` from the observed target state.
- `src/cli.ts` converts human or agent commands into API calls and formats safe output.
- `src/index.ts` is the public typed facade.

## Connection lifecycle

The client connects to `ws+unix://<socket>:/rpc` with WebSocket compression disabled, sends one
`initialize` request with client metadata, then sends the `initialized` notification. Each request gets a
local numeric id and a bounded timeout. Responses are correlated by id; notifications are ignored unless
a future public subscription API explicitly handles them.

## Discovery and addressing

`thread/list` returns session summaries without loading their histories. Filters are passed to app-server,
and pagination stops at the caller's explicit limit. A thread id is the canonical target address. Human
titles, project names, and search fragments are discovery aids and must not silently resolve an ambiguous
target.

The reply address is `{ scheme: "codex-thread", threadId, appServer: "local-control" }`. It deliberately
does not contain a machine-specific socket or home path. The receiver can reply through its own connection
to the same local app-server. Codex callers derive this id from `CODEX_THREAD_ID`; external callers must
provide it explicitly.

## Delivery state machine

The sender first calls `thread/read` with turns included.

- `active`: locate the newest `inProgress` turn and call `turn/steer` with `expectedTurnId`.
- `idle`: call `turn/start`.
- `notLoaded`: call `thread/resume`, then `turn/start`.
- `systemError`: fail without sending.

An active status without an in-progress turn id is inconsistent; the operation fails rather than guessing.
The app-server acknowledgment proves acceptance, not that the target agent completed the requested work.

## Message envelope

The model-visible text starts with `[agent-session-intercom/v1]` followed by a single JSON object. Version
1 contains protocol and version discriminants, UUID, ISO timestamp, sender identity, sender project name,
reply address, and text content. Runtime validation prevents empty identities, addresses, or content.

## Safety and observability

The normal CLI output contains acknowledgments and safe thread summaries only. It does not expose raw
frames, tokens, transcript bodies, full working directories, or socket paths. Errors are structured on
stderr. The project is not an authentication boundary: access is controlled by filesystem permissions on
the existing Unix socket.

## Testing

Unit tests cover envelope invariants plus environment, direct-client, address, and discovery-limit
validation. Integration tests start an in-process fake app-server on a unique temporary Unix socket,
perform the real HTTP upgrade and JSON-RPC handshake, and distinguish correct `turn/steer` behavior from
the superficially similar but wrong `turn/start` behavior. They also prove invalid input fails before a
thread request and transport errors do not expose socket paths. The optional live smoke only lists
sessions. Automated tests never write messages into real sessions.
