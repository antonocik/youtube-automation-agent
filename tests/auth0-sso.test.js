'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { URLSearchParams } = require('node:url');
const { generateKeyPairSync } = require('node:crypto');
const { Auth0Sso } = require('../utils/auth0-sso');
const { domain: DOMAIN, clientId: CLIENT_ID, jwk: JWK, claims, signedToken } = require('./support/auth0-fixtures');

const OTHER = generateKeyPairSync('rsa', { modulusLength: 2048 });
const signJwt = signedToken;

function sso(overrides = {}) {
  const calls = [];
  const service = new Auth0Sso({
    domain: DOMAIN,
    clientId: CLIENT_ID,
    allowedEmails: 'owner@example.com',
    fetchJson: async url => {
      calls.push(url);
      if (url.endsWith('/.well-known/jwks.json')) return { keys: [JWK] };
      return { id_token: overrides.idToken, access_token: 'access', expires_in: 3600 };
    },
    ...overrides.options
  });
  return { service, calls };
}

test('A signed id_token from the configured tenant yields a principal', async () => {
  const { service } = sso();
  const principal = await service.authenticate(signJwt(claims()));
  assert.equal(principal.email, 'owner@example.com');
  assert.equal(principal.via, 'auth0');
  assert.equal(principal.sub, 'auth0|abc');
});

test('JWKS is cached between verifications', async () => {
  const { service, calls } = sso();
  await service.authenticate(signJwt(claims()));
  await service.authenticate(signJwt(claims()));
  assert.equal(calls.filter(url => url.endsWith('jwks.json')).length, 1);
});

test('A rotated signing key triggers one refetch', async () => {
  const { service, calls } = sso();
  await service.authenticate(signJwt(claims()));
  await service.authenticate(signJwt(claims(), { kid: 'key-1' }));
  await assert.rejects(service.authenticate(signJwt(claims(), { kid: 'key-unknown' })), /tidak dikenal|Kunci/);
  assert.equal(calls.filter(url => url.endsWith('jwks.json')).length, 2);
});

test('Expired, foreign, and forged tokens are rejected with specific codes', async () => {
  const { service } = sso();
  const now = Math.floor(Date.now() / 1000);

  await assert.rejects(service.authenticate(signJwt(claims('owner@example.com', { exp: now - 120 }))), error => error.code === 'token_expired');
  await assert.rejects(service.authenticate(signJwt(claims('owner@example.com', { aud: 'someone-else' }))), error => error.code === 'invalid_audience');
  await assert.rejects(service.authenticate(signJwt(claims('owner@example.com', { iss: 'https://evil.example.com/' }))), error => error.code === 'invalid_issuer');
  await assert.rejects(service.authenticate(signJwt(claims(), { key: OTHER.privateKey })), error => error.code === 'invalid_signature');
  await assert.rejects(service.authenticate(signJwt(claims(), { alg: 'HS256' })), error => error.code === 'unsupported_alg');
  await assert.rejects(service.authenticate('not-a-jwt'), error => error.code === 'token_malformed');
});

test('A tampered payload invalidates the signature', async () => {
  const { service } = sso();
  const token = signJwt(claims());
  const [header, , signature] = token.split('.');
  const forged = `${header}.${Buffer.from(JSON.stringify(claims('attacker@example.com'))).toString('base64url')}.${signature}`;
  await assert.rejects(service.authenticate(forged), error => error.code === 'invalid_signature');
});

test('The allowlist gates emails and domains', async () => {
  const byDomain = new Auth0Sso({ domain: DOMAIN, clientId: CLIENT_ID, allowedDomains: 'example.com', fetchJson: async () => ({ keys: [JWK] }) });
  assert.equal((await byDomain.authenticate(signJwt(claims('teammate@example.com')))).email, 'teammate@example.com');
  await assert.rejects(byDomain.authenticate(signJwt(claims('someone@other.test'))), error => error.code === 'not_allowed');

  const empty = new Auth0Sso({ domain: DOMAIN, clientId: CLIENT_ID, fetchJson: async () => ({ keys: [JWK] }) });
  await assert.rejects(empty.authenticate(signJwt(claims())), error => error.code === 'allowlist_empty');

  const strict = sso();
  await assert.rejects(
    strict.service.authenticate(signJwt(claims('owner@example.com', { email_verified: false }))),
    error => error.code === 'email_unverified'
  );
});

test('Code exchange posts the PKCE verifier and returns a verified session', async () => {
  const { service, calls } = sso({ idToken: signJwt(claims()) });
  const bodies = [];
  service.fetchJson = async (url, init) => {
    calls.push(url);
    if (url.endsWith('/.well-known/jwks.json')) return { keys: [JWK] };
    bodies.push({ url, body: new URLSearchParams(init.body), headers: init.headers });
    return { id_token: signJwt(claims()), access_token: 'access-token' };
  };

  const session = await service.exchangeCode({ code: 'auth-code', codeVerifier: 'verifier-123', redirectUri: 'http://localhost:12000/' });
  assert.equal(session.principal.email, 'owner@example.com');
  assert.equal(session.accessToken, 'access-token');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].body.get('grant_type'), 'authorization_code');
  assert.equal(bodies[0].body.get('code_verifier'), 'verifier-123');
  assert.equal(bodies[0].body.get('redirect_uri'), 'http://localhost:12000/');
  assert.equal(bodies[0].body.get('client_secret'), null);
});

test('Public config hides the allowlist contents and only reports its presence', () => {
  const { service } = sso();
  const config = service.publicConfig('https://studio.example.com');
  assert.equal(config.enabled, true);
  assert.equal(config.domain, DOMAIN);
  assert.equal(config.clientId, CLIENT_ID);
  assert.equal(config.redirectUri, 'https://studio.example.com/');
  assert.equal(config.allowlistConfigured, true);
  assert.equal(JSON.stringify(config).includes('owner@example.com'), false);
});
