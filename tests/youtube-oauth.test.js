'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CredentialManager } = require('../utils/credential-manager');
const { YouTubeOAuthService, STATE_TTL_MS } = require('../utils/youtube-oauth-service');

async function tempCredentials() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-oauth-'));
  return new CredentialManager({
    workspaceId: 'test',
    credentialsPath: path.join(dir, 'credentials.json'),
    tokensPath: path.join(dir, 'tokens.json'),
    allowEnvFallback: false,
    quiet: true
  });
}

const client = {
  clientId: 'client-123.apps.googleusercontent.com',
  clientSecret: 'secret-abc',
  redirectUri: 'https://example.com/api/youtube/oauth/callback'
};

test('YouTube OAuth start requires a saved client', async () => {
  const credentials = await tempCredentials();
  const service = new YouTubeOAuthService();
  assert.throws(() => service.start(credentials), /Save the YouTube OAuth client/);
  assert.equal(credentials.getYouTubeConnectionStatus().clientConfigured, false);
});

test('YouTube OAuth start builds a consent URL and keeps state single-use', async () => {
  const credentials = await tempCredentials();
  await credentials.saveYouTubeClient(client);
  const service = new YouTubeOAuthService();
  const { authUrl, state, expiresInSeconds } = service.start(credentials, { workspaceId: 'test' });

  const url = new URL(authUrl);
  assert.equal(url.hostname, 'accounts.google.com');
  assert.equal(url.searchParams.get('state'), state);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('scope'), /youtube\.upload/);
  assert.equal(url.searchParams.get('redirect_uri'), client.redirectUri);
  assert.equal(expiresInSeconds, STATE_TTL_MS / 1000);

  const entry = service.consumeState(state);
  assert.equal(entry.workspaceId, 'test');
  assert.throws(() => service.consumeState(state), /expired or was not started/);
});

test('YouTube OAuth rejects unknown and expired state', async () => {
  const service = new YouTubeOAuthService();
  assert.throws(() => service.consumeState('nope'), /expired or was not started/);

  const credentials = await tempCredentials();
  await credentials.saveYouTubeClient(client);
  const { state } = service.start(credentials);
  service.pending.get(state).expiresAt = Date.now() - 1;
  assert.throws(() => service.consumeState(state), /expired or was not started/);
});

test('YouTube OAuth client validation rejects incomplete or relative redirect URIs', async () => {
  const credentials = await tempCredentials();
  await assert.rejects(credentials.saveYouTubeClient({ clientId: client.clientId }), /all required/);
  await assert.rejects(
    credentials.saveYouTubeClient({ ...client, redirectUri: '/api/youtube/oauth/callback' }),
    /absolute http\(s\) URL/
  );
  assert.equal(credentials.getYouTubeConnectionStatus().clientConfigured, false);
});

test('YouTube OAuth connection status reports saved client without leaking the secret', async () => {
  const credentials = await tempCredentials();
  await credentials.saveYouTubeClient(client);
  const status = credentials.getYouTubeConnectionStatus();
  assert.equal(status.clientConfigured, true);
  assert.equal(status.hasClientSecret, true);
  assert.equal(status.connected, false);
  assert.equal(JSON.stringify(status).includes(client.clientSecret), false);

  await credentials.clearYouTubeTokens();
  assert.equal(credentials.getYouTubeConnectionStatus().connected, false);
});
