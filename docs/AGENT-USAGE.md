# Agent usage

Use `agent-session-intercom` to find and message agents in other sessions of the already-running Codex
app-server. It connects to the existing Unix control socket and never starts or resumes a separate Codex
CLI process.

Install the public CLI with `npm install --global agent-session-intercom@1.0.0`. A source checkout may use
the local development link described in `docs/DEVELOPMENT.md`; do not use that link as evidence that the
registry package works.

```bash
agent-session-intercom sessions --json
agent-session-intercom who --json
agent-session-intercom find <alias-or-query> --json
agent-session-intercom send <target-thread-id> "<message>" --json
agent-session-intercom reply <original-message-id> "<message>" --json
agent-session-intercom endpoints add <existing-socket-path> --label <name> --json
```

`sessions` checks the default, environment-configured, and registered app-server endpoints. Its stable
`endpointId:threadId` addresses distinguish identical thread ids on different servers; raw socket paths are
not returned. A successful `sessions --socket <path>` also registers that endpoint for later discovery.

Inside Codex, `CODEX_THREAD_ID` identifies the sender thread; the tool resolves it on exactly one live
endpoint. If it is duplicated, pass `--from-endpoint <endpoint-id>`. An explicit `--from-thread` always
requires `--from-endpoint`. Every v2 message includes sender metadata plus that endpoint-aware reply
address. Prefer the returned `endpointId:threadId` as the send target. A bare thread id is accepted
only when complete bounded membership scanning proves one matching reachable endpoint; duplicates or an
indeterminate scan fail and require the composite address or explicit `--socket`. Do not guess from a title
and do not broadcast.
`turn/steer` is selected automatically only when the target has an active turn; idle or not-loaded targets
receive a new turn through app-server.

Use `contacts add <alias> <endpointId:threadId>` to create a stable case-insensitive alias. `who` combines
live agents with known aliases; `find` resolves an exact alias first and rejects zero or ambiguous metadata
matches. Non-alias metadata lookup scans every reachable endpoint independently and fails explicitly if its
100-page-per-endpoint safety bound cannot prove the result complete. `send` accepts an alias. `reply`
authorizes the current sender as the original endpoint-plus-thread target, routes through the original
sender's cataloged endpoint, and correlates the new message without copying the old content.

Use a stable `--message-id <uuid>` when retrying a logical message. `delivered` only means app-server
accepted it. Do not retry `unknown` automatically: inspect the result and use `--retry-unknown` only when
duplicate model-visible input is an acceptable explicit risk. `rejected` and `unknown` exit nonzero.
