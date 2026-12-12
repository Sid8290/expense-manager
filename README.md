# Personal Finance Management System

A full-stack personal finance application for managing accounts, categories, income and expenses, with server-side summaries, analytics, data import/export, and multi-user authentication. Financial records are stored in PostgreSQL; browser-only preferences, bills, and to-do items remain in `localStorage`.

The repository is named `expense-manager` for continuity with its existing Git history. The application is intended for local development by default and binds to `127.0.0.1` unless `HOST` is explicitly configured. The sidebar and authentication-page headings use the shorter display name “Personal Finance”, while browser page titles use the full product name “Personal Finance Management System”.

## Features

- **Dashboard:** income, expenses, account balances, recent transactions, a six-month income-versus-expense chart, upcoming bills, and a to-do list.
- **Transactions:** create, view, and delete income and expense records; search and filter by type, category, account, and text. The API also supports date-range filtering and pagination, although the current Transactions page does not expose those controls.
- **Accounts:** cash, bank, online, asset, receivable, and payable accounts with balance and financial-position summaries.
- **Categories:** separate income and expense categories with safeguards against deleting categories used by transactions.
- **Analytics:** month comparisons, category breakdowns, top expenses, and income sources.
- **Authentication:** user registration, login, and logout using Argon2id password hashing and server-managed sessions stored in PostgreSQL.
- **Authorization:** account, category, transaction, summary, import, and export operations are scoped to the authenticated user. Database ownership constraints provide an additional isolation boundary.
- **Session and request security:** session regeneration on authentication, HttpOnly and SameSite cookies, CSRF-token checks for state-changing requests, Origin checks, Helmet security headers, and rate limiting on authentication endpoints.
- **Import and export:** preview and confirm import of records from the earlier browser-only version; download browser backups and a consistent database export.
- **SQLite migration:** optional, guarded migration tooling for moving data from the earlier SQLite version to PostgreSQL.

The application does not currently provide profile editing or password-change workflows. Bills, to-dos, and display preferences are browser-local rather than synchronized across devices.

## Technology

- **Frontend:** HTML5, CSS3, vanilla JavaScript, Fetch API, and Font Awesome icons from a CDN.
- **Backend:** Node.js, Express 5, PostgreSQL (`pg`), parameterized SQL, and versioned database migrations.
- **Authentication/security:** Argon2id, `express-session`, `connect-pg-simple`, `express-rate-limit`, and Helmet.
- **Testing:** Node.js built-in test runner, a dedicated PostgreSQL test database, and an optional Playwright browser check.
- **Migration tooling:** Node.js `node:sqlite` is used only by the optional SQLite migration tool and its tests.

## Project structure

```text
expense-manager/
├── package.json, package-lock.json
├── .env.example
├── backend/
│   ├── server.js
│   ├── db.js
│   ├── db-errors.js
│   ├── api/                 # auth, accounts, categories, transactions, summary, import/export
│   ├── auth/                # password hashing, sessions, CSRF and security helpers
│   ├── tools/               # SQLite migration and legacy-data claim tools
│   └── test/                # API, auth, authorization, database, migration and browser tests
├── frontend/
│   ├── index.html
│   ├── pages/               # accounts, analytics, categories, login, register, settings, transactions
│   ├── css/style.css
│   └── js/                  # API client, authentication and application logic
└── docs/
    ├── API.md
    └── *_CHECKPOINT.md      # historical PostgreSQL and development-stage records
```

## Requirements

- Node.js **22.13 or newer** (the declared engine range also permits Node.js 24).
- PostgreSQL **13 or newer**.
- A modern web browser.
- Playwright and its Chromium browser only for the optional browser test.

## Local setup

### 1. Create separate application and test databases

Use your own database password. Example commands (run from a PostgreSQL shell):

```powershell
psql -U postgres -c "CREATE USER expense_user WITH PASSWORD 'choose-a-strong-password';"
psql -U postgres -c "CREATE DATABASE expense_manager OWNER expense_user;"
psql -U postgres -c "CREATE DATABASE expense_manager_test OWNER expense_user;"
```

The application uses `expense_manager`. Automated database tests use only `expense_manager_test`; the test database must be separate from the application database.

### 2. Configure environment variables

PowerShell:

```powershell
Copy-Item .env.example .env
```

Edit `.env` and set:

- `DATABASE_URL`: connection URL for the application database.
- `TEST_DATABASE_URL`: connection URL for the separate test database.
- `SESSION_SECRET`: a unique random secret of at least 32 characters. Generate one with:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

Optional settings include `HOST`, `PORT`, `SESSION_IDLE_HOURS`, `TRUST_PROXY`, and `NODE_ENV`. Never commit `.env` or paste its contents into chat. `.env.example` contains placeholders only.

### 3. Install and start

```powershell
npm ci
npm start
```

Open `http://127.0.0.1:3000`. Registering a user creates an authenticated session and redirects to the dashboard; existing users can log in. The server applies database migrations during startup.

### 4. Check backend health

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/health
```

The health endpoint reports application and database readiness without returning connection credentials.

## Security and deployment notes

- The default bind address is `127.0.0.1` for local use. Changing `HOST` can expose the service to other machines; deploy only behind HTTPS and a correctly configured reverse proxy.
- Set `NODE_ENV=production` when serving over HTTPS so secure-cookie and production security behavior is enabled.
- Keep `SESSION_SECRET` private and unique to each deployment. Rotating it invalidates existing sessions.
- Configure `TRUST_PROXY` only when the application is actually behind the stated number of trusted reverse proxies.
- The current rate limiter is process-local. A multi-instance deployment should use a shared rate-limit store.
- Back up PostgreSQL before running migration or data-maintenance operations. Never point `TEST_DATABASE_URL` at production data.

## Tests

All database tests require `TEST_DATABASE_URL` and run against the dedicated test database. They create temporary schemas and must not be pointed at the main application database. The independent `test:quality` checks do not require PostgreSQL.

```powershell
npm test
npm run test:db
npm run test:auth
npm run test:import
npm run test:filters
npm run test:migration
npm run test:quality
```

Optional browser test:

```powershell
npx playwright install chromium
npm run test:browser
```

The browser suite uses the test database and a real browser. Some environment-specific tests may be skipped on operating systems that do not support the required process or symlink behavior.

## Moving data from the earlier SQLite version

The optional tool at `backend/tools/sqlite-to-postgres.js` migrates a local SQLite database into the PostgreSQL database selected by `DATABASE_URL`.

1. Back up the SQLite file and PostgreSQL database.
2. Stop the application.
3. Preview the migration first (no data is committed):

```powershell
npm run migrate:sqlite -- --source backend\data\expense-manager.db
```

4. Only after inspecting the preview and confirming the destination, apply it:

```powershell
npm run migrate:sqlite -- --source backend\data\expense-manager.db --apply
```

The tool is designed to avoid overwriting conflicting records and to run the copy in a transaction. Read the script's output and the migration documentation before applying it to valuable data.

The older browser-only version used `localStorage`; its data can be reviewed and imported through Settings. The browser backup is not the same format as the database export.

## Claiming data from a pre-authentication database

When migration 4 upgrades a database that already contains financial records, those records are assigned to a locked legacy placeholder user. They are not visible to newly registered users until an operator explicitly claims them. After registering the intended owner account, back up the database and preview the transfer:

```powershell
npm run claim-legacy -- --user-email you@example.com
```

Review the counts and destination email in the preview. The target user must be active and have no existing accounts, categories, or transactions. Only after verifying the preview and taking a backup, apply the transfer:

```powershell
npm run claim-legacy -- --user-email you@example.com --apply
```

The command uses `DATABASE_URL`, not `TEST_DATABASE_URL`. Do not run it against valuable data without a verified backup.

## API documentation

See [docs/API.md](docs/API.md) for endpoint paths, request and response shapes, authentication and CSRF requirements, database schema version 4, and error codes. Authenticated API requests use the `em.sid` session cookie; state-changing requests also require the `X-CSRF-Token` header.

## Known limitations

- Bills, to-do items, and user preferences are local to the browser and are not synchronized across devices.
- User profile editing and password changes are not currently available in the UI.
- The dashboard and analytics views calculate some presentation summaries from records loaded by the browser; the Transactions page uses the server-side filters and summary endpoint.
- The page workflows do not currently expose every capability available in the API (for example, transaction editing and date-range filters).
- Changes in another browser tab are reflected after the page reloads.
- Font Awesome icons are loaded from a CDN and require an internet connection.
