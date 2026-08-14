# Architecture

This document is the authoritative description of `agent-session-intercom`.

## Product boundary

The package is a client of an existing Codex app-server, not an agent runtime or service. It uses the
app-server's JSON-RPC protocol over a WebSocket upgraded on a Unix socket. It never spawns `codex`, listens
on a TCP port, or resumes through the Codex CLI. It persists only a private local endpoint catalog; it does
not copy transcripts or message bodies.

## Components

- `src/config/environment.ts` is the only production module that reads environment variables. It resolves
  default and configured Unix sockets, private state location, discovery bounds, the current
  `CODEX_THREAD_ID` sender address when present, and non-secret defaults.
- `src/app-server/client.ts` owns the WebSocket connection, the `initialize`/`initialized` handshake,
  request correlation, timeouts, and JSON-RPC errors.
- `src/app-server/schemas.ts` validates the subset of versioned app-server responses consumed by the
  package.
- `src/app-server/threads.ts` provides read-only thread discovery and inspection.
- `src/domain/primitives.ts` defines shared non-blank address/text and positive-integer validation.
- `src/domain/endpoints.ts` canonicalizes Unix paths and derives stable non-secret endpoint ids.
- `src/domain/envelope.ts` validates, creates, and serializes the inter-agent message envelope.
- `src/state/local-state.ts` owns the versioned endpoint registry and its lock-protected atomic updates.
- `src/core/discover-sessions.ts` collects, de-duplicates, and concurrently probes endpoint candidates.
- `src/core/send-message.ts` chooses `turn/steer` or `turn/start` from the observed target state.
- `src/cli.ts` converts human or agent commands into API calls and formats safe output.
- `src/index.ts` is the public typed facade.

## Connection lifecycle

The client connects to `ws+unix://<socket>:/rpc` with WebSocket compression disabled, sends one
`initialize` request with client metadata, then sends the `initialized` notification. Each request gets a
local numeric id and a bounded timeout. Responses are correlated by id; notifications are ignored unless
a future public subscription API explicitly handles them.

## Discovery and addressing

The endpoint catalog combines the default Codex control socket, an optional environment socket, explicit
command input, and a private persistent registry. Paths are canonicalized and hashed into stable ids before
de-duplication. Custom filesystem paths cannot be enumerated safely; a successful explicit `--socket`
connection or `endpoints add` makes one durable. Environment-only input remains ephemeral. The registry is
schema v1 (`endpoints` only), rejects unknown future schema versions without overwrite, and uses a
user-private directory/file plus an ownership-checked lock and atomic replacement. Independent concurrent
writers retain both changes; a stale lock is reclaimed only after its recorded process is no longer alive.

Discovery creates one client per candidate and bounds candidate count, concurrency, connection/request
timeouts, and result count. A stale or unresponsive candidate produces a redacted unreachable result while
other workers continue.
`thread/list` returns session summaries without loading histories. Filters are passed to every reachable
app-server, pagination observes the caller's limit, and a final global limit is applied. A session's
machine address is endpoint id plus thread id. Human titles, project names, and search fragments are
discovery aids and must not silently resolve an ambiguous target. `send` resolves a composite address
directly through the validated catalog. A bare thread id is usable when complete endpoint membership
scanning finds one endpoint, rejects when more than one endpoint matches, and retains the configured
single-socket fallback when no match exists. Explicit `--socket` remains an unambiguous compatibility
override.

Bare-thread routing does not use capped display summaries as a membership oracle. It independently
paginates every reachable candidate until the exact id is found or absence is proven. Cyclic pagination,
protocol failure after connection, or the 100-page safety ceiling is indeterminate and rejects rather than
guessing. Unreachable candidates are not live routing members. Automatic registration is best-effort only
when the 62-entry catalog is full: the explicit list/send operation continues and returns a structured
`registry-full` persistence status. Other state errors still fail before delivery.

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
the existing Unix socket. The endpoint registry maps public ids to private socket paths and is therefore
created with directory mode `0700` and file mode `0600`.
Human discovery output includes safe endpoint id/source/optional-label lines for unreachable candidates,
including the all-unreachable case, so healthy session rows are visibly partial when necessary.

## Testing

Unit tests cover envelope invariants plus environment, direct-client, endpoint identity, and bounded
discovery validation. Integration tests start one or more in-process fake app-servers on unique temporary
Unix sockets and perform the real HTTP upgrade and JSON-RPC handshake. Each CLI test owns a fresh temporary
`CODEX_HOME`, removes inherited production socket/source/thread/state variables, and cleans that state
afterward. Fake request logs prove discovery uses only test-owned servers and issues no turn request. The
delivery tests distinguish correct `turn/steer` behavior from the superficially similar but wrong
`turn/start` behavior. The optional live smoke only lists sessions. Automated tests never write messages
into real sessions.
