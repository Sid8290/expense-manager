'use strict';

// /api/categories: create, read, update and delete categories.
//
// Every query is scoped to the logged-in user (`userId`): categories are
// private to their owner, and another user's category id answers 404.
//
// The frontend identifies a category by (name, type); the database gives each
// one a numeric id so that transactions can reference it safely and so a
// category can be renamed. Names are unique per type, ignoring case.

const db = require('../db');
const { ApiError, ok } = require('./common');
const v = require('./validate');

const CATEGORY_TYPES = ['income', 'expense'];

// Category ids are a 32-bit integer column. The URL validator accepts longer
// numbers, and PostgreSQL would answer a lookup for one with a "value out of
// range" error, so such ids are treated as "no such category" before querying.
const MAX_CATEGORY_ID = 2147483647;

function toCategory(row) {
  return { id: row.id, name: row.name, type: row.type };
}

async function findCategory(userId, id) {
  const { rows } = id > MAX_CATEGORY_ID
    ? { rows: [] }
    : await db.query('SELECT id, name, type FROM categories WHERE user_id = $1 AND id = $2', [userId, id]);
  const row = rows[0];
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'No category with this id.');
  return toCategory(row);
}

async function countTransactions(userId, categoryId) {
  const { rows } = await db.query(
    'SELECT COUNT(*) AS n FROM transactions WHERE user_id = $1 AND category_id = $2',
    [userId, categoryId]
  );
  return rows[0].n;
}

// Same idea as accounts.js: also compare with toLowerCase() to match the frontend.
async function nameTaken(userId, name, type, exceptId) {
  const wanted = name.toLowerCase();
  const { rows } = await db.query('SELECT id, name FROM categories WHERE user_id = $1 AND type = $2', [userId, type]);
  return rows.some(row => row.id !== exceptId && row.name.toLowerCase() === wanted);
}

function readBody(body) {
  const errors = [];
  v.rejectUnknownFields(body, ['name', 'type'], errors);

  const clean = {
    name: v.text(body, 'name', errors, { max: 30 }),
    type: v.oneOf(body, 'type', errors, CATEGORY_TYPES)
  };
  v.throwIfInvalid(errors);
  return clean;
}

async function allCategories(userId) {
  const { rows } = await db.query('SELECT id, name, type FROM categories WHERE user_id = $1 ORDER BY id', [userId]);
  return rows.map(toCategory);
}

async function list({ req }) {
  return ok(await allCategories(req.user.id));
}

// Writes one category and returns its new numeric id (INSERT ... RETURNING).
// The caller has already validated it (readBody) and checked that the name is free.
async function insertCategory(userId, input) {
  const { rows } = await db.query(
    'INSERT INTO categories (user_id, name, type) VALUES ($1, $2, $3) RETURNING id',
    [userId, input.name, input.type]
  );
  return rows[0].id;
}

async function get({ req, params }) {
  return ok(await findCategory(req.user.id, v.numericIdParam(params.id)));
}

async function create({ req, body }) {
  const userId = req.user.id;
  const input = readBody(body);

  return db.runInTransaction(async () => {
    if (await nameTaken(userId, input.name, input.type)) {
      throw new ApiError(409, 'CONFLICT', `The ${input.type} category "${input.name}" already exists.`);
    }

    const id = await insertCategory(userId, input);

    return ok(await findCategory(userId, id), 201, { Location: `/api/categories/${id}` });
  });
}

// PUT replaces name and type. Renaming is always allowed (transactions point
// at the id, so they follow the new name). Changing the TYPE is refused while
// transactions use the category, because their type must match it.
async function update({ req, params, body }) {
  const userId = req.user.id;
  const id = v.numericIdParam(params.id);

  return db.runInTransaction(async () => {
    const current = await findCategory(userId, id);
    const input = readBody(body);

    if (await nameTaken(userId, input.name, input.type, id)) {
      throw new ApiError(409, 'CONFLICT', `The ${input.type} category "${input.name}" already exists.`);
    }

    const used = await countTransactions(userId, id);
    if (used > 0 && input.type !== current.type) {
      throw new ApiError(
        409,
        'IN_USE',
        `"${current.name}" is used by ${v.pluralize(used, 'transaction')}, so its type cannot be changed.`
      );
    }

    await db.query(
      'UPDATE categories SET name = $1, type = $2 WHERE user_id = $3 AND id = $4',
      [input.name, input.type, userId, id]
    );
    return ok(await findCategory(userId, id));
  });
}

async function remove({ req, params }) {
  const userId = req.user.id;
  const id = v.numericIdParam(params.id);

  return db.runInTransaction(async () => {
    const category = await findCategory(userId, id);

    const used = await countTransactions(userId, id);
    if (used > 0) {
      throw new ApiError(
        409,
        'IN_USE',
        `"${category.name}" is used by ${v.pluralize(used, 'transaction')} and cannot be deleted.`
      );
    }

    await db.query('DELETE FROM categories WHERE user_id = $1 AND id = $2', [userId, id]);
    return ok({ id });
  });
}

const routes = {
  '/api/categories': { GET: list, POST: create },
  '/api/categories/:id': { GET: get, PUT: update, DELETE: remove }
};

module.exports = { routes, CATEGORY_TYPES, MAX_CATEGORY_ID, readBody, nameTaken, insertCategory, allCategories };
