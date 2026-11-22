'use strict';

// /api/auth/*: registration, login, logout, the current user and the CSRF token.
//
// Handlers are marked `public = true` because they must work without a login;
// every other API handler requires one (server.js applies requireAuth unless a
// handler says it is public).
//
// Responses never contain the password or its hash.

const db = require('../db');
const { isUniqueViolation } = require('../db-errors');
const { ApiError, ok } = require('./common');
const v = require('./validate');
const passwords = require('../auth/passwords');
const security = require('../auth/security');

const MAX_NAME = 80;
const MAX_EMAIL = 254;
// Deliberately simple: something@something.tld, printable ASCII only. ASCII
// keeps "same email" unambiguous (lower-casing is identical in JavaScript and
// PostgreSQL). Real verification would need a confirmation email, which is out
// of scope for a local app.
const EMAIL_PATTERN = /^[\x21-\x7e]+@[\x21-\x7e]+\.[\x21-\x7e]+$/;

const INVALID_LOGIN = new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');

function normalizeEmail(email) {
  return email.trim().toLowerCase();
}

function toUser(row) {
  return { id: row.id, name: row.name, email: row.email };
}

// Reads the email field; returns the normalized address or undefined (and records the problem).
function readEmail(body, errors) {
  if (typeof body.email !== 'string') {
    errors.push({ field: 'email', message: body.email === undefined ? 'This field is required.' : 'Must be a string.' });
    return undefined;
  }
  const email = normalizeEmail(body.email);
  if (email.length > MAX_EMAIL || !EMAIL_PATTERN.test(email)) {
    errors.push({ field: 'email', message: 'Must be a valid email address.' });
    return undefined;
  }
  return email;
}

async function register({ req, body }) {
  const errors = [];
  v.rejectUnknownFields(body, ['name', 'email', 'password', 'confirmPassword'], errors);
  const name = v.text(body, 'name', errors, { max: MAX_NAME });
  const email = readEmail(body, errors);

  const { password, confirmPassword } = body;
  if (password === undefined) {
    errors.push({ field: 'password', message: 'This field is required.' });
  } else {
    errors.push(...passwords.checkPasswordRules(password, { email, name }));
  }
  if (confirmPassword === undefined) {
    errors.push({ field: 'confirmPassword', message: 'This field is required.' });
  } else if (confirmPassword !== password) {
    errors.push({ field: 'confirmPassword', message: 'Does not match the password.' });
  }
  v.throwIfInvalid(errors);

  const hash = await passwords.hashPassword(password);
  let row;
  try {
    const result = await db.query(
      'INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name, email',
      [name, email, hash]
    );
    row = result.rows[0];
  } catch (error) {
    // The unique constraint on users.email is the real guarantee, even if two
    // registrations for the same address arrive at the same moment.
    if (isUniqueViolation(error)) {
      throw new ApiError(409, 'EMAIL_TAKEN', 'An account with this email already exists.');
    }
    throw error;
  }

  const csrfToken = await security.startSession(req, row.id);
  return ok({ user: toUser(row), csrfToken }, 201);
}

async function login({ req, body }) {
  const errors = [];
  v.rejectUnknownFields(body, ['email', 'password'], errors);
  const email = readEmail(body, errors);
  if (typeof body.password !== 'string' || body.password.length === 0) {
    errors.push({ field: 'password', message: 'This field is required.' });
  }
  v.throwIfInvalid(errors);

  // A very long password is simply wrong: refuse before hashing so it cannot
  // be used to waste CPU.
  if (body.password.length > passwords.MAX_LENGTH) throw INVALID_LOGIN;

  const { rows } = await db.query(
    'SELECT id, name, email, password_hash, status FROM users WHERE email = $1',
    [email]
  );
  const row = rows[0];

  // Unknown email, locked/disabled account and wrong password all give the
  // same answer, after the same amount of work, so the response does not
  // reveal which emails are registered.
  if (!row || row.status !== 'active') {
    await passwords.verifyAgainstDummy(body.password);
    throw INVALID_LOGIN;
  }
  if (!(await passwords.verifyPassword(row.password_hash, body.password))) throw INVALID_LOGIN;

  const csrfToken = await security.startSession(req, row.id);
  return ok({ user: toUser(row), csrfToken });
}

// Deletes the session row (the old cookie becomes useless) and clears the cookie.
async function logout({ req }) {
  await security.destroy(req);
  return ok({ loggedOut: true }, 200, {
    'Set-Cookie': `${security.COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${req.secure ? '; Secure' : ''}`
  });
}

async function me({ req }) {
  return ok({ user: req.user });
}

// The CSRF token for the current session (a session row is created if there is none).
async function csrf({ req }) {
  return ok({ csrfToken: security.ensureCsrfToken(req) });
}

register.public = true;
login.public = true;
logout.public = true;
csrf.public = true;

// Per-handler limiters, picked up by server.js. `before` run before the body is
// read, `after` run once the body (and so the email) is known.
register.rateLimit = { before: ['registerPerIp'] };
login.rateLimit = { before: ['loginPerIp'], after: ['loginPerEmail'] };
csrf.rateLimit = { before: ['csrfPerIp'] };

const routes = {
  '/api/auth/csrf': { GET: csrf },
  '/api/auth/register': { POST: register },
  '/api/auth/login': { POST: login },
  '/api/auth/logout': { POST: logout },
  '/api/auth/me': { GET: me }
};

module.exports = { routes, normalizeEmail };
