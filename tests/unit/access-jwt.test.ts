import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AccessJwtError, verifyAccessJwt, type AccessJwtConfig } from '../../src/api/access-jwt';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as { kty: string; n?: string; e?: string };

const config: AccessJwtConfig = {
  teamDomain: 'https://team.example.com',
  aud: 'aud-123',
  keys: [{ ...jwk, kid: 'test-key' }],
};

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function token(claims: Record<string, unknown>, alg = 'RS256'): string {
  const header = b64({ alg, kid: 'test-key' });
  const payload = b64(claims);
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString(
    'base64url',
  );
  return `${header}.${payload}.${signature}`;
}

const base = {
  iss: 'https://team.example.com',
  aud: ['aud-123'],
  email: 'User@Example.org',
  exp: Math.floor(Date.now() / 1000) + 300,
};

describe('Access JWT verification', () => {
  it('accepts a correctly signed token and lowercases the email', async () => {
    const claims = await verifyAccessJwt(token(base), config);
    expect(claims.email).toBe('user@example.org');
    expect(claims.aud).toEqual(['aud-123']);
  });

  it('rejects a tampered payload', async () => {
    const [header, , signature] = token(base).split('.');
    const forged = b64({ ...base, email: 'attacker@example.org' });
    await expect(verifyAccessJwt(`${header}.${forged}.${signature}`, config)).rejects.toMatchObject(
      {
        code: 'ACCESS_JWT_SIGNATURE',
      },
    );
  });

  it('rejects an expired token', async () => {
    const expired = { ...base, exp: Math.floor(Date.now() / 1000) - 10 };
    await expect(verifyAccessJwt(token(expired), config)).rejects.toMatchObject({
      code: 'ACCESS_JWT_EXPIRED',
    });
  });

  it('rejects a wrong audience or issuer', async () => {
    await expect(verifyAccessJwt(token({ ...base, aud: ['other'] }), config)).rejects.toMatchObject(
      {
        code: 'ACCESS_JWT_AUDIENCE',
      },
    );
    await expect(
      verifyAccessJwt(token({ ...base, iss: 'https://evil.example.com' }), config),
    ).rejects.toMatchObject({ code: 'ACCESS_JWT_ISSUER' });
  });

  it('rejects non-RS256 algorithms and malformed tokens', async () => {
    await expect(verifyAccessJwt(token(base, 'none'), config)).rejects.toMatchObject({
      code: 'ACCESS_JWT_ALG',
    });
    await expect(verifyAccessJwt('not-a-jwt', config)).rejects.toBeInstanceOf(AccessJwtError);
  });
});

describe('Access JWKS refresh', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherJwk = other.publicKey.export({ format: 'jwk' }) as { kty: string };

  function signed(domain: string, kid: string, key = privateKey): string {
    const header = b64({ alg: 'RS256', kid });
    const payload = b64({ ...base, iss: domain, exp: Math.floor(Date.now() / 1000) + 48 * 3600 });
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), key);
    return `${header}.${payload}.${signature.toString('base64url')}`;
  }

  const certs = (...keys: object[]) => new Response(JSON.stringify({ keys }));

  /** JWKS のキャッシュはモジュール全体で共有されるため、テストごとに別のドメインを使う。 */
  function setup(name: string) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const teamDomain = `https://${name}.example.com`;
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    return { teamDomain, fetchMock, config: { teamDomain, aud: 'aud-123' } };
  }

  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it('refetches for an unknown kid, but not more than once per interval', async () => {
    const { teamDomain, fetchMock, config } = setup('rotate');
    fetchMock.mockImplementation(async () => certs({ ...jwk, kid: 'old' }));
    await verifyAccessJwt(signed(teamDomain, 'old'), config);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(async () =>
      certs({ ...jwk, kid: 'old' }, { ...otherJwk, kid: 'new' }),
    );
    const rotated = signed(teamDomain, 'new', other.privateKey);
    await expect(verifyAccessJwt(rotated, config)).rejects.toMatchObject({
      code: 'ACCESS_JWT_SIGNATURE',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    advance(61_000);
    await expect(
      Promise.all([verifyAccessJwt(rotated, config), verifyAccessJwt(rotated, config)]),
    ).resolves.toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    for (let i = 0; i < 10; i += 1) {
      await expect(verifyAccessJwt(signed(teamDomain, `bogus-${i}`), config)).rejects.toMatchObject(
        { code: 'ACCESS_JWT_SIGNATURE' },
      );
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps using cached keys when refetching fails, without relaxing verification', async () => {
    const { teamDomain, fetchMock, config } = setup('outage');
    fetchMock.mockImplementation(async () => certs({ ...jwk, kid: 'old' }));
    await verifyAccessJwt(signed(teamDomain, 'old'), config);
    fetchMock.mockRejectedValue(new TypeError('network down'));

    advance(61_000);
    await expect(
      verifyAccessJwt(signed(teamDomain, 'new', other.privateKey), config),
    ).rejects.toMatchObject({ code: 'ACCESS_JWT_SIGNATURE' });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // TTL 切れ後に取得できなければ拒否する（古い鍵は使わない）。
    advance(60 * 60 * 1000);
    await expect(verifyAccessJwt(signed(teamDomain, 'old'), config)).rejects.toThrow(
      'network down',
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries shortly after a failure when nothing is cached yet', async () => {
    const { teamDomain, fetchMock, config } = setup('cold');
    fetchMock.mockRejectedValue(new TypeError('network down'));
    const jwt = signed(teamDomain, 'old');
    await expect(verifyAccessJwt(jwt, config)).rejects.toThrow('network down');
    await expect(verifyAccessJwt(jwt, config)).rejects.toMatchObject({
      code: 'ACCESS_JWKS_UNAVAILABLE',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    advance(5_000);
    fetchMock.mockImplementation(async () => certs({ ...jwk, kid: 'old' }));
    await expect(verifyAccessJwt(jwt, config)).resolves.toMatchObject({ iss: teamDomain });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
