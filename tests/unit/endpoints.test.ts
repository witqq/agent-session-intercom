import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { toRegisteredEndpoint } from '../../src/index.js';
import {
  canonicalizeSocketPath,
  createEndpointCandidate,
  endpointIdForCanonicalPath,
  formatSessionAddress,
  parseSessionAddress,
  validateEndpointId,
} from '../../src/domain/endpoints.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('endpoint identity', () => {
  it('uses one stable id for a socket path and a symlink to that path', async () => {
    const directory = await createTemporaryDirectory();
    const socketPath = join(directory, 'app-server.sock');
    const aliasPath = join(directory, 'app-server-alias.sock');
    await writeFile(socketPath, 'test-only');
    await symlink(socketPath, aliasPath);

    const direct = await createEndpointCandidate(socketPath, 'explicit');
    const alias = await createEndpointCandidate(aliasPath, 'registered');

    expect(alias.socketPath).toBe(await canonicalizeSocketPath(socketPath));
    expect(alias.endpointId).toBe(direct.endpointId);
    expect(direct.endpointId).toBe(endpointIdForCanonicalPath(direct.socketPath));
  });

  it('derives a deterministic redacted id for a missing canonical path', async () => {
    const directory = await createTemporaryDirectory();
    const first = await createEndpointCandidate(join(directory, 'missing.sock'), 'default');
    const second = await createEndpointCandidate(join(directory, '.', 'missing.sock'), 'explicit');

    expect(second.endpointId).toBe(first.endpointId);
    expect(first.endpointId).toMatch(/^ep_[A-Za-z0-9_-]{22}$/);
    expect(first.endpointId).not.toContain(directory);
  });

  it('rejects malformed public endpoint ids', () => {
    expect(() => validateEndpointId('ep_short')).toThrow('Endpoint id is invalid');
    expect(() => validateEndpointId('/private/path/to/socket')).toThrow('Endpoint id is invalid');
  });

  it('validates and trims an optional endpoint label', async () => {
    const directory = await createTemporaryDirectory();
    await expect(
      createEndpointCandidate(join(directory, 'socket'), 'explicit', '   '),
    ).rejects.toThrow('Endpoint label must not be blank');
    await expect(
      createEndpointCandidate(join(directory, 'socket'), 'explicit', ' local '),
    ).resolves.toMatchObject({ label: 'local' });
    await expect(
      createEndpointCandidate(
        join(directory, 'socket'),
        'invalid' as Parameters<typeof createEndpointCandidate>[1],
      ),
    ).rejects.toThrow('Endpoint source is invalid');
  });

  it('rejects an invalid durable timestamp at the public mapper boundary', async () => {
    const directory = await createTemporaryDirectory();
    const candidate = await createEndpointCandidate(join(directory, 'socket'), 'explicit');

    await expect(toRegisteredEndpoint(candidate, 'not-a-date')).rejects.toThrow();
    await expect(
      toRegisteredEndpoint(candidate, '2026-08-15T12:00:00.000Z'),
    ).resolves.toMatchObject({ addedAt: '2026-08-15T12:00:00.000Z' });
  });

  it('round-trips endpoint-aware session addresses and leaves plain thread ids unqualified', () => {
    const endpointId = `ep_${'a'.repeat(22)}`;
    const address = formatSessionAddress(endpointId, 'thread-target');

    expect(address).toBe(`${endpointId}:thread-target`);
    expect(parseSessionAddress(address)).toEqual({ endpointId, threadId: 'thread-target' });
    expect(parseSessionAddress('thread-target')).toBeNull();
    expect(() => parseSessionAddress('ep_invalid:thread-target')).toThrow('Endpoint id is invalid');
    expect(() => parseSessionAddress(`${endpointId}:   `)).toThrow(
      'Target thread id must not be blank',
    );
  });
});

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'agent-session-intercom-endpoint-'));
  temporaryDirectories.push(directory);
  return directory;
}
