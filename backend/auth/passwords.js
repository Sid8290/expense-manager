'use strict';

// Password hashing and the password rules.
//
// Hashing uses Argon2id (the argon2 package). Why Argon2id and not bcrypt or
// scrypt: it is the algorithm OWASP and the Password Hashing Competition
// recommend today, it is memory-hard (an attacker with GPUs pays for RAM, not
// just CPU), and the `argon2` package stores the algorithm, its parameters and
// the random salt inside the hash string, so a later change of parameters needs
// no extra columns. bcrypt would have been the fallback if argon2 could not be
// installed; it is not needed here.
//
// The parameters below are OWASP's minimum recommendation for Argon2id
// (19 MiB of memory, 2 passes, 1 lane). They take roughly 30-60 ms per hash:
// slow enough to hurt an attacker, fast enough that login feels instant.
//
// A password is never stored, logged or returned. Only the hash is kept.

const argon2 = require('argon2');

const HASH_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };

const MIN_LENGTH = 10;
const MAX_LENGTH = 128; // also stops someone sending a megabyte "password" to burn CPU

// A short deny-list of the passwords attackers try first. It is a floor, not a
// substitute for length: a real list (e.g. Have I Been Pwned) would need a
// network call or a large file.
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password12', 'password123', 'passw0rd123', 'qwertyuiop', 'qwerty123',
  '1234567890', '12345678910', '123456789012', '0123456789', 'iloveyou12', 'welcome123', 'letmein123',
  'admin12345', 'abc1234567', 'changeme123', 'expense123', 'expensemanager'
]);

// Returns a list of { field: 'password', message } problems (empty = acceptable).
// `context` ({ email, name }) lets us refuse a password that is just the email or name.
function checkPasswordRules(password, context = {}) {
  const problems = [];
  const add = message => problems.push({ field: 'password', message });

  if (typeof password !== 'string') {
    add('Must be a string.');
    return problems;
  }
  if (password.length < MIN_LENGTH) add(`Must be at least ${MIN_LENGTH} characters.`);
  if (password.length > MAX_LENGTH) add(`Must be at most ${MAX_LENGTH} characters.`);
  if (password.trim().length === 0) add('Must not be blank.');
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) add('Must contain at least one letter and one digit.');

  const lowered = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lowered)) add('This password is too common.');
  if (context.email && lowered === String(context.email).toLowerCase()) add('Must not be your email address.');
  if (context.name && lowered === String(context.name).toLowerCase()) add('Must not be your name.');
  return problems;
}

function hashPassword(password) {
  return argon2.hash(password, HASH_OPTIONS);
}

// Resolves true/false. A malformed stored hash counts as "no match" rather than an error.
async function verifyPassword(hash, password) {
  try {
    return await argon2.verify(hash, password);
  } catch (error) {
    return false;
  }
}

// Verifying against this hash costs the same as a real check. The login code
// does it for an unknown email, so a request for a non-existent user takes about
// as long as one for a real user (otherwise response time reveals which emails exist).
let dummyHashPromise = null;
function verifyAgainstDummy(password) {
  dummyHashPromise ||= hashPassword('dummy-password-for-timing-only-0');
  return dummyHashPromise.then(hash => verifyPassword(hash, password)).then(() => false);
}

module.exports = { hashPassword, verifyPassword, verifyAgainstDummy, checkPasswordRules, MIN_LENGTH, MAX_LENGTH };
