/**
 * Integration test bootstrap: load the same environment files the services use, so the suite
 * talks to the configured database and API instead of hard-coded values.
 */
import { loadEnvFiles } from './packages/config/src';

loadEnvFiles(process.cwd());
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgresql://localehub_app:localehub@127.0.0.1:55432/localehub?schema=public';
}
if (!process.env.LOCALEHUB_API_URL) {
  process.env.LOCALEHUB_API_URL = 'http://localhost:3001/api/v1';
}

/**
 * The credential budget the API boots with during this run.
 *
 * The suite signs in dozens of times inside a minute — one bootstrap per file plus the account,
 * member and security cases — and every one of them comes from the same IP. The production budget
 * (12 per account, 60 per IP) is right for a deployment and too small for a test run on one host: it
 * surfaced as `expected 429 to be 201` in whichever file happened to run past the window, which reads
 * as a session bug and is not one. `RATE_LIMIT_AUTH_MAX` only raises the ceiling; the security suite
 * still exercises the limiter (it reads the budget from `x-ratelimit-limit` and trips it), and a
 * deployment that sets nothing keeps the default this file does not touch.
 */
process.env.RATE_LIMIT_AUTH_MAX ??= '60';
