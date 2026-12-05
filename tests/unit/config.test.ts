import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, validateConfig } from '../../src/api/config';

const off = { requireAccessJwt: false, accessJwt: undefined };

describe('startup config validation', () => {
  it('accepts unset, empty, true and false flags (current production and staging shapes)', () => {
    expect(() => validateConfig(off, {})).not.toThrow();
    expect(() => validateConfig(off, { SAS_DEMO_LOGIN: '' })).not.toThrow();
    expect(() =>
      validateConfig(
        { requireAccessJwt: true, accessJwt: { teamDomain: 'https://t.example.com', aud: 'a' } },
        {
          SAS_DEMO_LOGIN: 'false',
          SAS_ACCESS_EMAIL_LOGIN: 'false',
          SAS_REQUIRE_ACCESS_JWT: 'true',
          SAS_REQUIRE_ORIGIN_AUTH: 'true',
        },
      ),
    ).not.toThrow();
  });

  it.each([
    'SAS_DEMO_LOGIN',
    'SAS_REQUIRE_ORIGIN_AUTH',
    'SAS_ACCESS_EMAIL_LOGIN',
    'SAS_REQUIRE_ACCESS_JWT',
  ])('rejects a non-boolean %s without echoing the value', (name) => {
    let message = '';
    try {
      validateConfig(off, { [name]: 'Yes-secret-value' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(name);
    expect(message).not.toContain('Yes-secret-value');
  });

  it('fails when Access JWT is required but not configured', () => {
    expect(() => validateConfig({ requireAccessJwt: true }, {})).toThrow(/SAS_ACCESS_TEAM_DOMAIN/);
    expect(() =>
      validateConfig(
        { requireAccessJwt: true, accessJwt: { teamDomain: 'https://t.example.com', aud: '' } },
        {},
      ),
    ).toThrow(/SAS_ACCESS_AUD/);
  });
});

describe('loadConfig wiring', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses to start on an inconsistent setup and keeps the existing defaults', () => {
    vi.stubEnv('SAS_ACCESS_TEAM_DOMAIN', '');
    vi.stubEnv('SAS_ACCESS_AUD', '');
    expect(() => loadConfig({ requireAccessJwt: true })).toThrow(/SAS_ACCESS_AUD/);

    for (const name of [
      'SAS_DEMO_LOGIN',
      'SAS_REQUIRE_ORIGIN_AUTH',
      'SAS_ACCESS_EMAIL_LOGIN',
      'SAS_REQUIRE_ACCESS_JWT',
    ]) {
      vi.stubEnv(name, '');
    }
    expect(loadConfig()).toMatchObject({
      demoLogin: true,
      requireOriginAuth: false,
      accessEmailLogin: true,
      requireAccessJwt: false,
    });

    vi.stubEnv('SAS_DEMO_LOGIN', 'FALSE');
    expect(() => loadConfig()).toThrow(/SAS_DEMO_LOGIN/);
  });
});
