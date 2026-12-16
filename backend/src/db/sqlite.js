import fs from 'fs';
import path from 'path';
import { createHmac } from 'crypto';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config.js';
import {
  normalizePlayerNameKey,
  truncatePlayerName,
} from '../lib/scoreboard-helpers.js';
import {
  DEFAULT_DOCK_KEY_ROLE,
  OBS_DOCK_OWNER_GUEST_LABEL,
  normalizeDockKeyRole,
} from '../lib/dock-roles.js';
import { isPlatformAdmin } from '../lib/platform-admin.js';

function normalizePlayerName(name) {
  return normalizePlayerNameKey(name);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  auth_user_id TEXT UNIQUE,
  email TEXT NOT NULL,
  stripe_customer_id TEXT,
  subscription_status TEXT NOT NULL DEFAULT 'inactive',
  subscription_tier TEXT NOT NULL DEFAULT 'streamer',
  stripe_subscription_id TEXT,
  trial_ends_at TEXT,
  sessions_invalid_after TEXT,
  session_epoch INTEGER NOT NULL DEFAULT 1,
  deletion_status TEXT NOT NULL DEFAULT 'active',
  deletion_started_at TEXT,
  deletion_error TEXT,
  subscription_started_at TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS account_identity_records (
  email_fingerprint TEXT PRIMARY KEY,
  auth_user_fingerprint TEXT,
  trial_used_at TEXT,
  deleted_at TEXT,
  blocked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL,
  key_plaintext TEXT,
  label TEXT NOT NULL DEFAULT 'OBS Dock Key 1',
  role TEXT NOT NULL DEFAULT 'trusted_operator',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT 'Default Room',
  kind TEXT NOT NULL DEFAULT 'dock',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS match_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
  session_id TEXT,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  source_client TEXT,
  api_key_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS live_streams (
  room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  stream_url TEXT,
  state TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS room_sessions (
  room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  session_id TEXT,
  state TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS room_docks (
  room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  api_key_id TEXT NOT NULL UNIQUE,
  instance_key TEXT NOT NULL DEFAULT 'default',
  label TEXT NOT NULL DEFAULT 'Table',
  client_version TEXT,
  last_seen_at TEXT
);

CREATE TABLE IF NOT EXISTS room_guest_tokens (
  token TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT 'Guest scorer',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS account_players (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  name_normalized TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS leaderboard_shares (
  token TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  event_query TEXT NOT NULL DEFAULT '',
  date_from TEXT,
  date_to TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_api_keys_account ON api_keys(account_id);
CREATE INDEX IF NOT EXISTS idx_rooms_account ON rooms(account_id);
CREATE INDEX IF NOT EXISTS idx_account_players_account ON account_players(account_id);
CREATE INDEX IF NOT EXISTS idx_account_players_name ON account_players(account_id, name_normalized);
CREATE INDEX IF NOT EXISTS idx_room_docks_account ON room_docks(account_id);
CREATE INDEX IF NOT EXISTS idx_room_docks_api_key ON room_docks(api_key_id);
CREATE INDEX IF NOT EXISTS idx_leaderboard_shares_account ON leaderboard_shares(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_leaderboard_shares_scope
  ON leaderboard_shares(account_id, event_query, ifnull(date_from, ''), ifnull(date_to, ''));
`;

const MATCH_EVENTS_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_match_events_account ON match_events(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_match_events_room ON match_events(room_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_match_events_api_key ON match_events(api_key_id);
`;

let db;

function tableColumns(database, table) {
  return database.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function ensureAccountColumns(database) {
  const cols = new Set(tableColumns(database, 'accounts'));
  if (!cols.has('sessions_invalid_after')) {
    database.exec('ALTER TABLE accounts ADD COLUMN sessions_invalid_after TEXT');
  }
  if (!cols.has('session_epoch')) {
    database.exec('ALTER TABLE accounts ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 1');
  }
  if (!cols.has('trial_ends_at')) {
    database.exec('ALTER TABLE accounts ADD COLUMN trial_ends_at TEXT');
  }
  if (!cols.has('stripe_subscription_id')) {
    database.exec('ALTER TABLE accounts ADD COLUMN stripe_subscription_id TEXT');
  }
  if (!cols.has('deletion_status')) {
    database.exec("ALTER TABLE accounts ADD COLUMN deletion_status TEXT NOT NULL DEFAULT 'active'");
  }
  if (!cols.has('deletion_started_at')) {
    database.exec('ALTER TABLE accounts ADD COLUMN deletion_started_at TEXT');
  }
  if (!cols.has('deletion_error')) {
    database.exec('ALTER TABLE accounts ADD COLUMN deletion_error TEXT');
  }
  if (cols.has('ops_quota_tier') && !cols.has('simulated_plan')) {
    database.exec('ALTER TABLE accounts RENAME COLUMN ops_quota_tier TO simulated_plan');
  } else if (!cols.has('simulated_plan')) {
    // Platform admin: null/unrestricted = no caps; otherwise a catalog tier id for testing.
    database.exec('ALTER TABLE accounts ADD COLUMN simulated_plan TEXT');
  }
  if (!cols.has('cancel_at_period_end')) {
    database.exec(
      'ALTER TABLE accounts ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0'
    );
  }
  if (!cols.has('access_ends_at')) {
    database.exec('ALTER TABLE accounts ADD COLUMN access_ends_at TEXT');
  }
  if (!cols.has('subscription_started_at')) {
    database.exec('ALTER TABLE accounts ADD COLUMN subscription_started_at TEXT');
  }
  if (!cols.has('last_login_at')) {
    database.exec('ALTER TABLE accounts ADD COLUMN last_login_at TEXT');
  }
}

function ensureAccountIdentityRecordColumns(database) {
  const cols = new Set(tableColumns(database, 'account_identity_records'));
  if (!cols.has('auth_user_fingerprint')) {
    database.exec('ALTER TABLE account_identity_records ADD COLUMN auth_user_fingerprint TEXT');
  }
  database.exec(
    'CREATE INDEX IF NOT EXISTS idx_account_identity_auth_user ON account_identity_records(auth_user_fingerprint)'
  );
}

function ensureApiKeyColumns(database) {
  const cols = new Set(tableColumns(database, 'api_keys'));
  if (!cols.has('key_plaintext')) {
    database.exec('ALTER TABLE api_keys ADD COLUMN key_plaintext TEXT');
  }
  if (!cols.has('role')) {
    database.exec(`ALTER TABLE api_keys ADD COLUMN role TEXT NOT NULL DEFAULT '${DEFAULT_DOCK_KEY_ROLE}'`);
  }
  if (!cols.has('last_client_version')) {
    database.exec('ALTER TABLE api_keys ADD COLUMN last_client_version TEXT');
  }
  if (!cols.has('last_seen_at')) {
    database.exec('ALTER TABLE api_keys ADD COLUMN last_seen_at TEXT');
  }
  // One-time backfill from live room_docks so admin detail survives room prune after upgrade.
  try {
    database.exec(`
      UPDATE api_keys
         SET last_seen_at = (
               SELECT d.last_seen_at FROM room_docks d
                WHERE d.api_key_id = api_keys.id
                ORDER BY d.last_seen_at DESC LIMIT 1
             ),
             last_client_version = COALESCE(
               last_client_version,
               (SELECT d.client_version FROM room_docks d
                 WHERE d.api_key_id = api_keys.id
                   AND d.client_version IS NOT NULL
                   AND TRIM(d.client_version) != ''
                 ORDER BY d.last_seen_at DESC LIMIT 1)
             )
       WHERE last_seen_at IS NULL
         AND EXISTS (SELECT 1 FROM room_docks d WHERE d.api_key_id = api_keys.id)
    `);
  } catch (_) { /* room_docks may be mid-migrate */ }
  // Legacy signup keys were labeled "Default" — rename to the numbered scheme.
  database.prepare(
    `UPDATE api_keys SET label = 'OBS Dock Key 1'
     WHERE lower(trim(label)) = 'default'`
  ).run();
}

function ensureMatchEventColumns(database) {
  const exists = database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='match_events'"
  ).get();
  if (!exists) return;
  const cols = new Set(tableColumns(database, 'match_events'));
  if (!cols.has('api_key_id')) {
    database.exec('ALTER TABLE match_events ADD COLUMN api_key_id TEXT');
  }
}

function ensureRoomDockColumns(database) {
  const exists = database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='room_docks'"
  ).get();
  if (!exists) return;

  const pkCols = database.prepare('PRAGMA table_info(room_docks)').all()
    .filter((row) => row.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((row) => row.name);
  const keyPrimary = pkCols.length === 1 && pkCols[0] === 'room_id';
  if (!keyPrimary) {
    // Dev only: drop legacy instance-keyed table; wipe local DB if you need clean docks.
    console.warn('[sqlite] Dropping legacy room_docks (instance-keyed) — recreating Dock Key schema.');
    database.exec('DROP TABLE IF EXISTS room_docks');
    database.exec(`
      CREATE TABLE room_docks (
        room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        api_key_id TEXT NOT NULL UNIQUE,
        instance_key TEXT NOT NULL DEFAULT 'default',
        label TEXT NOT NULL DEFAULT 'Table',
        client_version TEXT,
        last_seen_at TEXT
      );
    `);
  }
  const cols = new Set(tableColumns(database, 'room_docks'));
  if (!cols.has('client_version')) {
    database.exec('ALTER TABLE room_docks ADD COLUMN client_version TEXT');
  }
  database.exec('CREATE INDEX IF NOT EXISTS idx_room_docks_account ON room_docks(account_id)');
  database.exec('CREATE INDEX IF NOT EXISTS idx_room_docks_api_key ON room_docks(api_key_id)');
}

/** Drop legacy room-owned match_events (no backfill — local/test wipe). */
function ensureMatchEventsAccountScoped(database) {
  const exists = database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='match_events'"
  ).get();
  if (!exists) return;
  const cols = new Set(tableColumns(database, 'match_events'));
  if (cols.has('account_id')) return;

  console.warn(
    '[sqlite] Legacy match_events (no account_id) — dropping and recreating account-scoped table. ' +
      'Match history is cleared; accounts/rooms/keys are kept.'
  );
  database.exec('DROP TABLE IF EXISTS match_events');
  database.exec(`
    CREATE TABLE match_events (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
      session_id TEXT,
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      source_client TEXT,
      api_key_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_match_events_account ON match_events(account_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_match_events_room ON match_events(room_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_match_events_api_key ON match_events(api_key_id);
  `);
}

/** Dev wipe: name-keyed roster → UUID player rows (duplicate display names allowed). */
function ensureAccountPlayersUuid(database) {
  const exists = database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_players'"
  ).get();
  if (!exists) return;
  const cols = new Set(tableColumns(database, 'account_players'));
  if (cols.has('id')) return;

  console.warn(
    '[sqlite] Legacy account_players (name key) — dropping and recreating UUID-keyed table. ' +
      'Roster cleared; match_events kept (re-sync on next stats load).'
  );
  database.exec('DROP TABLE IF EXISTS account_players');
  database.exec(`
    CREATE TABLE account_players (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      name_normalized TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_account_players_account ON account_players(account_id);
    CREATE INDEX IF NOT EXISTS idx_account_players_name ON account_players(account_id, name_normalized);
  `);
}

function ensureAccountPlayerColumns(database) {
  const cols = new Set(tableColumns(database, 'account_players'));
  if (!cols.has('created_at')) {
    database.exec('ALTER TABLE account_players ADD COLUMN created_at TEXT');
    database.exec(`
      UPDATE account_players
      SET created_at = COALESCE(
        (
          SELECT MIN(e.created_at)
          FROM match_events e
          WHERE e.account_id = account_players.account_id
            AND e.event_type = 'session:start'
            AND (
              json_extract(e.payload, '$.player1Id') = account_players.id
              OR json_extract(e.payload, '$.player2Id') = account_players.id
            )
        ),
        last_seen_at,
        datetime('now')
      )
    `);
  }
}

function ensureRoomKindColumn(database) {
  const cols = new Set(tableColumns(database, 'rooms'));
  if (!cols.has('kind')) {
    database.exec(`ALTER TABLE rooms ADD COLUMN kind TEXT NOT NULL DEFAULT 'dock'`);
  }
  database.exec(`UPDATE rooms SET kind = 'dock' WHERE kind IS NULL OR kind = ''`);
}

export function getDb() {
  if (!db) {
    const dir = path.dirname(config.sqlitePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    db = new Database(config.sqlitePath);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec(SCHEMA);
    ensureAccountColumns(db);
    ensureAccountIdentityRecordColumns(db);
    ensureApiKeyColumns(db);
    ensureRoomDockColumns(db);
    ensureMatchEventsAccountScoped(db);
    ensureMatchEventColumns(db);
    ensureAccountPlayersUuid(db);
    ensureAccountPlayerColumns(db);
    ensureLeaderboardSharesTable(db);
    ensureRoomKindColumn(db);
    db.exec(MATCH_EVENTS_INDEXES);
    db.prepare(
      `DELETE FROM account_identity_records
       WHERE blocked_at IS NULL
         AND deleted_at IS NOT NULL
         AND deleted_at < datetime('now', ?)`
    ).run(`-${config.accountIdentityRetentionDays} days`);
  }
  return db;
}

export function generateApiKeyPlaintext() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createApiKey(accountId, label, role) {
  const database = getDb();
  const plaintext = generateApiKeyPlaintext();
  const id = uuidv4();
  const resolvedLabel = String(label || '').trim().slice(0, 40);
  if (!resolvedLabel) {
    return null;
  }
  const resolvedRole = normalizeDockKeyRole(role);
  database.prepare(
    `INSERT INTO api_keys (id, account_id, key_hash, key_plaintext, label, role)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, accountId, hashApiKey(plaintext), plaintext, resolvedLabel, resolvedRole);
  return { id, plaintext, label: resolvedLabel, role: resolvedRole };
}

export function getApiKeyById(keyId) {
  if (!keyId) return null;
  return getDb().prepare('SELECT * FROM api_keys WHERE id = ?').get(keyId) || null;
}

export function isApiKeyLabelInUse(accountId, label, excludeKeyId = null) {
  const normalized = String(label || '').trim();
  if (!accountId || !normalized) return false;
  const row = getDb().prepare(
    `SELECT 1
     FROM api_keys
     WHERE account_id = ?
       AND revoked_at IS NULL
       AND lower(trim(label)) = lower(?)
       AND (? IS NULL OR id <> ?)
     LIMIT 1`
  ).get(accountId, normalized, excludeKeyId, excludeKeyId);
  return !!row;
}

export function connectionLabelForApiKey(apiKeyId) {
  const key = getApiKeyById(apiKeyId);
  // Connection title is the seat name itself (OBS Dock Key N).
  return key?.label || null;
}

export function hashApiKey(key) {
  return bcrypt.hashSync(key, 10);
}

export function verifyApiKey(key, hash) {
  return bcrypt.compareSync(key, hash);
}

/** Sync helper for default tier (avoid circular import with quotas.js). */
function defaultTierSync() {
  const raw = (process.env.TIER_DEFAULT || (config.allowDevAuth ? 'selfhost' : 'streamer')).toLowerCase().trim();
  return raw || 'streamer';
}

/** Managed cloud: new accounts start inactive until Checkout. Self-host: active. */
function defaultSubscriptionStatusSync() {
  return config.allowDevAuth ? 'active' : 'inactive';
}

export function normalizeAccountEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function fingerprintAccountEmail(email) {
  const normalized = normalizeAccountEmail(email);
  if (!normalized || !config.accountFingerprintSecret) return null;
  return createHmac('sha256', config.accountFingerprintSecret).update(normalized).digest('hex');
}

export function fingerprintAuthUserId(authUserId) {
  const normalized = String(authUserId || '').trim();
  if (!normalized || !config.accountFingerprintSecret) return null;
  return createHmac('sha256', config.accountFingerprintSecret)
    .update(`auth-user\0${normalized}`)
    .digest('hex');
}

export function isAuthUserDeleted(authUserId) {
  const fingerprint = fingerprintAuthUserId(authUserId);
  if (!fingerprint) return false;
  const row = getDb().prepare(
    `SELECT deleted_at FROM account_identity_records
     WHERE auth_user_fingerprint = ? AND deleted_at IS NOT NULL`
  ).get(fingerprint);
  return !!row?.deleted_at;
}

export function isEmailBlocked(email) {
  const fingerprint = fingerprintAccountEmail(email);
  if (!fingerprint) return false;
  const row = getDb().prepare(
    'SELECT blocked_at FROM account_identity_records WHERE email_fingerprint = ?'
  ).get(fingerprint);
  return !!row?.blocked_at;
}

export function hasEmailUsedTrial(email) {
  const fingerprint = fingerprintAccountEmail(email);
  if (!fingerprint) return false;
  const row = getDb().prepare(
    'SELECT trial_used_at FROM account_identity_records WHERE email_fingerprint = ?'
  ).get(fingerprint);
  return !!row?.trial_used_at;
}

export function recordEmailTrialUse(email) {
  const fingerprint = fingerprintAccountEmail(email);
  if (!fingerprint) return false;
  getDb().prepare(
    `INSERT INTO account_identity_records (email_fingerprint, trial_used_at)
     VALUES (?, datetime('now'))
     ON CONFLICT(email_fingerprint) DO UPDATE SET
       trial_used_at = COALESCE(account_identity_records.trial_used_at, excluded.trial_used_at)`
  ).run(fingerprint);
  return true;
}

export function unblockAccountEmail(email) {
  const fingerprint = fingerprintAccountEmail(email);
  if (!fingerprint) return false;
  const result = getDb().prepare(
    'UPDATE account_identity_records SET blocked_at = NULL WHERE email_fingerprint = ? AND blocked_at IS NOT NULL'
  ).run(fingerprint);
  return result.changes > 0;
}

/** Dev / self-host / OAuth: ensure account exists (no default room — rooms are created on dock join). */
export function ensureAccount(email, authUserId = null) {
  const database = getDb();
  if (authUserId && isAuthUserDeleted(authUserId)) {
    const error = new Error('This deleted account identity can no longer access CueSport Scoreboard Cloud');
    error.code = 'account_deleted';
    throw error;
  }
  if (isEmailBlocked(email)) {
    const error = new Error('This account cannot access CueSport Scoreboard Cloud');
    error.code = 'account_blocked';
    throw error;
  }
  let account = database.prepare('SELECT * FROM accounts WHERE email = ?').get(email);
  if (!account) {
    const id = uuidv4();
    const tier = defaultTierSync();
    const status = defaultSubscriptionStatusSync();
    database.prepare(
      `INSERT INTO accounts (id, auth_user_id, email, subscription_tier, subscription_status)
       VALUES (?, ?, ?, ?, ?)`
    ).run(id, authUserId, email, tier, status);
    account = database.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  } else if (authUserId && !account.auth_user_id) {
    database.prepare('UPDATE accounts SET auth_user_id = ? WHERE id = ?').run(authUserId, account.id);
    account = database.prepare('SELECT * FROM accounts WHERE id = ?').get(account.id);
  }
  return { account, room: null };
}

export function setAccountStripeCustomerId(accountId, customerId) {
  if (!accountId) return null;
  getDb().prepare(
    `UPDATE accounts SET stripe_customer_id = ? WHERE id = ?`
  ).run(customerId || null, accountId);
  return getAccountById(accountId);
}

export function findAccountIdByStripeCustomerId(customerId) {
  if (!customerId) return null;
  const row = getDb().prepare(
    `SELECT id FROM accounts WHERE stripe_customer_id = ?`
  ).get(customerId);
  return row?.id || null;
}

export function isAccountDeleting(account) {
  return account?.deletion_status === 'deleting';
}

export function markAccountDeleting(accountId) {
  getDb().prepare(
    `UPDATE accounts
     SET deletion_status = 'deleting',
         deletion_started_at = COALESCE(deletion_started_at, datetime('now')),
         deletion_error = NULL,
         sessions_invalid_after = datetime('now'),
         session_epoch = COALESCE(session_epoch, 1) + 1
     WHERE id = ?`
  ).run(accountId);
  return getAccountById(accountId);
}

export function setAccountDeletionError(accountId, message) {
  getDb().prepare(
    `UPDATE accounts SET deletion_status = 'deleting', deletion_error = ? WHERE id = ?`
  ).run(String(message || 'Account deletion failed').slice(0, 500), accountId);
  return getAccountById(accountId);
}

export function finalizeAccountDeletion(accountId, {
  blockFutureSignups = false,
  trialUsed = false,
  allowAnotherTrial = false,
} = {}) {
  const database = getDb();
  return database.transaction(() => {
    const account = database.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
    if (!account) return false;
    const fingerprint = fingerprintAccountEmail(account.email);
    const authUserFingerprint = fingerprintAuthUserId(account.auth_user_id);
    if (!fingerprint || (account.auth_user_id && !authUserFingerprint)) {
      throw new Error('ACCOUNT_FINGERPRINT_SECRET is required to delete accounts safely');
    }
    database.prepare(
      `INSERT INTO account_identity_records
         (email_fingerprint, auth_user_fingerprint, trial_used_at, deleted_at, blocked_at)
       VALUES (?, ?, ?, datetime('now'), ?)
       ON CONFLICT(email_fingerprint) DO UPDATE SET
         auth_user_fingerprint = excluded.auth_user_fingerprint,
         trial_used_at = COALESCE(account_identity_records.trial_used_at, excluded.trial_used_at),
         deleted_at = excluded.deleted_at,
         blocked_at = COALESCE(account_identity_records.blocked_at, excluded.blocked_at)`
    ).run(
      fingerprint,
      authUserFingerprint,
      trialUsed && !allowAnotherTrial ? new Date().toISOString() : null,
      blockFutureSignups ? new Date().toISOString() : null,
    );
    if (allowAnotherTrial) {
      database.prepare(
        'UPDATE account_identity_records SET trial_used_at = NULL WHERE email_fingerprint = ?'
      ).run(fingerprint);
    }
    database.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
    return true;
  })();
}

/**
 * Sync Stripe subscription fields onto an account.
 * Omits undefined fields; null clears stripe_subscription_id / trial / access_ends_at only when passed.
 */
export function updateAccountSubscription(accountId, {
  subscriptionStatus,
  subscriptionTier,
  stripeCustomerId,
  stripeSubscriptionId,
  cancelAtPeriodEnd,
  accessEndsAt,
} = {}) {
  const existing = getAccountById(accountId);
  if (!existing) return null;
  const nextStatus = subscriptionStatus != null
    ? String(subscriptionStatus)
    : existing.subscription_status;
  const nextTier = subscriptionTier != null
    ? String(subscriptionTier)
    : existing.subscription_tier;
  const nextCustomer = stripeCustomerId != null
    ? String(stripeCustomerId)
    : existing.stripe_customer_id;
  const nextSubId = stripeSubscriptionId !== undefined
    ? (stripeSubscriptionId || null)
    : (existing.stripe_subscription_id || null);
  const nextCancelAtPeriodEnd = cancelAtPeriodEnd !== undefined
    ? (cancelAtPeriodEnd ? 1 : 0)
    : (Number(existing.cancel_at_period_end) ? 1 : 0);
  const nextAccessEndsAt = accessEndsAt !== undefined
    ? (accessEndsAt || null)
    : (existing.access_ends_at || null);
  getDb().prepare(
    `UPDATE accounts
     SET subscription_status = ?,
         subscription_tier = ?,
         stripe_customer_id = ?,
         stripe_subscription_id = ?,
         cancel_at_period_end = ?,
         access_ends_at = ?
     WHERE id = ?`
  ).run(
    nextStatus,
    nextTier,
    nextCustomer,
    nextSubId,
    nextCancelAtPeriodEnd,
    nextAccessEndsAt,
    accountId
  );
  return getAccountById(accountId);
}

/**
 * Remember the earliest Stripe subscription start. Later renewals and a new
 * subscription must not move this date forward.
 */
export function noteSubscriptionStartedAt(accountId, startedAt) {
  if (!accountId || !startedAt) return null;
  const existing = getAccountById(accountId);
  if (!existing) return null;
  const current = existing.subscription_started_at || null;
  let next = startedAt;
  if (current) {
    const currentMs = Date.parse(current);
    const nextMs = Date.parse(startedAt);
    if (Number.isFinite(currentMs) && Number.isFinite(nextMs)) {
      next = currentMs <= nextMs ? current : startedAt;
    }
  }
  if (next === current) return existing;
  getDb().prepare(
    'UPDATE accounts SET subscription_started_at = ? WHERE id = ?'
  ).run(next, accountId);
  return getAccountById(accountId);
}

/** Dashboard or phone connection. Guest links do not count. */
export function touchAccountLogin(accountId) {
  if (!accountId) return;
  getDb().prepare(
    `UPDATE accounts SET last_login_at = datetime('now') WHERE id = ?`
  ).run(accountId);
}

/** Dock rooms with no room_docks mapping (junk from legacy signup). Ad-hoc rooms are intentionally unmapped. */
export function listUnmappedRooms() {
  return getDb().prepare(`
    SELECT r.* FROM rooms r
    WHERE COALESCE(r.kind, 'dock') = 'dock'
      AND NOT EXISTS (SELECT 1 FROM room_docks d WHERE d.room_id = r.id)
    ORDER BY r.created_at ASC
  `).all();
}

/** Ad-hoc rooms with no authority activity older than cutoff (created_at / session updated_at). */
export function listAbandonedImpromptuRooms(cutoffSqlite) {
  return getDb().prepare(`
    SELECT r.*
    FROM rooms r
    LEFT JOIN room_sessions s ON s.room_id = r.id
    WHERE COALESCE(r.kind, 'dock') = 'impromptu'
      AND COALESCE(s.updated_at, r.created_at) < ?
    ORDER BY COALESCE(s.updated_at, r.created_at) ASC
  `).all(cutoffSqlite);
}

/**
 * Rooms eligible for idle TTL prune: mapped, last_seen older than cutoff ISO/SQLite datetime.
 * cutoffSqlite: e.g. datetime('now', '-14 days') equivalent — pass precomputed UTC string.
 */
export function listRoomsIdleBefore(cutoffSqlite) {
  return getDb().prepare(`
    SELECT r.*, d.instance_key, d.last_seen_at, d.label AS dock_label
    FROM rooms r
    JOIN room_docks d ON d.room_id = r.id
    WHERE d.last_seen_at IS NOT NULL AND d.last_seen_at < ?
    ORDER BY d.last_seen_at ASC
  `).all(cutoffSqlite);
}

/**
 * Delete a room row. Cascades room_docks / sessions / live_streams / guest tokens.
 * match_events.room_id becomes NULL — history is kept.
 */
export function deleteRoom(roomId) {
  if (!roomId) return false;
  const room = getRoom(roomId);
  if (!room) return false;
  const result = getDb().prepare('DELETE FROM rooms WHERE id = ?').run(roomId);
  return result.changes > 0;
}

export function countActiveGuestTokensForRoom(roomId) {
  return getDb().prepare(
    `SELECT COUNT(*) AS n FROM room_guest_tokens WHERE room_id = ? AND revoked_at IS NULL`
  ).get(roomId)?.n || 0;
}

export function findAccountByApiKey(plaintextKey) {
  const database = getDb();
  // Select ak.id explicitly — `ak.*, a.*` would let accounts.id overwrite api_keys.id.
  const keys = database.prepare(
    `SELECT ak.id AS key_id, ak.key_hash, ak.account_id, ak.role,
            a.email, a.subscription_status, a.subscription_tier,
            a.trial_ends_at, a.sessions_invalid_after, a.session_epoch,
            a.deletion_status
     FROM api_keys ak
     JOIN accounts a ON a.id = ak.account_id
     WHERE ak.revoked_at IS NULL`
  ).all();
  for (const row of keys) {
    if (verifyApiKey(plaintextKey, row.key_hash)) {
      return {
        account: {
          id: row.account_id,
          email: row.email,
          subscription_status: row.subscription_status,
          subscription_tier: row.subscription_tier,
          trial_ends_at: row.trial_ends_at || null,
          sessions_invalid_after: row.sessions_invalid_after,
          session_epoch: row.session_epoch,
          deletion_status: row.deletion_status || 'active',
        },
        keyId: row.key_id,
        role: normalizeDockKeyRole(row.role),
      };
    }
  }
  return null;
}

export function getRoom(roomId) {
  return getDb().prepare('SELECT * FROM rooms WHERE id = ?').get(roomId);
}

export function roomBelongsToAccount(roomId, accountId) {
  const room = getRoom(roomId);
  return room && room.account_id === accountId;
}

export function getAccountByAuthUserId(authUserId) {
  return getDb().prepare('SELECT * FROM accounts WHERE auth_user_id = ?').get(authUserId);
}

export function getAccountById(id) {
  return getDb().prepare('SELECT * FROM accounts WHERE id = ?').get(id);
}

export function getRoomsForAccount(accountId) {
  return getDb().prepare('SELECT * FROM rooms WHERE account_id = ? ORDER BY created_at').all(accountId);
}

export function getApiKeysForAccount(accountId) {
  return getDb().prepare(
    `SELECT id, label, role, created_at, revoked_at,
            CASE WHEN key_plaintext IS NOT NULL AND length(key_plaintext) > 0 THEN 1 ELSE 0 END AS viewable
     FROM api_keys WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at`
  ).all(accountId).map((row) => ({
    id: row.id,
    label: row.label,
    role: normalizeDockKeyRole(row.role),
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    viewable: !!row.viewable,
  }));
}

/** Rename and/or change role of an active seat. */
export function updateApiKey(keyId, accountId, { label, role } = {}) {
  const database = getDb();
  const existing = database.prepare(
    `SELECT id, label, role FROM api_keys
     WHERE id = ? AND account_id = ? AND revoked_at IS NULL`
  ).get(keyId, accountId);
  if (!existing) return null;
  let nextLabel = existing.label;
  if (label != null) {
    nextLabel = String(label || '').trim().slice(0, 40);
    if (!nextLabel) return null;
  }
  const nextRole = role != null ? normalizeDockKeyRole(role) : normalizeDockKeyRole(existing.role);
  database.prepare(
    `UPDATE api_keys SET label = ?, role = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL`
  ).run(nextLabel, nextRole, keyId, accountId);
  if (nextLabel !== existing.label) {
    const docks = database.prepare(
      `SELECT room_id FROM room_docks WHERE api_key_id = ? AND account_id = ?`
    ).all(keyId, accountId);
    for (const dock of docks) {
      database.prepare(
        `UPDATE room_docks SET label = ? WHERE room_id = ? AND account_id = ?`
      ).run(nextLabel, dock.room_id, accountId);
      database.prepare('UPDATE rooms SET label = ? WHERE id = ? AND account_id = ?')
        .run(nextLabel, dock.room_id, accountId);
    }
  }
  return {
    id: keyId,
    label: nextLabel,
    role: nextRole,
    previous_label: existing.label,
    previous_role: normalizeDockKeyRole(existing.role),
  };
}

/** Returns plaintext key for the account owner, or null if missing/revoked/legacy. */
export function getApiKeyPlaintext(keyId, accountId) {
  const row = getDb().prepare(
    `SELECT key_plaintext FROM api_keys
     WHERE id = ? AND account_id = ? AND revoked_at IS NULL`
  ).get(keyId, accountId);
  if (!row || !row.key_plaintext) {
    return null;
  }
  return row.key_plaintext;
}

export function countActiveApiKeys(accountId) {
  return getDb().prepare(
    `SELECT COUNT(*) AS n FROM api_keys WHERE account_id = ? AND revoked_at IS NULL`
  ).get(accountId)?.n || 0;
}

export function countRoomsForAccount(accountId) {
  return getDb().prepare(
    `SELECT COUNT(*) AS n FROM rooms WHERE account_id = ?`
  ).get(accountId)?.n || 0;
}

export function countDockRoomsForAccount(accountId) {
  return getDb().prepare(
    `SELECT COUNT(*) AS n FROM rooms WHERE account_id = ? AND COALESCE(kind, 'dock') = 'dock'`
  ).get(accountId)?.n || 0;
}

export function countImpromptuRoomsForAccount(accountId) {
  return getDb().prepare(
    `SELECT COUNT(*) AS n FROM rooms WHERE account_id = ? AND kind = 'impromptu'`
  ).get(accountId)?.n || 0;
}

/** Create a dockless scoring table (no OBS Dock Key / room_docks row). */
export function createImpromptuRoom(accountId, label = 'Ad-hoc Table') {
  if (!accountId) return null;
  const roomId = uuidv4();
  const roomLabel = String(label || 'Ad-hoc Table').trim().slice(0, 60) || 'Ad-hoc Table';
  const database = getDb();
  database.prepare(
    `INSERT INTO rooms (id, account_id, label, kind) VALUES (?, ?, ?, 'impromptu')`
  ).run(roomId, accountId, roomLabel);
  database.prepare(
    `INSERT INTO room_sessions (room_id, session_id, state, updated_at)
     VALUES (?, NULL, '{}', datetime('now'))`
  ).run(roomId);
  return getRoom(roomId);
}

export function revokeApiKey(keyId, accountId) {
  const result = getDb().prepare(
    `UPDATE api_keys SET revoked_at = datetime('now')
     WHERE id = ? AND account_id = ? AND revoked_at IS NULL`
  ).run(keyId, accountId);
  return result.changes > 0;
}

/** Revoke every active Dock Key for an account. Returns revoked key ids. */
export function revokeAllApiKeysForAccount(accountId) {
  const keys = getDb().prepare(
    `SELECT id FROM api_keys WHERE account_id = ? AND revoked_at IS NULL`
  ).all(accountId);
  if (!keys.length) return [];
  getDb().prepare(
    `UPDATE api_keys SET revoked_at = datetime('now')
     WHERE account_id = ? AND revoked_at IS NULL`
  ).run(accountId);
  return keys.map((k) => k.id);
}

export function listGuestTokensForAccount(accountId) {
  return getDb().prepare(
    `SELECT g.token, g.room_id, g.label, g.created_at, r.label AS room_label
     FROM room_guest_tokens g
     JOIN rooms r ON r.id = g.room_id
     WHERE g.account_id = ? AND g.revoked_at IS NULL
     ORDER BY g.created_at DESC`
  ).all(accountId);
}

export function listGuestTokensForRoom(roomId, accountId) {
  return getDb().prepare(
    `SELECT g.token, g.room_id, g.label, g.created_at, r.label AS room_label
     FROM room_guest_tokens g
     JOIN rooms r ON r.id = g.room_id
     WHERE g.account_id = ? AND g.room_id = ? AND g.revoked_at IS NULL
     ORDER BY g.created_at DESC`
  ).all(accountId, roomId);
}

export function invalidateAllSessions(accountId) {
  getDb().prepare(
    `UPDATE accounts
     SET sessions_invalid_after = datetime('now'),
         session_epoch = COALESCE(session_epoch, 1) + 1
     WHERE id = ?`
  ).run(accountId);
  return getAccountById(accountId);
}

const ADMIN_ACCOUNT_SELECT = `
  SELECT a.id, a.auth_user_id, a.email, a.created_at, a.subscription_status, a.subscription_tier,
         a.trial_ends_at, a.stripe_customer_id, a.stripe_subscription_id, a.simulated_plan,
         a.cancel_at_period_end, a.access_ends_at, a.subscription_started_at, a.last_login_at,
         a.session_epoch, a.sessions_invalid_after, a.deletion_status,
         a.deletion_started_at, a.deletion_error,
         (SELECT COUNT(*) FROM api_keys ak WHERE ak.account_id = a.id AND ak.revoked_at IS NULL) AS api_key_count,
         (SELECT COUNT(*) FROM rooms r WHERE r.account_id = a.id) AS room_count,
         (SELECT COUNT(*) FROM rooms r WHERE r.account_id = a.id AND COALESCE(r.kind, 'dock') = 'dock') AS dock_room_count,
         (SELECT COUNT(*) FROM rooms r WHERE r.account_id = a.id AND r.kind = 'impromptu') AS impromptu_room_count,
         (SELECT COUNT(*) FROM room_guest_tokens g WHERE g.account_id = a.id AND g.revoked_at IS NULL) AS guest_link_count,
         -- Aggregate MAX (not scalar MAX(a,b)): scalar returns NULL if either arg is NULL,
         -- which blanked admin last_activity after room prune removed room_docks.
         (SELECT MAX(ts) FROM (
            SELECT MAX(d.last_seen_at) AS ts FROM room_docks d WHERE d.account_id = a.id
            UNION ALL
            SELECT MAX(ak.last_seen_at) AS ts FROM api_keys ak WHERE ak.account_id = a.id
          )) AS last_dock_seen_at,
         CASE
           WHEN COALESCE(
             (SELECT MAX(d.last_seen_at) FROM room_docks d
               WHERE d.account_id = a.id
                 AND d.client_version IS NOT NULL AND TRIM(d.client_version) != ''),
             ''
           ) >= COALESCE(
             (SELECT MAX(ak.last_seen_at) FROM api_keys ak
               WHERE ak.account_id = a.id
                 AND ak.last_client_version IS NOT NULL AND TRIM(ak.last_client_version) != ''),
             ''
           )
           THEN (
             SELECT d.client_version FROM room_docks d
              WHERE d.account_id = a.id
                AND d.client_version IS NOT NULL AND TRIM(d.client_version) != ''
              ORDER BY d.last_seen_at DESC LIMIT 1
           )
           ELSE (
             SELECT ak.last_client_version FROM api_keys ak
              WHERE ak.account_id = a.id
                AND ak.last_client_version IS NOT NULL AND TRIM(ak.last_client_version) != ''
              ORDER BY ak.last_seen_at DESC LIMIT 1
           )
         END AS dock_client_version
  FROM accounts a
`;

export function listAccountsForAdmin({ q = '', limit = 100 } = {}) {
  const database = getDb();
  const cap = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
  const needle = String(q || '').trim().toLowerCase();
  const rows = needle
    ? database.prepare(
      `${ADMIN_ACCOUNT_SELECT}
       WHERE lower(a.email) LIKE ?
       ORDER BY a.created_at DESC
       LIMIT ?`
    ).all(`%${needle}%`, cap)
    : database.prepare(
      `${ADMIN_ACCOUNT_SELECT}
       ORDER BY a.created_at DESC
       LIMIT ?`
    ).all(cap);
  return rows.map(mapAdminAccountRow);
}

function mapAdminAccountRow(row) {
  const account = {
    id: row.id,
    auth_user_id: row.auth_user_id || null,
    email: row.email,
    created_at: row.created_at,
    subscription_status: row.subscription_status,
    subscription_tier: row.subscription_tier,
    trial_ends_at: row.trial_ends_at || null,
    stripe_customer_id: row.stripe_customer_id || null,
    stripe_subscription_id: row.stripe_subscription_id || null,
    simulated_plan: row.simulated_plan || null,
    cancel_at_period_end: !!Number(row.cancel_at_period_end),
    access_ends_at: row.access_ends_at || null,
    subscription_started_at: row.subscription_started_at || null,
    last_login_at: row.last_login_at || null,
    deletion_status: row.deletion_status || 'active',
    deletion_started_at: row.deletion_started_at || null,
    deletion_error: row.deletion_error || null,
    session_epoch: row.session_epoch,
    sessions_invalid_after: row.sessions_invalid_after || null,
    api_key_count: Number(row.api_key_count) || 0,
    room_count: Number(row.room_count) || 0,
    dock_room_count: Number(row.dock_room_count) || 0,
    impromptu_room_count: Number(row.impromptu_room_count) || 0,
    guest_link_count: Number(row.guest_link_count) || 0,
    last_activity_at: row.last_dock_seen_at || null,
    dock_client_version: row.dock_client_version ? String(row.dock_client_version).trim() : null,
  };
  return {
    ...account,
    is_platform_admin: isPlatformAdmin(account),
  };
}

export function getAccountAdminDetail(accountId) {
  const database = getDb();
  const row = database.prepare(
    `${ADMIN_ACCOUNT_SELECT} WHERE a.id = ?`
  ).get(accountId);
  if (!row) return null;
  const account = mapAdminAccountRow(row);
  const rooms = database.prepare(
    `SELECT r.id, r.label, r.kind, r.created_at,
            d.api_key_id, d.label AS dock_label, d.last_seen_at, d.client_version AS dock_client_version,
            (SELECT COUNT(*) FROM room_guest_tokens g
             WHERE g.room_id = r.id AND g.revoked_at IS NULL) AS guest_link_count
     FROM rooms r
     LEFT JOIN room_docks d ON d.room_id = r.id
     WHERE r.account_id = ?
     ORDER BY CASE WHEN r.kind = 'impromptu' THEN 1 ELSE 0 END, r.created_at`
  ).all(accountId).map((r) => {
    const kind = r.kind === 'impromptu' ? 'impromptu' : 'dock';
    return {
      id: r.id,
      label: r.label,
      kind,
      created_at: r.created_at,
      api_key_id: r.api_key_id || null,
      dock_label: kind === 'impromptu'
        ? (r.label || 'Ad-hoc Table')
        : (r.dock_label || null),
      last_seen_at: r.last_seen_at || null,
      dock_client_version: r.dock_client_version ? String(r.dock_client_version).trim() : null,
      guest_link_count: Number(r.guest_link_count) || 0,
    };
  });
  const apiKeys = getApiKeysForAccount(accountId);
  return {
    ...account,
    rooms,
    api_keys: apiKeys,
  };
}

/** Set or clear admin complimentary access end time (ISO / SQLite datetime string, or null). */
export function setAccountTrialEndsAt(accountId, trialEndsAt) {
  const existing = getAccountById(accountId);
  if (!existing) return null;
  getDb().prepare(
    `UPDATE accounts SET trial_ends_at = ? WHERE id = ?`
  ).run(trialEndsAt || null, accountId);
  return getAccountById(accountId);
}

/** Grant complimentary access: end date + quota tier (does not touch Stripe status). */
export function setAccountComplimentaryAccess(accountId, { trialEndsAt, subscriptionTier } = {}) {
  const existing = getAccountById(accountId);
  if (!existing) return null;
  const tier = subscriptionTier != null ? String(subscriptionTier) : existing.subscription_tier;
  getDb().prepare(
    `UPDATE accounts SET trial_ends_at = ?, subscription_tier = ? WHERE id = ?`
  ).run(trialEndsAt || null, tier, accountId);
  return getAccountById(accountId);
}

/** List accounts that still have a complimentary end timestamp set (may be active or expired). */
export function listAccountsWithComplimentaryEndSet() {
  return getDb().prepare(
    `SELECT id, email, subscription_status, subscription_tier, trial_ends_at,
            stripe_customer_id, stripe_subscription_id
     FROM accounts
     WHERE trial_ends_at IS NOT NULL AND TRIM(trial_ends_at) != ''`
  ).all().map((row) => ({
    ...row,
    trial_ends_at: row.trial_ends_at || null,
  }));
}

/**
 * Revoke complimentary access. If subscription is still inactive, reset tier to streamer.
 */
export function clearAccountComplimentaryAccess(accountId) {
  const existing = getAccountById(accountId);
  if (!existing) return null;
  const status = String(existing.subscription_status || '').toLowerCase();
  const resetTier = status === 'inactive' || status === '';
  if (resetTier) {
    getDb().prepare(
      `UPDATE accounts SET trial_ends_at = NULL, subscription_tier = 'streamer' WHERE id = ?`
    ).run(accountId);
  } else {
    getDb().prepare(
      `UPDATE accounts SET trial_ends_at = NULL WHERE id = ?`
    ).run(accountId);
  }
  return getAccountById(accountId);
}

/**
 * Platform-admin simulated plan (quota testing).
 * Store null / 'unrestricted' for unlimited; otherwise a catalog tier id.
 */
export function setAccountSimulatedPlan(accountId, tier) {
  const existing = getAccountById(accountId);
  if (!existing) return null;
  const raw = String(tier || '').trim().toLowerCase();
  const value = !raw || raw === 'unrestricted' || raw === 'platform_admin' ? null : raw;
  getDb().prepare(
    `UPDATE accounts SET simulated_plan = ? WHERE id = ?`
  ).run(value, accountId);
  return getAccountById(accountId);
}

export function insertMatchEvent({ accountId, roomId, sessionId, eventType, payload, sourceClient, apiKeyId }) {
  if (!accountId) {
    throw new Error('accountId is required to insert match events');
  }
  const id = uuidv4();
  getDb().prepare(
    `INSERT INTO match_events (id, account_id, room_id, session_id, event_type, payload, source_client, api_key_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    accountId,
    roomId || null,
    sessionId || null,
    eventType,
    JSON.stringify(payload || {}),
    sourceClient || null,
    apiKeyId || null
  );
  return id;
}

export function getMatchEvents(roomId, limit = 100) {
  return getDb().prepare(
    `SELECT * FROM match_events WHERE room_id = ? ORDER BY created_at DESC LIMIT ?`
  ).all(roomId, limit).map((row) => ({
    ...row,
    payload: JSON.parse(row.payload || '{}'),
  }));
}

/** Newest session:end for this room whose payload/session matches matchKey. */
export function findMatchingSessionEnd(roomId, matchKey) {
  if (!roomId || !matchKey) return null;
  const key = String(matchKey);
  for (const row of getMatchEvents(roomId, 100)) {
    if (row.event_type !== 'session:end') continue;
    const payload = row.payload || {};
    const keys = [row.session_id, payload.sessionId, payload.matchId]
      .filter(Boolean)
      .map(String);
    if (keys.includes(key)) return row;
  }
  return null;
}

/** Newest session:start for this room whose payload/session matches matchKey. */
export function findMatchingSessionStart(roomId, matchKey) {
  if (!roomId || !matchKey) return null;
  const key = String(matchKey);
  for (const row of getMatchEvents(roomId, 100)) {
    if (row.event_type !== 'session:start') continue;
    const payload = row.payload || {};
    const keys = [row.session_id, payload.sessionId, payload.matchId]
      .filter(Boolean)
      .map(String);
    if (keys.includes(key)) return row;
  }
  return null;
}

/**
 * Undo completion: delete only session:end for matchKey, keep session:start,
 * and restore the room's live session id so the match shows Live again.
 */
export function reopenRoomMatchSession(roomId, matchKey) {
  if (!roomId || !matchKey) {
    return { deleted: 0, sessionId: null };
  }
  const key = String(matchKey);
  const end = findMatchingSessionEnd(roomId, key);
  let deleted = 0;
  if (end) {
    deleted = deleteMatchEvents([end.id]);
  }
  const start = findMatchingSessionStart(roomId, key);
  const startPayload = (start && start.payload) || {};
  const sessionId = String(
    (start && start.session_id) ||
    startPayload.sessionId ||
    startPayload.matchId ||
    key
  );
  setRoomSessionId(roomId, sessionId);
  return { deleted, sessionId, startId: start ? start.id : null };
}

/** Newest session start/end events for an account (then reversed for pairing). */
export function getAccountSessionEvents(accountId, limit = 5000) {
  const cap = Math.min(Math.max(parseInt(limit, 10) || 5000, 1), 10000);
  return getDb().prepare(
    `SELECT e.id, e.account_id, e.room_id, e.session_id, e.event_type, e.payload, e.created_at,
            e.api_key_id,
            r.label AS room_label,
            d.instance_key, d.label AS dock_label
     FROM match_events e
     LEFT JOIN rooms r ON r.id = e.room_id
     LEFT JOIN room_docks d ON d.room_id = e.room_id
     WHERE e.account_id = ?
       AND e.event_type IN ('session:start', 'session:end')
     ORDER BY e.created_at DESC, e.rowid DESC
     LIMIT ?`
  ).all(accountId, cap).map((row) => ({
    ...row,
    payload: JSON.parse(row.payload || '{}'),
  }));
}

export function getMatchEventById(id) {
  if (!id) return null;
  const row = getDb().prepare('SELECT * FROM match_events WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, payload: JSON.parse(row.payload || '{}') };
}

export function updateMatchEvent(id, { payload, createdAt } = {}) {
  if (createdAt) {
    getDb().prepare(
      'UPDATE match_events SET payload = ?, created_at = ? WHERE id = ?'
    ).run(JSON.stringify(payload || {}), createdAt, id);
  } else {
    getDb().prepare(
      'UPDATE match_events SET payload = ? WHERE id = ?'
    ).run(JSON.stringify(payload || {}), id);
  }
}

export function deleteMatchEvents(ids) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return 0;
  const stmt = getDb().prepare('DELETE FROM match_events WHERE id = ?');
  const tx = getDb().transaction((eventIds) => {
    let n = 0;
    for (const eventId of eventIds) {
      n += stmt.run(eventId).changes;
    }
    return n;
  });
  return tx(list);
}

/**
 * Delete session:start / session:end rows for a room that belong to one match/session key.
 * Used when Clear Game discards an in-progress cloud match (do not leave "active" history).
 *
 * When matchKey is provided: delete only events that match that key (never fall back).
 * When matchKey is omitted: delete the newest unpaired session:start for this room.
 */
export function discardRoomSessionEvents(roomId, matchKey) {
  if (!roomId) return 0;
  const key = matchKey ? String(matchKey) : '';
  const rows = getDb().prepare(
    `SELECT id, session_id, event_type, payload
     FROM match_events
     WHERE room_id = ?
       AND event_type IN ('session:start', 'session:end')
     ORDER BY created_at DESC
     LIMIT 200`
  ).all(roomId);

  function payloadOf(row) {
    try {
      return JSON.parse(row.payload || '{}') || {};
    } catch (_) {
      return {};
    }
  }

  function rowKeys(row) {
    const payload = payloadOf(row);
    return [
      row.session_id,
      payload.sessionId,
      payload.matchId,
    ].filter(Boolean).map(String);
  }

  // Explicit key: only delete matching open (unpaired) starts — never wipe a
  // completed start+end pair (undo_to_start after a finished race).
  if (key) {
    const matching = [];
    let hasEnd = false;
    for (const row of rows) {
      if (!rowKeys(row).includes(key)) continue;
      matching.push(row);
      if (row.event_type === 'session:end') hasEnd = true;
    }
    if (hasEnd) {
      return 0;
    }
    return deleteMatchEvents(matching.map((row) => row.id));
  }

  // No key: drop the newest unpaired session:start for this room.
  const ended = new Set();
  const starts = [];
  for (const row of rows) {
    const payload = payloadOf(row);
    if (row.event_type === 'session:end') {
      const endKey = String(payload.matchId || payload.sessionId || row.session_id || '');
      if (endKey) ended.add(endKey);
      continue;
    }
    starts.push({ row, payload });
  }
  for (const { row, payload } of starts) {
    const startKey = String(payload.sessionId || payload.matchId || row.session_id || '');
    if (startKey && ended.has(startKey)) continue;
    return deleteMatchEvents([row.id]);
  }

  return 0;
}

export function upsertLiveStream(roomId, streamUrl, state) {
  getDb().prepare(
    `INSERT INTO live_streams (room_id, stream_url, state, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(room_id) DO UPDATE SET stream_url = excluded.stream_url, state = excluded.state, updated_at = datetime('now')`
  ).run(roomId, streamUrl || null, JSON.stringify(state || {}));
}

export function deleteLiveStream(roomId) {
  getDb().prepare('DELETE FROM live_streams WHERE room_id = ?').run(roomId);
}

export function getActiveLiveStreams(maxAgeMinutes = 30) {
  return getDb().prepare(
    `SELECT ls.*, r.label as room_label, r.account_id
     FROM live_streams ls
     JOIN rooms r ON r.id = ls.room_id
     WHERE datetime(ls.updated_at) > datetime('now', ?)
     ORDER BY ls.updated_at DESC`
  ).all(`-${maxAgeMinutes} minutes`).map((row) => {
    const state = JSON.parse(row.state || '{}');
    if (!state.streamPromotionListed) return null;
    return {
      ...row,
      state,
      stream_url: row.stream_url,
    };
  }).filter(Boolean);
}

export function getRoomSessionState(roomId) {
  const row = getDb().prepare('SELECT * FROM room_sessions WHERE room_id = ?').get(roomId);
  if (!row) return { sessionId: null, state: {} };
  return { sessionId: row.session_id, state: JSON.parse(row.state || '{}') };
}

export function setRoomSessionState(roomId, sessionId, state) {
  getDb().prepare(
    `INSERT INTO room_sessions (room_id, session_id, state, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(room_id) DO UPDATE SET session_id = excluded.session_id, state = excluded.state, updated_at = datetime('now')`
  ).run(roomId, sessionId || null, JSON.stringify(state || {}));
}

export function setRoomSessionId(roomId, sessionId) {
  const existing = getRoomSessionState(roomId);
  setRoomSessionState(roomId, sessionId, existing.state);
}

function defaultInstanceLabel(instanceKey) {
  if (!instanceKey || instanceKey === 'default') return 'Main table';
  return instanceKey.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** One room per OBS Dock Key (api_key_id). instance_key is last-seen metadata only. */
export function peekRoomDockByApiKey(apiKeyId) {
  if (!apiKeyId) return null;
  return getDb().prepare(
    'SELECT * FROM room_docks WHERE api_key_id = ?'
  ).get(apiKeyId) || null;
}

function normalizeDockClientVersion(clientVersion) {
  if (clientVersion == null) return null;
  return String(clientVersion).trim().slice(0, 40) || null;
}

/**
 * One room per Dock Key under an account.
 * Callers must enforce room quotas before create (see room-hub).
 */
export function ensureRoomForApiKey(accountId, apiKeyId, { instanceKey, label, clientVersion } = {}) {
  if (!accountId || !apiKeyId) return null;
  const database = getDb();
  const key = (instanceKey || 'default').trim() || 'default';
  const keyLabel = connectionLabelForApiKey(apiKeyId);
  const resolvedLabel = keyLabel || label || null;
  const version = normalizeDockClientVersion(clientVersion);
  let row = peekRoomDockByApiKey(apiKeyId);
  if (row) {
    if (row.account_id !== accountId) {
      return null;
    }
    database.prepare(
      `UPDATE room_docks SET last_seen_at = datetime('now'),
        instance_key = ?,
        label = COALESCE(?, label),
        client_version = COALESCE(?, client_version)
       WHERE api_key_id = ?`
    ).run(key, resolvedLabel, version, apiKeyId);
    touchApiKeyLastSeen(apiKeyId, version);
    if (resolvedLabel) {
      database.prepare('UPDATE rooms SET label = ? WHERE id = ?').run(resolvedLabel, row.room_id);
    }
    return getRoom(row.room_id);
  }

  const roomId = uuidv4();
  const roomLabel = resolvedLabel || defaultInstanceLabel(key);
  database.prepare(
    `INSERT INTO rooms (id, account_id, label, kind) VALUES (?, ?, ?, 'dock')`
  ).run(roomId, accountId, roomLabel);
  database.prepare(
    `INSERT INTO room_docks (room_id, account_id, api_key_id, instance_key, label, client_version, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
  ).run(roomId, accountId, apiKeyId, key, roomLabel, version);
  touchApiKeyLastSeen(apiKeyId, version);
  return getRoom(roomId);
}

/** Persist label sync when a dock key is known for a room (reconnect backfill). */
export function setRoomDockApiKey(roomId, apiKeyId) {
  if (!roomId || !apiKeyId) return false;
  const label = connectionLabelForApiKey(apiKeyId);
  const database = getDb();
  const byKey = peekRoomDockByApiKey(apiKeyId);
  if (byKey && byKey.room_id !== roomId) {
    // Key already owns another room — do not reassign.
    return false;
  }
  const dock = database.prepare('SELECT * FROM room_docks WHERE room_id = ?').get(roomId);
  if (!dock) return false;
  database.prepare(
    `UPDATE room_docks SET api_key_id = ?, label = COALESCE(?, label), last_seen_at = datetime('now')
     WHERE room_id = ?`
  ).run(apiKeyId, label, roomId);
  if (label) {
    database.prepare('UPDATE rooms SET label = ? WHERE id = ?').run(label, roomId);
  }
  return true;
}

export function touchApiKeyLastSeen(apiKeyId, clientVersion) {
  if (!apiKeyId) return;
  const version = normalizeDockClientVersion(clientVersion);
  getDb().prepare(
    `UPDATE api_keys SET last_seen_at = datetime('now'),
      last_client_version = COALESCE(?, last_client_version)
     WHERE id = ?`
  ).run(version, apiKeyId);
}

export function touchRoomDockByApiKey(apiKeyId, instanceKey, clientVersion) {
  if (!apiKeyId) return;
  const key = (instanceKey || 'default').trim() || 'default';
  const version = normalizeDockClientVersion(clientVersion);
  getDb().prepare(
    `UPDATE room_docks SET last_seen_at = datetime('now'),
      instance_key = ?,
      client_version = COALESCE(?, client_version)
     WHERE api_key_id = ?`
  ).run(key, version, apiKeyId);
  touchApiKeyLastSeen(apiKeyId, version);
}

export function getRoomsWithLiveState(accountId) {
  const rooms = getRoomsForAccount(accountId);
  return rooms.map((room) => {
    const kind = room.kind === 'impromptu' ? 'impromptu' : 'dock';
    const dock = getDb().prepare('SELECT * FROM room_docks WHERE room_id = ?').get(room.id);
    const session = getRoomSessionState(room.id);
    const apiKey = dock?.api_key_id ? getApiKeyById(dock.api_key_id) : null;
    const apiKeyLabel = apiKey?.label || null;
    const connectionLabel = kind === 'impromptu'
      ? (room.label && room.label !== 'Default Room' ? room.label : 'Ad-hoc Table')
      : (apiKeyLabel
        || (dock?.label && dock.label !== 'Main table' && dock.label !== 'Default Room' && dock.label !== 'Table'
          ? dock.label
          : null)
        || (room.label && room.label !== 'Main table' && room.label !== 'Default Room'
          ? room.label
          : null)
        || 'Unassigned connection');
    return {
      ...room,
      kind,
      instance_key: dock?.instance_key || null,
      dock_label: connectionLabel,
      api_key_id: dock?.api_key_id || null,
      api_key_label: apiKeyLabel,
      last_seen_at: dock?.last_seen_at || null,
      dock_client_version: dock?.client_version ? String(dock.client_version).trim() : null,
      guest_link_count: countActiveGuestTokensForRoom(room.id),
      live_state: session.state || {},
      updated_at: getDb().prepare('SELECT updated_at FROM room_sessions WHERE room_id = ?').get(room.id)?.updated_at || null,
    };
  });
}

export function createGuestToken(roomId, accountId, label = 'Guest scorer') {
  const token = generateApiKeyPlaintext() + generateApiKeyPlaintext();
  getDb().prepare(
    `INSERT INTO room_guest_tokens (token, room_id, account_id, label) VALUES (?, ?, ?, ?)`
  ).run(token, roomId, accountId, label);
  return token;
}

export function findDefaultDockOwnerGuestToken(roomId, accountId) {
  if (!roomId || !accountId) return null;
  return getDb().prepare(
    `SELECT * FROM room_guest_tokens
     WHERE room_id = ? AND account_id = ? AND revoked_at IS NULL AND label = ?
     ORDER BY created_at ASC
     LIMIT 1`
  ).get(roomId, accountId, OBS_DOCK_OWNER_GUEST_LABEL) || null;
}

export function isDefaultDockOwnerGuestToken(row) {
  return !!(row && String(row.label || '') === OBS_DOCK_OWNER_GUEST_LABEL);
}

/** One built-in guest scorer QR per table. Recreated after revoke-all. */
export function ensureDefaultDockOwnerGuestToken(roomId, accountId) {
  if (!roomId || !accountId) return null;
  const existing = findDefaultDockOwnerGuestToken(roomId, accountId);
  if (existing) return existing;
  const token = createGuestToken(roomId, accountId, OBS_DOCK_OWNER_GUEST_LABEL);
  return findGuestToken(token);
}

export function getRoomIdForApiKey(apiKeyId) {
  if (!apiKeyId) return null;
  const row = getDb().prepare(
    `SELECT room_id FROM room_docks WHERE api_key_id = ? LIMIT 1`
  ).get(apiKeyId);
  return row?.room_id || null;
}

export function findGuestToken(token) {
  if (!token) return null;
  return getDb().prepare(
    `SELECT * FROM room_guest_tokens WHERE token = ? AND revoked_at IS NULL`
  ).get(token);
}

export function revokeGuestToken(token, accountId) {
  getDb().prepare(
    `UPDATE room_guest_tokens SET revoked_at = datetime('now') WHERE token = ? AND account_id = ?`
  ).run(token, accountId);
}

export function revokeAllGuestTokens(accountId) {
  const result = getDb().prepare(
    `UPDATE room_guest_tokens SET revoked_at = datetime('now')
     WHERE account_id = ? AND revoked_at IS NULL`
  ).run(accountId);
  return result.changes;
}

/**
 * Upsert a roster player by UUID (preferred) or find/create by display name.
 * Returns the player id, or null if skipped.
 */
export function upsertAccountPlayer(accountId, name, playerId = null) {
  if (!accountId) return null;
  const display = truncatePlayerName(name);
  const normalized = normalizePlayerName(display);
  if (!normalized) return null;
  const database = getDb();

  if (playerId) {
    const existing = database.prepare(
      'SELECT id, account_id FROM account_players WHERE id = ?'
    ).get(playerId);
    if (existing && existing.account_id !== accountId) {
      return null;
    }
    database.prepare(
      `INSERT INTO account_players (id, account_id, name, name_normalized, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         name_normalized = excluded.name_normalized,
         last_seen_at = datetime('now')`
    ).run(playerId, accountId, display, normalized);
    return playerId;
  }

  const byName = database.prepare(
    `SELECT id FROM account_players
     WHERE account_id = ? AND name_normalized = ?
     ORDER BY last_seen_at DESC
     LIMIT 1`
  ).get(accountId, normalized);
  if (byName?.id) {
    database.prepare(
      `UPDATE account_players
       SET name = ?, last_seen_at = datetime('now')
       WHERE id = ?`
    ).run(display, byName.id);
    return byName.id;
  }

  const id = uuidv4();
  database.prepare(
    `INSERT INTO account_players (id, account_id, name, name_normalized, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`
  ).run(id, accountId, display, normalized);
  return id;
}

/** Always create a distinct roster identity, even when the display name exists. */
export function createAccountPlayer(accountId, name) {
  if (!accountId) return null;
  const display = truncatePlayerName(name);
  const normalized = normalizePlayerName(display);
  if (!normalized) return null;
  const id = uuidv4();
  getDb().prepare(
    `INSERT INTO account_players (id, account_id, name, name_normalized, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`
  ).run(id, accountId, display, normalized);
  return getAccountPlayer(accountId, id);
}

export function getAccountPlayer(accountId, playerId) {
  if (!accountId || !playerId) return null;
  return getDb().prepare(
    'SELECT id, account_id, name, name_normalized, created_at, last_seen_at FROM account_players WHERE id = ? AND account_id = ?'
  ).get(playerId, accountId) || null;
}

/** Lookup roster player by global UUID (public player pages). */
export function getAccountPlayerById(playerId) {
  const id = String(playerId || '').trim();
  if (!id) return null;
  return getDb().prepare(
    'SELECT id, account_id, name, name_normalized, created_at, last_seen_at FROM account_players WHERE id = ?'
  ).get(id) || null;
}

function ensureLeaderboardSharesTable(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS leaderboard_shares (
      token TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      event_query TEXT NOT NULL DEFAULT '',
      date_from TEXT,
      date_to TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_leaderboard_shares_account ON leaderboard_shares(account_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_leaderboard_shares_scope
      ON leaderboard_shares(account_id, event_query, ifnull(date_from, ''), ifnull(date_to, ''));
  `);
}

function mapLeaderboardShareRow(row) {
  if (!row) return null;
  return {
    token: row.token,
    account_id: row.account_id,
    event_query: row.event_query || '',
    date_from: row.date_from || null,
    date_to: row.date_to || null,
    created_at: row.created_at || null,
  };
}

export function getLeaderboardShare(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  return mapLeaderboardShareRow(
    getDb().prepare('SELECT * FROM leaderboard_shares WHERE token = ?').get(t)
  );
}

/**
 * Create or reuse a share for the same account + event/date scope.
 * @returns {{ token: string, created: boolean } | null}
 */
export function upsertLeaderboardShare(accountId, { eventQuery = '', dateFrom = null, dateTo = null } = {}) {
  if (!accountId) return null;
  const event_query = String(eventQuery || '').trim().slice(0, 60);
  const date_from = dateFrom ? String(dateFrom).trim() : null;
  const date_to = dateTo ? String(dateTo).trim() : null;
  const existing = getDb().prepare(
    `SELECT * FROM leaderboard_shares
     WHERE account_id = ?
       AND event_query = ?
       AND ifnull(date_from, '') = ifnull(?, '')
       AND ifnull(date_to, '') = ifnull(?, '')
     LIMIT 1`
  ).get(accountId, event_query, date_from, date_to);
  if (existing) {
    return { token: existing.token, created: false, share: mapLeaderboardShareRow(existing) };
  }
  const token = `lb_${generateApiKeyPlaintext()}`;
  getDb().prepare(
    `INSERT INTO leaderboard_shares (token, account_id, event_query, date_from, date_to)
     VALUES (?, ?, ?, ?, ?)`
  ).run(token, accountId, event_query, date_from, date_to);
  return { token, created: true, share: getLeaderboardShare(token) };
}

/** Full account roster (including players with no recorded matches). */
export function listAccountPlayers(accountId) {
  if (!accountId) return [];
  seedAccountPlayersFromSessions(accountId);
  return getDb().prepare(
    `SELECT id, name, created_at, last_seen_at FROM account_players
     WHERE account_id = ?
     ORDER BY name COLLATE NOCASE ASC`
  ).all(accountId);
}

export function upsertAccountPlayersFromState(accountId, state) {
  if (!accountId || !state || typeof state !== 'object') return;
  // Name-only state must not create roster rows — that raced with client UUIDs from
  // typing/blur and produced duplicate same-name identities. Create only when a
  // player id is bound (explicit Create / selected roster player) or via session:start.
  touchAccountPlayerFromState(accountId, state.player1Name, state.player1Id || null);
  touchAccountPlayerFromState(accountId, state.player2Name, state.player2Id || null);
}

/** Update/create when id is known; name-only only refreshes an existing roster row. */
function touchAccountPlayerFromState(accountId, name, playerId) {
  if (!accountId) return;
  const display = truncatePlayerName(name);
  const normalized = normalizePlayerName(display);
  if (!normalized) return;
  if (playerId) {
    upsertAccountPlayer(accountId, display, playerId);
    return;
  }
  const byName = getDb().prepare(
    `SELECT id FROM account_players
     WHERE account_id = ? AND name_normalized = ?
     ORDER BY last_seen_at DESC
     LIMIT 1`
  ).get(accountId, normalized);
  if (byName?.id) {
    getDb().prepare(
      `UPDATE account_players
       SET name = ?, last_seen_at = datetime('now')
       WHERE id = ?`
    ).run(display, byName.id);
  }
}

/** Seed roster from saved room session state when table is still empty. */
export function seedAccountPlayersFromSessions(accountId) {
  const count = getDb().prepare(
    'SELECT COUNT(*) AS n FROM account_players WHERE account_id = ?'
  ).get(accountId)?.n || 0;
  if (count > 0) return;
  for (const room of getRoomsForAccount(accountId)) {
    const { state } = getRoomSessionState(room.id);
    upsertAccountPlayersFromState(accountId, state);
  }
}

export function searchAccountPlayers(accountId, query, limit = 8) {
  seedAccountPlayersFromSessions(accountId);
  syncAccountPlayersFromMatchEvents(accountId);
  const max = Math.min(Math.max(parseInt(limit, 10) || 8, 1), 250);
  const normalized = normalizePlayerName(query);
  if (!normalized) {
    return getDb().prepare(
      `SELECT id, name, created_at, last_seen_at FROM account_players
       WHERE account_id = ?
       ORDER BY last_seen_at DESC, name COLLATE NOCASE ASC
       LIMIT ?`
    ).all(accountId, max);
  }
  const like = `%${normalized}%`;
  return getDb().prepare(
    `SELECT id, name, created_at, last_seen_at FROM account_players
     WHERE account_id = ? AND (name_normalized LIKE ? OR LOWER(name) LIKE ?)
     ORDER BY
       CASE WHEN name_normalized = ? THEN 0 WHEN name_normalized LIKE ? THEN 1 ELSE 2 END,
       last_seen_at DESC,
       name COLLATE NOCASE ASC
     LIMIT ?`
  ).all(accountId, like, like, normalized, `${normalized}%`, max);
}

/** Pull player ids/names from recorded session:start events into the roster.
 *  Assigns UUIDs to name-only payloads (dev greenfield / older fixtures). */
export function syncAccountPlayersFromMatchEvents(accountId) {
  if (!accountId) return;
  const rows = getDb().prepare(
    `SELECT e.id, e.payload
     FROM match_events e
     WHERE e.account_id = ?
       AND e.event_type = 'session:start'`
  ).all(accountId);
  for (const row of rows) {
    let payload = {};
    try {
      payload = JSON.parse(row.payload || '{}');
    } catch {
      payload = {};
    }
    let changed = false;
    if (payload.player1) {
      const id = upsertAccountPlayer(accountId, payload.player1, payload.player1Id || null);
      if (id && payload.player1Id !== id) {
        payload.player1Id = id;
        changed = true;
      }
    }
    if (payload.player2) {
      const id = upsertAccountPlayer(accountId, payload.player2, payload.player2Id || null);
      if (id && payload.player2Id !== id) {
        payload.player2Id = id;
        changed = true;
      }
    }
    if (changed) {
      getDb().prepare(
        `UPDATE match_events SET payload = ? WHERE id = ? AND account_id = ?`
      ).run(JSON.stringify(payload), row.id, accountId);
    }
  }
}

/** Update roster display name for a player UUID. Match payloads are updated separately. */
export function renameAccountPlayerRoster(accountId, playerId, toName) {
  if (!accountId || !playerId) return false;
  const toDisplay = truncatePlayerName(toName);
  const toNorm = normalizePlayerName(toDisplay);
  if (!toNorm) return false;
  const result = getDb().prepare(
    `UPDATE account_players
     SET name = ?, name_normalized = ?, last_seen_at = datetime('now')
     WHERE id = ? AND account_id = ?`
  ).run(toDisplay, toNorm, playerId, accountId);
  return result.changes > 0;
}

/** Remove a player from the account roster. Match events are deleted separately. */
export function deleteAccountPlayerRoster(accountId, playerId) {
  if (!accountId || !playerId) return false;
  const result = getDb().prepare(
    'DELETE FROM account_players WHERE id = ? AND account_id = ?'
  ).run(playerId, accountId);
  return result.changes > 0;
}
