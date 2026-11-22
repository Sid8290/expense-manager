#!/usr/bin/env node
'use strict';

// One-time tool: gives the data that existed BEFORE user accounts were added
// to a real, registered user.
//
//   npm run claim-legacy -- --user-email you@example.com            (preview)
//   npm run claim-legacy -- --user-email you@example.com --apply    (really move it)
//
// Background: when the database is upgraded to the multi-user schema
// (migration 4) and it already holds accounts, categories or transactions, they
// are assigned to a locked placeholder user ("Legacy data (unclaimed)") that
// nobody can log in as. So after the upgrade no user can see that data. This
// tool, which can only be run by someone with access to the server and its
// DATABASE_URL, hands it over to one registered user.
//
// Safety rules (covered by backend/test/auth-migration.test.js):
//  * Nothing is guessed: --user-email is required, the user must already be
//    registered and active.
//  * It refuses if that user already has any accounts, categories or
//    transactions, so two people's data is never mixed. Use a fresh account.
//  * One PostgreSQL transaction: everything moves, or nothing does. Row counts
//    are compared before and after.
//  * Without --apply the work is done and then rolled back.
//  * Run twice, the second run finds nothing to claim.
//  * Nothing is deleted except the empty placeholder user after its data moved.

const db = require('../db');

class ClaimError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

const TABLES = ['accounts', 'categories', 'transactions']; // constants, never user input

async function countsFor(userId) {
  const counts = {};
  for (const table of TABLES) {
    const { rows } = await db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = $1`, [userId]);
    counts[table] = rows[0].n;
  }
  return counts;
}

// db.initDatabase() must already have been called. Returns a report object.
async function claim({ userEmail, apply = false }) {
  if (typeof userEmail !== 'string' || userEmail.trim() === '') {
    throw new ClaimError('No user given. Use --user-email <email of a registered user>.');
  }

  const report = await db.runInTransaction(async () => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [7243003]);

    // Lock the placeholder so no concurrent insert can add more legacy rows
    // while the ownership transfer is in progress.
    const legacy = (await db.query(`SELECT id FROM users WHERE status = 'legacy' FOR UPDATE`)).rows[0];
    if (!legacy) {
      return { status: 'nothing-to-claim', saved: false };
    }

    const target = (await db.query(
      // FOR UPDATE also blocks concurrent inserts that reference this user
      // through the financial tables' user_id foreign keys. That keeps the
      // empty-account check true until the claim transaction commits.
      `SELECT id, email FROM users WHERE email = $1 AND status = 'active' FOR UPDATE`,
      [userEmail.trim().toLowerCase()]
    )).rows[0];
    if (!target) {
      throw new ClaimError('No active registered user has that email. Register in the app first, then run this again.');
    }

    const existing = await countsFor(target.id);
    if (TABLES.some(table => existing[table] > 0)) {
      throw new ClaimError(
        `${target.email} already has data (${existing.accounts} accounts, ${existing.categories} categories, ` +
          `${existing.transactions} transactions). Nothing was changed: claiming would mix two sets of records. ` +
          'Register a new, empty account for the legacy data instead.',
        2
      );
    }

    const before = await countsFor(legacy.id);

    // The foreign keys link accounts, categories and transactions to each other
    // through (user_id, id). Defer their checks to COMMIT so all three tables
    // can be moved together; a mistake would still be caught there.
    await db.query('SET CONSTRAINTS ALL DEFERRED');
    for (const table of TABLES) {
      await db.query(`UPDATE ${table} SET user_id = $1 WHERE user_id = $2`, [target.id, legacy.id]);
    }

    const after = await countsFor(target.id);
    if (TABLES.some(table => after[table] !== before[table])) {
      throw new Error('Row counts do not match after moving the data.');
    }
    if (Object.values(await countsFor(legacy.id)).some(n => n !== 0)) {
      throw new Error('The placeholder still owns rows after moving the data.');
    }

    // Constraints are checked here, before the placeholder is removed.
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    await db.query('DELETE FROM users WHERE id = $1', [legacy.id]);

    return { status: apply ? 'claimed' : 'preview-ok', moved: after, to: target.email, saved: apply };
  }, { dryRun: !apply });

  if (!apply) report.saved = false;
  return report;
}

const HELP = `Gives the pre-accounts ("legacy") data to a registered user.

Usage:
  npm run claim-legacy -- --user-email <email> [--apply]

  --user-email <email>  The registered user who will own the data. Required.
  --apply               Really move the data. Without it, only a preview is shown.
  --help                Show this text.

The database is the one in DATABASE_URL (environment or .env). Back it up first.
Exit codes: 0 = done (or nothing to do), 1 = error, 2 = refused (nothing was changed).
`;

function parseArgs(argv) {
  const options = { apply: false, help: false, userEmail: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--user-email') {
      options.userEmail = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--user-email=')) options.userEmail = arg.slice('--user-email='.length);
    else throw new ClaimError(`Unknown option "${arg}". Use --help.`);
  }
  return options;
}

async function main(argv, { out = console.log, err = console.error } = {}) {
  try {
    const options = parseArgs(argv);
    if (options.help) {
      out(HELP);
      return 0;
    }
    if (!options.userEmail) throw new ClaimError('No user given. Use --user-email <email of a registered user>.');
    if (!process.env.DATABASE_URL) {
      throw new ClaimError('DATABASE_URL is not set. Put it in .env or the environment (see .env.example).');
    }
    try {
      await db.initDatabase();
    } catch (error) {
      throw new ClaimError(`Cannot start PostgreSQL: ${error.message}`);
    }

    const report = await claim({ userEmail: options.userEmail, apply: options.apply });
    if (report.status === 'nothing-to-claim') {
      out('Nothing to claim: there is no unclaimed legacy data.');
    } else {
      const m = report.moved;
      out(`${m.accounts} accounts, ${m.categories} categories, ${m.transactions} transactions -> ${report.to}`);
      out(report.saved
        ? 'DONE: the data now belongs to that user (counts verified, transaction committed).'
        : 'PREVIEW OK: nothing was saved. Run again with --apply to move the data.');
    }
    return 0;
  } catch (error) {
    if (error instanceof ClaimError) {
      err(`Error: ${error.message}`);
      return error.exitCode;
    }
    err(`Failed and nothing was changed: ${error.message}`);
    return 1;
  } finally {
    await db.closeDatabase().catch(() => {});
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}

module.exports = { claim, main, parseArgs, ClaimError };
