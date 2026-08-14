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

## Protocol and safety

- [ ] Active delivery supplies the observed `expectedTurnId`; idle/not-loaded delivery does not steer.
- [ ] Every message contains sender metadata and a reply address.
- [ ] Ambiguous addressing, inconsistent thread state, and protocol errors fail explicitly.
- [ ] CLI output contains no credentials, raw transcript bodies, full home paths, or raw protocol frames.

## Package and documentation

- [ ] `pnpm pack:check` confirms the distributable file allowlist.
- [ ] README, agent usage, API examples, and the authoritative architecture agree with the code.
- [ ] No `.github/workflows`, Docker files, or publication automation were added.

## Git hygiene

- [ ] Work is on a feature branch and the diff contains only project-scoped files.
- [ ] `agent_temp_files_local/` remains excluded through `.git/info/exclude`.
- [ ] No socket paths, local usernames, tokens, `.npmrc`, transcripts, or generated test artifacts are staged.
