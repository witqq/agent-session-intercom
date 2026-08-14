# Agent usage

Use `agent-session-intercom` to find and message agents in other sessions of the already-running Codex
app-server. It connects to the existing Unix control socket and never starts or resumes a separate Codex
CLI process.

```bash
agent-session-intercom sessions --json
agent-session-intercom send <target-thread-id> "<message>" --json
agent-session-intercom endpoints add <existing-socket-path> --label <name> --json
```

`sessions` checks the default, environment-configured, and registered app-server endpoints. Its stable
`endpointId:threadId` addresses distinguish identical thread ids on different servers; raw socket paths are
not returned. A successful `sessions --socket <path>` also registers that endpoint for later discovery.

Inside Codex, `CODEX_THREAD_ID` automatically becomes the sender and reply address. Use `--from-thread`
only as an explicit override or from a non-Codex caller. Every message includes sender metadata and that
reply address. Prefer the returned `endpointId:threadId` as the send target. A bare thread id is accepted
only when complete bounded membership scanning proves one matching reachable endpoint; duplicates or an
indeterminate scan fail and require the composite address or explicit `--socket`. Do not guess from a title
and do not broadcast.
`turn/steer` is selected automatically only when the target has an active turn; idle or not-loaded targets
receive a new turn through app-server.
