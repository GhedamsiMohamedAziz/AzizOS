import { describe, expect, it } from 'vitest';

import { assertAgentName, InvalidAgentNameError, isValidAgentName } from './agent-name.js';

describe('isValidAgentName', () => {
  it('accepts the shapes `aziz agent create` produces', () => {
    for (const name of ['leo', 'sara', 'testbot', 'a', 'ci-bot-2', 'x'.repeat(32)]) {
      expect(isValidAgentName(name)).toBe(true);
    }
  });

  it('rejects every path-traversal shape', () => {
    for (const name of [
      '..',
      '.',
      '../escape',
      '../../etc/passwd',
      'a/b',
      'a\\b',
      '/absolute',
      './here',
      'agents/../../root',
    ]) {
      expect(isValidAgentName(name)).toBe(false);
    }
  });

  it('rejects names that would surprise a shell, a path or a container runtime', () => {
    for (const name of [
      '', // empty
      '-leo', // reads as an option
      '.leo', // hidden directory
      '2leo', // must start with a letter
      'Leo', // case-insensitive filesystems make this ambiguous
      'leo bot', // whitespace
      'leo;rm -rf /',
      'leo$(id)',
      'leo\u0000',
      'leo\n',
      'system:autonomy', // the harness actor, deliberately unspoofable
      'x'.repeat(33), // one over the cap
    ]) {
      expect(isValidAgentName(name)).toBe(false);
    }
  });
});

describe('assertAgentName', () => {
  it('returns the name when it is valid', () => {
    expect(assertAgentName('leo')).toBe('leo');
  });

  it('throws a typed error naming the offending value', () => {
    try {
      assertAgentName('../escape');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidAgentNameError);
      expect((error as InvalidAgentNameError).value).toBe('../escape');
      expect((error as Error).message).toContain('invalid agent name');
    }
  });
});
