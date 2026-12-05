import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixedWindowStore, clientIpKey, trustLoopbackHop } from '../../src/api/rate-limit';
import { readCommit } from '../../src/api/build-info';
import { aiModeOf } from '../../src/api/ai/provider';

afterEach(() => {
  vi.useRealTimers();
});

describe('fixed window store', () => {
  it('counts within a window and restarts after it expires', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = new FixedWindowStore(1000);
    store.hit('a');
    expect(store.hit('a').count).toBe(2);
    vi.setSystemTime(Date.now() + 1000);
    expect(store.get('a')).toBeUndefined();
    expect(store.hit('a').count).toBe(1);
  });

  it('keeps the number of tracked keys bounded by dropping the oldest window', () => {
    const store = new FixedWindowStore(60_000, 3);
    for (const key of ['a', 'b', 'c', 'd', 'e']) store.hit(key);
    expect(store.size).toBe(3);
    expect(store.get('a')).toBeUndefined();
    expect(store.get('e')?.count).toBe(1);
  });
});

describe('client IP key', () => {
  it('aggregates IPv6 addresses into their /64 regardless of notation', () => {
    for (const ip of [
      '2001:db8:0:1::1',
      '2001:DB8:0:1:ffff:ffff:ffff:ffff',
      '2001:0db8:0000:0001:0000:0000:0000:0002',
      '2001:db8::1:0:0:0:3',
      '2001:db8:0:1::192.0.2.1',
      '2001:db8:0:1::5%eth0',
    ]) {
      expect(clientIpKey(ip), ip).toBe('2001:db8:0:1::/64');
    }
    expect(clientIpKey('2001:db8:0:2::1')).toBe('2001:db8:0:2::/64');
    expect(clientIpKey('::1')).toBe('0:0:0:0::/64');
    expect(clientIpKey('2001:db8::')).toBe('2001:db8:0:0::/64');
  });

  it('normalises IPv4-mapped addresses to IPv4', () => {
    for (const ip of [
      '192.0.2.10',
      '::ffff:192.0.2.10',
      '::FFFF:c000:20a',
      '0:0:0:0:0:ffff:192.0.2.10',
      '0000:0000:0000:0000:0000:ffff:c000:020a',
    ]) {
      expect(clientIpKey(ip), ip).toBe('192.0.2.10');
    }
  });

  it('leaves anything that is not an IP address unchanged', () => {
    expect(clientIpKey('unknown')).toBe('unknown');
  });
});

describe('trusted proxy hop', () => {
  it('trusts only the first hop when it is loopback', () => {
    expect(trustLoopbackHop('127.0.0.1', 0)).toBe(true);
    expect(trustLoopbackHop('::1', 0)).toBe(true);
    expect(trustLoopbackHop('::ffff:127.0.0.1', 0)).toBe(true);
    expect(trustLoopbackHop('127.0.0.1', 1)).toBe(false);
    expect(trustLoopbackHop('203.0.113.9', 0)).toBe(false);
    expect(trustLoopbackHop('127.example.com', 0)).toBe(false);
  });
});

describe('health metadata', () => {
  it('reads a short commit, or null outside a repository', () => {
    expect(readCommit()).toMatch(/^[0-9a-f]{4,40}$/);
    expect(readCommit('/nonexistent-directory')).toBeNull();
  });

  it('derives the AI mode from the provider kind', () => {
    expect(aiModeOf({ kind: 'demo' })).toBe('demo-deterministic');
    expect(aiModeOf({ kind: 'openai' })).toBe('live-llm');
  });
});
