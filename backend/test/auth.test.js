'use strict';

// Authentication tests: registration, login, logout, sessions, the auth
// middleware, CSRF protection, rate limiting and security headers.
// Run with:  npm run test:auth
//
// Every test talks to a real server (createServer) over HTTP and a real
// PostgreSQL schema, exactly like the other suites.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const { createServer } = require('../server');
const { TEST_URL, createTestSchema } = require('./helpers/pg-test-db');
const { rawRequest, sessionCookieOf, registerUser, loginUser, uniqueEmail, TEST_PASSWORD } = require('./helpers/auth');

let testSchema;
let server;
let port;

// The default limits are high enough that normal tests never reach them; the
// rate-limit tests start their own server with tiny limits.
const HIGH = { loginPerIp: 1000, loginPerEmail: 1000, registerPerIp: 1000, csrfPerIp: 1000 };

function listen(options) {
  const instance = createServer({ rateLimits: HIGH, ...options });
  return new Promise(resolve => {
    instance.listen(0, '127.0.0.1', () => resolve({ instance, port: instance.address().port }));
  });
}

function close(instance) {
  return new Promise(resolve => {
    instance.closeAllConnections();
    instance.close(() => resolve());
  });
}

before(async () => {
  testSchema = await createTestSchema();
  await db.initDatabase({ connectionString: TEST_URL, schema: testSchema.schema });
  ({ instance: server, port } = await listen());
});

after(async () => {
  await close(server);
  await db.closeDatabase();
  await testSchema.drop();
});

// A fresh anonymous visitor: a session cookie and its CSRF token, for the given port.
async function visitor(onPort = port) {
  const response = await rawRequest(onPort, 'GET', '/api/auth/csrf');
  return { cookie: sessionCookieOf(response), csrf: response.json.data.csrfToken, port: onPort };
}

// POST as a visitor (with a valid CSRF token unless told otherwise).
async function post(who, path, body, extra = {}) {
  const headers = { Cookie: who.cookie, 'X-CSRF-Token': who.csrf, ...extra };
  return rawRequest(who.port, 'POST', path, body, headers);
}

const validRegistration = (overrides = {}) => {
  const email = overrides.email || uniqueEmail();
  return { name: 'Asha Rao', email, password: TEST_PASSWORD, confirmPassword: TEST_PASSWORD, ...overrides };
};

const errorCode = response => response.json && response.json.error && response.json.error.code;
const fieldsOf = response => response.json.error.details.map(d => d.field).sort();

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe('registration', () => {
  test('creates a user, returns only id/name/email, and logs them in', async () => {
    const who = await visitor();
    const body = validRegistration({ email: '  New.User@Example.TEST ', name: '  Asha Rao  ' });
    const response = await post(who, '/api/auth/register', body);

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.json.data.user).sort(), ['email', 'id', 'name']);
    assert.equal(response.json.data.user.email, 'new.user@example.test', 'email is trimmed and lower-cased');
    assert.equal(response.json.data.user.name, 'Asha Rao');
    assert.match(response.json.data.user.id, /^[0-9a-f-]{36}$/);
    assert.ok(response.json.data.csrfToken);

    // The response text must not contain the password or any hash.
    assert.ok(!response.text.includes(TEST_PASSWORD));
    assert.ok(!/argon2|password_hash|passwordHash/i.test(response.text));

    const me = await rawRequest(port, 'GET', '/api/auth/me', undefined, { Cookie: sessionCookieOf(response) });
    assert.equal(me.status, 200);
    assert.equal(me.json.data.user.email, 'new.user@example.test');
  });

  test('stores an Argon2id hash, never the password', async () => {
    const body = validRegistration();
    const session = await registerUser(port, body);
    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [session.user.id]);
    assert.match(rows[0].password_hash, /^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$/);
    assert.ok(!rows[0].password_hash.includes(TEST_PASSWORD));
    // Two users with the same password get different hashes (random salt).
    const other = await registerUser(port, body.password ? { email: uniqueEmail() } : {});
    const second = (await db.query('SELECT password_hash FROM users WHERE id = $1', [other.user.id])).rows[0].password_hash;
    assert.notEqual(second, rows[0].password_hash);
  });

  test('rejects a duplicate email in any letter case with 409, and keeps one row', async () => {
    const email = uniqueEmail();
    await registerUser(port, { email });
    const who = await visitor();
    const response = await post(who, '/api/auth/register', validRegistration({ email: email.toUpperCase() }));
    assert.equal(response.status, 409);
    assert.equal(errorCode(response), 'EMAIL_TAKEN');
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM users WHERE email = $1', [email])).rows[0].n, 1);
  });

  test('two simultaneous registrations of one email: exactly one wins', async () => {
    const email = uniqueEmail();
    const [a, b] = await Promise.all([visitor(), visitor()]);
    const results = await Promise.all([
      post(a, '/api/auth/register', validRegistration({ email })),
      post(b, '/api/auth/register', validRegistration({ email }))
    ]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  });

  test('validates every field and reports all problems', async () => {
    const who = await visitor();
    const response = await post(who, '/api/auth/register', { name: '', email: 'not-an-email', password: 'short', confirmPassword: 'other' });
    assert.equal(response.status, 400);
    assert.equal(errorCode(response), 'VALIDATION_ERROR');
    assert.deepEqual([...new Set(fieldsOf(response))], ['confirmPassword', 'email', 'name', 'password']);
  });

  test('password rules: length, letter+digit, common passwords, not the email or name', async () => {
    const who = await visitor();
    const bad = {
      'too short': 'Ab1',
      'no digit': 'abcdefghijkl',
      'no letter': '1234567890123',
      'too common': 'password123',
      'only spaces': '          ',
      'too long': 'a1'.repeat(65)
    };
    for (const [label, password] of Object.entries(bad)) {
      const response = await post(who, '/api/auth/register', validRegistration({ password, confirmPassword: password }));
      assert.equal(response.status, 400, label);
      assert.ok(fieldsOf(response).includes('password'), label);
    }
    const sameAsEmail = 'someone1234@example.test';
    const response = await post(who, '/api/auth/register', validRegistration({ email: sameAsEmail, password: sameAsEmail, confirmPassword: sameAsEmail }));
    assert.equal(response.status, 400);
    const ok = await post(await visitor(), '/api/auth/register', validRegistration());
    assert.equal(ok.status, 201);
  });

  test('refuses unknown fields (so nobody can send "status" or "id")', async () => {
    const who = await visitor();
    const response = await post(who, '/api/auth/register', { ...validRegistration(), status: 'active', id: 'x' });
    assert.equal(response.status, 400);
    assert.deepEqual(fieldsOf(response), ['id', 'status']);
  });

  test('wrong types and an overlong name or email are validation errors, not crashes', async () => {
    const who = await visitor();
    for (const overrides of [{ name: 5 }, { email: ['a@b.c'] }, { password: {}, confirmPassword: {} }, { name: 'x'.repeat(81) }, { email: `${'a'.repeat(250)}@b.cd` }]) {
      const response = await post(who, '/api/auth/register', validRegistration(overrides));
      assert.equal(response.status, 400, JSON.stringify(overrides).slice(0, 50));
    }
  });

  test('SQL and markup in the name are stored as plain text', async () => {
    const who = await visitor();
    const name = `Robert'); DROP TABLE users;-- <script>alert(1)</script>`;
    const response = await post(who, '/api/auth/register', validRegistration({ name }));
    assert.equal(response.status, 201);
    assert.equal(response.json.data.user.name, name);
    assert.ok((await db.query('SELECT COUNT(*) AS n FROM users')).rows[0].n > 0);
  });
});

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

describe('login', () => {
  let user;
  before(async () => {
    user = await registerUser(port);
  });

  test('succeeds with the right password (any letter case in the email) and returns the user', async () => {
    const who = await visitor();
    const response = await post(who, '/api/auth/login', { email: user.user.email.toUpperCase(), password: TEST_PASSWORD });
    assert.equal(response.status, 200);
    assert.equal(response.json.data.user.id, user.user.id);
    assert.ok(response.json.data.csrfToken);
    assert.ok(!response.text.includes(TEST_PASSWORD));
  });

  test('a wrong password and an unknown email give the identical answer', async () => {
    const who = await visitor();
    const wrongPassword = await post(who, '/api/auth/login', { email: user.user.email, password: 'Wrong-Password-1' });
    const unknownEmail = await post(who, '/api/auth/login', { email: uniqueEmail(), password: 'Wrong-Password-1' });
    assert.equal(wrongPassword.status, 401);
    assert.equal(unknownEmail.status, 401);
    assert.equal(wrongPassword.text, unknownEmail.text, 'no way to tell which emails are registered');
    assert.equal(errorCode(wrongPassword), 'INVALID_CREDENTIALS');
  });

  test('a disabled user cannot log in, and gets the same answer as a wrong password', async () => {
    const disabled = await registerUser(port);
    await db.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [disabled.user.id]);
    const response = await post(await visitor(), '/api/auth/login', { email: disabled.user.email, password: TEST_PASSWORD });
    assert.equal(response.status, 401);
    assert.equal(errorCode(response), 'INVALID_CREDENTIALS');
  });

  test('the locked legacy placeholder can never log in', async () => {
    // It has no password hash, so no password can match it.
    await db.query(
      `INSERT INTO users (name, email, password_hash, status) VALUES ('Legacy', 'legacy-owner@expense-manager.invalid', NULL, 'legacy')
       ON CONFLICT DO NOTHING`
    );
    for (const password of ['', 'null', 'undefined', TEST_PASSWORD]) {
      const response = await post(await visitor(), '/api/auth/login', { email: 'legacy-owner@expense-manager.invalid', password });
      assert.ok([400, 401].includes(response.status), `status ${response.status}`);
    }
    await db.query(`DELETE FROM users WHERE status = 'legacy'`);
  });

  test('requires both fields and rejects non-strings and a huge password', async () => {
    const who = await visitor();
    assert.equal((await post(who, '/api/auth/login', {})).status, 400);
    assert.equal((await post(who, '/api/auth/login', { email: user.user.email })).status, 400);
    assert.equal((await post(who, '/api/auth/login', { email: user.user.email, password: 12345 })).status, 400);
    assert.equal((await post(who, '/api/auth/login', { email: { $ne: '' }, password: 'x' })).status, 400);
    const huge = await post(who, '/api/auth/login', { email: user.user.email, password: 'a'.repeat(5000) });
    assert.equal(huge.status, 401);
  });

  test('a SQL-injection attempt in the email is just a wrong email', async () => {
    const response = await post(await visitor(), '/api/auth/login', { email: "x@y.zz' OR '1'='1", password: 'Whatever-123' });
    assert.ok([400, 401].includes(response.status));
    assert.notEqual(response.status, 200);
  });

  test('login creates a NEW session id (session fixation protection)', async () => {
    const who = await visitor();
    const response = await post(who, '/api/auth/login', { email: user.user.email, password: TEST_PASSWORD });
    const newCookie = sessionCookieOf(response);
    assert.ok(newCookie);
    assert.notEqual(newCookie, who.cookie, 'the pre-login session id is not reused');

    // The old, pre-login cookie does not become a logged-in session.
    const old = await rawRequest(port, 'GET', '/api/auth/me', undefined, { Cookie: who.cookie });
    assert.equal(old.status, 401);
  });

  test('the session cookie has HttpOnly and SameSite=Strict, and no Secure flag over plain HTTP in development', async () => {
    const response = await post(await visitor(), '/api/auth/login', { email: user.user.email, password: TEST_PASSWORD });
    const line = [].concat(response.headers['set-cookie']).find(c => c.startsWith('em.sid='));
    assert.match(line, /HttpOnly/i);
    assert.match(line, /SameSite=Strict/i);
    assert.match(line, /Path=\//);
    assert.match(line, /Expires=/);
    assert.doesNotMatch(line, /;\s*Secure/i);
  });
});

// ---------------------------------------------------------------------------
// Logout and session invalidation
// ---------------------------------------------------------------------------

describe('logout and sessions', () => {
  test('logout destroys the session: the old cookie stops working at once', async () => {
    const session = await registerUser(port);
    assert.equal((await rawRequest(port, 'GET', '/api/accounts', undefined, session.headers)).status, 200);

    const out = await rawRequest(port, 'POST', '/api/auth/logout', {}, session.headers);
    assert.equal(out.status, 200);
    assert.match([].concat(out.headers['set-cookie']).join(' '), /em\.sid=;.*(Max-Age=0|Expires=)/i, 'cookie is cleared');

    const after = await rawRequest(port, 'GET', '/api/accounts', undefined, session.headers);
    assert.equal(after.status, 401);
    const rows = await db.query(`SELECT COUNT(*) AS n FROM user_sessions WHERE sess::text LIKE $1`, [`%${session.user.id}%`]);
    assert.equal(rows.rows[0].n, 0, 'the session row is gone from the database');
  });

  test('logout needs the CSRF token like every other changing request', async () => {
    const session = await registerUser(port);
    const response = await rawRequest(port, 'POST', '/api/auth/logout', {}, { Cookie: session.cookie });
    assert.equal(response.status, 403);
    assert.equal((await rawRequest(port, 'GET', '/api/auth/me', undefined, { Cookie: session.cookie })).status, 200, 'still logged in');
  });

  test('logging out without being logged in is harmless', async () => {
    const who = await visitor();
    assert.equal((await post(who, '/api/auth/logout', {})).status, 200);
  });

  test('logging out one session leaves the same user\'s other session alone', async () => {
    const first = await registerUser(port);
    const second = await loginUser(port, { email: first.user.email });
    await rawRequest(port, 'POST', '/api/auth/logout', {}, first.headers);
    assert.equal((await rawRequest(port, 'GET', '/api/auth/me', undefined, second.headers)).status, 200);
  });

  test('/api/auth/me returns exactly id, name and email', async () => {
    const session = await registerUser(port);
    const response = await rawRequest(port, 'GET', '/api/auth/me', undefined, session.headers);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.data, { user: session.user });
    assert.deepEqual(Object.keys(response.json.data.user).sort(), ['email', 'id', 'name']);
  });

  test('an expired session is rejected (and a forged or garbage cookie too)', async () => {
    const session = await registerUser(port);
    await db.query(`UPDATE user_sessions SET expire = now() - interval '1 minute'`);
    const expired = await rawRequest(port, 'GET', '/api/auth/me', undefined, session.headers);
    assert.equal(expired.status, 401);
    assert.equal(errorCode(expired), 'UNAUTHENTICATED');

    for (const cookie of ['em.sid=garbage', 'em.sid=s%3Aforged.signature', 'em.sid=', 'other=1']) {
      assert.equal((await rawRequest(port, 'GET', '/api/auth/me', undefined, { Cookie: cookie })).status, 401, cookie);
    }
  });

  test('a session older than the absolute limit (30 days) is refused even if recently used', async () => {
    const session = await registerUser(port);
    await db.query(
      `UPDATE user_sessions SET sess = jsonb_set(sess::jsonb, '{createdAt}', to_jsonb(${Date.now() - 31 * 24 * 3600 * 1000}::bigint))::json
       WHERE sess::jsonb->>'userId' = $1`, [session.user.id]
    );
    const response = await rawRequest(port, 'GET', '/api/auth/me', undefined, session.headers);
    assert.equal(response.status, 401);
    assert.equal(errorCode(response), 'SESSION_EXPIRED');
  });

  test('a disabled user is locked out immediately, even with a valid session', async () => {
    const session = await registerUser(port);
    assert.equal((await rawRequest(port, 'GET', '/api/accounts', undefined, session.headers)).status, 200);
    await db.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [session.user.id]);
    assert.equal((await rawRequest(port, 'GET', '/api/accounts', undefined, session.headers)).status, 401);
  });

  test('sessions survive in PostgreSQL: a new server instance accepts the old cookie', async () => {
    const session = await registerUser(port);
    const { instance, port: otherPort } = await listen();
    try {
      assert.equal((await rawRequest(otherPort, 'GET', '/api/auth/me', undefined, { Cookie: session.cookie })).status, 200);
    } finally {
      await close(instance);
    }
  });

  test('the session row holds ids and tokens only: no password, no hash', async () => {
    await registerUser(port);
    const { rows } = await db.query('SELECT sess::text AS sess FROM user_sessions');
    for (const row of rows) {
      assert.doesNotMatch(row.sess, /argon2|password/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Authentication middleware: every protected endpoint
// ---------------------------------------------------------------------------

describe('protected endpoints reject anonymous requests', () => {
  const protectedRoutes = [
    ['GET', '/api/accounts'], ['GET', '/api/accounts/a1'], ['POST', '/api/accounts'], ['PUT', '/api/accounts/a1'], ['DELETE', '/api/accounts/a1'],
    ['GET', '/api/categories'], ['GET', '/api/categories/1'], ['POST', '/api/categories'], ['PUT', '/api/categories/1'], ['DELETE', '/api/categories/1'],
    ['GET', '/api/transactions'], ['GET', '/api/transactions/t1'], ['POST', '/api/transactions'], ['PUT', '/api/transactions/t1'], ['DELETE', '/api/transactions/t1'],
    ['GET', '/api/summary'], ['GET', '/api/export'], ['POST', '/api/import/preview'], ['POST', '/api/import'], ['GET', '/api/auth/me']
  ];

  test('every one answers 401 with no cookie, with no data in the answer', async () => {
    for (const [method, path] of protectedRoutes) {
      const response = await rawRequest(port, method, path, ['POST', 'PUT'].includes(method) ? {} : undefined);
      assert.equal(response.status, 401, `${method} ${path}`);
      assert.equal(errorCode(response), 'UNAUTHENTICATED', `${method} ${path}`);
      assert.equal(response.json.data, undefined);
    }
  });

  test('a logged-in user with no CSRF token is refused on every changing route (403), reads still work', async () => {
    const session = await registerUser(port);
    for (const [method, path] of protectedRoutes.filter(([m]) => m !== 'GET')) {
      const response = await rawRequest(port, method, path, ['POST', 'PUT'].includes(method) ? {} : undefined, { Cookie: session.cookie });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal(errorCode(response), 'CSRF_INVALID');
    }
    assert.equal((await rawRequest(port, 'GET', '/api/accounts', undefined, { Cookie: session.cookie })).status, 200);
  });

  test('health stays public; unknown routes are still 404 and wrong methods 405', async () => {
    assert.equal((await rawRequest(port, 'GET', '/api/health')).status, 200);
    assert.equal((await rawRequest(port, 'GET', '/api/nope')).status, 404);
    assert.equal((await rawRequest(port, 'PATCH', '/api/accounts', {})).status, 405);
  });
});

// ---------------------------------------------------------------------------
// CSRF
// ---------------------------------------------------------------------------

describe('CSRF protection', () => {
  test('a wrong, empty or another session\'s token is refused', async () => {
    const mine = await registerUser(port);
    const theirs = await registerUser(port);
    const body = { name: 'X', type: 'cash', balance: 0 };
    for (const token of ['wrong-token', '', theirs.csrf, mine.csrf.slice(0, -1)]) {
      const response = await rawRequest(port, 'POST', '/api/accounts', body, { Cookie: mine.cookie, 'X-CSRF-Token': token });
      assert.equal(response.status, 403, `token "${token.slice(0, 8)}"`);
    }
    const good = await rawRequest(port, 'POST', '/api/accounts', body, mine.headers);
    assert.equal(good.status, 201);
  });

  test('a request from another origin is refused even with a valid token', async () => {
    const session = await registerUser(port);
    const response = await rawRequest(port, 'POST', '/api/accounts', { name: 'Evil', type: 'cash', balance: 0 },
      { ...session.headers, Origin: 'http://evil.example' });
    assert.equal(response.status, 403);
    assert.equal(errorCode(response), 'CSRF_ORIGIN');
    for (const origin of ['null', 'http://127.0.0.1.evil.example']) {
      const other = await rawRequest(port, 'POST', '/api/accounts', { name: 'Evil', type: 'cash', balance: 0 }, { ...session.headers, Origin: origin });
      assert.equal(other.status, 403, origin);
    }
    const same = await rawRequest(port, 'POST', '/api/accounts', { name: 'Fine', type: 'cash', balance: 0 },
      { ...session.headers, Origin: `http://127.0.0.1:${port}` });
    assert.equal(same.status, 201);
  });

  test('login and registration are protected too (login CSRF)', async () => {
    const anonymous = await rawRequest(port, 'POST', '/api/auth/login', { email: uniqueEmail(), password: 'x1234567890' });
    assert.equal(anonymous.status, 403);
    const register = await rawRequest(port, 'POST', '/api/auth/register', validRegistration());
    assert.equal(register.status, 403);
  });

  test('the token changes at login, and the old one no longer works', async () => {
    const session = await registerUser(port);
    const again = await loginUser(port, { email: session.user.email });
    assert.notEqual(again.csrf, session.csrf);
    const stale = await rawRequest(port, 'POST', '/api/accounts', { name: 'A', type: 'cash', balance: 0 }, { Cookie: again.cookie, 'X-CSRF-Token': session.csrf });
    assert.equal(stale.status, 403);
  });

  test('reads (GET) never need the token, and a CSRF failure changes nothing', async () => {
    const session = await registerUser(port);
    await rawRequest(port, 'POST', '/api/accounts', { name: 'Ghost', type: 'cash', balance: 0 }, { Cookie: session.cookie });
    const list = await rawRequest(port, 'GET', '/api/accounts', undefined, { Cookie: session.cookie });
    assert.deepEqual(list.json.data, []);
  });
});

// ---------------------------------------------------------------------------
// Rate limiting (authentication endpoints only)
// ---------------------------------------------------------------------------

describe('rate limiting', () => {
  let limited;
  let limitedPort;
  before(async () => {
    ({ instance: limited, port: limitedPort } = await listen({
      rateLimits: { loginPerIp: 6, loginPerEmail: 3, registerPerIp: 3, csrfPerIp: 1000 }
    }));
  });
  after(async () => close(limited));

  test('repeated failed logins for one email are limited (429 + Retry-After), and the right password is then refused too', async () => {
    const user = await registerUser(limitedPort);
    const who = await visitor(limitedPort);
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await post(who, '/api/auth/login', { email: user.user.email, password: 'Wrong-Password-1' })).status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429]);
    const blocked = await post(who, '/api/auth/login', { email: user.user.email, password: TEST_PASSWORD });
    assert.equal(blocked.status, 429);
    assert.equal(errorCode(blocked), 'RATE_LIMITED');
    assert.ok(blocked.headers['retry-after'], 'tells the client when to retry');
    assert.doesNotMatch(blocked.text, /Wrong-Password|argon2/);
  });

  test('another email is not blocked by the first one\'s failures (per-email counter)', async () => {
    const other = await registerUser(limitedPort);
    const who = await visitor(limitedPort);
    const ok = await post(who, '/api/auth/login', { email: other.user.email, password: TEST_PASSWORD });
    assert.equal(ok.status, 200);
  });

  test('failed logins are also limited per IP address, whatever email is tried', async () => {
    const who = await visitor(limitedPort);
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await post(who, '/api/auth/login', { email: uniqueEmail(), password: 'Wrong-Password-1' })).status);
    }
    assert.equal(statuses[0], 401);
    assert.equal(statuses[statuses.length - 1], 429, `statuses: ${statuses}`);
  });

  test('registration is limited per IP', async () => {
    const statuses = [];
    for (let i = 0; i < 5; i += 1) {
      statuses.push((await post(await visitor(limitedPort), '/api/auth/register', validRegistration())).status);
    }
    assert.ok(statuses.includes(429), `statuses: ${statuses}`);
  });

  test('normal financial requests are never rate limited', async () => {
    const { instance, port: freePort } = await listen({ rateLimits: { loginPerIp: 1, loginPerEmail: 1, registerPerIp: 5, csrfPerIp: 1000 } });
    try {
      const session = await registerUser(freePort);
      for (let i = 0; i < 40; i += 1) {
        const response = await rawRequest(freePort, 'GET', '/api/accounts', undefined, session.headers);
        assert.equal(response.status, 200);
      }
    } finally {
      await close(instance);
    }
  });
});

// ---------------------------------------------------------------------------
// Headers, errors, configuration
// ---------------------------------------------------------------------------

describe('security headers, errors and configuration', () => {
  test('security headers are present on pages and API answers', async () => {
    for (const path of ['/api/health', '/']) {
      const response = await rawRequest(port, 'GET', path);
      const csp = response.headers['content-security-policy'];
      assert.ok(csp, `CSP on ${path}`);
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /script-src 'self'(;|$)/, 'no inline scripts allowed');
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /object-src 'none'/);
      assert.equal(response.headers['x-content-type-options'], 'nosniff');
      assert.equal(response.headers['referrer-policy'], 'no-referrer');
      assert.equal(response.headers['x-powered-by'], undefined);
      assert.equal(response.headers['access-control-allow-origin'], undefined, 'no CORS: same origin only');
    }
  });

  test('HSTS is sent only in production', async () => {
    const response = await rawRequest(port, 'GET', '/api/health');
    assert.equal(response.headers['strict-transport-security'], undefined);
  });

  test('production: the cookie is Secure (given HTTPS via a trusted proxy) and HSTS is on', async () => {
    const { instance, port: prodPort } = await listen({ production: true, trustProxy: 1 });
    try {
      const response = await rawRequest(prodPort, 'GET', '/api/auth/csrf', undefined, { 'X-Forwarded-Proto': 'https' });
      const line = [].concat(response.headers['set-cookie']).find(c => c.startsWith('em.sid='));
      assert.match(line, /;\s*Secure/i);
      assert.match(line, /HttpOnly/i);
      assert.ok(response.headers['strict-transport-security']);
    } finally {
      await close(instance);
    }
  });

  test('a preflight (OPTIONS) from another site gets no CORS permission', async () => {
    const response = await rawRequest(port, 'OPTIONS', '/api/accounts', undefined, { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' });
    assert.equal(response.headers['access-control-allow-origin'], undefined);
  });

  test('the server refuses to start without a strong SESSION_SECRET', () => {
    const saved = process.env.SESSION_SECRET;
    delete process.env.SESSION_SECRET;
    try {
      assert.throws(() => createServer(), /SESSION_SECRET must be set/);
      assert.throws(() => createServer({ sessionSecret: 'too-short' }), /at least 32 characters/);
      assert.throws(() => createServer({ sessionSecret: 'x'.repeat(40), sessionIdleHours: 0 }), /SESSION_IDLE_HOURS/);
    } finally {
      process.env.SESSION_SECRET = saved;
    }
  });

  test('error answers never leak internals, secrets or stack traces', async () => {
    const response = await rawRequest(port, 'POST', '/api/auth/login', '{not json', { 'Content-Type': 'application/json' });
    assert.ok([400, 403].includes(response.status));
    assert.doesNotMatch(response.text, /at .*\.js|node_modules|SESSION_SECRET|postgres/i);
  });

  test('an oversized body is refused (413) before it is processed', async () => {
    const session = await registerUser(port);
    const response = await rawRequest(port, 'POST', '/api/accounts', { name: 'x'.repeat(200000), type: 'cash', balance: 0 }, session.headers);
    assert.equal(response.status, 413);
  });
});
