# Agent usage

Use `agent-session-intercom` to find and message agents in other sessions of the already-running Codex
app-server. It connects to the existing Unix control socket and never starts or resumes a separate Codex
CLI process.

```bash
agent-session-intercom sessions --json
agent-session-intercom send <target-thread-id> "<message>" --json
```

Inside Codex, `CODEX_THREAD_ID` automatically becomes the sender and reply address. Use `--from-thread`
only as an explicit override or from a non-Codex caller. Every message includes sender metadata and that
reply address. Use a returned thread id as the target; do not guess from a title and do not broadcast.
`turn/steer` is selected automatically only when the target has an active turn; idle or not-loaded targets
receive a new turn through app-server.
