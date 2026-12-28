import { describe, expect, it } from 'vitest';
import { buildThreadListParams, validateThreadListLimit } from '../../src/app-server/threads.js';

describe('thread list selection', () => {
  it('passes explicit filters and every addressable source kind to app-server', () => {
    const params = buildThreadListParams(
      { cwd: '/workspace/report', searchTerm: 'review', limit: 25 },
      'next-page',
      10,
    );

    expect(params).toMatchObject({
      useStateDbOnly: true,
      cwd: '/workspace/report',
      searchTerm: 'review',
      cursor: 'next-page',
      limit: 10,
      sortKey: 'recency_at',
      sortDirection: 'desc',
    });
    expect(params.sourceKinds).toEqual(
      expect.arrayContaining(['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'unknown']),
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 501])(
    'rejects invalid public limit %s',
    (limit) => {
      expect(() => validateThreadListLimit(limit)).toThrow(
        'Thread list limit must be an integer between 1 and 500',
      );
    },
  );
});
