'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { URLSearchParams } = require('node:url');
const { YouTubeAutomationAgent } = require('../index');
const { Auth0Sso } = require('../utils/auth0-sso');
const { domain: DOMAIN, clientId: CLIENT_ID, jwk: JWK, tokenFor } = require('./support/auth0-fixtures');

const API_KEY = 'integration-api-key';

function auth0Stub() {
  return async (url, init) => {
    if (url.endsWith('/.well-known/jwks.json')) return { keys: [JWK] };
    if (url.endsWith('/oauth/token')) {
      const body = new URLSearchParams(init.body);
      if (body.get('code') !== 'good-code') throw Object.assign(new Error('invalid_grant'), { code: 'invalid_grant' });
      return { id_token: tokenFor('owner@example.com'), access_token: 'access', expires_in: 3600 };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

async function withAgent(run) {
  process.env.API_KEY = API_KEY;
  const agent = new YouTubeAutomationAgent({ demoMode: true });
  await agent.initialize();
  agent.sso = new Auth0Sso({
    domain: DOMAIN,
    clientId: CLIENT_ID,
    allowedEmails: 'owner@example.com',
    fetchJson: auth0Stub()
  });
  const server = agent.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base, agent);
  } finally {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await agent.shutdown();
    if (agent.demoAssetsDir) {
      const root = path.dirname(agent.demoAssetsDir);
      if (path.dirname(root) === os.tmpdir() && path.basename(root).startsWith(`yaa-demo-${process.pid}-`)) {
        await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
    delete process.env.API_KEY;
  }
}

test('Auth0 sessions authenticate the protected API alongside the API key', async () => {
  await withAgent(async base => {
    const anonymous = await fetch(`${base}/api/auth/me`);
    assert.equal(anonymous.status, 401);

    const withKey = await fetch(`${base}/api/auth/me`, { headers: { 'x-api-key': API_KEY } });
    assert.equal(withKey.status, 200);
    assert.equal((await withKey.json()).result.via, 'api-key');

    const withSession = await fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${tokenFor('owner@example.com')}` } });
    assert.equal(withSession.status, 200);
    const session = (await withSession.json()).result;
    assert.equal(session.via, 'auth0');
    assert.equal(session.email, 'owner@example.com');

    const protectedRead = await fetch(`${base}/api/youtube/oauth/status`, { headers: { authorization: `Bearer ${tokenFor('owner@example.com')}` } });
    assert.equal(protectedRead.status, 200);
  });
});

test('Sessions from accounts outside the allowlist are refused', async () => {
  await withAgent(async base => {
    const response = await fetch(`${base}/api/auth/me`, { headers: { authorization: `Bearer ${tokenFor('stranger@example.com')}` } });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.code, 'not_allowed');

    const expired = await fetch(`${base}/api/auth/me`, {
      headers: { authorization: `Bearer ${tokenFor('owner@example.com', { exp: Math.floor(Date.now() / 1000) - 300 })}` }
    });
    assert.equal(expired.status, 401);
    assert.equal((await expired.json()).code, 'token_expired');
  });
});

test('The auth config describes SSO without leaking the allowlist', async () => {
  await withAgent(async base => {
    const response = await fetch(`${base}/api/auth/config`);
    const config = (await response.json()).result;
    assert.equal(config.enabled, true);
    assert.equal(config.domain, DOMAIN);
    assert.equal(config.clientId, CLIENT_ID);
    assert.equal(config.redirectUri, `${base}/`);
    assert.equal(config.allowlistConfigured, true);
    assert.equal(JSON.stringify(config).includes('owner@example.com'), false);
  });
});

test('The token endpoint exchanges a PKCE code and rejects a foreign redirect_uri', async () => {
  await withAgent(async base => {
    const mismatch = await fetch(`${base}/api/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'good-code', codeVerifier: 'verifier', redirectUri: 'https://evil.example.com/' })
    });
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json()).code, 'redirect_mismatch');

    const ok = await fetch(`${base}/api/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'good-code', codeVerifier: 'verifier', redirectUri: `${base}/` })
    });
    assert.equal(ok.status, 200);
    const result = (await ok.json()).result;
    assert.equal(result.principal.email, 'owner@example.com');
    assert.ok(result.idToken.split('.').length === 3);
    assert.ok(result.expiresAt > Date.now());

    const rejected = await fetch(`${base}/api/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'bad-code', codeVerifier: 'verifier', redirectUri: `${base}/` })
    });
    assert.equal(rejected.status, 401);
  });
});

test('Login attempts are throttled per client', async () => {
  await withAgent(async base => {
    const statuses = [];
    for (let attempt = 0; attempt < 11; attempt++) {
      const response = await fetch(`${base}/api/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'bad-code', codeVerifier: 'verifier', redirectUri: `${base}/` })
      });
      statuses.push(response.status);
    }
    assert.equal(statuses.at(-1), 429);
  });
});
