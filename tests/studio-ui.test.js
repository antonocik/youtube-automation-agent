'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withDashboard } = require('../scripts/dashboard-preview');
const { Auth0Sso } = require('../utils/auth0-sso');
const { domain: AUTH0_DOMAIN, clientId: AUTH0_CLIENT, jwk: AUTH0_JWK, tokenFor } = require('./support/auth0-fixtures');

test('Studio UI in an isolated workspace', async t => {
  await withDashboard(async page => {
    page.setDefaultTimeout(10000);

    await t.test('Dashboard renders live pipeline numbers', async () => {
      await page.waitForFunction(() => document.querySelector('#channel-badge').textContent.trim() !== 'Channel');
      const productions = Number(await page.textContent('#stat-productions'));
      assert.ok(Number.isInteger(productions) && productions >= 0);
      const badge = (await page.textContent('#channel-badge')).trim();
      assert.ok(badge && badge !== 'Channel', 'channel badge must come from the API');
      assert.equal(Number(await page.textContent('#stat-rendered')), Number(await page.locator('#dashboard-queue-body tr').count()));
      assert.ok(await page.isVisible('#status-llm'));
    });

    await t.test('Kalender, video and readiness tabs use the API', async () => {
      await page.click('[data-tab="kalender"]');
      await page.waitForSelector('#tab-kalender.active');
      assert.ok(await page.locator('#job-body tr').count() > 0);
      assert.ok(await page.locator('#schedule-body tr').count() > 0);

      await page.click('[data-tab="video"]');
      await page.waitForSelector('#tab-video.active');
      const rendered = Number(await page.textContent('#stat-rendered'));
      assert.equal(await page.locator('#channel-videos-grid > div').count(), rendered);

      await page.click('[data-tab="skills"]');
      await page.waitForSelector('#tab-skills.active');
      assert.ok(await page.locator('#skills-checks > div').count() > 0);
    });

    await t.test('Title linter calls the metadata validation endpoint', async () => {
      const requests = [];
      page.on('request', request => {
        if (request.url().includes('/api/metadata/validate')) requests.push(request.postData());
      });
      await page.fill('#linter-title', 'Seven space facts you did not know');
      await page.click('#btn-lint');
      await page.waitForFunction(() => /Lolos|Ada masalah/.test(document.querySelector('#linter-result').textContent));
      assert.equal(requests.length, 1);
      assert.match(requests[0], /Seven space facts/);
    });

    await t.test('Saving an idea fills the backlog and can be produced', async () => {
      await page.click('[data-tab="kalender"]');
      await page.waitForSelector('#tab-kalender.active');
      await page.fill('#plan-topics', 'Sejarah kereta api Indonesia');
      const posts = [];
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith('/api/ideas')) posts.push(request.postData());
      });
      await page.click('#btn-save-ideas');
      await page.waitForFunction(() => /Sejarah kereta api Indonesia/.test(document.querySelector('#idea-body').textContent));
      assert.equal(posts.length, 1, JSON.stringify(posts));
      assert.match(posts[0], /Sejarah kereta api Indonesia/);
      const row = page.locator('#idea-body tr', { hasText: 'Sejarah kereta api Indonesia' });
      assert.equal(await row.count(), 1);
      assert.equal(await row.locator('[data-generate-idea]').count(), 1);
    });

    await t.test('Studio production requires a topic before hitting the API', async () => {
      await page.click('[data-tab="studio"]');
      await page.waitForSelector('#tab-studio.active');
      const posts = [];
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith('/generate')) posts.push(request.url());
      });
      await page.evaluate(() => { document.querySelector('#toast-container').innerHTML = ''; });
      await page.fill('#studio-niche', '');
      await page.click('#btn-studio-build');
      await page.waitForSelector('#toast-container .toast');
      assert.match(await page.textContent('#toast-container .toast'), /topik/i);
      assert.deepEqual(posts, []);
    });
  }, { path: '/', readySelector: '#channel-badge' });
});

test('Studio gates data behind Auth0 and starts a PKCE login', async () => {
  await withDashboard(async page => {
    await page.waitForSelector('#login-gate:not(.hidden)');
    assert.equal(await page.isVisible('#btn-login'), true);
    assert.match(await page.textContent('#login-intro'), /Auth0/);

    const dataCalls = [];
    page.on('request', request => {
      if (request.url().includes('/api/dashboard')) dataCalls.push(request.url());
    });
    await page.waitForTimeout(800);
    assert.deepEqual(dataCalls, [], 'no dashboard data may load before login');

    const studioUrl = page.url();
    const authorize = page.waitForRequest(request => request.url().startsWith('https://tenant.example.com/authorize'));
    await page.route('https://tenant.example.com/**', route => route.fulfill({ contentType: 'text/html', body: '<html><body>auth0 stub</body></html>' }));
    await page.click('#btn-login');
    const url = new URL((await authorize).url());
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('client_id'), 'client-123');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok((url.searchParams.get('code_challenge') || '').length > 20);
    assert.ok((url.searchParams.get('state') || '').length >= 16);
    assert.ok(url.searchParams.get('redirect_uri').endsWith('/'));
    assert.match(url.searchParams.get('scope'), /openid/);

    await page.goto(studioUrl);
    const pending = JSON.parse(await page.evaluate(() => sessionStorage.getItem('yaa_sso_pkce')));
    assert.ok(pending.verifier.length > 20);
    assert.equal(pending.state, url.searchParams.get('state'));
  }, {
    path: '/',
    readySelector: '#login-gate',
    prepare: agent => {
      agent.sso = new Auth0Sso({
        domain: 'tenant.example.com',
        clientId: 'client-123',
        allowedEmails: 'owner@example.com',
        fetchJson: async () => ({ keys: [] })
      });
    }
  });
});

test('A valid Auth0 session unlocks the studio and can be ended', async () => {
  await withDashboard(async page => {
    await page.waitForSelector('#login-gate:not(.hidden)');
    await page.evaluate(session => sessionStorage.setItem('yaa_sso_session', JSON.stringify(session)), {
      idToken: tokenFor('owner@example.com'),
      expiresAt: Date.now() + 3600000,
      email: 'owner@example.com'
    });
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#channel-badge').textContent.trim() !== 'Channel');

    assert.equal(await page.isVisible('#login-gate'), false);
    assert.match(await page.textContent('#session-chip'), /owner@example\.com/);
    await page.waitForFunction(() => document.querySelector('#status-yt-badge').textContent.trim() !== 'memuat');

    await page.click('#btn-logout');
    await page.waitForSelector('#login-gate:not(.hidden)');
    const stored = await page.evaluate(() => sessionStorage.getItem('yaa_sso_session'));
    assert.equal(stored, null);
  }, {
    path: '/',
    readySelector: '#login-gate',
    prepare: agent => {
      agent.sso = new Auth0Sso({
        domain: AUTH0_DOMAIN,
        clientId: AUTH0_CLIENT,
        allowedEmails: 'owner@example.com',
        fetchJson: async () => ({ keys: [AUTH0_JWK] })
      });
    }
  });
});
