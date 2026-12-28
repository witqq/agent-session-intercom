# Project instructions

These rules augment the global agent instructions and define contracts specific to
`agent-session-intercom`.

## Product boundary

- Connect to an already-running Codex app-server. Never spawn `codex`, resume a session through a new
  CLI process, expose a TCP listener, or broadcast implicitly.
- Treat endpoint id plus Codex thread id as the canonical address. A bare thread id is usable only when
  complete bounded membership proves one reachable endpoint; reject ambiguous or indeterminate selection.
- Every sent message must use the versioned intercom envelope with sender metadata and an explicit reply
  address. Do not add an unwrapped send path.
- In paired mode keep Codex profiles independent. Share only Intercom state. Include loaded sessions
  when checking every reachable candidate, even for registered and explicitly selected sockets.
  Never resume an unloaded target. Keep automatic retries within one invocation on the same turn.
- Keep human output concise and keep JSON/NDJSON output stable, structured, and free of credentials,
  transcript bodies, and absolute home paths by default.

## Architecture and source

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) is the authoritative architecture document.
- Preserve strict TypeScript and ESM. Do not add `any` or weaken strict compiler/lint rules.
- Access environment variables only through `src/config/environment.ts` in production source.
- Keep transport, protocol validation, envelope construction, discovery, send orchestration, and CLI
  presentation independently testable.
- The concise agent-facing usage contract is [`docs/AGENT-USAGE.md`](docs/AGENT-USAGE.md); keep global
  local-tool instructions short and link agents to that document instead of duplicating it.

## Verification

- Run tests only through `pnpm test`, `pnpm test:unit`, or `pnpm test:integration`; these use Testfold.
- Read `test-results/summary.json` and generated failure Markdown before rerunning failures.
- Live tests are opt-in and strictly read-only. Never write a test that sends a message into a real session;
  verify every delivery path against the isolated fake Unix app-server.
- Exercise paired delivery in separate CLI processes with two temporary profile homes. Scrub inherited
  profile, socket and sender settings. Inspect actual turn requests and persisted receipts.
- Run `pnpm verify` before a commit. Hooks are check-only; run `pnpm format` explicitly.

## Repository hygiene

- Work on feature branches; direct commits and pushes from `main` are blocked.
- Put agent-owned temporary artifacts under `agent_temp_files_local/`. It is excluded through
  `.git/info/exclude`, not the tracked `.gitignore`.
- Do not commit socket paths, user home paths, session transcripts, tokens, npm credentials, `.npmrc`, or
  live message payloads.
- Do not create `.github/workflows`, Docker/deployment configuration, or publication automation without an
  approved scope change.
