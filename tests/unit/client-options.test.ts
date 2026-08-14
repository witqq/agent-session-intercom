import { describe, expect, it } from 'vitest';
import { AppServerClient } from '../../src/index.js';

describe('app-server client options', () => {
  it('rejects a blank socket path and client version during construction', () => {
    expect(() => new AppServerClient({ socketPath: ' ' })).toThrow('socketPath must not be blank');
    expect(() => new AppServerClient({ socketPath: '/socket', clientVersion: '   ' })).toThrow(
      'clientVersion must not be blank',
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid request timeout %s during construction',
    (requestTimeoutMs) => {
      expect(() => new AppServerClient({ socketPath: '/socket', requestTimeoutMs })).toThrow(
        'requestTimeoutMs must be a positive safe integer',
      );
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid connection timeout %s during construction',
    (connectTimeoutMs) => {
      expect(() => new AppServerClient({ socketPath: '/socket', connectTimeoutMs })).toThrow(
        'connectTimeoutMs must be a positive safe integer',
      );
    },
  );
});
