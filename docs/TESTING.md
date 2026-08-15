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
Consequently normal discovery can probe only the missing default path inside that temporary home and the
fake endpoints explicitly registered by the test; it cannot read the user's catalog or default control
socket.

The fake server records every JSON-RPC method. Discovery tests account for every contacted live endpoint
and assert that only handshake and `thread/list` requests occurred. A controlled initialize gate observes
the actual peak connection count without sleeps. Duplicate-thread tests require ambiguity rejection before
`thread/read` or a turn, including a duplicate placed after 500 summaries, while composite and unique
targets prove valid routing still delivers to a fake. Full-registry integration proves explicit list/send
remain usable and visibly report non-persistence. Human-output cases distinguish mixed and all-unreachable
discovery from a genuinely empty successful result. Reliable-delivery tests inject clocks, overload,
dropped acknowledgments, and response gates to distinguish delivered/rejected/unknown, dedupe, TTL,
explicit unknown retry, and concurrent owner/contender results. Cross-endpoint fixtures inspect the v2
reply address. They also distinguish a safely retryable lost pre-turn response from an uncertain invalid
turn acknowledgment, and assert failed initialize attempts leave no open fake-server connection. Migration
tests inspect schema-v1 endpoint preservation, complete schema-v2 endpoint/thread receipt addresses,
permissions, and referenced-endpoint removal. The fake also injects a malformed WebSocket frame to prove a
connected transport failure becomes a typed phase-aware error instead of an uncaught process error.
