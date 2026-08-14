# Testing

## Test tiers

- `unit`: pure envelope, address, discovery-limit, environment, and client-option validation.
- `integration`: the real WebSocket-over-Unix client against an in-process fake app-server.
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

Integration tests create a unique filesystem socket in the operating system's temporary directory. They
do not use a TCP URL or port and cannot reach the real app-server unless the live opt-in variable is set.
The fake server records every JSON-RPC method so tests can assert that an active target was steered and a
not-loaded target was resumed before a new turn. It also injects a malformed WebSocket frame to prove that
a connected transport failure rejects the pending operation instead of becoming an uncaught process error.
