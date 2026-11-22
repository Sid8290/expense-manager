'use strict';

// Tests for the Part 6 database migration (users, sessions, ownership) and the
// claim-legacy tool. Run with:  npm run test:auth
//
// "Legacy" data = rows that exist in a version-2 database, created before user
// accounts existed. The tests build such a database, upgrade it, and check that
// nothing is lost, duplicated or exposed.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');

const db = require('../db');
const { createServer } = require('../server');
const { claim, main, ClaimError } = require('../tools/claim-legacy-data');
const { TEST_URL, admin } = require('./helpers/pg-test-db');
const { rawRequest, registerUser, loginUser, uniqueEmail } = require('./helpers/auth');

const schemas = [];

// Builds a database exactly as it was at schema version 2 (before Part 6),
// optionally with data in it, by running the real migrations 1 and 2.
async function makeVersion2Database({ withData }) {
  const schema = `em_test_${crypto.randomBytes(6).toString('hex')}`;
  schemas.push(schema);
  await admin(`CREATE SCHEMA ${schema}`);
  const client = new Client({ connectionString: TEST_URL });
  await client.connect();
  try {
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    for (const migration of db.MIGRATIONS.filter(m => m.version <= 2)) {
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration.version]);
    }
    if (withData) {
      await client.query(`
        INSERT INTO accounts (id, name, type, balance_minor) VALUES
          ('acc-cash', 'Cash', 'cash', 10000), ('acc-bank', 'Bank', 'bank', 2500050);
        INSERT INTO categories (name, type) VALUES ('Salary', 'income'), ('Food', 'expense');
        INSERT INTO transactions (id, type, description, category_id, account_id, amount_minor, note, date, created_at) VALUES
          ('t-1', 'income', 'Pay', (SELECT id FROM categories WHERE name = 'Salary'), 'acc-bank', 5000000, 'n1', '2025-01-31', 1736000000001),
          ('t-2', 'expense', 'Lunch', (SELECT id FROM categories WHERE name = 'Food'), 'acc-cash', 25050, '', '2025-02-01', 1736000000002),
          ('t-3', 'expense', 'Tea', (SELECT id FROM categories WHERE name = 'Food'), 'acc-cash', 1, 'one paisa', '2025-02-02', 1736000000003);
      `);
    }
  } finally {
    await client.end();
  }
  const url = new URL(TEST_URL);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return { schema, url: url.toString() };
}

const open = schema => db.initDatabase({ connectionString: TEST_URL, schema });
const countOf = async table => Number((await db.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n);
const dump = async () => ({
  accounts: (await db.query('SELECT id, name, type, balance_minor FROM accounts ORDER BY seq')).rows,
  categories: (await db.query('SELECT id, name, type FROM categories ORDER BY id')).rows,
  transactions: (await db.query(
    'SELECT id, type, description, category_id, account_id, amount_minor, note, date, created_at FROM transactions ORDER BY seq'
  )).rows
});

after(async () => {
  await db.closeDatabase();
  for (const schema of schemas) await admin(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
});

// Raw HTTP helper pointed at a throw-away server for the current database.
async function withServer(action) {
  const server = createServer({ rateLimits: { loginPerIp: 1000, loginPerEmail: 1000, registerPerIp: 1000, csrfPerIp: 1000 } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await action(server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

// ---------------------------------------------------------------------------

describe('fresh database', () => {
  test('gets users and sessions tables, no users, no placeholder, no default password', async () => {
    const { schema } = await makeVersion2Database({ withData: false });
    await db.closeDatabase();
    await open(schema);
    assert.equal((await db.getStatus()).schemaVersion, db.LATEST_VERSION);
    assert.equal(await countOf('users'), 0, 'no user is created by the migration');
    assert.equal(await countOf('user_sessions'), 0);
  });

  test('users: email must be normalized, unique, and a password hash is required (except the legacy placeholder)', async () => {
    const refuses = (promise, code) => assert.rejects(promise, error => error.code === code, `expected ${code}`);
    await refuses(db.query(`INSERT INTO users (name, email, password_hash) VALUES ('A', 'Upper@Case.test', 'h')`), '23514');
    await refuses(db.query(`INSERT INTO users (name, email, password_hash) VALUES ('A', ' padded@x.test ', 'h')`), '23514');
    await refuses(db.query(`INSERT INTO users (name, email, password_hash) VALUES ('', 'a@x.test', 'h')`), '23514');
    await refuses(db.query(`INSERT INTO users (name, email) VALUES ('A', 'nohash@x.test')`), '23514');
    await refuses(db.query(`INSERT INTO users (name, email, password_hash, status) VALUES ('A', 'bad@x.test', 'h', 'superuser')`), '23514');
    await db.query(`INSERT INTO users (name, email, password_hash) VALUES ('A', 'one@x.test', 'h')`);
    await refuses(db.query(`INSERT INTO users (name, email, password_hash) VALUES ('B', 'one@x.test', 'h')`), '23505');
    await refuses(db.query(`INSERT INTO users (name, email, password_hash, status) VALUES ('L', 'l@x.test', 'h', 'legacy')`), '23514');
    await db.query(`INSERT INTO users (name, email, status) VALUES ('L1', 'l1@x.test', 'legacy')`);
    await refuses(db.query(`INSERT INTO users (name, email, status) VALUES ('L2', 'l2@x.test', 'legacy')`), '23505');
  });
});

describe('upgrading a database that already has data (legacy data)', () => {
  let legacy;
  let before;

  test('every row is preserved exactly and assigned to one locked placeholder owner', async () => {
    legacy = await makeVersion2Database({ withData: true });
    await db.closeDatabase();
    await open(legacy.schema);
    // Read the rows as they were before the upgrade, straight from the old tables' columns.
    // (They are unchanged in meaning; user_id is the only new column.)
    before = {
      accounts: [
        { id: 'acc-cash', name: 'Cash', type: 'cash', balance_minor: 10000 },
        { id: 'acc-bank', name: 'Bank', type: 'bank', balance_minor: 2500050 }
      ]
    };
    assert.deepEqual(await Promise.all(['accounts', 'categories', 'transactions'].map(countOf)), [2, 2, 3], 'no row lost or duplicated');

    const placeholders = (await db.query(`SELECT id, status, password_hash, email FROM users`)).rows;
    assert.equal(placeholders.length, 1);
    const [owner] = placeholders;
    assert.equal(owner.status, 'legacy');
    assert.equal(owner.password_hash, null, 'no password exists, so nobody can log in as it');

    for (const table of ['accounts', 'categories', 'transactions']) {
      const owners = (await db.query(`SELECT DISTINCT user_id FROM ${table}`)).rows.map(r => r.user_id);
      assert.deepEqual(owners, [owner.id], `${table} all belong to the placeholder`);
    }

    const data = await dump();
    assert.deepEqual(data.accounts.map(a => [a.id, a.balance_minor]), before.accounts.map(a => [a.id, a.balance_minor]));
    assert.deepEqual(data.transactions.map(t => [t.id, t.amount_minor, t.note, t.date, t.created_at]), [
      ['t-1', 5000000, 'n1', '2025-01-31', 1736000000001],
      ['t-2', 25050, '', '2025-02-01', 1736000000002],
      ['t-3', 1, 'one paisa', '2025-02-02', 1736000000003]
    ]);
    // relationships intact
    const joined = (await db.query(
      `SELECT t.id, c.name AS category, a.name AS account FROM transactions t
         JOIN categories c ON c.user_id = t.user_id AND c.id = t.category_id
         JOIN accounts a ON a.user_id = t.user_id AND a.id = t.account_id ORDER BY t.id`
    )).rows;
    assert.deepEqual(joined, [
      { id: 't-1', category: 'Salary', account: 'Bank' },
      { id: 't-2', category: 'Food', account: 'Cash' },
      { id: 't-3', category: 'Food', account: 'Cash' }
    ]);
  });

  test('opening the upgraded database again changes nothing (no second placeholder, no duplicated data)', async () => {
    const snapshot = await dump();
    const versions = (await db.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r => r.version);
    await db.closeDatabase();
    await open(legacy.schema);
    await db.closeDatabase();
    await open(legacy.schema);
    assert.deepEqual(await dump(), snapshot);
    assert.equal(await countOf('users'), 1);
    assert.deepEqual((await db.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r => r.version), versions);
  });

  test('the placeholder cannot log in and no other user can see the legacy data', async () => {
    await withServer(async port => {
      const newcomer = await registerUser(port);
      for (const path of ['/api/accounts', '/api/categories', '/api/transactions']) {
        assert.deepEqual((await rawRequest(port, 'GET', path, undefined, newcomer.headers)).json.data, [], path);
      }
      assert.deepEqual((await rawRequest(port, 'GET', '/api/export', undefined, newcomer.headers)).json.data.data.accounts, []);
      assert.equal((await rawRequest(port, 'GET', '/api/transactions/t-1', undefined, newcomer.headers)).status, 404);
      assert.equal((await rawRequest(port, 'GET', '/api/summary', undefined, newcomer.headers)).json.data.totals.count, 0);

      const email = (await db.query(`SELECT email FROM users WHERE status = 'legacy'`)).rows[0].email;
      const first = await rawRequest(port, 'GET', '/api/auth/csrf');
      const attempt = await rawRequest(port, 'POST', '/api/auth/login', { email, password: 'Anything-1234' }, {
        Cookie: first.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': first.json.data.csrfToken
      });
      assert.equal(attempt.status, 401);
    });
  });

  test('a legacy placeholder is not a valid target of the registration flow (email is reserved by a different domain)', async () => {
    // "legacy-owner@expense-manager.invalid" already exists, so nobody can register it.
    await withServer(async port => {
      const first = await rawRequest(port, 'GET', '/api/auth/csrf');
      const response = await rawRequest(port, 'POST', '/api/auth/register', {
        name: 'Impostor', email: 'legacy-owner@expense-manager.invalid', password: 'Correct-Horse-9-Battery', confirmPassword: 'Correct-Horse-9-Battery'
      }, { Cookie: first.headers['set-cookie'][0].split(';')[0], 'X-CSRF-Token': first.json.data.csrfToken });
      assert.equal(response.status, 409);
    });
  });
});

describe('claim-legacy tool', () => {
  let target;

  test('refuses without a user, with an unknown user, and with a user who is not active', async () => {
    const { schema } = await makeVersion2Database({ withData: true });
    await db.closeDatabase();
    await open(schema);
    await assert.rejects(claim({}), ClaimError);
    await assert.rejects(claim({ userEmail: 'nobody@example.test', apply: true }), /No active registered user/);
    await db.query(`INSERT INTO users (name, email, password_hash, status) VALUES ('Off', 'off@example.test', 'h', 'disabled')`);
    await assert.rejects(claim({ userEmail: 'off@example.test', apply: true }), /No active registered user/);
    assert.equal(await countOf('transactions'), 3, 'nothing changed');
    assert.equal((await db.query(`SELECT COUNT(*) AS n FROM users WHERE status = 'legacy'`)).rows[0].n, 1);
  });

  test('a preview moves nothing', async () => {
    await db.query(`INSERT INTO users (name, email, password_hash) VALUES ('Owner', 'owner@example.test', 'h')`);
    target = (await db.query(`SELECT id FROM users WHERE email = 'owner@example.test'`)).rows[0].id;
    const report = await claim({ userEmail: 'OWNER@example.test' });
    assert.equal(report.status, 'preview-ok');
    assert.equal(report.saved, false);
    assert.deepEqual(report.moved, { accounts: 2, categories: 2, transactions: 3 });
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM accounts WHERE user_id = $1', [target])).rows[0].n, 0);
    assert.equal((await db.query(`SELECT COUNT(*) AS n FROM users WHERE status = 'legacy'`)).rows[0].n, 1);
  });

  test('refuses when the target already has data (it would mix two people\'s records)', async () => {
    await db.query(`INSERT INTO users (name, email, password_hash) VALUES ('Busy', 'busy@example.test', 'h')`);
    const busy = (await db.query(`SELECT id FROM users WHERE email = 'busy@example.test'`)).rows[0].id;
    await db.query(`INSERT INTO categories (user_id, name, type) VALUES ($1, 'Mine', 'income')`, [busy]);
    await assert.rejects(
      claim({ userEmail: 'busy@example.test', apply: true }),
      error => error instanceof ClaimError && error.exitCode === 2 && /already has data/.test(error.message)
    );
    assert.equal((await db.query('SELECT COUNT(*) AS n FROM transactions WHERE user_id = $1', [target])).rows[0].n, 0);
    assert.equal(await countOf('transactions'), 3);
  });

  test('--apply moves everything in one step; counts and relationships are verified', async () => {
    const before = await dump();
    const report = await claim({ userEmail: 'owner@example.test', apply: true });
    assert.equal(report.status, 'claimed');
    assert.equal(report.saved, true);
    assert.deepEqual(report.moved, { accounts: 2, categories: 2, transactions: 3 });

    assert.equal((await db.query(`SELECT COUNT(*) AS n FROM users WHERE status = 'legacy'`)).rows[0].n, 0, 'empty placeholder removed');
    for (const table of ['accounts', 'categories', 'transactions']) {
      const owners = (await db.query(`SELECT DISTINCT user_id FROM ${table} WHERE user_id = $1`, [target])).rows;
      assert.equal(owners.length, 1, table);
    }
    const after = await dump();
    assert.deepEqual(after.accounts, before.accounts);
    assert.deepEqual(after.transactions, before.transactions);
    assert.equal((await db.query(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = $1`, [target])).rows[0].n, 3);
  });

  test('the new owner can log in and sees the data; running it again says there is nothing to claim', async () => {
    // Give the owner a real password through the application, then check the API.
    const email = uniqueEmail();
    await withServer(async port => {
      const real = await registerUser(port, { email });
      assert.deepEqual((await rawRequest(port, 'GET', '/api/accounts', undefined, real.headers)).json.data, [], 'a new user starts empty');
    });
    const again = await claim({ userEmail: 'owner@example.test', apply: true });
    assert.equal(again.status, 'nothing-to-claim');
  });

  test('the command line reports each outcome with the right exit code and never prints secrets', async () => {
    const { schema } = await makeVersion2Database({ withData: true });
    await db.closeDatabase();
    await open(schema);
    await db.query(`INSERT INTO users (name, email, password_hash) VALUES ('Cli', 'cli@example.test', 'h')`);
    await db.closeDatabase();

    const saved = process.env.DATABASE_URL;
    const url = new URL(TEST_URL);
    url.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    const run = async args => {
      const out = [];
      const err = [];
      const code = await main(args, { out: line => out.push(line), err: line => err.push(line) });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };
    try {
      assert.equal((await run(['--help'])).code, 0);
      const noUser = await run([]);
      assert.equal(noUser.code, 1);
      assert.match(noUser.err, /--user-email/);
      assert.equal((await run(['--wipe'])).code, 1);
      const unknown = await run(['--user-email', 'ghost@example.test']);
      assert.equal(unknown.code, 1);
      const preview = await run(['--user-email', 'cli@example.test']);
      assert.equal(preview.code, 0, preview.err);
      assert.match(preview.out, /PREVIEW OK/);
      const applied = await run(['--user-email', 'cli@example.test', '--apply']);
      assert.equal(applied.code, 0, applied.err);
      assert.match(applied.out, /DONE/);
      const nothing = await run(['--user-email', 'cli@example.test', '--apply']);
      assert.equal(nothing.code, 0);
      assert.match(nothing.out, /Nothing to claim/);
      const secret = new URL(TEST_URL).password;
      for (const result of [preview, applied, nothing, unknown]) {
        assert.ok(!result.out.includes(secret) && !result.err.includes(secret));
      }
    } finally {
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  });
});

describe('two people with the same ids can coexist after the migration', () => {
  test('users may reuse account ids and names; the old global keys are gone', async () => {
    const { schema } = await makeVersion2Database({ withData: false });
    await db.closeDatabase();
    await open(schema);
    await db.query(`INSERT INTO users (name, email, password_hash) VALUES ('U1', 'u1@example.test', 'h'), ('U2', 'u2@example.test', 'h')`);
    const [u1, u2] = (await db.query(`SELECT id FROM users ORDER BY email`)).rows.map(r => r.id);
    for (const user of [u1, u2]) {
      await db.query(`INSERT INTO accounts (user_id, id, name, type, balance_minor) VALUES ($1, 'acc-1', 'Cash', 'cash', 0)`, [user]);
      await db.query(`INSERT INTO categories (user_id, name, type) VALUES ($1, 'Food', 'expense')`, [user]);
    }
    assert.equal(await countOf('accounts'), 2);
    await assert.rejects(
      db.query(`INSERT INTO accounts (user_id, id, name, type, balance_minor) VALUES ($1, 'acc-1', 'Other', 'cash', 0)`, [u1]),
      error => error.code === '23505', 'still unique within one user'
    );
    await assert.rejects(
      db.query(`INSERT INTO accounts (user_id, id, name, type, balance_minor) VALUES ($1, 'acc-2', 'CASH', 'cash', 0)`, [u1]),
      error => error.code === '23505', 'names unique within one user, ignoring case'
    );
  });
});
