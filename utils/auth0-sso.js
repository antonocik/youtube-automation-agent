'use strict';

const crypto = require('node:crypto');
const { URLSearchParams } = require('node:url');

const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

class Auth0SsoError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'Auth0SsoError';
    this.code = code;
  }
}

function splitList(value) {
  return String(value === undefined || value === null ? '' : value)
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
}

function normaliseDomain(value) {
  return String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
}

async function defaultFetchJson(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new Auth0SsoError(`Auth0 mengembalikan respons yang tidak bisa dibaca (${response.status})`, 'auth0_bad_response');
  }
  if (!response.ok) {
    const detail = body.error_description || body.error || `HTTP ${response.status}`;
    throw new Auth0SsoError(`Auth0 menolak permintaan: ${detail}`, body.error || 'auth0_error');
  }
  return body;
}

class Auth0Sso {
  constructor(options = {}) {
    const env = process.env;
    this.domain = normaliseDomain(options.domain || env.AUTH0_DOMAIN);
    this.clientId = String(options.clientId || env.AUTH0_CLIENT_ID || '').trim();
    this.clientSecret = String(options.clientSecret || env.AUTH0_CLIENT_SECRET || '').trim();
    this.audience = String(options.audience || env.AUTH0_AUDIENCE || '').trim();
    this.redirectUri = String(options.redirectUri || env.AUTH0_REDIRECT_URI || '').trim();
    this.allowedEmails = splitList(options.allowedEmails ?? env.AUTH0_ALLOWED_EMAILS);
    this.allowedDomains = splitList(options.allowedDomains ?? env.AUTH0_ALLOWED_DOMAINS);
    this.requireVerifiedEmail = (options.requireVerifiedEmail ?? env.AUTH0_REQUIRE_VERIFIED_EMAIL) !== 'false';
    this.fetchJson = options.fetchJson || defaultFetchJson;
    this.jwksTtlMs = options.jwksTtlMs || JWKS_TTL_MS;
    this.jwksCache = null;
    this.enabled = Boolean(this.domain && this.clientId);
    this.allowlistConfigured = this.allowedEmails.length > 0 || this.allowedDomains.length > 0;
  }

  get issuer() {
    return `https://${this.domain}/`;
  }

  publicConfig(origin) {
    const fallbackRedirect = origin ? `${origin}/` : '';
    return {
      enabled: this.enabled,
      domain: this.enabled ? this.domain : null,
      clientId: this.enabled ? this.clientId : null,
      audience: this.audience || null,
      redirectUri: this.redirectUri || fallbackRedirect,
      scope: 'openid profile email',
      allowlistConfigured: this.allowlistConfigured
    };
  }

  async jwks(force) {
    const fresh = this.jwksCache && !force && Date.now() - this.jwksCache.fetchedAt < this.jwksTtlMs;
    if (fresh) return this.jwksCache.keys;
    const body = await this.fetchJson(`https://${this.domain}/.well-known/jwks.json`, {
      headers: { accept: 'application/json' }
    });
    const keys = new Map((body.keys || []).filter(key => key && key.kid).map(key => [key.kid, key]));
    if (!keys.size) throw new Auth0SsoError('JWKS Auth0 tidak berisi kunci', 'jwks_empty');
    this.jwksCache = { keys, fetchedAt: Date.now() };
    return keys;
  }

  async findKey(kid) {
    if (!kid) throw new Auth0SsoError('Token tidak menyebutkan kid', 'token_malformed');
    let keys = await this.jwks(false);
    if (!keys.has(kid)) {
      keys = await this.jwks(true);
      if (!keys.has(kid)) throw new Auth0SsoError('Kunci penanda tangan token tidak dikenal', 'unknown_key');
    }
    return keys.get(kid);
  }

  async verifyIdToken(token) {
    if (!this.enabled) throw new Auth0SsoError('SSO Auth0 belum dikonfigurasi', 'sso_disabled');
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || parts.some(part => !part)) {
      throw new Auth0SsoError('Token sesi tidak valid', 'token_malformed');
    }
    const [rawHeader, rawPayload, rawSignature] = parts;
    let header, claims;
    try {
      header = JSON.parse(Buffer.from(rawHeader, 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8'));
    } catch {
      throw new Auth0SsoError('Token sesi tidak bisa dibaca', 'token_malformed');
    }
    if (header.alg !== 'RS256') throw new Auth0SsoError('Algoritme token tidak didukung', 'unsupported_alg');

    const jwk = await this.findKey(header.kid);
    let key;
    try {
      key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    } catch {
      throw new Auth0SsoError('Kunci publik token tidak bisa dipakai', 'unknown_key');
    }
    const signed = Buffer.from(`${rawHeader}.${rawPayload}`);
    const signature = Buffer.from(rawSignature, 'base64url');
    if (!crypto.verify('RSA-SHA256', signed, key, signature)) {
      throw new Auth0SsoError('Tanda tangan token tidak cocok', 'invalid_signature');
    }

    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < now) {
      throw new Auth0SsoError('Sesi sudah berakhir, silakan masuk lagi', 'token_expired');
    }
    if (claims.nbf && claims.nbf - CLOCK_SKEW_SECONDS > now) {
      throw new Auth0SsoError('Token belum berlaku', 'token_not_yet_valid');
    }
    if (claims.iss !== this.issuer) {
      throw new Auth0SsoError('Penerbit token bukan tenant yang dikonfigurasi', 'invalid_issuer');
    }
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(this.clientId)) {
      throw new Auth0SsoError('Token ditujukan untuk aplikasi lain', 'invalid_audience');
    }
    return claims;
  }

  authorize(claims) {
    if (!this.allowlistConfigured) {
      throw new Auth0SsoError(
        'SSO aktif tetapi daftar akses kosong. Set AUTH0_ALLOWED_EMAILS atau AUTH0_ALLOWED_DOMAINS di .env.',
        'allowlist_empty'
      );
    }
    const email = String(claims.email || '').toLowerCase();
    if (!email) throw new Auth0SsoError('Token tidak memuat alamat email', 'missing_email');
    if (this.requireVerifiedEmail && claims.email_verified === false) {
      throw new Auth0SsoError('Email akun belum terverifikasi', 'email_unverified');
    }
    const domain = email.includes('@') ? email.split('@').pop() : '';
    const allowed = this.allowedEmails.includes(email) || this.allowedDomains.includes(domain);
    if (!allowed) throw new Auth0SsoError(`Akun ${email} tidak diizinkan membuka dashboard`, 'not_allowed');
    return {
      via: 'auth0',
      sub: claims.sub || null,
      email,
      name: claims.name || claims.nickname || null,
      expiresAt: claims.exp * 1000
    };
  }

  async authenticate(token) {
    const claims = await this.verifyIdToken(token);
    return this.authorize(claims);
  }

  async exchangeCode({ code, codeVerifier, redirectUri }) {
    if (!this.enabled) throw new Auth0SsoError('SSO Auth0 belum dikonfigurasi', 'sso_disabled');
    if (!code) throw new Auth0SsoError('Kode otorisasi tidak ada', 'missing_code');
    if (!codeVerifier) throw new Auth0SsoError('PKCE code_verifier tidak ada', 'missing_code_verifier');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.clientId,
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri || this.redirectUri
    });
    if (this.clientSecret) body.set('client_secret', this.clientSecret);

    const tokens = await this.fetchJson(`https://${this.domain}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString()
    });
    if (!tokens.id_token) throw new Auth0SsoError('Auth0 tidak mengembalikan id_token', 'missing_id_token');

    const principal = await this.authenticate(tokens.id_token);
    return {
      principal,
      idToken: tokens.id_token,
      expiresAt: principal.expiresAt,
      accessToken: tokens.access_token || null
    };
  }
}

module.exports = { Auth0Sso, Auth0SsoError };
