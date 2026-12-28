# Architecture

This document is the authoritative description of `agent-session-intercom`.

## Product boundary

The package is a client of an existing Codex app-server, not an agent runtime or service. It uses the
app-server's JSON-RPC protocol over a WebSocket upgraded on a Unix socket. It never spawns `codex`, listens
on a TCP port, or resumes through the Codex CLI. It persists a private local endpoint catalog,
metadata-only delivery ledger, and explicit contact aliases; it does not copy transcripts or message
bodies.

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
- `src/domain/contacts.ts` owns normalized aliases, canonical contact records, safe peer summaries, and
  deterministic zero/one/many search results.
- `src/state/local-state.ts` owns the endpoint registry, delivery ledger, contact address book, and their
  lock-protected atomic updates.
- `src/core/address-book.ts` combines safe live summaries with durable contacts and prepares descriptive
  refresh observations without reading transcripts.
- `src/core/discover-sessions.ts` collects, de-duplicates, and concurrently probes endpoint candidates.
- `src/core/send-message.ts` chooses `turn/steer` or `turn/start` from the observed target state.
- `src/core/reliable-delivery.ts` composes reservation, v2 envelope construction, classified dispatch,
  retry, and terminal receipt through domain ports without depending on concrete storage or transport
  errors.
- `src/core/resolve-source.ts` resolves the source independently from the target. The CLI retains the
  source thread's working directory and checks both endpoint ids against the configured profile set.
  The exported `resolveSource` returns only the address.
- `src/paired-message.ts` formats paired input, using `src/config/project-name.ts` for the optional name.
- `src/domain/reply-code.ts` derives a short reference and rejects multiple matches.
- `src/core/reply-message.ts` authorizes endpoint-plus-thread reply identity and derives the original
  sender target plus correlation id without transport or filesystem knowledge.
- `src/cli.ts` converts human or agent commands into API calls and formats safe output.
- `src/index.ts` is the public typed facade.
- `src/version.ts` is the shared runtime version used by CLI output and app-server client metadata; package
  checking requires it to agree with the release manifest.

## Connection lifecycle

The client connects to `ws+unix://<socket>:/rpc` with WebSocket compression disabled, sends one
`initialize` request with client metadata, then sends the `initialized` notification. Each request gets a
local numeric id and a bounded timeout. Responses are correlated by id; notifications are ignored unless
a future public subscription API explicitly handles them. If the initialize handshake fails after the
socket opens, the client closes that partial connection before returning the error.
The connection timeout bounds both opening the socket and the initialize request; the handshake uses
the smaller of the connection and request budgets. After initialization, requests use the configured
request timeout independently of the connection timeout. Discovery therefore retains its short
connection/handshake budget without shortening requests to an already-connected healthy endpoint.

## Discovery and addressing

The endpoint catalog combines the default Codex control socket, a configured peer, an optional
environment socket, explicit command input and a private persistent registry. Discovery accepts
up to 66 candidates including 62 registry entries. Paths are canonicalized and hashed into stable ids before
de-duplication. Custom filesystem paths cannot be enumerated safely; a successful explicit `--socket`
connection or `endpoints add` makes one durable. Environment-only input remains ephemeral. Endpoint-only
state starts as schema v1. The first delivery reservation migrates it atomically to schema v2, preserving
endpoints and adding an empty delivery collection before the reservation. The first contact write migrates
to schema v3. Every supported schema rejects unknown future versions without overwrite and uses a
user-private directory/file plus an ownership-checked lock and atomic replacement. Independent concurrent
writers retain both changes; a stale lock is reclaimed only after its recorded process is no longer alive.

Discovery creates one client per candidate and bounds candidate count, concurrency, connection/request
timeouts, and result count. A stale or unresponsive candidate produces a redacted unreachable result while
other workers continue.
`loadEnvironment` resolves the [ordered profile pair](DEVELOPMENT.md#pair-two-profiles). Both homes
use one Intercom state file and lock under the first home. A separate state file under the second
home blocks pairing. Outside the pair, state remains scoped to the caller's home. Roles `current`
and `peer` describe the configured homes. They do not prove sender identity.

`thread/list` reads the server index with `useStateDbOnly`. Paired discovery also includes
`thread/loaded/list` on every selected candidate, including explicit and registered sockets.
It reads missing metadata with `thread/read` and `includeTurns: false`. Neither discovery path requests
turn history. Outside paired mode, the index can omit in-memory sessions. Filters are passed to the
server and applied to loaded summaries. Loaded entries come first in paired display, and a global
limit allocates rows to nonempty endpoints in rounds. In paired mode `who` lists active and idle
sessions plus known contacts. `sessions` also includes unloaded entries. A live summary may show
`parentThreadId`, with null indicating a top-level thread. Contact refresh does not persist this field.

A session's machine address is endpoint id plus thread id. Human titles, project names, and search fragments are
discovery aids and must not silently resolve an ambiguous target. `send` resolves a composite address
directly through the validated catalog. A bare thread id is usable when complete endpoint membership
scanning finds exactly one matching reachable endpoint. Missing, duplicate and indeterminate results
fail. Explicit `--socket` selects a verified destination directly.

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

Contact state is schema v3. The first contact write chains v1 through an empty v2 ledger or preserves an
existing complete v2 ledger, then adds an empty contact collection before the atomic write. Aliases are
trimmed and case-normalized, and both alias and canonical endpoint-plus-thread address are unique. Adding a
contact cannot rebind either identity; rename is a separate atomic operation. Live discovery refreshes only
project basename, display label, and safe last-seen time for already-known contacts. `who` combines those
contacts with bounded live summaries. `find` resolves a unique durable alias directly. For other metadata
queries it scans each reachable endpoint independently through at most 100 pages and returns explicit
zero/one/many safe matches only when every reachable scan completed. A cursor cycle, malformed/protocol
failure, oversized page, or remaining cursor at the safety bound is indeterminate and fails rather than
turning a partial catalog into false uniqueness or absence. The loaded list has its own 100-page
bound. In pair mode an indexed miss must also be checked against the loaded list for sender and
target resolution.

Contact refresh validates and indexes observations once by canonical endpoint-plus-thread address before
acquiring the state lock. The locked transaction then performs one direct lookup per contact, so complete
catalog size and contact count compose linearly rather than multiplying into a nested scan. Duplicate live
observations preserve the first observed value, matching the earlier refresh semantics.

New aliases cannot be UUIDs or session addresses. Older conflicting names remain readable for rename
or removal, but exact lookup fails closed. `find` checks a full address against both components and
a UUID against thread ids. Other queries support partial metadata matches. An exact alias yields
only a canonical endpoint id and thread id; the socket is resolved from the configured/private endpoint
catalog. A stale contact therefore remains findable but delivery fails through the normal safe endpoint or
connection error rather than trusting contact text as a path.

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

Message UUID comparisons ignore case. New ids are stored in lowercase. Existing records retain
their spelling for reply correlation. If two stored keys collide, the store refuses the ambiguous
state without rewriting it. Preserve the file for review before any recovery.

For paired CLI delivery, `send` and `reply` each create one dispatcher per logical message. It reads
`thread/read` with turns excluded and checks the returned thread id. For an active thread it requests
one descending summary from `thread/turns/list` and requires an in-progress id before `turn/steer`.
It supplies that id as `expectedTurnId`. Automatic retries retain the observed activity and turn id
within one invocation. An explicit `--retry-unknown` creates a new dispatcher. An unknown receipt
has no confirmed turn id, so the new attempt can target a later turn.
An idle thread receives `turn/start`. There is no atomic idle precondition between inspection and start.
Unloaded and failed targets are refused. After handing a turn request to WebSocket, loss of the
response or a mismatched turn acknowledgment gives `unknown` even if the write callback is pending.

Outside the pair and for the low-level `dispatchSerializedMessage` API, the sender calls
`thread/read` with turns included.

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

`reply` reads the original delivery receipt by code or full message id, resolves the current sender independently, and
requires its endpoint id and thread id to equal the original target. Explicit `--from-thread` plus
`--from-endpoint` is a validated sender override, not an authorization bypass. The new target is the
receipt's original sender address, resolved through the endpoint catalog; unknown or forged endpoint ids
fail before destination connection. A reply has a new idempotency key, uses the original message id as its
correlation id, and never copies original content.

## Message envelope

Every reliable delivery builds the same validated envelope before presentation.
Version 2 contains protocol/version discriminants, UUID, anchored sent/expiry timestamps, optional
correlation, sender identity and canonical address, canonical target and reply addresses, and text content.
Runtime validation requires the sender thread to match its canonical address before reservation, and the
reply address to match that canonical sender address at the envelope boundary. Version 1 and its low-level
API remain exported unchanged for existing callers.

For two endpoints in the configured profile set, the CLI renders the envelope as one
`[Intercom · Анна · проект reports · reply 349fef85dca1]` header followed by a newline and the
original text, including trailing whitespace. The dispatcher reuses that rendering across automatic
retries. For any outside endpoint and for `serializeEnvelopeV2`, the representation stays
`[agent-session-intercom/v2]` followed by a newline and a single JSON object. The presentation
decision is independent of paired transport safeguards. An explicit socket can be a profile socket.

The header uses the source thread's working directory basename (`root` for the filesystem root).
Without a directory it falls back to the envelope project. An explicit `--from-project` takes
precedence. With a matching project, the CLI can read the optional Markdown table in
`~/WebstormProjects/PROJECT-NAME-INVENTORY.md`. It matches the physical directory (the exact absolute
directory if resolution fails) to a single backtick-quoted path in the first column and uses the
name in the second. Missing or duplicate entries supply no name. An explicit `--from-label` wins.
The header limits each field to 48 characters and omits unsafe names or substitutes `проект не указан`
for unsafe projects. Display data cannot confer permissions. The automatic name and directory
lookup affect neither the request digest nor the CLI receipt.

The reply code is the first 12 hexadecimal digits of the SHA-256 digest of the lowercase message
UUID. It indexes no separate state. The CLI scans one validated ledger snapshot for exactly one
match, fails before connecting on missing or ambiguous codes, and keeps the stored UUID for
correlation. A full UUID still selects its record directly. The same address checks apply to both.

## Package boundary

The public release is the unscoped `agent-session-intercom` package at version 1.0.0. Its manifest names the
`witqq/agent-session-intercom` repository, MIT license, one executable, and one typed ESM export. `prepack`
performs the strict build, while the package checker validates those fields and permits only built output,
the manifest, license, README, and maintained user/developer documentation. Tests, state, workspaces,
credentials, npm configuration, source maps outside `dist`, and local socket/home paths are not release
inputs. Publication and registry verification use one inspected immutable tarball from the accepted commit;
the directory is never repacked after review.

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
Schema-v3 contacts add only normalized aliases, canonical addresses, project/display labels, and last-seen
times. An endpoint referenced by a contact also cannot be removed; rejection leaves the complete state
bytes unchanged.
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
Address-book and reply integration uses the same isolated harness to prove multi-endpoint who/find,
persistent rename/removal, completeness-aware metadata search beyond the ordinary 500-session display
window, bounded-scan rejection, thresholded linear-time refresh over representative large sets, alias
delivery, endpoint-plus-thread authorization, forged-id rejection, correlation, and retained
contact/dedupe/reply behavior after referenced removal fails.
