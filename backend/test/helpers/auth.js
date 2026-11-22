'use strict';

// Test helper: registers a real user through the real API and returns the
// session cookie and CSRF token to use for that user's later requests.
//
// Requiring this file also gives the tests a SESSION_SECRET (the server refuses
// to start without one). The value is for tests only.

process.env.SESSION_SECRET ||= 'test-only-session-secret-0123456789-abcdefghij';

const crypto = require('node:crypto');
const http = require('node:http');

const TEST_PASSWORD = 'Correct-Horse-9-Battery';

let counter = 0;
const uniqueEmail = () => `user${Date.now()}${++counter}${crypto.randomBytes(3).toString('hex')}@example.test`;

// A bare HTTP request (no cookie handling). Resolves { status, headers, text, json }.
function rawRequest(port, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const sendHeaders = { ...headers };
    if (payload !== undefined) {
      sendHeaders['Content-Type'] ||= 'application/json';
      sendHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: sendHeaders, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const isJson = /^application\/json/.test(res.headers['content-type'] || '');
        resolve({ status: res.statusCode, headers: res.headers, text, json: isJson && text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// The "name=value" part of the em.sid cookie in a response, or undefined.
function sessionCookieOf(response) {
  const lines = [].concat(response.headers['set-cookie'] || []);
  const line = lines.find(item => item.startsWith('em.sid='));
  return line ? line.split(';')[0] : undefined;
}

// Registers a new user. Returns { user, cookie, csrf, headers, password }, where
// `headers` are what an authenticated state-changing request must carry.
async function registerUser(port, overrides = {}) {
  const password = overrides.password || TEST_PASSWORD;
  const response = await rawRequest(port, 'GET', '/api/auth/csrf');
  const preCookie = sessionCookieOf(response);
  const token = response.json.data.csrfToken;
  const result = await rawRequest(
    port,
    'POST',
    '/api/auth/register',
    { name: 'Test User', email: uniqueEmail(), password, confirmPassword: password, ...overrides },
    { Cookie: preCookie, 'X-CSRF-Token': token }
  );
  if (result.status !== 201) throw new Error(`Could not register a test user: ${result.status} ${result.text}`);
  return sessionFrom(result, password);
}

// Logs an existing user in. Returns the same shape as registerUser.
async function loginUser(port, { email, password = TEST_PASSWORD }) {
  const first = await rawRequest(port, 'GET', '/api/auth/csrf');
  const result = await rawRequest(
    port, 'POST', '/api/auth/login', { email, password },
    { Cookie: sessionCookieOf(first), 'X-CSRF-Token': first.json.data.csrfToken }
  );
  if (result.status !== 200) throw new Error(`Could not log in: ${result.status} ${result.text}`);
  return sessionFrom(result, password);
}

function sessionFrom(result, password = TEST_PASSWORD) {
  const cookie = sessionCookieOf(result);
  const csrf = result.json.data.csrfToken;
  return {
    user: result.json.data.user,
    password,
    cookie,
    csrf,
    headers: { Cookie: cookie, 'X-CSRF-Token': csrf }
  };
}

// A fetch() with a tiny cookie jar, for tests that use the browser API client
// (frontend/js/api.js) from Node, where fetch has no cookies of its own.
function cookieFetch() {
  let cookie = '';
  return async (url, options = {}) => {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(url, { ...options, headers });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';')[0];
      if (pair.startsWith('em.sid=')) cookie = pair === 'em.sid=' ? '' : pair;
    }
    return response;
  };
}

module.exports = { loginUser, cookieFetch, registerUser, rawRequest, sessionCookieOf, sessionFrom, uniqueEmail, TEST_PASSWORD };
