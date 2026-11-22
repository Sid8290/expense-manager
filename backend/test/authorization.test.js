'use strict';

// Authorization / data isolation tests with two (and three) real users.
// Run with:  npm run test:auth
//
// The question every test asks: can user B see, change, delete, count, search,
// export or link to user A's data in any way? The answer must always be no,
// and A's data must be unchanged afterwards.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const { createServer } = require('../server');
const { TEST_URL, createTestSchema } = require('./helpers/pg-test-db');
const { rawRequest, registerUser, loginUser } = require('./helpers/auth');

let testSchema;
let server;
let port;
let alice;
let bob;
let aliceData; // ids of everything created for Alice

const call = (who, method, path, body) => rawRequest(port, method, path, body, who.headers);

before(async () => {
  testSchema = await createTestSchema();
  await db.initDatabase({ connectionString: TEST_URL, schema: testSchema.schema });
  server = createServer({ rateLimits: { loginPerIp: 1000, loginPerEmail: 1000, registerPerIp: 1000, csrfPerIp: 1000 } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  alice = await registerUser(port, { name: 'Alice' });
  bob = await registerUser(port, { name: 'Bob' });

  // Alice's data: 2 accounts, 2 categories, 3 transactions.
  aliceData = await seed(alice, 'Alice');
});

after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await db.closeDatabase();
  await testSchema.drop();
});

async function seed(who, label) {
  const make = async (path, body) => {
    const response = await call(who, 'POST', path, body);
    assert.equal(response.status, 201, response.text);
    return response.json.data;
  };
  const cash = await make('/api/accounts', { id: 'shared-acc', name: `${label} Cash`, type: 'cash', balance: 100 });
  const bank = await make('/api/accounts', { name: `${label} Bank`, type: 'bank', balance: 500 });
  const salary = await make('/api/categories', { name: 'Salary', type: 'income' });
  const food = await make('/api/categories', { name: 'Food', type: 'expense' });
  const t1 = await make('/api/transactions', { id: 'shared-txn', type: 'income', description: `${label} secret salary`, categoryId: salary.id, accountId: cash.id, amount: 1000, date: '2025-01-05' });
  const t2 = await make('/api/transactions', { type: 'expense', description: `${label} secret dinner`, categoryId: food.id, accountId: cash.id, amount: 40, date: '2025-01-06' });
  const t3 = await make('/api/transactions', { type: 'expense', description: `${label} secret rent`, categoryId: food.id, accountId: bank.id, amount: 300, date: '2025-02-01' });
  return { cash, bank, salary, food, t1, t2, t3 };
}

const snapshotOf = async who => (await call(who, 'GET', '/api/export')).json.data.data;

// ---------------------------------------------------------------------------

describe('listing and reading: each user sees only their own data', () => {
  test('a new user starts with nothing, whatever others have stored', async () => {
    const carol = await registerUser(port, { name: 'Carol' });
    for (const path of ['/api/accounts', '/api/categories', '/api/transactions']) {
      const response = await call(carol, 'GET', path);
      assert.equal(response.status, 200);
      assert.deepEqual(response.json.data, [], path);
    }
    const summary = (await call(carol, 'GET', '/api/summary')).json.data;
    assert.equal(summary.totals.count, 0);
    assert.deepEqual(summary.byCategory, []);
    assert.deepEqual((await snapshotOf(carol)), { accounts: [], categories: [], transactions: [] });
  });

  test('lists contain only own records, with their own opening balances', async () => {
    const bobData = await seed(bob, 'Bob');
    const accounts = (await call(bob, 'GET', '/api/accounts')).json.data;
    assert.deepEqual(accounts.map(a => a.name).sort(), ['Bob Bank', 'Bob Cash']);
    const cash = accounts.find(a => a.name === 'Bob Cash');
    assert.equal(cash.balance, 100);
    const alices = (await call(alice, 'GET', '/api/accounts')).json.data;
    assert.deepEqual(alices.map(a => a.name).sort(), ['Alice Bank', 'Alice Cash']);
    assert.equal(alices.find(a => a.name === 'Alice Cash').balance, 100);
    assert.ok(bobData);
  });

  test('reading another user\'s record by id is 404, identical to a missing id', async () => {
    const missing = await call(bob, 'GET', '/api/transactions/does-not-exist');
    for (const [path] of [
      [`/api/accounts/${aliceData.bank.id}`], [`/api/categories/${aliceData.salary.id}`], [`/api/transactions/${aliceData.t2.id}`]
    ]) {
      const response = await call(bob, 'GET', path);
      assert.equal(response.status, 404, path);
      assert.doesNotMatch(response.text, /Alice/);
    }
    assert.equal(missing.status, 404);
  });

  test('the same ids can exist for two users without clashing', async () => {
    // Both Alice and Bob have an account "shared-acc" and a transaction "shared-txn".
    const mine = (await call(bob, 'GET', '/api/transactions/shared-txn')).json.data;
    const hers = (await call(alice, 'GET', '/api/transactions/shared-txn')).json.data;
    assert.match(mine.description, /^Bob/);
    assert.match(hers.description, /^Alice/);
  });
});

describe('changing and deleting: cross-user attempts fail and change nothing', () => {
  test('update and delete of another user\'s account, category and transaction are 404', async () => {
    const before = await snapshotOf(alice);
    const attempts = [
      ['PUT', `/api/accounts/${aliceData.bank.id}`, { name: 'Hacked', type: 'cash', balance: 0 }],
      ['DELETE', `/api/accounts/${aliceData.bank.id}`],
      ['PUT', `/api/categories/${aliceData.food.id}`, { name: 'Hacked', type: 'expense' }],
      ['DELETE', `/api/categories/${aliceData.food.id}`],
      ['PUT', `/api/transactions/${aliceData.t2.id}`, { type: 'expense', description: 'Hacked', categoryId: aliceData.food.id, accountId: aliceData.cash.id, amount: 1, date: '2025-01-06' }],
      ['DELETE', `/api/transactions/${aliceData.t2.id}`]
    ];
    for (const [method, path, body] of attempts) {
      const response = await call(bob, method, path, body);
      assert.equal(response.status, 404, `${method} ${path}`);
    }
    assert.deepEqual(await snapshotOf(alice), before, 'Alice\'s data is exactly as before');
  });

  test('swapping ids: Bob cannot create or move a transaction onto Alice\'s account or category', async () => {
    const bobs = await snapshotOf(bob);
    const bobAccount = bobs.accounts.find(a => a.name === 'Bob Bank');
    const bobExpense = bobs.categories.find(c => c.name === 'Food');
    const before = await snapshotOf(alice);

    const withAliceAccount = await call(bob, 'POST', '/api/transactions', {
      type: 'expense', description: 'sneaky', categoryId: bobExpense.id, accountId: aliceData.bank.id, amount: 5, date: '2025-03-01'
    });
    const withAliceCategory = await call(bob, 'POST', '/api/transactions', {
      type: 'expense', description: 'sneaky', categoryId: aliceData.food.id, accountId: bobAccount.id, amount: 5, date: '2025-03-01'
    });
    for (const response of [withAliceAccount, withAliceCategory]) {
      assert.ok([400, 404].includes(response.status), response.text);
      assert.equal(response.json.ok, false);
    }

    // Moving Bob's own transaction onto Alice's account/category is refused the same way.
    const bobTxn = bobs.transactions.find(t => t.description === 'Bob secret dinner');
    const move = await call(bob, 'PUT', `/api/transactions/${bobTxn.id}`, {
      type: 'expense', description: bobTxn.description, categoryId: bobExpense.id, accountId: aliceData.bank.id, amount: 40, date: '2025-01-06'
    });
    assert.ok([400, 404].includes(move.status), move.text);

    assert.deepEqual(await snapshotOf(alice), before);
    assert.deepEqual(await snapshotOf(bob), bobs, 'Bob\'s own data did not change either');
  });

  test('a body cannot choose the owner: user_id/userId fields are rejected or ignored', async () => {
    const response = await call(bob, 'POST', '/api/accounts', { name: 'Own', type: 'cash', balance: 0, user_id: alice.user.id, userId: alice.user.id });
    if (response.status === 201) {
      const row = (await db.query('SELECT user_id FROM accounts WHERE name = $1', ['Own'])).rows[0];
      assert.equal(row.user_id, bob.user.id);
    } else {
      assert.equal(response.status, 400);
    }
    const query = await call(bob, 'GET', `/api/accounts?user_id=${alice.user.id}&userId=${alice.user.id}`);
    assert.ok(query.json.data.every(a => !a.name.startsWith('Alice')));
    await db.query(`DELETE FROM accounts WHERE name = 'Own'`);
  });

  test('deleting an own account that has transactions is still blocked (409), another user\'s data is not involved', async () => {
    const response = await call(bob, 'DELETE', '/api/accounts/shared-acc');
    assert.equal(response.status, 409);
  });

  test('names are unique per user, not globally', async () => {
    const carol = await registerUser(port);
    assert.equal((await call(carol, 'POST', '/api/categories', { name: 'Salary', type: 'income' })).status, 201);
    assert.equal((await call(carol, 'POST', '/api/categories', { name: 'salary', type: 'income' })).status, 409);
    assert.equal((await call(carol, 'POST', '/api/accounts', { name: 'Alice Cash', type: 'cash', balance: 0 })).status, 201);
  });
});

describe('filters, search, pagination, summary and export are scoped', () => {
  test('search and filters never reach another user\'s rows', async () => {
    const searches = ['secret', 'Alice', 'rent', ''].map(search => `/api/transactions?search=${encodeURIComponent(search)}`);
    for (const path of searches) {
      const rows = (await call(bob, 'GET', path)).json.data;
      assert.ok(rows.every(r => r.description.startsWith('Bob')), path);
    }
    const byAliceAccount = await call(bob, 'GET', `/api/transactions?accountId=${aliceData.bank.id}`);
    assert.deepEqual(byAliceAccount.json.data, []);
    const byAliceCategory = await call(bob, 'GET', `/api/transactions?categoryId=${aliceData.food.id}`);
    assert.ok(byAliceCategory.json.data.every(r => r.description.startsWith('Bob')));
    const byDate = (await call(bob, 'GET', '/api/transactions?from=2025-01-01&to=2025-12-31')).json.data;
    assert.equal(byDate.length, 3);
  });

  test('pagination and totals count only own rows', async () => {
    const page = await call(bob, 'GET', '/api/transactions?limit=2&offset=0');
    assert.equal(page.json.data.length, 2);
    const all = (await call(bob, 'GET', '/api/transactions?limit=100')).json.data;
    assert.equal(all.length, 3);
  });

  test('the summary (dashboard and analytics numbers) is computed from own rows only', async () => {
    const totals = (await call(bob, 'GET', '/api/summary')).json.data.totals;
    assert.deepEqual([totals.count, totals.income, totals.expense, totals.balance], [3, 1000, 340, 660]);
    const filtered = (await call(bob, 'GET', `/api/summary?categoryId=${aliceData.food.id}`)).json.data;
    assert.ok(filtered.byCategory.every(c => c.category === 'Food'));
    const none = (await call(bob, 'GET', `/api/summary?accountId=${aliceData.bank.id}`)).json.data.totals;
    assert.equal(none.count, 0);
  });

  test('export contains only the caller\'s records', async () => {
    const exported = await snapshotOf(bob);
    const text = JSON.stringify(exported);
    assert.doesNotMatch(text, /Alice/);
    assert.equal(exported.transactions.length, 3);
    assert.ok(!text.includes(alice.user.id));
  });
});

describe('import is scoped to the importing user', () => {
  const backup = (accounts, categories, transactions) => ({
    format: 'expense-manager-legacy-backup', version: 1, exportedAt: '2026-10-19T00:00:00.000Z',
    data: { accounts, categories, transactions }
  });

  test('importing data with ids that Alice already uses creates Dave\'s own records and leaves Alice untouched', async () => {
    const dave = await registerUser(port, { name: 'Dave' });
    const before = await snapshotOf(alice);
    const payload = backup(
      [{ id: 'shared-acc', name: 'Dave Wallet', type: 'cash', balance: 10 }],
      [{ name: 'Salary', type: 'income' }],
      [{ id: 'shared-txn', type: 'income', description: 'Dave pay', category: 'Salary', accountId: 'shared-acc', amount: 5, note: '', date: '2025-01-10', createdAt: 1736500000000 }]
    );
    const preview = await call(dave, 'POST', '/api/import/preview', payload);
    assert.equal(preview.status, 200, preview.text);
    const done = await call(dave, 'POST', '/api/import', { ...payload, confirm: true });
    assert.equal(done.status, 200, done.text);

    assert.equal((await snapshotOf(dave)).transactions.length, 1);
    assert.deepEqual(await snapshotOf(alice), before, 'nothing of Alice changed');
    // Importing the same file again is "already there" for Dave only.
    const again = await call(dave, 'POST', '/api/import', { ...payload, confirm: true });
    assert.equal(again.status, 200, again.text);
    assert.equal((await snapshotOf(dave)).transactions.length, 1);
  });
});

describe('the database itself keeps users apart', () => {
  const refuses = (promise, code) => assert.rejects(promise, error => error.code === code, `expected SQLSTATE ${code}`);

  test('a transaction cannot reference another user\'s account or category, even with raw SQL', async () => {
    const bobAccount = (await db.query(`SELECT id FROM accounts WHERE user_id = $1 LIMIT 1`, [bob.user.id])).rows[0].id;
    const bobCategory = (await db.query(`SELECT id FROM categories WHERE user_id = $1 AND type = 'expense'`, [bob.user.id])).rows[0].id;
    const insert = (accountId, categoryId, id) => db.query(
      `INSERT INTO transactions (user_id, id, type, description, category_id, account_id, amount_minor, note, date, created_at)
       VALUES ($1, $2, 'expense', 'x', $3, $4, 100, '', '2025-01-01', 1)`,
      [bob.user.id, id, categoryId, accountId]
    );
    await refuses(insert(aliceData.bank.id, bobCategory, 'raw-1'), '23503'); // Alice's account
    await refuses(insert(bobAccount, aliceData.food.id, 'raw-2'), '23503'); // Alice's category
    await insert(bobAccount, bobCategory, 'raw-3'); // own is fine
    await db.query(`DELETE FROM transactions WHERE id = 'raw-3' AND user_id = $1`, [bob.user.id]);
  });

  test('every financial row has an owner and the owner must exist', async () => {
    await refuses(db.query(`INSERT INTO accounts (id, name, type, balance_minor) VALUES ('orphan', 'O', 'cash', 0)`), '23502');
    await refuses(db.query(
      `INSERT INTO accounts (user_id, id, name, type, balance_minor) VALUES (gen_random_uuid(), 'ghost', 'G', 'cash', 0)`
    ), '23503');
  });

  test('a user with data cannot be deleted', async () => {
    await refuses(db.query('DELETE FROM users WHERE id = $1', [alice.user.id]), '23503');
  });
});

describe('sessions are bound to one user', () => {
  test('logging in as someone else never exposes the previous user\'s data', async () => {
    const aliceAgain = await loginUser(port, { email: alice.user.email });
    const bobAgain = await loginUser(port, { email: bob.user.email });
    assert.match((await call(aliceAgain, 'GET', '/api/transactions/shared-txn')).json.data.description, /^Alice/);
    assert.match((await call(bobAgain, 'GET', '/api/transactions/shared-txn')).json.data.description, /^Bob/);
  });

  test('a cookie from one user with the CSRF token of another is refused', async () => {
    const response = await rawRequest(port, 'DELETE', `/api/transactions/${aliceData.t3.id}`, undefined,
      { Cookie: bob.cookie, 'X-CSRF-Token': alice.csrf });
    assert.equal(response.status, 403);
    assert.equal((await call(alice, 'GET', `/api/transactions/${aliceData.t3.id}`)).status, 200);
  });
});
