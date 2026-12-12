// Database-free project-quality checks for the shared HTML shell and key docs.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const pages = [
  'frontend/index.html',
  'frontend/pages/accounts.html',
  'frontend/pages/analytics.html',
  'frontend/pages/categories.html',
  'frontend/pages/login.html',
  'frontend/pages/register.html',
  'frontend/pages/settings.html',
  'frontend/pages/transactions.html'
];

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('all application pages expose a skip link and a focusable main landmark', () => {
  for (const relativePath of pages) {
    const html = read(relativePath);
    assert.match(html, /<a\s+class="skip-link"\s+href="#main-content">/i, relativePath);
    assert.match(html, /<main\b[^>]*id="main-content"[^>]*tabindex="-1"/i, relativePath);
  }
  const css = read('frontend/css/style.css');
  assert.match(css, /main:focus\s*\{\s*outline:\s*none;/i);
});

test('all application pages use a descriptive title with the product name', () => {
  for (const relativePath of pages) {
    const html = read(relativePath);
    const title = html.match(/<title>\s*([^<]+?)\s*<\/title>/i);
    assert.ok(title, `${relativePath} must have a document title`);
    assert.match(title[1], /Personal Finance Management System/i, relativePath);
  }
});

test('all signed-in pages identify their current navigation item', () => {
  const signedInPages = pages.filter(file => !file.endsWith('/login.html') && !file.endsWith('/register.html'));
  for (const relativePath of signedInPages) {
    const html = read(relativePath);
    assert.match(html, /class="active"\s+aria-current="page"/i, relativePath);
  }
});

test('README describes authentication and does not claim that login is absent', () => {
  const readme = read('README.md');
  assert.match(readme, /Argon2id/i);
  assert.match(readme, /user-scoped|scoped to the authenticated user/i);
  assert.doesNotMatch(readme, /no login|no authentication/i);
});

test('README accurately distinguishes UI filters from API-only date and paging filters', () => {
  const readme = read('README.md');
  const transactionFeature = readme.split('\n').find(line => line.startsWith('- **Transactions:**'));
  assert.ok(transactionFeature, 'README must describe the Transactions feature');
  assert.match(transactionFeature, /current Transactions page does not expose those controls/i);
  assert.match(transactionFeature, /API also supports date-range filtering and pagination/i);
});

test('API documentation describes authentication and the current schema version', () => {
  const api = read('docs/API.md');
  assert.match(api, /\/api\/auth\/csrf/);
  assert.match(api, /X-CSRF-Token/);
  assert.match(api, /schema version 4/i);
  assert.doesNotMatch(api, /schema version 2/i);
  assert.match(api, /UNAUTHENTICATED/);
  assert.match(api, /CSRF_INVALID/);
  assert.match(api, /RATE_LIMITED/);
});
