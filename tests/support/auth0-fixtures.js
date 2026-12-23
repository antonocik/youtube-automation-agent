'use strict';

const { generateKeyPairSync, createSign } = require('node:crypto');

const domain = 'tenant.example.com';
const clientId = 'client-123';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'key-1', use: 'sig', alg: 'RS256' };

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function claims(email = 'owner@example.com', overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: `https://${domain}/`,
    aud: clientId,
    sub: 'auth0|abc',
    email,
    email_verified: true,
    iat: now,
    exp: now + 3600,
    ...overrides
  };
}

function signedToken(payload, { kid = 'key-1', key = privateKey, alg = 'RS256' } = {}) {
  const input = `${encode({ alg, kid, typ: 'JWT' })}.${encode(payload)}`;
  const signer = createSign('RSA-SHA256');
  signer.update(input);
  return `${input}.${signer.sign(key).toString('base64url')}`;
}

function tokenFor(email = 'owner@example.com', overrides = {}) {
  return signedToken(claims(email, overrides));
}

module.exports = { domain, clientId, jwk, privateKey, claims, signedToken, tokenFor };
