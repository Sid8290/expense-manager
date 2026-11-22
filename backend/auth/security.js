'use strict';

// Sessions, CSRF protection, rate limiters and security headers.
//
// Architecture (one approach, not two): the browser holds only an opaque,
// random session id in an HttpOnly cookie. Everything else (who the user is,
// the CSRF token) lives in the `user_sessions` table in PostgreSQL. Logging out
// deletes that row, so the cookie stops working immediately. A signed JWT would
// have been stateless, but then "log out" and "disable this user" could not take
// effect until the token expired, and a token kept in JavaScript-reachable
// storage can be stolen by XSS. Server-side sessions fix both.

const crypto = require('node:crypto');
const session = require('express-session');
const PgStore = require('connect-pg-simple')(session);
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');

const db = require('../db');
const { ApiError } = require('../api/common');

const COOKIE_NAME = 'em.sid';
const MIN_SECRET_LENGTH = 32;
const HOUR_MS = 60 * 60 * 1000;
const ABSOLUTE_LIFETIME_MS = 30 * 24 * HOUR_MS; // however active, log in again after 30 days

// Reads the settings from the environment (and the options a test passes in).
function readAuthConfig(options = {}) {
  const env = process.env;
  const secret = options.sessionSecret ?? env.SESSION_SECRET;
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `SESSION_SECRET must be set to a random string of at least ${MIN_SECRET_LENGTH} characters. ` +
        'Generate one with: node -e "console.log(require(\'node:crypto\').randomBytes(48).toString(\'base64url\'))"'
    );
  }

  const production = options.production ?? env.NODE_ENV === 'production';
  const idleHours = Number(options.sessionIdleHours ?? env.SESSION_IDLE_HOURS ?? 168);
  if (!Number.isFinite(idleHours) || idleHours <= 0 || idleHours > 24 * 30) {
    throw new Error('SESSION_IDLE_HOURS must be a number of hours between 0 and 720.');
  }

  const trustProxy = options.trustProxy ?? env.TRUST_PROXY;
  return {
    secret,
    production,
    idleMs: idleHours * HOUR_MS,
    trustProxy: trustProxy === undefined || trustProxy === '' ? undefined : trustProxy,
    rateLimits: {
      loginPerIp: 20, loginPerEmail: 8, registerPerIp: 10, csrfPerIp: 300, windowMs: 15 * 60 * 1000,
      registerWindowMs: HOUR_MS,
      ...(options.rateLimits || {})
    }
  };
}

// Security headers. The CSP is strict: scripts only from this server (the app
// has no inline scripts), styles from this server plus the Font Awesome CSS on
// cdnjs. `style-src-attr 'unsafe-inline'` is needed only because the charts set
// bar heights through style="" attributes; it does not allow <style> blocks.
function securityHeaders(config) {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", 'https://cdnjs.cloudflare.com'],
        'style-src-attr': ["'unsafe-inline'"],
        'font-src': ["'self'", 'https://cdnjs.cloudflare.com'],
        'img-src': ["'self'", 'data:'],
        'connect-src': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"]
      }
    },
    // HSTS only makes sense over HTTPS, i.e. in production behind TLS.
    strictTransportSecurity: config.production ? { maxAge: 15552000, includeSubDomains: true } : false,
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginResourcePolicy: { policy: 'same-origin' }
  });
}

// Returns { middleware, store }.
function createSessionMiddleware(config) {
  // The store asks db.js for the pool on every query instead of keeping the
  // pool object it was given, so it keeps working if the pool is ever replaced
  // (the database tests close and reopen it).
  const livePool = { query: async (...args) => db.getPool().query(...args) };
  const store = new PgStore({
    pool: livePool,
    tableName: 'user_sessions', // created by migration 3, never by the library
    createTableIfMissing: false,
    pruneSessionInterval: 15 * 60 // delete expired rows every 15 minutes (seconds)
  });

  const middleware = session({
    name: COOKIE_NAME,
    secret: config.secret,
    store,
    resave: false,
    saveUninitialized: false, // no cookie and no row until something is stored
    rolling: true, // each request renews the idle timeout
    cookie: {
      httpOnly: true, // JavaScript cannot read the cookie
      sameSite: 'strict', // never sent on cross-site requests
      secure: config.production, // HTTPS only in production
      maxAge: config.idleMs
    }
  });
  return { middleware, store };
}

function regenerate(req) {
  return new Promise((resolve, reject) => req.session.regenerate(error => (error ? reject(error) : resolve())));
}

function destroy(req) {
  return new Promise((resolve, reject) => {
    if (!req.session) return resolve();
    req.session.destroy(error => (error ? reject(error) : resolve()));
  });
}

function save(req) {
  return new Promise((resolve, reject) => req.session.save(error => (error ? reject(error) : resolve())));
}

// Starts a fresh session for a user who has just proved who they are. A NEW
// session id is created on purpose (session fixation: an id an attacker planted
// before login must not become the logged-in session). Returns the CSRF token.
async function startSession(req, userId) {
  await regenerate(req);
  req.session.userId = userId;
  req.session.createdAt = Date.now();
  req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  await save(req);
  return req.session.csrfToken;
}

function ensureCsrfToken(req) {
  req.session.csrfToken ||= crypto.randomBytes(32).toString('hex');
  return req.session.csrfToken;
}

function sameToken(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// CSRF protection for every request that changes something (anything but
// GET/HEAD/OPTIONS). Two independent checks:
//   1. If the browser sent an Origin header, it must be this site.
//   2. The X-CSRF-Token header must equal the token stored in the session.
// A page on another site can make the browser send our cookie, but it cannot
// read the token (the same-origin policy blocks it) and cannot add the header.
function csrfProtection(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  const origin = req.get('origin');
  if (origin !== undefined && origin !== 'null') {
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch (error) {
      originHost = null;
    }
    if (originHost !== req.get('host')) {
      return next(new ApiError(403, 'CSRF_ORIGIN', 'This request came from another site and was refused.'));
    }
  } else if (origin === 'null') {
    return next(new ApiError(403, 'CSRF_ORIGIN', 'This request came from another site and was refused.'));
  }

  const expected = req.session && req.session.csrfToken;
  const given = req.get('x-csrf-token');
  if (!expected || !given || !sameToken(expected, given)) {
    return next(new ApiError(403, 'CSRF_INVALID', 'The security token is missing or invalid. Reload the page and try again.'));
  }
  next();
}

// Lets a request through only for a logged-in, active user and puts the user on
// req.user. The user row is re-read on EVERY request, so disabling a user takes
// effect immediately. Anything else is a 401 (and a stale session is deleted).
async function requireAuth(req, res, next) {
  const userId = req.session && req.session.userId;
  if (!userId) return next(new ApiError(401, 'UNAUTHENTICATED', 'Please log in to continue.'));

  if (Date.now() - (req.session.createdAt || 0) > ABSOLUTE_LIFETIME_MS) {
    await destroy(req);
    return next(new ApiError(401, 'SESSION_EXPIRED', 'Your session has expired. Please log in again.'));
  }

  const { rows } = await db.query('SELECT id, name, email, status FROM users WHERE id = $1', [userId]);
  const user = rows[0];
  if (!user || user.status !== 'active') {
    await destroy(req);
    return next(new ApiError(401, 'UNAUTHENTICATED', 'Please log in to continue.'));
  }

  req.user = { id: user.id, name: user.name, email: user.email };
  next();
}

// ---------------------------------------------------------------------------
// Rate limiting (authentication endpoints only; normal financial requests are
// never limited). Counters live in memory, which is correct for one server
// process. Several server instances would need a shared store.
// ---------------------------------------------------------------------------

function limiter({ windowMs, limit, key, skipSuccessful = false }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-6',
    legacyHeaders: false,
    skipSuccessfulRequests: skipSuccessful, // only failed logins count
    keyGenerator: key,
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false },
    handler: (req, res, next) =>
      next(new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please wait a few minutes and try again.'))
  });
}

function createRateLimiters(config) {
  const r = config.rateLimits;
  const ipKey = req => req.ip || 'unknown';
  // The email limiter runs after the body is read; the key is the normalized email.
  const emailKey = req => `email:${String((req.body && req.body.email) || '').trim().toLowerCase().slice(0, 254)}`;
  return {
    loginPerIp: limiter({ windowMs: r.windowMs, limit: r.loginPerIp, key: ipKey, skipSuccessful: true }),
    loginPerEmail: limiter({ windowMs: r.windowMs, limit: r.loginPerEmail, key: emailKey, skipSuccessful: true }),
    registerPerIp: limiter({ windowMs: r.registerWindowMs, limit: r.registerPerIp, key: ipKey }),
    csrfPerIp: limiter({ windowMs: r.windowMs, limit: r.csrfPerIp, key: ipKey })
  };
}

module.exports = {
  COOKIE_NAME,
  readAuthConfig,
  securityHeaders,
  createSessionMiddleware,
  createRateLimiters,
  startSession,
  ensureCsrfToken,
  csrfProtection,
  requireAuth,
  destroy
};
