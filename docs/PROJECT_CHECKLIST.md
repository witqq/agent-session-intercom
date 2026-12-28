# Project quality checklist

## Build and static checks

- [ ] `pnpm build` succeeds with strict TypeScript settings.
- [ ] `pnpm typecheck` succeeds without suppressed type errors or unjustified `any`.
- [ ] `pnpm lint` succeeds without warnings.
- [ ] `pnpm format:check` confirms formatting; run `pnpm format` explicitly when needed.

## Tests

- [ ] `pnpm test` passes both unit and integration suites.
- [ ] `test-results/summary.json` reports success and nonzero test counts.
- [ ] Failures were diagnosed from artifacts before rerunning.
- [ ] No normal test contacted a real Codex app-server or opened a TCP port.
- [ ] Every stateful CLI test used a fresh temporary `CODEX_HOME`, scrubbed inherited production endpoint
      variables, and accounted for contacted fake endpoints.

## Protocol and safety

- [ ] Active delivery supplies the observed `expectedTurnId`. Idle delivery starts a turn. Paired
      delivery refuses unloaded threads and does not switch turns on overload.
- [ ] Both paired homes see loaded-only threads and use one private Intercom ledger for replies and
      duplicate detection, including mixed-case UUIDs. Independent Codex data stays separate.
- [ ] Every envelope contains sender metadata and a reply address. Paired input shows a project and
      reply code above the original text. The code selects one record in the shared ledger.
- [ ] An endpoint outside the configured pair still receives the full version 2 JSON via the CLI.
- [ ] Every v2 sender/reply address contains the independently resolved source endpoint and thread.
- [ ] Delivery returns only delivered/rejected/unknown; only delivered exits zero.
- [ ] Message-id reuse deduplicates identical requests and rejects changed immutable request material.
- [ ] Unknown delivery is never retried without explicit authority, and TTL anchors are never extended.
- [ ] Automatic retries are bounded and limited to overload or proven pre-acceptance failures.
- [ ] Ambiguous addressing, inconsistent thread state, and protocol errors fail explicitly.
- [ ] Multi-endpoint discovery reports healthy and stale candidates independently and never emits raw
      socket paths.
- [ ] Human session output identifies unreachable endpoints, and bare-thread routing proves full bounded
      membership rather than inferring uniqueness from display limits.
- [ ] Explicit list/send remains usable with an observable non-persistence status when the endpoint registry
      is full.
- [ ] Endpoint registry state is versioned, user-private, atomic, and safe under concurrent writers.
- [ ] Contact aliases are normalized, unique, explicitly renamed, and never silently rebound.
- [ ] `who` shows bounded summaries and profile roles in paired mode. Non-alias `find` proves every
      reachable scan complete or fails explicitly. Neither requests turn history.
- [ ] Contact refresh indexes observations before locking and passes the representative large-set threshold.
- [ ] Reply authorization compares endpoint plus thread and resolves its destination only through the
      private endpoint catalog.
- [ ] CLI output contains no credentials, raw transcript bodies, full home paths, or raw protocol frames.

## Package and documentation

- [ ] `pnpm pack:check` confirms version 1.0.0 metadata, executable/type exports, license, shared runtime
      version, and the distributable file allowlist.
- [ ] README, agent usage, API examples, and the authoritative architecture agree with the code.
- [ ] No `.github/workflows`, Docker files, or publication automation were added.
- [ ] One tarball from the clean accepted release commit was inspected and hashed; that exact path was
      passed to `npm publish` without a rebuild or repack.
- [ ] GitHub origin is `witqq/agent-session-intercom`, and npm registry SHA-1/SRI plus repository metadata
      match the inspected tarball and accepted revision.
- [ ] A fresh temporary npm prefix installs `agent-session-intercom@1.0.0` from the registry and verifies
      version/help without `npm link` or a real-session message.

## Git hygiene

- [ ] Work is on a feature branch and the diff contains only project-scoped files.
- [ ] `agent_temp_files_local/` remains excluded through `.git/info/exclude`.
- [ ] No socket paths, local usernames, tokens, `.npmrc`, transcripts, or generated test artifacts are staged.
