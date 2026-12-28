# Testing

## Test tiers

- `unit`: envelope versions, delivery digest/retry policy, endpoint identity, bounded discovery,
  environment, and client-option validation.
- `integration`: the real WebSocket-over-Unix client against isolated in-process fake app-servers, plus
  private registry filesystem and concurrent-writer behavior.
- `live`: opt-in, read-only smoke against the already-running local app-server.

## Commands

Run the normal suites only through Testfold-backed package scripts:

```bash
pnpm test
pnpm test:unit
pnpm test:integration
```

Testfold writes structured results under `test-results/artifacts/`. On failure, read
`test-results/summary.json` and the generated Markdown failure first; do not rerun without a
testable hypothesis.

The live smoke is intentionally outside the normal suite:

```bash
AGENT_SESSION_INTERCOM_LIVE=1 pnpm test:live
```

It lists one session and never sends a message. Tests that write messages into real sessions are forbidden;
all delivery behavior is verified against the isolated fake Unix app-server.

## Isolation

Integration fake servers create unique filesystem sockets in the operating system's temporary directory;
they never use TCP. Every stateful CLI test also creates a unique temporary `CODEX_HOME`, passes it only to
that test's child processes, and removes inherited production socket, source-endpoint, thread-id, state,
and discovery settings before applying test-owned values. Cleanup removes both the fake sockets and state.
Paired tests supply a separate environment for each child and link both temporary control paths to
test-owned sockets. They never read the user's endpoint catalog or control socket.

The fake server records every JSON-RPC method. Single-profile discovery uses the handshake and
`thread/list`. Paired discovery also checks `thread/loaded/list` and can read missing metadata with
`includeTurns: false`. The paired tests check a loaded-only sender, parent identity, an explicit socket
and an extra server with a duplicate or incomplete result. A controlled initialize gate observes
the actual peak connection count without sleeps. Duplicate-thread tests require ambiguity rejection before
a turn, including a duplicate placed after 500 summaries, while composite and unique
targets prove valid routing still delivers to a fake. Full-registry integration proves explicit list/send
remain usable and visibly report non-persistence. Human-output cases distinguish mixed and all-unreachable
discovery from a genuinely empty successful result. Reliable-delivery tests inject clocks, overload,
dropped acknowledgments, and response gates to distinguish delivered/rejected/unknown, dedupe, TTL,
explicit unknown retry, and concurrent owner/contender results. Cross-endpoint fixtures inspect the v2
reply address. Paired CLI processes check the actual text at both turn methods, reply using the
first line's code despite a quoted header, and check full UUID correlation in the receipt.
Their temporary name table tests exact directory matching, ambiguous names and a rename during
deduplication. Explicit profile sockets keep the compact message while a third server keeps JSON.
The tests also exercise mixed-case UUID retries after a lost acknowledgment. State tests cover legacy receipt spelling, conflicting keys and
repairable aliases. The contender test holds settlement until the competing caller finishes.
Tests also distinguish a safely retryable lost pre-turn response from an uncertain invalid
turn acknowledgment, and assert failed initialize attempts leave no open fake-server connection. Migration
tests inspect schema-v1 endpoint preservation, complete schema-v2 endpoint/thread receipt addresses,
permissions, and referenced-endpoint removal. The fake also injects a malformed WebSocket frame to prove a
connected transport failure becomes a typed phase-aware error instead of an uncaught process error.
Address-book cases migrate v1/v2 state to v3, enforce unique aliases and canonical addresses, combine two
fake endpoints in `who`, distinguish exact-alias resolution from project/title ambiguity, and prove rename
and removal across separate CLI processes. Metadata-find cases place a duplicate beyond the ordinary global
500-session display window and force a still-open cursor after the 100-page endpoint bound; they distinguish
complete `many` from false uniqueness and bounded indeterminate failure from false absence. Reply cases
compare endpoint plus thread, reject same-thread cross-endpoint and forged catalog ids before destination
dispatch, inspect correlation in the delivered v2 envelope, and retain alias/dedupe/reply behavior after
referenced endpoint removal is rejected.
The state suite also refreshes 4,000 contacts against 40,000 observations with a one-second threshold. This
representative bound fails a nested contacts-times-observations lookup while leaving substantial headroom
for the indexed linear implementation. A separate duplicate-address case preserves the first observation's
metadata, so an ordinary last-write-wins `Map.set` refactor cannot silently change refresh precedence.
Release-contract integration asserts that both `--version` and the default app-server `initialize`
handshake report 1.0.0 from the shared runtime constant. Package checking separately requires matching
manifest metadata and the built constant in the distributable file list. A distinct initialize case keeps
the existing typed client's explicit `clientVersion` override observable for compatible callers.
