import { v4 as uuidv4 } from 'uuid';
import * as sqlite from '../db/sqlite.js';
import { getAccountStats, preferSessionEnd } from '../stats/account-stats.js';
import { config } from '../config.js';
import {
  assertCanCreateRoom,
  getMaxControlConnections,
  isControlClient,
} from '../quotas.js';
import { permissionsForAuth } from '../lib/dock-roles.js';

/** roomId -> Set<{ ws, client, accountId, sourceId }> */
const rooms = new Map();

/** ws -> connection meta */
const connections = new Map();

/** apiKeyId -> Set<ws> for fast revoke/kick (Option A seats) */
const docksByApiKeyId = new Map();

/** guestToken -> Set<ws> for one-device guest seat checks */
const guestsByToken = new Map();

/** accountId -> Set<ws> for dashboard live table feeds */
const accountDashboards = new Map();

/** accountId -> debounce timer for tables push after state churn */
const tablesNotifyTimers = new Map();

/** roomId -> timeout handle for grace-period cleanup */
const roomCleanupTimers = new Map();

/** roomId -> epoch ms when grace cleanup is due (for debug UI) */
const roomCleanupAfter = new Map();

/** roomIds currently being deleted (skip reschedule on WS close) */
const roomsBeingDeleted = new Set();
const accountsBeingDeleted = new Set();

/** apiKeyId -> last sqlite touch from a dock ping. Avoid a write on every 20s keepalive. */
const dockSeenTouchAt = new Map();
const DOCK_SEEN_TOUCH_MS = 60 * 1000;

function noteDockSeenFromPing(meta) {
  if (!meta || meta.client !== 'dock' || !meta.apiKeyId) return;
  const now = Date.now();
  const previous = dockSeenTouchAt.get(meta.apiKeyId) || 0;
  if (now - previous < DOCK_SEEN_TOUCH_MS) return;
  dockSeenTouchAt.set(meta.apiKeyId, now);
  try {
    sqlite.touchRoomDockByApiKey(
      meta.apiKeyId,
      meta.instanceKey || 'default',
      meta.clientVersion,
    );
  } catch (err) {
    dockSeenTouchAt.delete(meta.apiKeyId);
    console.error('dock ping last-seen update failed', err);
  }
}

/** accountId -> last sqlite touch from a dashboard or phone connection. */
const loginSeenTouchAt = new Map();
const LOGIN_SEEN_TOUCH_MS = 60 * 1000;

function noteLoginSeen(meta, { force = false } = {}) {
  if (!meta || !meta.accountId) return;
  if (meta.client !== 'dashboard' && meta.client !== 'mobile') return;
  const now = Date.now();
  const previous = loginSeenTouchAt.get(meta.accountId) || 0;
  if (!force && now - previous < LOGIN_SEEN_TOUCH_MS) return;
  loginSeenTouchAt.set(meta.accountId, now);
  try {
    sqlite.touchAccountLogin(meta.accountId);
  } catch (err) {
    loginSeenTouchAt.delete(meta.accountId);
    console.error('login last-seen update failed', err);
  }
}

let sweeperTimer = null;

function getRoomClients(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, new Set());
  }
  return rooms.get(roomId);
}

/** Remove a ws from a room client Set without mutating during for-of iteration. */
function removeRoomClientByWs(clients, ws) {
  if (!clients || !ws) return;
  for (const c of Array.from(clients)) {
    if (c.ws === ws) clients.delete(c);
  }
}

function broadcast(roomId, message, excludeWs = null) {
  const clients = getRoomClients(roomId);
  const data = JSON.stringify(message);
  for (const conn of clients) {
    if (conn.ws !== excludeWs && conn.ws.readyState === 1) {
      conn.ws.send(data);
    }
  }
}

function listClientTypes(roomId) {
  const types = new Set();
  for (const conn of getRoomClients(roomId)) {
    types.add(conn.client);
    if (conn.isAuthority) types.add('authority');
  }
  return [...types];
}

function isImpromptuRoom(roomOrId) {
  const room = typeof roomOrId === 'string' ? sqlite.getRoom(roomOrId) : roomOrId;
  return !!(room && room.kind === 'impromptu');
}

function findRoomAuthority(roomId, excludeWs = null) {
  if (!roomId) return null;
  for (const conn of getRoomClients(roomId)) {
    if (excludeWs && conn.ws === excludeWs) continue;
    if (!conn.isAuthority) continue;
    if (conn.ws.readyState === 1) return conn;
  }
  return null;
}

/** True when an authority client (dock or impromptu mobile owner) is live for scoring. */
export function roomHasConnectedAuthority(roomId) {
  if (!roomId) return false;
  if (roomHasConnectedDock(roomId)) return true;
  return !!findRoomAuthority(roomId);
}

function canClaimImpromptuAuthority(meta, client) {
  if (client !== 'mobile') return false;
  if (meta.guestToken) return false;
  if (meta.platformAdminView) return false;
  // Account JWT/dev owners (not Dock Key remotes) host scoring for dockless tables.
  return meta.authMethod === 'jwt' || meta.authMethod === 'dev';
}

function send(ws, message) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(message));
  }
}

function trackKeyedSocket(index, key, ws) {
  if (!ws || !key) return;
  let set = index.get(key);
  if (!set) {
    set = new Set();
    index.set(key, set);
  }
  set.add(ws);
}

function untrackKeyedSocket(index, key, ws) {
  if (!ws || !key) return;
  const set = index.get(key);
  if (!set) return;
  set.delete(ws);
  if (!set.size) index.delete(key);
}

function findLiveKeyedSocket(index, key, excludeWs, metaMatch) {
  if (!key) return null;
  const set = index.get(key);
  if (set) {
    for (const ws of set) {
      if (excludeWs && ws === excludeWs) continue;
      if (ws.readyState !== 1) continue;
      const meta = connections.get(ws);
      if (meta && (!metaMatch || metaMatch(meta))) return { ws, meta };
    }
  }
  return null;
}

function trackDockApiKey(ws, keyId) {
  trackKeyedSocket(docksByApiKeyId, keyId, ws);
}

function untrackDockApiKey(ws, keyId) {
  untrackKeyedSocket(docksByApiKeyId, keyId, ws);
}

function trackGuestToken(ws, token) {
  trackKeyedSocket(guestsByToken, token, ws);
}

function untrackGuestToken(ws, token) {
  untrackKeyedSocket(guestsByToken, token, ws);
}

function findDockUsingApiKey(keyId, excludeWs = null) {
  const hit = findLiveKeyedSocket(docksByApiKeyId, keyId, excludeWs, (meta) => meta.apiKeyId === keyId);
  if (hit) return hit;
  // Fallback scan (in case index missed an in-flight join)
  for (const [ws, meta] of connections) {
    if (excludeWs && ws === excludeWs) continue;
    if (meta.apiKeyId !== keyId) continue;
    if (ws.readyState === 1) return { ws, meta };
  }
  return null;
}

function findLiveGuestToken(token, excludeWs = null) {
  const hit = findLiveKeyedSocket(
    guestsByToken,
    token,
    excludeWs,
    (meta) => meta.client === 'mobile_guest' && meta.guestToken === token
  );
  if (hit) return hit;
  for (const [ws, meta] of connections) {
    if (excludeWs && ws === excludeWs) continue;
    if (meta.client !== 'mobile_guest' || meta.guestToken !== token) continue;
    if (ws.readyState === 1) return { ws, meta };
  }
  return null;
}

const API_KEY_IN_USE_MESSAGE =
  'This OBS Dock Key is already in use by another dock. Use Take over if this is your dock, or create a new key in Account settings.';

const GUEST_LINK_IN_USE_MESSAGE =
  'This guest link is already in use on another device. Use Take over if this is your device, wait for that session to disconnect, or create a new guest link.';

const SEAT_DISPLACED_MESSAGE =
  'Another session took over this connection. Reconnect if that was unintended.';

function normalizeClientSessionId(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 80) return '';
  return s;
}

function wantsTakeover(msg) {
  return msg?.takeover === true || msg?.takeover === 1 || msg?.takeover === 'true';
}

/** Close a live seat holder so the incoming join can proceed. */
function displaceSeatHolder(holder, code = 'seat_displaced', message = SEAT_DISPLACED_MESSAGE) {
  if (!holder?.ws) return;
  send(holder.ws, { type: 'error', code, message });
  try { holder.ws.close(); } catch (_) { /* ignore */ }
}

/**
 * Resolve one-seat-per-token/key conflict.
 * Same client_session_id → silent reclaim. takeover:true → displace any holder.
 * Otherwise reject (does not kick) for backward compatibility.
 */
function resolveSeatConflict(holder, {
  incomingSessionId = '',
  takeover = false,
  inUseError,
  inUseMessage,
} = {}) {
  if (!holder) return null;
  const holderSession = normalizeClientSessionId(holder.meta?.clientSessionId);
  const incoming = normalizeClientSessionId(incomingSessionId);
  if (takeover || (incoming && holderSession && incoming === holderSession)) {
    displaceSeatHolder(holder);
    return null;
  }
  return { error: inUseError, message: inUseMessage };
}

function apiKeyDockSeatConflict(keyId, incomingWs, opts = {}) {
  if (!keyId) return null;
  return resolveSeatConflict(findDockUsingApiKey(keyId, incomingWs), {
    ...opts,
    incomingSessionId: opts.clientSessionId || '',
    inUseError: 'api_key_in_use',
    inUseMessage: API_KEY_IN_USE_MESSAGE,
  });
}

function guestTokenSessionConflict(token, incomingWs, opts = {}) {
  if (!token) return null;
  return resolveSeatConflict(findLiveGuestToken(token, incomingWs), {
    ...opts,
    incomingSessionId: opts.clientSessionId || '',
    inUseError: 'guest_link_in_use',
    inUseMessage: GUEST_LINK_IN_USE_MESSAGE,
  });
}

function findLiveDockApiKeyId(roomId) {
  if (!roomId) return null;
  for (const [, meta] of connections) {
    if (meta.roomId === roomId && meta.client === 'dock' && meta.apiKeyId) {
      return meta.apiKeyId;
    }
  }
  return null;
}

/** Resolve seat key for a room (DB mapping, else live dock) and backfill DB when possible. */
export function resolveRoomApiKeyId(roomId, existingApiKeyId = null) {
  const liveKeyId = findLiveDockApiKeyId(roomId);
  const keyId = existingApiKeyId || liveKeyId;
  if (liveKeyId && liveKeyId !== existingApiKeyId) {
    sqlite.setRoomDockApiKey(roomId, liveKeyId);
  }
  return keyId || null;
}

function buildDashboardRooms(accountId) {
  return sqlite.getRoomsWithLiveState(accountId).map((room) => {
    const kind = room.kind === 'impromptu' ? 'impromptu' : 'dock';
    const keyId = kind === 'dock' ? resolveRoomApiKeyId(room.id, room.api_key_id) : null;
    const apiKey = keyId ? sqlite.getApiKeyById(keyId) : null;
    const keyLabel = apiKey?.label || room.api_key_label || null;
    const dockConnected = kind === 'dock' ? roomHasConnectedDock(room.id) : false;
    const authorityConnected = roomHasConnectedAuthority(room.id);
    const guestConnected = roomHasConnectedGuest(room.id);
    return {
      ...room,
      kind,
      api_key_id: keyId || null,
      api_key_label: keyLabel,
      dock_label: kind === 'impromptu'
        ? (room.label || 'Ad-hoc Table')
        : (keyLabel || room.dock_label),
      dock_connected: dockConnected,
      authority_connected: authorityConnected,
      guest_connected: guestConnected,
      live: kind === 'impromptu' ? authorityConnected : dockConnected,
      cleanup_after: kind === 'dock' && roomCleanupAfter.get(room.id)
        ? new Date(roomCleanupAfter.get(room.id)).toISOString()
        : null,
    };
  });
}

function addAccountDashboard(accountId, ws) {
  if (!accountDashboards.has(accountId)) accountDashboards.set(accountId, new Set());
  accountDashboards.get(accountId).add(ws);
}

function removeAccountDashboard(accountId, ws) {
  const set = accountDashboards.get(accountId);
  if (!set) return;
  set.delete(ws);
  if (!set.size) accountDashboards.delete(accountId);
}

/** Push full tables snapshot to any open dashboards for this account. */
export function notifyAccountTables(accountId, { immediate = false } = {}) {
  if (!accountId || !accountDashboards.has(accountId)) return;

  const flush = () => {
    tablesNotifyTimers.delete(accountId);
    const set = accountDashboards.get(accountId);
    if (!set || !set.size) return;
    const message = { type: 'tables', rooms: buildDashboardRooms(accountId) };
    for (const ws of set) send(ws, message);
  };

  if (immediate) {
    const pending = tablesNotifyTimers.get(accountId);
    if (pending) clearTimeout(pending);
    flush();
    return;
  }

  if (tablesNotifyTimers.has(accountId)) return;
  tablesNotifyTimers.set(accountId, setTimeout(flush, 250));
}

export function handleConnection(ws) {
  const sourceId = uuidv4();
  connections.set(ws, { roomId: null, client: null, accountId: null, sourceId, apiKeyId: null });

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      send(ws, { type: 'error', code: 'invalid_json', message: 'Invalid JSON' });
      return;
    }

    const meta = connections.get(ws);
    if (!meta) return;

    try {
      await handleMessage(ws, meta, msg);
    } catch (err) {
      console.error('WS message error:', err);
      send(ws, { type: 'error', code: 'server_error', message: err.message || 'Server error' });
    }
  });

  ws.on('close', () => {
    const meta = connections.get(ws);
    if (!meta) return;

    if (meta.apiKeyId) {
      untrackDockApiKey(ws, meta.apiKeyId);
    }
    if (meta.guestToken) {
      untrackGuestToken(ws, meta.guestToken);
    }

    if (meta.client === 'dashboard' && meta.accountId) {
      removeAccountDashboard(meta.accountId, ws);
    }

    if (meta.roomId) {
      const wasDock = meta.client === 'dock';
      const wasAuthority = !!meta.isAuthority;
      const wasGuest = meta.client === 'mobile_guest';
      const accountId = meta.accountId;
      const roomId = meta.roomId;
      const roomKind = meta.roomKind || (isImpromptuRoom(roomId) ? 'impromptu' : 'dock');
      const clients = getRoomClients(roomId);
      removeRoomClientByWs(clients, ws);
      broadcast(roomId, {
        type: 'presence',
        room_id: roomId,
        clients: listClientTypes(roomId),
      });
      if (wasDock && accountId) {
        notifyAccountTables(accountId, { immediate: true });
        if (!roomsBeingDeleted.has(roomId) && !accountsBeingDeleted.has(accountId) && !roomHasConnectedDock(roomId)) {
          scheduleRoomCleanup(roomId);
        }
      } else if (accountId && (wasAuthority || (wasGuest && roomKind === 'impromptu'))) {
        notifyAccountTables(accountId, { immediate: true });
      }
    }
    connections.delete(ws);
  });
}

async function handleMessage(ws, meta, msg) {
  const { authenticateJoin } = await import('./auth.js');

  switch (msg.type) {
    case 'join':
      return handleJoin(ws, meta, msg, authenticateJoin);
    case 'event':
      return handleEvent(ws, meta, msg);
    case 'command':
      return handleCommand(ws, meta, msg);
    case 'state':
      return handleState(ws, meta, msg);
    case 'session':
      return handleSession(ws, meta, msg);
    case 'stats':
      return handleStats(ws, meta, msg);
    case 'disconnect':
      return ws.close();
    case 'ping':
      send(ws, { type: 'pong', ts: new Date().toISOString() });
      noteDockSeenFromPing(meta);
      noteLoginSeen(meta);
      return;
    default:
      send(ws, { type: 'error', code: 'unknown_type', message: `Unknown message type: ${msg.type}` });
  }
}

/** Dock/mobile account stats over WS (avoids browser CORS from file:// OBS docks). */
function handleStats(ws, meta, msg) {
  const requestId = msg.request_id || null;
  if (!meta.accountId) {
    send(ws, { type: 'stats', request_id: requestId, ok: false, error: 'Unauthorized' });
    return;
  }
  if (meta.client === 'mobile_guest') {
    send(ws, { type: 'stats', request_id: requestId, ok: false, error: 'Forbidden' });
    return;
  }
  try {
    const limit = Math.min(Math.max(parseInt(msg.limit || 5000, 10) || 5000, 1), 10000);
    const stats = getAccountStats(meta.accountId, limit);
    const auth = {
      account: { id: meta.accountId },
      authMethod: meta.authMethod || (meta.apiKeyId ? 'api_key' : 'jwt'),
      keyId: meta.apiKeyId || null,
      role: meta.role || null,
    };
    send(ws, {
      type: 'stats',
      request_id: requestId,
      ok: true,
      role: meta.role || null,
      permissions: permissionsForAuth(auth),
      ...stats,
    });
  } catch (err) {
    send(ws, {
      type: 'stats',
      request_id: requestId,
      ok: false,
      error: err?.message || 'Stats failed',
    });
  }
}

/** Commands allowed for guest scorer links (no names or replay). */
const GUEST_ALLOWED_COMMANDS = new Set([
  'score_add', 'score_sub', 'balls_add', 'balls_sub',
  // Object balls + action row: foul, undo, free ball (via snooker_ball), respot, player switch.
  'player_slot', 'select_breaker', 'toggle_active_player',
  'toggle_pot', 'resolve_ball_election', 'snooker_ball', 'snooker_foul', 'undo',
  'pool_foul', 'respot_ball',
  'set_race', 'set_game_info', 'set_game_type',
  'set_ball_selection', 'set_early_game_ball', 'set_snooker_gold', 'set_point_based',
  // Restart / End / Call Match Early (same match controls as admin remote).
  'reset_scores', 'end_match', 'call_match_early',
]);

function countControlConnections(roomId, excludeWs = null) {
  let n = 0;
  for (const conn of getRoomClients(roomId)) {
    if (!isControlClient(conn.client)) continue;
    // Platform admin spectators do not consume the tenant's mobile seat quota.
    if (conn.platformAdminView) continue;
    if (excludeWs && conn.ws === excludeWs) continue;
    if (conn.ws.readyState === 1) n += 1;
  }
  return n;
}

function rejectViewOnly(ws, meta) {
  if (!meta?.platformAdminView) return false;
  send(ws, {
    type: 'error',
    code: 'view_only',
    message: 'Platform admin table view is read-only — game control is disabled',
  });
  return true;
}

function resolveRoomIdForJoin(msg, auth, client) {
  // Dock tables are keyed by OBS Dock Key (api_key_id), not ?instance=.
  if (client === 'dock' && auth?.account && auth.keyId) {
    const apiKeyId = auth.keyId;
    const existing = sqlite.peekRoomDockByApiKey(apiKeyId);
    if (existing) {
      const room = sqlite.ensureRoomForApiKey(auth.account.id, apiKeyId, {
        instanceKey: msg.instance_id || 'default',
        label: msg.instance_label || null,
        clientVersion: msg.client_version || msg.version || null,
      });
      if (!room) {
        return { error: 'room_forbidden', message: 'No access to this table' };
      }
      return { roomId: room.id };
    }
    const check = assertCanCreateRoom(auth.account);
    if (!check.ok) {
      return { error: check.code, message: check.message, quota: check.quota };
    }
    const room = sqlite.ensureRoomForApiKey(auth.account.id, apiKeyId, {
      instanceKey: msg.instance_id || 'default',
      label: msg.instance_label || null,
      clientVersion: msg.client_version || msg.version || null,
    });
    if (!room) {
      return { error: 'room_create_failed', message: 'Could not create table for this Dock Key' };
    }
    return { roomId: room.id };
  }
  let roomId = msg.room_id || msg.room || null;
  if (!roomId && client === 'dock' && auth?.account) {
    const roomsForAccount = sqlite.getRoomsForAccount(auth.account.id);
    if (roomsForAccount.length) roomId = roomsForAccount[0].id;
  }
  return { roomId };
}

async function handleJoin(ws, meta, msg, authenticateJoin) {
  const client = msg.client || 'dock';

  if (client === 'dashboard') {
    return handleDashboardJoin(ws, meta, msg, authenticateJoin);
  }

  return handleRoomClientJoin(ws, meta, msg, authenticateJoin);
}

/** Account-scoped dashboard feed: no room join; push tables on dock/state changes. */
async function handleDashboardJoin(ws, meta, msg, authenticateJoin) {
  if (msg.api_key && !msg.access_token) {
    send(ws, {
      type: 'error',
      code: 'dashboard_jwt_required',
      message: 'The dashboard requires account sign-in (not an OBS Dock Key).',
    });
    return;
  }
  const auth = await authenticateJoin({
    apiKey: null,
    accessToken: msg.access_token,
    client: 'dashboard',
  });
  if (auth.error) {
    send(ws, { type: 'error', code: auth.error, message: auth.message });
    return;
  }
  if (meta.client === 'dashboard' && meta.accountId) {
    removeAccountDashboard(meta.accountId, ws);
  }
  if (meta.roomId) {
    const old = getRoomClients(meta.roomId);
    removeRoomClientByWs(old, ws);
  }
  const accountId = auth.account.id;
  meta.accountId = accountId;
  meta.client = 'dashboard';
  meta.roomId = null;
  noteLoginSeen(meta, { force: true });
  addAccountDashboard(accountId, ws);
  send(ws, {
    type: 'joined',
    client: 'dashboard',
    account_id: accountId,
    rooms: buildDashboardRooms(accountId),
  });
}

/** Dock, mobile, or guest join into a room. */
async function handleRoomClientJoin(ws, meta, msg, authenticateJoin) {
  let client = msg.client || 'dock';
  let roomId = msg.room_id || msg.room;
  let accountId = null;

  const clientSessionId = normalizeClientSessionId(msg.client_session_id || msg.clientSessionId);
  const takeover = wantsTakeover(msg);
  if (clientSessionId) meta.clientSessionId = clientSessionId;

  if (msg.guest_token) {
    const guest = sqlite.findGuestToken(msg.guest_token);
    if (!guest) {
      send(ws, { type: 'error', code: 'invalid_guest_token', message: 'Invalid or expired guest link' });
      return;
    }
    const guestAccount = sqlite.getAccountById(guest.account_id);
    if (!guestAccount || sqlite.isAccountDeleting(guestAccount) || sqlite.isEmailBlocked(guestAccount.email)) {
      send(ws, {
        type: 'error',
        code: sqlite.isAccountDeleting(guestAccount) ? 'account_deleting' : 'account_blocked',
        message: 'This account can no longer be accessed',
      });
      return;
    }
    const conflict = guestTokenSessionConflict(msg.guest_token, ws, { clientSessionId, takeover });
    if (conflict) {
      send(ws, { type: 'error', code: conflict.error, message: conflict.message });
      return;
    }
    roomId = guest.room_id;
    accountId = guest.account_id;
    client = 'mobile_guest';
    meta.client = client;
    meta.accountId = accountId;
    meta.guestToken = msg.guest_token;
    meta.isDockOwnerGuest = sqlite.isDefaultDockOwnerGuestToken(guest);
    meta.guestLabel = guest.label || null;
    trackGuestToken(ws, msg.guest_token);
  } else {
    // Docks must use an OBS Dock Key (same seat model for hosted + self-host).
    if (client === 'dock' && !msg.api_key) {
      send(ws, {
        type: 'error',
        code: 'dock_key_required',
        message: 'OBS docks must connect with an OBS Dock Key from the dashboard (Account → OBS Dock Keys).',
      });
      return;
    }

    const auth = await authenticateJoin({
      apiKey: msg.api_key,
      accessToken: msg.access_token,
      // Dock tables are owned by the OBS Dock Key. Ignore any stale client room_id
      // so a previous UUID cannot block join under a new key.
      roomId: client === 'dock' && msg.api_key ? null : roomId,
      client,
    });

    if (auth.error) {
      send(ws, { type: 'error', code: auth.error, message: auth.message });
      return;
    }

    // Option A: one key = one dock. Same-session reclaim / takeover, else reject.
    if (client === 'dock' && auth.authMethod === 'api_key' && auth.keyId) {
      const conflict = apiKeyDockSeatConflict(auth.keyId, ws, { clientSessionId, takeover });
      if (conflict) {
        send(ws, { type: 'error', code: conflict.error, message: conflict.message });
        return;
      }
      meta.apiKeyId = auth.keyId;
      meta.role = auth.role || null;
      meta.authMethod = auth.authMethod;
      meta.client = 'dock';
      trackDockApiKey(ws, auth.keyId);
    }

    if (auth.authMethod) {
      meta.authMethod = auth.authMethod;
    }
    if (auth.role) {
      meta.role = auth.role;
    }
    if (auth.platformAdminView) {
      meta.platformAdminView = true;
    }

    roomId = resolveRoomIdForJoin(msg, auth, client);
    if (roomId && typeof roomId === 'object' && roomId.error) {
      send(ws, { type: 'error', code: roomId.error, message: roomId.message, quota: roomId.quota });
      return;
    }
    if (roomId && typeof roomId === 'object') {
      roomId = roomId.roomId;
    }
    if (!roomId) {
      send(ws, { type: 'error', code: 'room_required', message: 'Table ID is required' });
      return;
    }

    accountId = auth.account.id;
    meta.accountId = accountId;

    if (client === 'dock' && meta.apiKeyId) {
      const clientVersion = msg.client_version || msg.version || null;
      meta.clientVersion = clientVersion ? String(clientVersion).trim().slice(0, 40) || null : null;
      meta.instanceKey = msg.instance_id || 'default';
      sqlite.touchRoomDockByApiKey(meta.apiKeyId, meta.instanceKey, meta.clientVersion);
    }
  }

  const room = sqlite.getRoom(roomId);
  if (!room) {
    send(ws, { type: 'error', code: 'room_not_found', message: 'Table not found' });
    return;
  }
  const roomKind = room.kind === 'impromptu' ? 'impromptu' : 'dock';
  if (roomKind === 'impromptu' && client === 'dock') {
    send(ws, {
      type: 'error',
      code: 'impromptu_no_dock',
      message: 'This is an ad-hoc table — connect from mobile or the dashboard, not an OBS dock.',
    });
    return;
  }
  const foreignRoom = !!(accountId && room.account_id && room.account_id !== accountId);
  if (foreignRoom) {
    // Only platform-admin mobile (flagged in authenticateJoin) may spectate foreign rooms.
    if (!(client === 'mobile' && meta.platformAdminView)) {
      send(ws, { type: 'error', code: 'room_forbidden', message: 'No access to this table' });
      return;
    }
    meta.platformAdminView = true;
  } else {
    meta.platformAdminView = false;
  }

  if (isControlClient(client) && !meta.platformAdminView) {
    const owner = sqlite.getAccountById(room.account_id);
    const max = getMaxControlConnections(owner || { subscription_tier: 'streamer' });
    if (countControlConnections(roomId) >= max) {
      send(ws, {
        type: 'error',
        code: 'control_connection_limit',
        message: `Control connection limit reached (${max} per table). Disconnect another device or upgrade your plan.`,
      });
      return;
    }
  }

  if (meta.client === 'dashboard' && meta.accountId) {
    removeAccountDashboard(meta.accountId, ws);
  }

  if (meta.roomId) {
    const old = getRoomClients(meta.roomId);
    removeRoomClientByWs(old, ws);
  }

  meta.roomId = roomId;
  meta.client = client;
  meta.isAuthority = false;
  meta.roomKind = roomKind;
  if (client === 'mobile') noteLoginSeen(meta, { force: true });

  if (roomKind === 'impromptu' && canClaimImpromptuAuthority(meta, client) && !findRoomAuthority(roomId)) {
    meta.isAuthority = true;
  }

  getRoomClients(roomId).add({
    ws,
    client,
    accountId: accountId || room.account_id,
    sourceId: meta.sourceId,
    guestToken: meta.guestToken || null,
    apiKeyId: meta.apiKeyId || null,
    platformAdminView: !!meta.platformAdminView,
    isAuthority: !!meta.isAuthority,
  });

  const { state, sessionId } = sqlite.getRoomSessionState(roomId);
  const basePermissions = permissionsForAuth({
    account: { id: accountId || room.account_id },
    authMethod: meta.authMethod || (meta.apiKeyId ? 'api_key' : (meta.guestToken ? 'guest' : 'jwt')),
    keyId: meta.apiKeyId || null,
    role: meta.role || null,
  });

  send(ws, {
    type: 'joined',
    room_id: roomId,
    client,
    clients: listClientTypes(roomId),
    session_id: sessionId,
    state,
    role: meta.role || null,
    room_kind: roomKind,
    is_authority: !!meta.isAuthority,
    authority_connected: roomHasConnectedAuthority(roomId),
    view_only: !!meta.platformAdminView,
    permissions: {
      ...basePermissions,
      // Foreign-account platform admin: watch live state only — no game control.
      canControlGame: !meta.platformAdminView,
      viewOnly: !!meta.platformAdminView,
    },
    ...(client === 'dock' && meta.apiKeyId ? { api_key_id: meta.apiKeyId } : {}),
    ...(meta.guestToken ? {
      is_dock_owner: !!meta.isDockOwnerGuest,
      guest_label: meta.guestLabel || null,
    } : {}),
  });

  broadcast(roomId, {
    type: 'presence',
    room_id: roomId,
    clients: listClientTypes(roomId),
  }, ws);

  if (client === 'dock') {
    sqlite.ensureDefaultDockOwnerGuestToken(roomId, accountId || room.account_id);
    cancelRoomCleanup(roomId);
    notifyAccountTables(accountId || room.account_id, { immediate: true });
  } else if (roomKind === 'impromptu' && (meta.isAuthority || client === 'mobile_guest')) {
    notifyAccountTables(accountId || room.account_id, { immediate: true });
  }
}

function requireJoined(ws, meta) {
  if (!meta.roomId) {
    send(ws, { type: 'error', code: 'not_joined', message: 'Send join first' });
    return false;
  }
  return true;
}

function persistEvent(meta, eventType, payload, sourceClient, sessionIdOverride) {
  const sessionId = sessionIdOverride !== undefined
    ? sessionIdOverride
    : sqlite.getRoomSessionState(meta.roomId).sessionId;
  let accountId = meta.accountId || null;
  if (!accountId && meta.roomId) {
    const room = sqlite.getRoom(meta.roomId);
    accountId = room?.account_id || null;
  }
  return sqlite.insertMatchEvent({
    accountId,
    roomId: meta.roomId,
    sessionId,
    eventType,
    payload,
    sourceClient: sourceClient || meta.client,
    apiKeyId: meta.apiKeyId || null,
  });
}

function handleEvent(ws, meta, msg) {
  if (!requireJoined(ws, meta)) return;
  if (rejectViewOnly(ws, meta)) return;
  const payload = msg.payload || {};
  const envelope = {
    type: 'event',
    room_id: meta.roomId,
    payload,
    source: msg.source || meta.client,
    source_id: meta.sourceId,
    ts: msg.ts || new Date().toISOString(),
  };
  persistEvent(meta, 'event', payload, envelope.source);
  broadcast(meta.roomId, envelope, ws);
}

/** Commands only the Cloud account owner (JWT/dev) may send. */
const ACCOUNT_OWNER_COMMANDS = new Set([
  'toggle_streaming',
  'set_replay_controls',
  'set_stream_monitoring',
]);

function isAuthorityPublisher(meta) {
  if (!meta?.roomId) return false;
  if (meta.roomKind === 'impromptu' || isImpromptuRoom(meta.roomId)) {
    return !!meta.isAuthority;
  }
  // Dock tables: dock remains scoring authority.
  return meta.client === 'dock';
}

function handleCommand(ws, meta, msg) {
  if (!requireJoined(ws, meta)) return;
  if (rejectViewOnly(ws, meta)) return;
  const isDockOwnerGuest = !!(meta.guestToken && meta.isDockOwnerGuest);
  if (meta.client === 'mobile_guest' && !isDockOwnerGuest && !GUEST_ALLOWED_COMMANDS.has(msg.action)) {
    send(ws, { type: 'error', code: 'guest_forbidden', message: 'Not available on guest scorer links' });
    return;
  }
  if (ACCOUNT_OWNER_COMMANDS.has(msg.action)) {
    const isOwner = meta.authMethod === 'jwt'
      || meta.authMethod === 'dev'
      || (meta.client === 'mobile' && !!meta.accountId && !meta.guestToken)
      || isDockOwnerGuest;
    if (!isOwner) {
      send(ws, {
        type: 'error',
        code: 'owner_forbidden',
        message: 'Only the account owner can use this control',
      });
      return;
    }
  }
  const impromptu = meta.roomKind === 'impromptu' || isImpromptuRoom(meta.roomId);
  if (impromptu && !roomHasConnectedAuthority(meta.roomId)) {
    send(ws, {
      type: 'error',
      code: 'waiting_for_authority',
      message: 'Waiting for the table owner to reconnect — controls are paused',
    });
    return;
  }
  if (!impromptu && !roomHasConnectedDock(meta.roomId)) {
    // Soft: still relay (dock may reconnect); mobile UI already gates. Keep prior behavior.
  }
  const envelope = {
    type: 'command',
    room_id: meta.roomId,
    action: msg.action,
    payload: msg.payload || {},
    source: msg.source || meta.client,
    source_id: meta.sourceId,
    ts: msg.ts || new Date().toISOString(),
  };
  persistEvent(meta, `command:${msg.action}`, envelope.payload, envelope.source);
  // Relay to other room members. Dock or impromptu authority executes; thin remotes ignore.
  broadcast(meta.roomId, envelope, ws);
}

function handleState(ws, meta, msg) {
  if (!requireJoined(ws, meta)) return;
  if (rejectViewOnly(ws, meta)) return;
  if (!isAuthorityPublisher(meta)) {
    send(ws, {
      type: 'error',
      code: 'not_authority',
      message: 'Only the scoring authority can publish table state',
    });
    return;
  }
  const state = msg.state || {};
  sqlite.setRoomSessionState(meta.roomId, sqlite.getRoomSessionState(meta.roomId).sessionId, state);
  const listed = state.streamPromotionListed === true &&
    state.obsStreaming === true &&
    state.streamUrl;
  if (listed) {
    sqlite.upsertLiveStream(meta.roomId, state.streamUrl, state);
  } else {
    sqlite.deleteLiveStream(meta.roomId);
  }
  persistEvent(meta, 'state', state, meta.client);
  if (meta.accountId) {
    sqlite.upsertAccountPlayersFromState(meta.accountId, state);
  }
  const envelope = {
    type: 'state',
    room_id: meta.roomId,
    state,
    source: meta.client,
    ts: new Date().toISOString(),
  };
  broadcast(meta.roomId, envelope, ws);
  if (meta.accountId) {
    notifyAccountTables(meta.accountId);
  }
}

function handleSession(ws, meta, msg) {
  if (!requireJoined(ws, meta)) return;
  if (rejectViewOnly(ws, meta)) return;
  if (!isAuthorityPublisher(meta)) {
    send(ws, {
      type: 'error',
      code: 'not_authority',
      message: 'Only the scoring authority can update the match session',
    });
    return;
  }
  const action = msg.action;
  let sessionId = sqlite.getRoomSessionState(meta.roomId).sessionId;
  const payload = msg.payload || {};
  const impromptu = meta.roomKind === 'impromptu' || isImpromptuRoom(meta.roomId);

  if (action === 'start') {
    const existing = sqlite.getRoomSessionState(meta.roomId).sessionId;
    const clientKey = payload.sessionId || payload.matchId || null;
    if (existing) {
      // Idempotent: reconnect / duplicate start must not create another unpaired live match.
      sessionId = existing;
      if (meta.accountId) {
        sqlite.upsertAccountPlayer(meta.accountId, payload.player1, payload.player1Id || null);
        sqlite.upsertAccountPlayer(meta.accountId, payload.player2, payload.player2Id || null);
      }
      broadcast(meta.roomId, {
        type: 'session',
        room_id: meta.roomId,
        action: 'start',
        session_id: sessionId,
        payload: Object.assign({}, payload, {
          sessionId,
          matchId: payload.matchId || sessionId,
          resumed: true,
        }),
        source: meta.client,
        ts: new Date().toISOString(),
      }, ws);
      return;
    }
    sessionId = clientKey || uuidv4();
    sqlite.setRoomSessionId(meta.roomId, sessionId);
    if (meta.accountId) {
      sqlite.upsertAccountPlayer(meta.accountId, payload.player1, payload.player1Id || null);
      sqlite.upsertAccountPlayer(meta.accountId, payload.player2, payload.player2Id || null);
    }
    // Keep payload session keys aligned with the room session for pairing.
    payload.sessionId = sessionId;
    if (!payload.matchId) payload.matchId = sessionId;
  } else if (action === 'discard') {
    // Clear Game / abandon: remove the open cloud match from history (not a completed end).
    const matchKey = payload.matchId || payload.sessionId || sessionId || null;
    const deleted = sqlite.discardRoomSessionEvents(meta.roomId, matchKey);
    sqlite.setRoomSessionId(meta.roomId, null);
    sessionId = null;
    broadcast(meta.roomId, {
      type: 'session',
      room_id: meta.roomId,
      action: 'discard',
      session_id: null,
      payload: Object.assign({}, payload, { deleted }),
      source: meta.client,
      ts: new Date().toISOString(),
    }, ws);
    if (meta.accountId) {
      notifyAccountTables(meta.accountId, { immediate: true });
    }
    if (impromptu) {
      const reason = String(payload.reason || '');
      // Restart keeps the seat; clear/abandon/kill frees it.
      const freeSeat = reason !== 'restart_match' && reason !== 'undo_to_start';
      if (freeSeat) {
        performDeleteRoom(meta.roomId);
      }
    }
    return;
  } else if (action === 'reopen') {
    // Undo finishing rack after race_complete: drop only session:end, keep start, Live again.
    const matchKey = payload.matchId || payload.sessionId || sessionId || null;
    const result = matchKey
      ? sqlite.reopenRoomMatchSession(meta.roomId, matchKey)
      : { deleted: 0, sessionId: null };
    sessionId = result.sessionId || null;
    broadcast(meta.roomId, {
      type: 'session',
      room_id: meta.roomId,
      action: 'reopen',
      session_id: sessionId,
      payload: Object.assign({}, payload, {
        deleted: result.deleted,
        sessionId,
        matchId: matchKey,
      }),
      source: meta.client,
      ts: new Date().toISOString(),
    }, ws);
    if (meta.accountId) {
      notifyAccountTables(meta.accountId, { immediate: true });
    }
    return;
  }

  // Persist before clearing room session on end so the end row keeps session_id for pairing.
  // Docks may send race_complete/call_early then a redundant end_match — keep one quality end.
  let skipPersist = false;
  if (action === 'end') {
    const matchKey = payload.matchId || payload.sessionId || sessionId || null;
    const existing = matchKey ? sqlite.findMatchingSessionEnd(meta.roomId, matchKey) : null;
    if (existing) {
      const incoming = { event_type: 'session:end', payload, session_id: sessionId };
      const preferred = preferSessionEnd(existing, incoming);
      if (preferred === existing) {
        skipPersist = true;
      } else {
        sqlite.updateMatchEvent(existing.id, { payload });
        skipPersist = true;
      }
    }
  }
  if (!skipPersist) {
    persistEvent(meta, `session:${action}`, payload, meta.client, sessionId);
  }
  if (action === 'end') {
    sqlite.setRoomSessionId(meta.roomId, null);
  }

  broadcast(meta.roomId, {
    type: 'session',
    room_id: meta.roomId,
    action,
    session_id: action === 'end' ? null : sessionId,
    payload,
    source: meta.client,
    ts: new Date().toISOString(),
  }, ws);

  if (meta.accountId && (action === 'start' || action === 'end')) {
    notifyAccountTables(meta.accountId, { immediate: true });
  }

  if (impromptu && action === 'end') {
    // Match saved — remove table and free the ad-hoc seat.
    performDeleteRoom(meta.roomId);
  }
}

/** Relay a command into a room (e.g. dashboard Kill → dock abandon_match). */
export function broadcastRoomCommand(roomId, action, payload = {}, source = 'dashboard') {
  if (!roomId || !action) return false;
  if (!rooms.has(roomId)) return false;
  const envelope = {
    type: 'command',
    room_id: roomId,
    action,
    payload: payload || {},
    source,
    source_id: null,
    ts: new Date().toISOString(),
  };
  broadcast(roomId, envelope);
  return true;
}

export function getConnectionCount() {
  return connections.size;
}

/** True when at least one dock WebSocket is joined to the room. */
export function roomHasConnectedDock(roomId) {
  if (!roomId) return false;
  for (const conn of getRoomClients(roomId)) {
    if (conn.client === 'dock' && conn.ws.readyState === 1) return true;
  }
  return false;
}

/**
 * Live dock connection counts for platform-admin account list.
 */
export function getActiveSeatCountsByAccount(accountIds = null) {
  const filter = accountIds ? new Set(accountIds) : null;
  const byAccount = new Map();

  for (const [ws, meta] of connections) {
    if (ws.readyState !== 1 || !meta?.accountId || meta.client !== 'dock') continue;
    if (filter && !filter.has(meta.accountId)) continue;
    byAccount.set(meta.accountId, (byAccount.get(meta.accountId) || 0) + 1);
  }

  const out = {};
  for (const [accountId, active_dock_count] of byAccount) {
    out[accountId] = { active_dock_count };
  }
  return out;
}

/**
 * Promoted streams from rooms that currently have a dock connected.
 * Authoritative while the dock is online (avoids idle TTL drops between score updates).
 */
export function getConnectedDockPromotedStreams() {
  const out = [];
  for (const [roomId, clients] of rooms.entries()) {
    let hasDock = false;
    for (const conn of clients) {
      if (conn.client === 'dock' && conn.ws.readyState === 1) {
        hasDock = true;
        break;
      }
    }
    if (!hasDock) continue;
    const { state } = sqlite.getRoomSessionState(roomId);
    const streamUrl = String(state?.streamUrl || '').trim();
    const listed = state?.streamPromotionListed === true
      && state?.obsStreaming === true
      && !!streamUrl;
    if (!listed) continue;
    const room = sqlite.getRoom(roomId);
    out.push({
      room_id: roomId,
      stream_url: streamUrl,
      state: state || {},
      room_label: room?.label || null,
      account_id: room?.account_id || null,
      updated_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
      source: 'dock_presence',
    });
  }
  return out;
}

/** True when any guest scorer socket is live for the room. */
export function roomHasConnectedGuest(roomId) {
  if (!roomId) return false;
  for (const conn of getRoomClients(roomId)) {
    if (conn.client !== 'mobile_guest') continue;
    if (conn.ws.readyState === 1) return true;
  }
  return false;
}

/** Live guest sockets keyed by guest token for a room. */
export function guestConnectionCounts(roomId) {
  const counts = {};
  if (!roomId) return counts;
  for (const conn of getRoomClients(roomId)) {
    if (conn.client !== 'mobile_guest' || !conn.guestToken) continue;
    if (conn.ws.readyState !== 1) continue;
    counts[conn.guestToken] = (counts[conn.guestToken] || 0) + 1;
  }
  return counts;
}

function kickConnections(match, payload) {
  const targets = [];
  for (const [ws, meta] of connections) {
    if (match(meta)) targets.push(ws);
  }
  for (const ws of targets) {
    send(ws, { type: 'error', ...payload });
    const target = ws;
    setTimeout(() => {
      try { target.close(); } catch (_) { /* ignore */ }
    }, 50);
  }
  return targets.length;
}

/** Close sockets using a revoked guest token. */
export function kickGuestToken(token) {
  if (!token) return 0;
  return kickConnections(
    (meta) => meta.guestToken === token,
    { code: 'guest_revoked', message: 'Guest link revoked' },
  );
}

/** Disconnect admin mobile and dashboard sockets (not dock or guests). */
export function kickAccountAdminClients(accountId) {
  if (!accountId) return 0;
  return kickConnections(
    (meta) => meta.accountId === accountId && (meta.client === 'mobile' || meta.client === 'dashboard'),
    { code: 'session_revoked', message: 'Signed out everywhere' },
  );
}

/** Disconnect all guest scorers for an account. */
export function kickAccountGuestClients(accountId) {
  if (!accountId) return 0;
  return kickConnections(
    (meta) => meta.accountId === accountId && meta.client === 'mobile_guest',
    { code: 'guest_revoked', message: 'Guest link revoked' },
  );
}

/** Disconnect every live socket and cancel pending room/account timers during deletion. */
export function kickAccountClientsForDeletion(accountId) {
  if (!accountId) return 0;
  accountsBeingDeleted.add(accountId);
  const pending = tablesNotifyTimers.get(accountId);
  if (pending) clearTimeout(pending);
  tablesNotifyTimers.delete(accountId);
  for (const room of sqlite.getRoomsForAccount(accountId)) {
    cancelRoomCleanup(room.id);
    roomsBeingDeleted.add(room.id);
  }
  return kickConnections(
    (meta) => meta.accountId === accountId,
    {
      code: 'account_deleting',
      message: 'This account is being deleted and can no longer be accessed',
    },
  );
}

const API_KEY_REVOKED_MESSAGE =
  'This OBS Dock Key was revoked. Create a new key in the dashboard and paste it into Connection settings.';

const PLAN_DOWNGRADE_DOCK_MESSAGE =
  'Your plan was changed to a lower tier. Dock Keys were cleared — create new keys within your plan limits and paste them into Connection settings.';

const PLAN_DOWNGRADE_ADHOC_MESSAGE =
  'Your plan was changed to a lower tier. Ad-hoc tables were cleared — create new ones within your plan limits.';

export const ACCESS_ENDED_ADHOC_MESSAGE =
  'Your CueSport Scoreboard Cloud access has ended. Ad-hoc tables have been closed.';

/**
 * Drop unpaired / in-progress cloud match rows for a room before the seat is removed.
 * Completed match history (paired start+end) is left alone.
 */
export function discardOpenRoomMatches(roomId) {
  if (!roomId) return 0;
  let deleted = 0;
  try {
    const session = sqlite.getRoomSessionState(roomId);
    const liveKey = session?.sessionId ? String(session.sessionId) : '';
    if (liveKey) {
      deleted += Number(sqlite.discardRoomSessionEvents(roomId, liveKey)) || 0;
    }
    // Sweep any remaining unpaired session:start rows for this room.
    let n;
    do {
      n = Number(sqlite.discardRoomSessionEvents(roomId)) || 0;
      deleted += n;
    } while (n > 0);
  } catch (_) {
    /* best-effort — seat delete must still proceed */
  }
  return deleted;
}

/** Kick any live dock holding this API key (used on revoke). */
export function kickApiKeyDocks(keyId, message = API_KEY_REVOKED_MESSAGE) {
  if (!keyId) return 0;
  const key = String(keyId);
  const targets = new Set();
  const indexed = docksByApiKeyId.get(key);
  if (indexed) {
    for (const ws of indexed) targets.add(ws);
  }
  for (const [ws, meta] of connections) {
    if (String(meta.apiKeyId || '') === key) targets.add(ws);
  }
  let n = 0;
  for (const ws of targets) {
    // Send first; brief delay so OBS/browser can process the error before close
    // (immediate close often drops the last frame and leaves the dock UI stuck).
    send(ws, { type: 'error', code: 'api_key_revoked', message });
    const target = ws;
    setTimeout(() => {
      try { target.close(); } catch (_) { /* ignore */ }
    }, 50);
    n += 1;
  }
  docksByApiKeyId.delete(key);
  return n;
}

/**
 * After an API key is revoked in SQLite: disconnect docks using it and delete
 * the mapped table so dashboards drop the seat immediately (not after grace).
 * In-progress cloud matches for that table are discarded; completed history is kept.
 */
export function revokeApiKeySeat(keyId, message = API_KEY_REVOKED_MESSAGE) {
  if (!keyId) return { kicked: 0, roomDeleted: false, roomId: null, matchesDiscarded: 0 };
  const roomId = sqlite.getRoomIdForApiKey(keyId);
  const kicked = kickApiKeyDocks(keyId, message);
  let roomDeleted = false;
  let matchesDiscarded = 0;
  if (roomId) {
    const result = performDeleteRoom(roomId);
    roomDeleted = result.ok;
    matchesDiscarded = Number(result.matchesDiscarded) || 0;
  }
  return {
    kicked,
    roomDeleted,
    roomId: roomDeleted ? roomId : null,
    matchesDiscarded,
  };
}

/**
 * Kick clients and delete every ad-hoc (impromptu) table for an account.
 * In-progress matches are discarded with the room; completed history is kept.
 */
export function deleteAccountAdhocSeats(
  accountId,
  {
    code = 'access_ended',
    message = ACCESS_ENDED_ADHOC_MESSAGE,
  } = {},
) {
  if (!accountId) return { adhocDeleted: 0, adhocKicked: 0, matchesDiscarded: 0 };
  const adhocRooms = sqlite.getRoomsForAccount(accountId)
    .filter((room) => room.kind === 'impromptu');
  let adhocDeleted = 0;
  let adhocKicked = 0;
  let matchesDiscarded = 0;
  for (const room of adhocRooms) {
    adhocKicked += kickRoomClients(room.id, { code, message });
    const result = performDeleteRoom(room.id);
    if (result.ok) adhocDeleted += 1;
    matchesDiscarded += Number(result.matchesDiscarded) || 0;
  }
  return { adhocDeleted, adhocKicked, matchesDiscarded };
}

/**
 * Plan downgrade: revoke every Dock Key (kick OBS) and delete every ad-hoc table.
 * Match history is kept. Caller should only invoke when the new tier has fewer seats.
 */
export function resetAccountSeatsForPlanDowngrade(accountId) {
  if (!accountId) {
    return {
      keysRevoked: 0,
      docksKicked: 0,
      dockRoomsDeleted: 0,
      adhocDeleted: 0,
      adhocKicked: 0,
      matchesDiscarded: 0,
    };
  }
  const keyIds = sqlite.revokeAllApiKeysForAccount(accountId);
  let docksKicked = 0;
  let dockRoomsDeleted = 0;
  let matchesDiscarded = 0;
  for (const keyId of keyIds) {
    const { kicked, roomDeleted, matchesDiscarded: discarded } =
      revokeApiKeySeat(keyId, PLAN_DOWNGRADE_DOCK_MESSAGE);
    docksKicked += kicked;
    if (roomDeleted) dockRoomsDeleted += 1;
    matchesDiscarded += Number(discarded) || 0;
  }

  const adhoc = deleteAccountAdhocSeats(accountId, {
    code: 'plan_downgrade',
    message: PLAN_DOWNGRADE_ADHOC_MESSAGE,
  });
  matchesDiscarded += Number(adhoc.matchesDiscarded) || 0;

  return {
    keysRevoked: keyIds.length,
    docksKicked,
    dockRoomsDeleted,
    adhocDeleted: adhoc.adhocDeleted,
    adhocKicked: adhoc.adhocKicked,
    matchesDiscarded,
  };
}

/**
 * Push an updated dock-key role to any live dock using that key
 * so Remote/Stats permissions refresh without reconnect.
 */
export function notifyApiKeyRoleChange(keyId, role) {
  if (!keyId) return 0;
  const key = String(keyId);
  const nextRole = role || null;
  const targets = new Set();
  const indexed = docksByApiKeyId.get(key);
  if (indexed) {
    for (const ws of indexed) targets.add(ws);
  }
  for (const [ws, meta] of connections) {
    if (String(meta.apiKeyId || '') === key) targets.add(ws);
  }
  let n = 0;
  for (const ws of targets) {
    const meta = connections.get(ws);
    if (!meta) continue;
    meta.role = nextRole;
    const permissions = permissionsForAuth({
      account: { id: meta.accountId },
      authMethod: meta.authMethod || 'api_key',
      keyId: meta.apiKeyId || key,
      role: nextRole,
    });
    send(ws, {
      type: 'role_updated',
      api_key_id: key,
      role: nextRole,
      permissions,
    });
    n += 1;
  }
  return n;
}

/** Kick every client currently joined to a room. */
export function kickRoomClients(roomId, payload = {
  code: 'room_deleted',
  message: 'This table was removed. Match history is kept on your account.',
}) {
  if (!roomId) return 0;
  return kickConnections(
    (meta) => meta.roomId === roomId,
    payload,
  );
}

export function cancelRoomCleanup(roomId) {
  if (!roomId) return;
  const timer = roomCleanupTimers.get(roomId);
  if (timer) {
    clearTimeout(timer);
    roomCleanupTimers.delete(roomId);
  }
  roomCleanupAfter.delete(roomId);
}

export function scheduleRoomCleanup(roomId, graceMs = config.roomCleanupGraceMs) {
  if (!roomId) return;
  if (isImpromptuRoom(roomId)) return;
  cancelRoomCleanup(roomId);
  const due = Date.now() + Math.max(0, graceMs);
  roomCleanupAfter.set(roomId, due);
  const room = sqlite.getRoom(roomId);
  if (room?.account_id) {
    notifyAccountTables(room.account_id, { immediate: true });
  }
  const timer = setTimeout(() => {
    roomCleanupTimers.delete(roomId);
    roomCleanupAfter.delete(roomId);
    if (roomHasConnectedDock(roomId)) return;
    performDeleteRoom(roomId);
  }, Math.max(0, graceMs));
  roomCleanupTimers.set(roomId, timer);
}

/**
 * Delete room + kick clients. Discards unpaired / in-progress cloud matches for the
 * seat first. Never deletes completed match history (paired events keep account_id;
 * FK sets room_id NULL for any remaining rows).
 * Returns { ok, accountId, matchesDiscarded } for callers that need to refresh dashboards.
 */
export function performDeleteRoom(roomId) {
  if (!roomId) return { ok: false, accountId: null, matchesDiscarded: 0 };
  const room = sqlite.getRoom(roomId);
  if (!room) {
    cancelRoomCleanup(roomId);
    return { ok: false, accountId: null, matchesDiscarded: 0 };
  }
  const accountId = room.account_id;
  cancelRoomCleanup(roomId);
  roomsBeingDeleted.add(roomId);
  let matchesDiscarded = 0;
  try {
    matchesDiscarded = discardOpenRoomMatches(roomId);
    kickRoomClients(roomId);
    sqlite.deleteRoom(roomId);
    if (rooms.has(roomId)) {
      rooms.delete(roomId);
    }
  } finally {
    roomsBeingDeleted.delete(roomId);
  }
  if (accountId) {
    notifyAccountTables(accountId, { immediate: true });
  }
  return { ok: true, accountId, matchesDiscarded };
}

function sqliteCutoffFromMsAgo(msAgo) {
  const d = new Date(Date.now() - msAgo);
  return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

/** Prune unmapped dock rooms, idle dock TTL rooms, and abandoned ad-hoc tables. */
export function sweepStaleRooms() {
  let deleted = 0;

  for (const room of sqlite.listUnmappedRooms()) {
    if (roomHasConnectedDock(room.id)) continue;
    if (performDeleteRoom(room.id).ok) deleted += 1;
  }

  if (config.roomIdleTtlMs > 0) {
    const cutoff = sqliteCutoffFromMsAgo(config.roomIdleTtlMs);
    for (const room of sqlite.listRoomsIdleBefore(cutoff)) {
      if (roomHasConnectedDock(room.id)) continue;
      if (performDeleteRoom(room.id).ok) deleted += 1;
    }
  }

  // Grace timers that were lost on restart: dock rooms with no dock and last_seen older than grace.
  if (config.roomCleanupGraceMs > 0) {
    const graceCutoff = sqliteCutoffFromMsAgo(config.roomCleanupGraceMs);
    for (const room of sqlite.listRoomsIdleBefore(graceCutoff)) {
      if (roomHasConnectedDock(room.id)) continue;
      if (roomCleanupTimers.has(room.id)) continue;
      if (performDeleteRoom(room.id).ok) deleted += 1;
    }
  }

  if (config.impromptuAbandonedTtlMs > 0) {
    const cutoff = sqliteCutoffFromMsAgo(config.impromptuAbandonedTtlMs);
    for (const room of sqlite.listAbandonedImpromptuRooms(cutoff)) {
      if (roomHasConnectedAuthority(room.id)) continue;
      if (performDeleteRoom(room.id).ok) deleted += 1;
    }
  }

  return deleted;
}

export function startRoomCleanupSweeper() {
  if (sweeperTimer) return;
  const interval = Math.max(5000, config.roomCleanupSweeperMs || 600000);
  sweeperTimer = setInterval(() => {
    try {
      sweepStaleRooms();
    } catch (err) {
      console.error('Room cleanup sweeper error:', err);
    }
  }, interval);
  if (typeof sweeperTimer.unref === 'function') sweeperTimer.unref();
  // Run once shortly after boot so orphan rooms clear in dev.
  setTimeout(() => {
    try { sweepStaleRooms(); } catch (_) { /* ignore */ }
  }, 2000).unref?.();
}

export function getRoomCleanupAfter(roomId) {
  return roomCleanupAfter.get(roomId) || null;
}
