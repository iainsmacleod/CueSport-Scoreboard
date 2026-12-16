#!/usr/bin/env node
/**
 * Subscription start stays at the earliest date. Login activity is a separate timestamp.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuesport-sub-start-'));
process.env.SQLITE_PATH = path.join(tempDir, 'test.db');
process.env.ALLOW_DEV_AUTH = 'true';
process.env.DEV_AUTH_SECRET = 'subscription-start-unit-secret';
process.env.ACCOUNT_FINGERPRINT_SECRET = 'subscription-start-fingerprint';

let failed = 0;
function assert(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const earlier = '2024-01-15T00:00:00.000Z';
const later = '2026-06-01T00:00:00.000Z';

try {
  const sqlite = await import('../src/db/sqlite.js');
  const { account } = sqlite.ensureAccount('sub-start@example.com', 'auth-sub-start');
  assert('new account has no subscription start', !account.subscription_started_at);
  assert('new account has no login activity', !account.last_login_at);

  const first = sqlite.noteSubscriptionStartedAt(account.id, later);
  assert(
    'first subscribe date is stored',
    first.subscription_started_at === later,
  );
  const kept = sqlite.noteSubscriptionStartedAt(account.id, earlier);
  assert(
    'an earlier start replaces a later one',
    kept.subscription_started_at === earlier,
  );
  const unchanged = sqlite.noteSubscriptionStartedAt(account.id, later);
  assert(
    'a renewal does not move subscription start forward',
    unchanged.subscription_started_at === earlier,
  );

  sqlite.touchAccountLogin(account.id);
  const listed = sqlite.listAccountsForAdmin({ q: 'sub-start@example.com' });
  const row = listed.find((item) => item.id === account.id);
  assert('admin list includes subscription start', row?.subscription_started_at === earlier);
  assert('admin list includes login activity', !!row?.last_login_at);
} catch (err) {
  failed += 1;
  console.error(`FAIL subscription start unit — ${err?.stack || err}`);
}

if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log('subscription start unit tests passed');
