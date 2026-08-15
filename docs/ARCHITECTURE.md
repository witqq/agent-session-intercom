# Architecture

This document is the authoritative description of `agent-session-intercom`.

## Product boundary

The package is a client of an existing Codex app-server, not an agent runtime or service. It uses the
app-server's JSON-RPC protocol over a WebSocket upgraded on a Unix socket. It never spawns `codex`, listens
on a TCP port, or resumes through the Codex CLI. It persists a private local endpoint catalog and
metadata-only delivery ledger; it does not copy transcripts or message bodies.

## Components

- `src/config/environment.ts` is the only production module that reads environment variables. It resolves
  default and configured Unix sockets, private state location, discovery bounds, the current
  `CODEX_THREAD_ID` sender thread and optional source endpoint when present, and non-secret defaults.
- `src/app-server/client.ts` owns the WebSocket connection, the `initialize`/`initialized` handshake,
  request correlation, timeouts, and JSON-RPC errors. `src/app-server/delivery-errors.ts` translates those
  edge-specific errors into transport-neutral delivery classifications.
- `src/app-server/schemas.ts` validates the subset of versioned app-server responses consumed by the
  package.
- `src/app-server/threads.ts` provides read-only thread discovery and inspection.
- `src/domain/primitives.ts` defines shared non-blank address/text and positive-integer validation.
- `src/domain/endpoints.ts` canonicalizes Unix paths and derives stable non-secret endpoint ids.
- `src/domain/envelope.ts` preserves the version-1 envelope and owns the endpoint-aware version-2 envelope.
- `src/domain/delivery.ts` owns immutable request normalization, digesting, durable receipt invariants,
  result status, TTL, bounded retry policy, and the narrow ledger/error-classifier ports consumed by core.
- `src/state/local-state.ts` owns the versioned endpoint registry and its lock-protected atomic updates.
- `src/core/discover-sessions.ts` collects, de-duplicates, and concurrently probes endpoint candidates.
- `src/core/send-message.ts` chooses `turn/steer` or `turn/start` from the observed target state.
- `src/core/reliable-delivery.ts` composes reservation, v2 envelope construction, classified dispatch,
  retry, and terminal receipt through domain ports without depending on concrete storage or transport
  errors.
- `src/core/resolve-source.ts` authorizes a sender as an endpoint-plus-thread address independently from
  target selection.
- `src/cli.ts` converts human or agent commands into API calls and formats safe output.
- `src/index.ts` is the public typed facade.

## Connection lifecycle

The client connects to `ws+unix://<socket>:/rpc` with WebSocket compression disabled, sends one
`initialize` request with client metadata, then sends the `initialized` notification. Each request gets a
local numeric id and a bounded timeout. Responses are correlated by id; notifications are ignored unless
a future public subscription API explicitly handles them. If the initialize handshake fails after the
socket opens, the client closes that partial connection before returning the error.

## Discovery and addressing

The endpoint catalog combines the default Codex control socket, an optional environment socket, explicit
command input, and a private persistent registry. Paths are canonicalized and hashed into stable ids before
de-duplication. Custom filesystem paths cannot be enumerated safely; a successful explicit `--socket`
connection or `endpoints add` makes one durable. Environment-only input remains ephemeral. Endpoint-only
state starts as schema v1. The first delivery reservation migrates it atomically to schema v2, preserving
endpoints and adding an empty delivery collection before the reservation. Both schemas reject unknown
future versions without overwrite and use a user-private directory/file plus an ownership-checked lock and
atomic replacement. Independent concurrent writers retain both changes; a stale lock is reclaimed only
after its recorded process is no longer alive.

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

Version-2 reply addresses are `{ scheme: "codex-thread", endpointId, threadId }`. The source endpoint is
resolved independently: an explicit source endpoint wins, otherwise `CODEX_THREAD_ID` must exist on exactly
one reachable endpoint. Supplying `--from-thread` never guesses an endpoint. The address deliberately omits
the machine-specific socket path; the private registry resolves the public endpoint id for a later reply.

## Delivery state machine

Reliable delivery first reserves a UUID message id plus the digest of protocol version, canonical sender
and target addresses, sender metadata, content, requested TTL, and optional correlation id. The digest
excludes generated clocks and attempt metadata. The reservation anchors one `sentAt`/`expiresAt` pair and
contains no message text. A changed request under the same id is rejected; a settled duplicate returns its
original receipt. One lease owner may dispatch. A concurrent contender waits for a bounded interval and
returns the owner's settled receipt or conservative `unknown`; it never dispatches. An abandoned lease
becomes `unknown` and requires explicit retry authority.

For an existing caller-supplied message id, the CLI reconstructs the canonical request from supplied
addresses plus durable endpoint ids and compares its digest before live source/target probing. Matching
requests still pass through normal authorization and atomic reservation; conflicts cannot be hidden by a
later routing or reachability failure. Durable schema-v2 state enforces the same seven-day TTL ceiling as
the request API and requires one unique ledger record per message id.

For each authorized attempt, the sender calls `thread/read` with turns included.

- `active`: locate the newest `inProgress` turn and call `turn/steer` with `expectedTurnId`.
- `idle`: call `turn/start`.
- `notLoaded`: call `thread/resume`, then `turn/start`.
- `systemError`: fail without sending.

An active status without an in-progress turn id is inconsistent; the operation rejects rather than
guessing. A typed transport error records method, safe app-server code, and whether the request was not
sent, sent without a response, or refused in a response. Only overload `-32001` and failures proven to be
pre-acceptance are automatically retried with bounded backoff. A turn request sent without an acknowledgment
is `unknown` and is never automatically retried. TTL is checked before every attempt.

The public terminal statuses are `delivered`, `rejected`, and `unknown`. Delivered means app-server
acknowledgment only, not that the target agent completed the requested work.

## Message envelope

The reliable model-visible text starts with `[agent-session-intercom/v2]` followed by a single JSON object.
Version 2 contains protocol/version discriminants, UUID, anchored sent/expiry timestamps, optional
correlation, sender identity and canonical address, canonical target and reply addresses, and text content.
Runtime validation requires the sender thread to match its canonical address before reservation, and the
reply address to match that canonical sender address at the envelope boundary. Version 1 and its low-level
API remain exported unchanged for existing callers.

## Safety and observability

The normal CLI output contains safe delivery receipts and thread summaries only. It does not expose raw
frames, tokens, transcript bodies, full working directories, or socket paths. Errors are structured on
stderr. The project is not an authentication boundary: access is controlled by filesystem permissions on
the existing Unix socket. The endpoint registry maps public ids to private socket paths and is therefore
created with directory mode `0700` and file mode `0600`.
Schema-v2 delivery records contain only digests, public endpoint/thread addresses, time anchors,
attempt/status metadata, and safe app-server acceptance fields. They never persist text, raw app-server
messages, or socket paths. Every status retains both canonical addresses so a later reply can resolve the
original sender and authorize the original target without reversing the digest.
An endpoint referenced by any delivery record cannot be removed, preserving dedupe and reply integrity.
Human discovery output includes safe endpoint id/source/optional-label lines for unreachable candidates,
including the all-unreachable case, so healthy session rows are visibly partial when necessary.

## Testing

Unit tests cover envelope invariants plus environment, direct-client, endpoint identity, and bounded
discovery validation. Integration tests start one or more in-process fake app-servers on unique temporary
Unix sockets and perform the real HTTP upgrade and JSON-RPC handshake. Each CLI test owns a fresh temporary
`CODEX_HOME`, removes inherited production socket/source/thread/state variables, and cleans that state
afterward. Fake request logs prove discovery uses only test-owned servers and issues no turn request. The
delivery tests distinguish correct `turn/steer` behavior from the superficially similar but wrong
`turn/start` behavior. They also exercise migration, digest mismatch, TTL, overload retry, lost
acknowledgments, explicit unknown retry, concurrent reservations, and cross-endpoint reply addresses. The
optional live smoke only lists sessions. Automated tests never write messages into real sessions.
