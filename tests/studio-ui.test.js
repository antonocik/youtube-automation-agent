'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { withDashboard } = require('../scripts/dashboard-preview');

test('Studio UI in an isolated workspace', async t => {
  await withDashboard(async page => {
    page.setDefaultTimeout(10000);

    await t.test('Dashboard renders live pipeline numbers', async () => {
      const productions = Number(await page.textContent('#stat-productions'));
      assert.ok(productions > 0, 'expected seeded productions');
      assert.equal(Number(await page.textContent('#stat-rendered')), Number(await page.locator('#dashboard-queue-body tr').count()));
      assert.ok((await page.textContent('#channel-badge')).trim().length > 0);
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
  }, { path: '/', readySelector: '#stat-productions' });
});
