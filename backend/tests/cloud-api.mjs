#!/usr/bin/env node
/**
 * CueSport Cloud API + WebSocket smoke tests (headless).
 * Usage: node tests/cloud-api.mjs [baseUrl]
 * Default baseUrl: http://localhost:3000
 */
import crypto from 'crypto';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import WebSocket from 'ws';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { pairSessionEvents, summarizeAccountStats, preferSessionEnd } from '../src/stats/account-stats.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const BASE = (process.argv[2] || process.env.CLOUD_TEST_URL || 'http://localhost:3000').replace(/\/$/, '');
const WS_BASE = BASE.replace(/^http/, 'ws');
const SQLITE_PATH_RAW = process.env.SQLITE_PATH
  || path.join(__dirname, '..', 'data', 'cuesport.db');
// Relative SQLITE_PATH values are resolved from backend/ (same as the server), not CWD.
const SQLITE_PATH = path.isAbsolute(SQLITE_PATH_RAW)
  ? SQLITE_PATH_RAW
  : path.resolve(path.join(__dirname, '..'), SQLITE_PATH_RAW);

let passed = 0;
let failed = 0;

function assert(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function fetchJson(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, options);
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

function waitForWsErrorThenClose(ws, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('kick timeout')), timeoutMs);
    let err = null;
    ws.on('message', (raw) => {
      try {
        const data = JSON.parse(raw.toString());
        if (data.type === 'error') err = data;
      } catch {
        /* ignore */
      }
    });
    ws.on('close', () => {
      clearTimeout(timer);
      resolve(err || { code: 'closed' });
    });
  });
}

/** Assert a second join displaces the first holder (reclaim or takeover). */
async function assertSeatDisplace(name, holderWs, joinFn) {
  const displacedP = waitForWsErrorThenClose(holderWs);
  const next = await joinFn();
  const displaced = await displacedP;
  assert(
    `${name} displaces prior`,
    displaced.code === 'seat_displaced' || displaced.code === 'closed',
    displaced.code
  );
  return next;
}

function wsJoin({
  roomId,
  client,
  accessToken,
  apiKey,
  guestToken,
  timeoutMs = 8000,
  instanceId,
  clientSessionId,
  takeover,
  clientVersion,
}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws`);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('WebSocket join timeout'));
    }, timeoutMs);

    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    ws.on('open', () => {
      const msg = { type: 'join', client };
      if (guestToken) {
        msg.guest_token = guestToken;
        msg.client = 'mobile_guest';
      } else if (roomId) {
        msg.room_id = roomId;
      }
      if (accessToken) msg.access_token = accessToken;
      if (apiKey) msg.api_key = apiKey;
      if (instanceId) msg.instance_id = instanceId;
      if (clientSessionId) msg.client_session_id = clientSessionId;
      if (takeover) msg.takeover = true;
      if (clientVersion) msg.client_version = clientVersion;
      ws.send(JSON.stringify(msg));
    });

    ws.on('message', (raw) => {
      let data;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (data.type === 'joined') {
        clearTimeout(timer);
        resolve({ ws, data });
      } else if (data.type === 'error') {
        clearTimeout(timer);
        ws.close();
        reject(Object.assign(new Error(data.message || data.code || 'join error'), { code: data.code }));
      }
    });
  });
}

function wsOnce(ws, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout')), timeoutMs);
    ws.once('message', (raw) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(raw.toString()));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function waitForWsMessage(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout')), timeoutMs);
    const onMessage = (raw) => {
      let data;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!predicate(data)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(data);
    };
    ws.on('message', onMessage);
  });
}

async function run() {
  console.log(`CueSport Cloud API tests → ${BASE}\n`);

  // Unit: pairSessionEvents must clear unmatched stacks using the start's room_id
  // (end.room_id can differ after room delete / remap).
  {
    const events = [
      // Newest first (as returned by getAccountSessionEvents)
      {
        id: 'end-orphan',
        room_id: 'room-a',
        event_type: 'session:end',
        session_id: null,
        payload: { scores: { p1: 2, p2: 1 }, winnerSlot: '1' },
      },
      {
        id: 'end-s2-cross-room',
        room_id: null, // room deleted / remapped on the end row
        event_type: 'session:end',
        session_id: 's2',
        payload: { matchId: 's2', scores: { p1: 0, p2: 1 }, winnerSlot: '2' },
      },
      {
        id: 'start-s2',
        room_id: 'room-a',
        event_type: 'session:start',
        session_id: 's2',
        payload: { sessionId: 's2', player1: 'A', player2: 'B' },
      },
      {
        id: 'start-s1',
        room_id: 'room-a',
        event_type: 'session:start',
        session_id: 's1',
        payload: { sessionId: 's1', player1: 'A', player2: 'B' },
      },
    ];
    const pairs = pairSessionEvents(events);
    const s1 = pairs.find((p) => p.start?.id === 'start-s1');
    const s2 = pairs.find((p) => p.start?.id === 'start-s2');
    assert(
      'pairSessionEvents: keyed end pairs when end.room_id differs',
      !!s2?.end && s2.end.id === 'end-s2-cross-room'
    );
    assert(
      'pairSessionEvents: LIFO end pairs remaining start (not already-ended orphan)',
      !!s1?.end && s1.end.id === 'end-orphan',
      s1?.end ? `got end ${s1.end.id}` : 's1 has no end'
    );
    assert(
      'pairSessionEvents: cross-room end does not steal later LIFO end',
      s2.end?.id === 'end-s2-cross-room',
      s2.end ? `s2 end overwritten to ${s2.end.id}` : 'missing'
    );
  }

  // Unit: end.created_at before start (dashboard date noon) must still pair by match key.
  {
    const events = [
      {
        id: 'start-late',
        room_id: 'room-date',
        event_type: 'session:start',
        session_id: 's-date',
        created_at: '2030-06-15 20:00:00',
        payload: { sessionId: 's-date', matchId: 's-date', player1: 'A', player2: 'B', gameType: 'game1' },
      },
      {
        id: 'end-early-noon',
        room_id: 'room-date',
        event_type: 'session:end',
        session_id: 's-date',
        created_at: '2030-06-15 12:00:00',
        payload: {
          matchId: 's-date',
          sessionId: 's-date',
          reason: 'edited',
          winnerSlot: '1',
          scores: { p1: 3, p2: 1 },
        },
      },
    ];
    // Newest-first like getAccountSessionEvents
    events.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const pairs = pairSessionEvents(events);
    const rec = pairs.find((p) => p.start?.id === 'start-late');
    assert(
      'pairSessionEvents: end before start still pairs by matchId (not Live)',
      !!rec?.end && rec.end.id === 'end-early-noon' && rec.start.id === 'start-late',
      rec?.end ? `end=${rec.end.id}` : 'no end — would show Live'
    );
  }

  // Unit: prefer race_complete over a later thin end_match (dock double-end).
  {
    const raceEnd = {
      id: 'end-race',
      room_id: 'room-dbl',
      event_type: 'session:end',
      session_id: 's-dbl',
      payload: {
        matchId: 's-dbl',
        reason: 'race_complete',
        winnerSlot: '1',
        scores: { p1: 3, p2: 2 },
        player1Id: 'p1',
        player2Id: 'p2',
        racks: [{ winnerSlot: '1' }, { winnerSlot: '2' }, { winnerSlot: '1' }],
      },
    };
    const thinEnd = {
      id: 'end-thin',
      room_id: 'room-dbl',
      event_type: 'session:end',
      session_id: 's-dbl',
      payload: { matchId: 's-dbl', reason: 'end_match' },
    };
    assert(
      'preferSessionEnd: race_complete beats thin end_match',
      preferSessionEnd(raceEnd, thinEnd)?.id === 'end-race'
    );
    assert(
      'preferSessionEnd: thin end_match does not replace race_complete',
      preferSessionEnd(thinEnd, raceEnd)?.id === 'end-race'
    );

    const events = [
      // Newest first (as getAccountSessionEvents returns)
      thinEnd,
      raceEnd,
      {
        id: 'start-dbl',
        room_id: 'room-dbl',
        event_type: 'session:start',
        session_id: 's-dbl',
        payload: { sessionId: 's-dbl', player1: 'A', player2: 'B', gameType: 'game1' },
      },
    ];
    const pairs = pairSessionEvents(events);
    const rec = pairs.find((p) => p.start?.id === 'start-dbl');
    assert(
      'pairSessionEvents: keeps race_complete when later end_match arrives',
      rec?.end?.id === 'end-race',
      rec?.end ? `got ${rec.end.id}` : 'no end'
    );
    const summary = summarizeAccountStats(events);
    const a = (summary.players || []).find((p) => p.name === 'A' || p.id === 'p1');
    assert(
      'summarizeAccountStats: double end still counts one win (not duplicated)',
      a && a.gamesWon === 1 && a.gamesLost === 0,
      a ? `W=${a.gamesWon} L=${a.gamesLost}` : 'missing player A'
    );
  }

  // Unit: career keys prefer session:end player ids when start had nulls (Create late-bind).
  {
    const createUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const events = [
      {
        id: 'end-late-id',
        room_id: 'room-eager',
        event_type: 'session:end',
        session_id: 'sess-eager',
        created_at: '2026-01-02T12:00:00.000Z',
        payload: {
          player1Id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          player2Id: createUuid,
          player1: 'Alice',
          player2: 'Bob',
          scores: { p1: 1, p2: 0 },
          winnerSlot: '1',
          ballsP1: 2,
          ballsP2: 5,
          racks: [{ winnerSlot: '1' }],
        },
      },
      {
        id: 'start-null-ids',
        room_id: 'room-eager',
        event_type: 'session:start',
        session_id: 'sess-eager',
        created_at: '2026-01-02T11:00:00.000Z',
        payload: {
          player1: 'Alice',
          player2: 'Bob',
          player1Id: null,
          player2Id: null,
          gameType: 'game1',
        },
      },
    ];
    const summary = summarizeAccountStats(events);
    const bob = (summary.players || []).find((p) => p.id === createUuid || p.name === 'Bob');
    const match = (summary.matches || []).find((m) => m.id === 'sess-eager' || m.startEventId === 'start-null-ids');
    assert(
      'summarizeAccountStats: prefers end player2Id over null start id',
      !!bob && bob.id === createUuid && bob.ballsPotted === 5,
      bob ? `${bob.id} balls=${bob.ballsPotted}` : 'Bob missing'
    );
    assert(
      'summarizeAccountStats: match stores end-bound player2Id',
      !!match && match.player2Id === createUuid,
      match ? String(match.player2Id) : 'match missing'
    );
  }

  // Health & static assets
  const health = await fetchJson('/health');
  assert('GET /health ok', health.ok && health.body.ok === true);
  if (health.body.ballImages === false) {
    console.warn('  WARN  ballImages:false on /health — rebuild Docker image with common/images');
  }

  const css = await fetch(`${BASE}/web/shared/styles.css`);
  assert('GET /web/shared/styles.css', css.ok);

  const ballImg = await fetch(`${BASE}/web/images/balls/8ball_small.png`);
  assert('GET /web/images/balls/8ball_small.png', ballImg.ok);

  const ballImgLegacy = await fetch(`${BASE}/images/balls/8ball_small.png`);
  assert('GET /images/balls/8ball_small.png', ballImgLegacy.ok);

  const undoImg = await fetch(`${BASE}/web/images/balls/undo-small.png`);
  assert('GET /web/images/balls/undo-small.png', undoImg.ok);

  const dashJs = await fetch(`${BASE}/web/dashboard/app.js`);
  assert('GET /web/dashboard/app.js', dashJs.ok);
  const dashJsText = await dashJs.text();

  const dashHtml = await fetch(`${BASE}/dashboard`);
  assert('GET /dashboard HTML', dashHtml.ok);
  const dashHtmlText = await dashHtml.text();
  assert(
    'Dashboard has Google Sign in button',
    dashHtmlText.includes('id="googleBtn"')
      && dashHtmlText.includes('Sign in with Google')
      && (dashHtmlText.includes('id="googleBtnMount"') || dashHtmlText.includes('/web/shared/google/g-logo.svg'))
  );
  assert(
    'Dashboard has a single Google auth button',
    !dashHtmlText.includes('id="googleSignUpBtn"') && !dashHtmlText.includes('/web/shared/google/signup.svg')
  );
  assert(
    'Dashboard has billing panel markup',
    dashHtmlText.includes('id="billingPanel"') && dashHtmlText.includes('id="billingAcceptTerms"')
  );
  const tablesPromoIdx = dashHtmlText.indexOf('id="tablesBillingPromo"');
  const tablesTermsIdx = dashHtmlText.indexOf('id="tablesBillingAcceptTerms"');
  const tablesPickerIdx = dashHtmlText.indexOf('id="tablesBillingPlanPicker"');
  assert(
    'Tables billing Terms appear above plan picker',
    tablesPromoIdx >= 0
      && tablesTermsIdx > tablesPromoIdx
      && tablesPickerIdx > tablesTermsIdx
  );
  const billingPanelIdx = dashHtmlText.indexOf('id="billingPanel"');
  const billingTermsIdx = dashHtmlText.indexOf('id="billingAcceptTerms"');
  const billingPickerIdx = dashHtmlText.indexOf('id="billingPlanPicker"');
  assert(
    'Account billing Terms appear above plan picker',
    billingPanelIdx >= 0
      && billingTermsIdx > billingPanelIdx
      && billingPickerIdx > billingTermsIdx
  );
  assert(
    'Dashboard billing CTA supports free-trial styling',
    dashJsText.includes('billing-cta-trial') && dashJsText.includes('Free Trial')
  );
  assert(
    'Dashboard billing status uses Active/Cancelled lifecycle copy',
    dashJsText.includes('describePaidBillingState')
      && dashJsText.includes('cancelAtPeriodEnd')
      && dashJsText.includes('Active (Cancelled)')
      && dashJsText.includes('Active (Trial)')
      && dashJsText.includes('Cancelled')
  );
  assert(
    'Dashboard admin Entitlement through column',
    dashHtmlText.includes('Entitlement through')
      && dashHtmlText.includes('Subscription Start')
      && dashHtmlText.includes('Login Activity')
      && dashJsText.includes('formatAdminAccessEndDate')
      && dashJsText.includes('subscription_started_at')
      && dashJsText.includes('last_login_at')
      && dashJsText.includes('Complimentary (')
  );

  const googleLogo = await fetch(`${BASE}/web/shared/google/g-logo.svg`);
  assert('GET /web/shared/google/g-logo.svg', googleLogo.ok);

  const termsPage = await fetch(`${BASE}/terms`);
  const termsText = termsPage.ok ? await termsPage.text() : '';
  assert('GET /terms', termsPage.ok && termsText.includes('Terms of Service'));
  assert(
    'Terms discloses AI-assisted development',
    /Use of AI in creating the product/i.test(termsText)
      && /artificial intelligence \(AI\) coding assistants/i.test(termsText)
  );
  assert('Terms substitutes placeholders', !termsText.includes('{{ENTITY_NAME}}') && !termsText.includes('{{PUBLIC_URL}}'));

  const privacyPage = await fetch(`${BASE}/privacy`);
  const privacyText = privacyPage.ok ? await privacyPage.text() : '';
  assert('GET /privacy', privacyPage.ok && privacyText.includes('Privacy Policy'));
  assert(
    'Privacy discloses AI development practice',
    /AI used in building the product/i.test(privacyText) && /AI coding assistants/i.test(privacyText)
  );
  assert(
    'Privacy discloses Google Analytics feature measurement',
    /Google Analytics/i.test(privacyText)
      && /measurement ID/i.test(privacyText)
      && /do not include account email or player names/i.test(privacyText)
  );
  assert('Privacy substitutes placeholders', !privacyText.includes('{{ENTITY_NAME}}'));

  const config = await fetchJson('/api/config/public');
  assert('GET /api/config/public', config.ok && config.body.allowDevAuth !== undefined);
  assert(
    'Public config includes termsUrl',
    typeof config.body.termsUrl === 'string' && config.body.termsUrl.includes('/terms')
  );
  assert(
    'Public config includes privacyUrl',
    typeof config.body.privacyUrl === 'string' && config.body.privacyUrl.includes('/privacy')
  );
  assert(
    'Public config includes billingEnabled boolean',
    typeof config.body.billingEnabled === 'boolean'
  );
  assert(
    'Public config includes supportIssuesUrl',
    typeof config.body.supportIssuesUrl === 'string' && config.body.supportIssuesUrl.length > 0
  );
  assert(
    'Public config includes supportContactUrl (string or null)',
    config.body.supportContactUrl === null
      || (typeof config.body.supportContactUrl === 'string'
        && config.body.supportContactUrl.startsWith('mailto:'))
  );

  {
    const { normalizeTierName, getTierDisplayName, getPaidSelfServeTier, getTiersCatalog, getDefaultTierName } =
      await import('../src/quotas.js');
    assert('Tier id: streamer', normalizeTierName('streamer') === 'streamer');
    assert(
      'Tier id: tournament_organizer',
      normalizeTierName('tournament_organizer') === 'tournament_organizer'
    );
    assert(
      'Tier id: league_director',
      normalizeTierName('league_director') === 'league_director'
    );
    assert(
      'Unknown tier falls back to default',
      normalizeTierName('not_a_real_tier') === getDefaultTierName()
    );
    assert('Tier display: streamer', getTierDisplayName('streamer') === 'Streamer');
    assert(
      'Tier display: tournament_organizer',
      getTierDisplayName('tournament_organizer') === 'Tournament Organizer'
    );
    assert(
      'Tier display: league_director',
      getTierDisplayName('league_director') === 'League Director'
    );
    const paid = getPaidSelfServeTier();
    assert(
      'Paid self-serve tiers are three',
      Array.isArray(paid)
        && paid.length === 3
        && paid.includes('streamer')
        && paid.includes('tournament_organizer')
        && paid.includes('league_director')
    );
    const catalog = getTiersCatalog();
    assert(
      'Catalog includes network_organization + selfhost',
      !!catalog.network_organization && !!catalog.selfhost && !catalog.starter
    );
  }

  const plans = await fetchJson('/api/billing/plans');
  assert('GET /api/billing/plans', plans.ok && Array.isArray(plans.body.plans));
  assert(
    'Billing plans include self-serve tiers',
    plans.body.plans.some((p) => p.id === 'streamer' && p.checkout !== undefined)
      && plans.body.plans.some((p) => p.id === 'tournament_organizer')
      && plans.body.plans.some((p) => p.id === 'league_director')
  );
  const showNetworkOrg = process.env.BILLING_SHOW_NETWORK_ORGANIZATION === 'true';
  assert(
    'Network Organization plan hidden unless BILLING_SHOW_NETWORK_ORGANIZATION=true',
    showNetworkOrg
      ? plans.body.plans.some((p) => p.id === 'network_organization' && p.contact === true)
      : !plans.body.plans.some((p) => p.id === 'network_organization')
  );
  assert(
    'Billing plans include trialDays field',
    plans.body.trialDays == null
      || (Number.isFinite(plans.body.trialDays) && plans.body.trialDays >= 0)
  );
  assert(
    'Billing plans include trialEligible boolean',
    typeof plans.body.trialEligible === 'boolean'
  );
  assert(
    'Billing plans include trialConfigured boolean',
    typeof plans.body.trialConfigured === 'boolean'
  );
  assert(
    'Billing plans include stripeConfigured boolean',
    typeof plans.body.stripeConfigured === 'boolean'
  );
  assert(
    'Billing plans include terms/privacy URLs',
    typeof plans.body.termsUrl === 'string' && typeof plans.body.privacyUrl === 'string'
  );

  // Dev auth
  const devSecret = process.env.DEV_AUTH_SECRET || '';
  const devAccountEmail = (process.env.DEV_AUTH_ACCOUNT_EMAIL || '').trim();
  if (!devSecret || !devAccountEmail) {
    console.warn('  SKIP  dev auth tests — set DEV_AUTH_SECRET and DEV_AUTH_ACCOUNT_EMAIL in backend/.env');
  } else {
    const login = await fetchJson('/api/auth/dev-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: devSecret }),
    });
    assert('POST /api/auth/dev-login', login.ok);
    assert('Dev token prefix dev:', login.body.access_token?.startsWith('dev:'));
    // Rooms are created on dock connect — login may return null room.
    assert('Dev login room optional', login.body.room == null || !!login.body.room?.id);
    assert(
      'Dev login does not mint api_key',
      login.body.api_key == null,
      String(login.body.api_key)
    );

    const badLogin = await fetchJson('/api/auth/dev-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: 'definitely-wrong-secret' }),
    });
    assert('Invalid dev secret returns 401', badLogin.status === 401);
    assert('Invalid dev secret error message', badLogin.body.error === 'Invalid dev auth secret');

    let token = login.body.access_token;
    let roomId = login.body.room?.id || null;

    const me = await fetchJson('/api/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert('GET /api/me with dev token', me.ok && me.body.account?.email === devAccountEmail);
    assert(
      'GET /api/me includes quota',
      me.body.quota?.limits
        && (
          me.body.quota.limits.maxApiKeys != null
          || me.body.quota.platform_admin_unlimited === true
          || me.body.quota.self_host_unrestricted === true
        )
    );
    assert(
      'GET /api/me quota uses renamed tier ids',
      me.body.quota?.tier === 'selfhost'
        || me.body.quota?.tier === 'streamer'
        || me.body.quota?.tier === 'tournament_organizer'
        || me.body.quota?.tier === 'league_director'
        || me.body.quota?.tier === 'platform_admin'
        || me.body.quota?.tier === 'network_organization',
      String(me.body.quota?.tier)
    );
    assert(
      'GET /api/me quota includes tierDisplayName',
      typeof me.body.quota?.tierDisplayName === 'string' && me.body.quota.tierDisplayName.length > 0
    );
    assert('GET /api/me includes room_cleanup config', !!me.body.room_cleanup?.grace_ms);
    assert(
      'GET /api/me includes is_platform_admin boolean',
      typeof me.body.is_platform_admin === 'boolean'
    );
    if (config.body.allowDevAuth) {
      assert(
        'Self-host account is unrestricted without Platform Admin',
        me.body.is_platform_admin === false
          && me.body.quota?.self_host_unrestricted === true
          && me.body.quota?.limits?.maxApiKeys == null
      );
      assert(
        'Self-host exposes simulated plan controls',
        me.body.can_simulate_plan === true
          && me.body.account?.simulated_plan === 'unrestricted'
          && Array.isArray(me.body.simulated_plan_options)
          && me.body.simulated_plan_options.length > 0
      );
      const selfSimStreamer = await fetchJson('/api/me/simulated-plan', {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tier: 'streamer' }),
      });
      assert(
        'Self-host PATCH simulated-plan to streamer',
        selfSimStreamer.ok
          && selfSimStreamer.body.simulated_plan === 'streamer'
          && selfSimStreamer.body.quota?.self_host_unrestricted === false
          && selfSimStreamer.body.quota?.limits?.maxApiKeys === 2,
        JSON.stringify(selfSimStreamer.body)
      );
      const selfSimReset = await fetchJson('/api/me/simulated-plan', {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tier: 'unrestricted' }),
      });
      assert(
        'Self-host PATCH simulated-plan back to unrestricted',
        selfSimReset.ok
          && selfSimReset.body.simulated_plan === 'unrestricted'
          && selfSimReset.body.quota?.self_host_unrestricted === true,
        JSON.stringify(selfSimReset.body)
      );
    }
    assert(
      'GET /api/me includes trial_ends_at',
      me.body.account && Object.prototype.hasOwnProperty.call(me.body.account, 'trial_ends_at')
    );
    assert(
      'GET /api/me includes subscription access flags',
      typeof me.body.account?.has_subscription_access === 'boolean'
        && typeof me.body.account?.needs_plan === 'boolean'
        && typeof me.body.account?.is_trialing === 'boolean'
    );
    assert(
      'GET /api/me includes subscription_tier_display',
      typeof me.body.account?.subscription_tier_display === 'string'
    );
    assert(
      'GET /api/me includes billing block',
      me.body.billing
        && typeof me.body.billing.stripeConfigured === 'boolean'
        && typeof me.body.billing.termsUrl === 'string'
        && typeof me.body.billing.privacyUrl === 'string'
    );
    // Self-host / allowDevAuth accounts should have access without Stripe.
    if (config.body.allowDevAuth) {
      assert(
        'Dev/self-host account has subscription access',
        me.body.account.has_subscription_access === true && me.body.account.needs_plan === false
      );
    }
    const accountId = me.body.account?.id;
    const duplicatePlayerName = `Same Name ${Date.now().toString(36)}`;
    const duplicatePlayers = [];
    for (let i = 0; i < 2; i++) {
      const createdPlayer = await fetchJson('/api/players', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: duplicatePlayerName }),
      });
      assert(
        `POST /api/players creates duplicate identity ${i + 1}`,
        createdPlayer.status === 201 && !!createdPlayer.body.player?.id,
        JSON.stringify(createdPlayer.body),
      );
      if (createdPlayer.body.player) duplicatePlayers.push(createdPlayer.body.player);
    }
    assert(
      'Duplicate player names receive distinct UUIDs',
      duplicatePlayers.length === 2 && duplicatePlayers[0].id !== duplicatePlayers[1].id,
      JSON.stringify(duplicatePlayers),
    );
    assert(
      'Created players include date added',
      duplicatePlayers.length === 2
        && duplicatePlayers.every((player) => !Number.isNaN(Date.parse(player.created_at))),
      JSON.stringify(duplicatePlayers),
    );
    const duplicateSearch = await fetchJson(
      `/api/players?q=${encodeURIComponent(duplicatePlayerName)}&limit=8`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const duplicateSearchIds = new Set(
      (duplicateSearch.body.players || [])
        .filter((player) => player.name === duplicatePlayerName)
        .map((player) => player.id),
    );
    assert(
      'GET /api/players returns every same-name identity',
      duplicateSearch.ok
        && duplicatePlayers.every((player) => duplicateSearchIds.has(player.id)),
      JSON.stringify(duplicateSearch.body),
    );

    // Free seats/rooms from prior smoke runs so this account is under tier caps.
    for (const room of me.body.rooms || []) {
      await fetchJson(`/api/rooms/${room.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
    }
    for (const k of me.body.api_keys || []) {
      await fetchJson(`/api/api-keys/${k.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
    }
    roomId = null;

    const postRoomsGone = await fetchJson('/api/rooms', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'should-fail' }),
    });
    assert('POST /api/rooms without kind=impromptu is 410', postRoomsGone.status === 410);

    const postImpromptu = await fetchJson('/api/rooms', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ kind: 'impromptu', label: 'Smoke Impromptu' }),
    });
    assert(
      'POST /api/rooms kind=impromptu creates table',
      postImpromptu.ok && postImpromptu.body.room?.kind === 'impromptu' && !!postImpromptu.body.room?.id,
      JSON.stringify(postImpromptu.body),
    );
    const impromptuRoomId = postImpromptu.body.room?.id;
    if (impromptuRoomId) {
      const impGuestLinks = await fetchJson(`/api/rooms/${impromptuRoomId}/guest-links`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const impGuests = impGuestLinks.body.guest_links || [];
      assert(
        'impromptu auto-creates Guest scorer link',
        impGuests.some((g) => g.label === 'Guest scorer'),
        JSON.stringify(impGuests.map((g) => g.label)),
      );
      assert(
        'impromptu does not create OBS Dock Owner link',
        !impGuests.some((g) => g.label === 'OBS Dock Owner'),
        JSON.stringify(impGuests.map((g) => g.label)),
      );
      const authJoin = await wsJoin({
        roomId: impromptuRoomId,
        client: 'mobile',
        accessToken: token,
      });
      assert(
        'impromptu mobile join claims authority',
        authJoin.data?.is_authority === true && authJoin.data?.room_kind === 'impromptu',
        JSON.stringify(authJoin.data),
      );
      authJoin.ws.send(JSON.stringify({
        type: 'state',
        room_id: impromptuRoomId,
        state: {
          player1Name: 'Alice',
          player2Name: 'Bob',
          p1Score: 1,
          p2Score: 0,
          gameType: 'game1',
        },
      }));
      await new Promise((r) => setTimeout(r, 200));
      authJoin.ws.send(JSON.stringify({
        type: 'session',
        room_id: impromptuRoomId,
        action: 'start',
        payload: {
          sessionId: 'smoke-imp-1',
          player1: 'Alice',
          player2: 'Bob',
          gameType: 'game1',
        },
      }));
      await new Promise((r) => setTimeout(r, 150));
      authJoin.ws.send(JSON.stringify({
        type: 'session',
        room_id: impromptuRoomId,
        action: 'end',
        payload: {
          matchId: 'smoke-imp-1',
          sessionId: 'smoke-imp-1',
          reason: 'end_match',
          winnerSlot: '1',
          scores: { p1: 1, p2: 0 },
          player1: 'Alice',
          player2: 'Bob',
          gameType: 'game1',
        },
      }));
      await waitForWsErrorThenClose(authJoin.ws, 5000).catch(() => null);
      try { authJoin.ws.close(); } catch { /* ignore */ }
      const gone = await fetchJson('/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const stillThere = (gone.body.rooms || []).some((r) => r.id === impromptuRoomId);
      assert('impromptu room deleted after session end', !stillThere);
    }

    // Destroy Table path: discard with abandon_match frees the seat (no history end).
    const postDestroy = await fetchJson('/api/rooms', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ kind: 'impromptu', label: 'Smoke Destroy' }),
    });
    assert(
      'POST /api/rooms creates destroy-smoke table',
      postDestroy.ok && !!postDestroy.body.room?.id,
      JSON.stringify(postDestroy.body),
    );
    const destroyRoomId = postDestroy.body.room?.id;
    if (destroyRoomId) {
      const destroyJoin = await wsJoin({
        roomId: destroyRoomId,
        client: 'mobile',
        accessToken: token,
      });
      assert(
        'destroy-smoke join claims authority',
        destroyJoin.data?.is_authority === true,
        JSON.stringify(destroyJoin.data),
      );
      // Empty table: discard without a prior session start (Destroy Table on fresh seat).
      destroyJoin.ws.send(JSON.stringify({
        type: 'session',
        room_id: destroyRoomId,
        action: 'discard',
        payload: {
          matchId: 'smoke-destroy-empty',
          sessionId: 'smoke-destroy-empty',
          reason: 'abandon_match',
        },
      }));
      await waitForWsErrorThenClose(destroyJoin.ws, 5000).catch(() => null);
      try { destroyJoin.ws.close(); } catch { /* ignore */ }
      const afterEmpty = await fetchJson('/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert(
        'impromptu room deleted after empty discard',
        !(afterEmpty.body.rooms || []).some((r) => r.id === destroyRoomId),
      );
    }

    // Destroy after an in-progress session start (discard, not end).
    const postDestroyLive = await fetchJson('/api/rooms', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ kind: 'impromptu', label: 'Smoke Destroy Live' }),
    });
    const destroyLiveId = postDestroyLive.body.room?.id;
    if (destroyLiveId) {
      const liveJoin = await wsJoin({
        roomId: destroyLiveId,
        client: 'mobile',
        accessToken: token,
      });
      liveJoin.ws.send(JSON.stringify({
        type: 'session',
        room_id: destroyLiveId,
        action: 'start',
        payload: {
          sessionId: 'smoke-destroy-live',
          player1: 'Alice',
          player2: 'Bob',
          gameType: 'game1',
        },
      }));
      await new Promise((r) => setTimeout(r, 150));
      liveJoin.ws.send(JSON.stringify({
        type: 'session',
        room_id: destroyLiveId,
        action: 'discard',
        payload: {
          matchId: 'smoke-destroy-live',
          sessionId: 'smoke-destroy-live',
          reason: 'abandon_match',
        },
      }));
      await waitForWsErrorThenClose(liveJoin.ws, 5000).catch(() => null);
      try { liveJoin.ws.close(); } catch { /* ignore */ }
      const afterLive = await fetchJson('/api/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert(
        'impromptu room deleted after in-progress discard',
        !(afterLive.body.rooms || []).some((r) => r.id === destroyLiveId),
      );
      // Restart-match discard must NOT free the seat — covered implicitly by dock tests;
      // here assert abandon freed and a fresh create still works under quota.
      const recreate = await fetchJson('/api/rooms', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ kind: 'impromptu', label: 'After Destroy' }),
      });
      assert('can create impromptu after destroy frees seat', recreate.ok && !!recreate.body.room?.id);
      if (recreate.body.room?.id) {
        await fetchJson(`/api/rooms/${recreate.body.room.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => null);
      }
    }

    // Impromptu scoring authority smoke — same module mobile hosts as dockless scoring.
    // Covers dock-parity gaps that lifecycle WS smoke does not exercise.
    {
      const { applyImpromptuCommand, createDefaultImpromptuState } = await import(
        '../web/shared/impromptu-authority.js'
      );
      const start = (gameType, extra = {}) => {
        const base = createDefaultImpromptuState({
          player1Name: 'A',
          player2Name: 'B',
          gameType,
          ...extra,
        });
        return applyImpromptuCommand(base, 'select_breaker', { slot: '1' })._private;
      };
      const faded = (state, id) => !!(state.ballGrid?.balls || []).find((b) => b.id === id)?.faded;
      const anyFaded = (state) => (state.ballGrid?.balls || []).some((b) => b.faded);

      // Snooker: red → color re-spot, free ball after foul+switch, frame reset on score_add.
      let sn = start('game8', { ballSelection: 'snooker' });
      sn = applyImpromptuCommand(sn, 'snooker_ball', { ballId: 'ball 1' })._private;
      assert('smoke snooker red → color phase', sn.snookerPhase === 'color');
      sn = applyImpromptuCommand(sn, 'snooker_ball', { ballId: 'ball 7' })._private;
      assert(
        'smoke snooker black re-spots',
        sn.snookerPhase === 'red' && sn.p1Balls === 8 && !faded(sn, 'ball 7'),
      );
      sn = applyImpromptuCommand(sn, 'snooker_foul', { foulKey: 'brown' })._private;
      assert('smoke snooker free ball offered', sn.snookerFreeBallOffered === true && sn.activePlayer === '2');
      const remainingBeforeFree = sn.snookerPointsRemaining;
      sn = applyImpromptuCommand(sn, 'snooker_ball', { ballId: 'ball 10' })._private;
      assert('smoke snooker free ball scores', sn.p2Balls === 5);
      assert(
        'smoke snooker free ball remaining unchanged',
        sn.snookerPointsRemaining === remainingBeforeFree
          && sn.snookerAfterFreeball === true,
        `before=${remainingBeforeFree} after=${sn.snookerPointsRemaining}`,
      );
      sn = applyImpromptuCommand(sn, 'undo', {})._private;
      assert(
        'smoke snooker undo free ball restores offer',
        sn.snookerFreeBallOffered === true && sn.p2Balls === 4 && sn.activePlayer === '2',
      );
      // Miss after red: switch then undo restores colour for original player.
      sn = applyImpromptuCommand(sn, 'undo', {})._private; // undo foul
      sn = applyImpromptuCommand(sn, 'snooker_ball', { ballId: 'ball 1' })._private;
      assert('smoke snooker red before miss', sn.snookerPhase === 'color' && sn.activePlayer === '1');
      sn = applyImpromptuCommand(sn, 'toggle_active_player', { isP1: false })._private;
      assert('smoke snooker miss → red for P2', sn.snookerPhase === 'red' && sn.activePlayer === '2');
      sn = applyImpromptuCommand(sn, 'undo', {})._private;
      assert(
        'smoke snooker undo miss restores colour for P1',
        sn.snookerPhase === 'color' && sn.activePlayer === '1' && sn.p1Balls === 9,
      );
      assert(
        'smoke snooker foul picker keys',
        (sn.ballGrid?.snookerFoulTargets || []).some((t) => t.key === 'black'),
      );
      sn = applyImpromptuCommand(sn, 'snooker_foul', { foulKey: 'brown' })._private;
      sn = applyImpromptuCommand(sn, 'snooker_ball', { ballId: 'ball 10' })._private;
      sn._snookerRedsPotted = 15;
      sn._snookerPhase = 'red';
      sn._snookerCleared = { 'ball 2': true };
      sn = applyImpromptuCommand(sn, 'score_add', { player: '1' })._private;
      assert(
        'smoke snooker score_add resets frame',
        sn.snookerRedsPotted === 0 && sn.snookerPhase === 'red' && sn.p1Balls === 0 && !anyFaded(sn),
      );

      // Bank: pot awards, respot keeps score, first-to-8 clears table.
      let bank = start('game5');
      bank = applyImpromptuCommand(bank, 'toggle_pot', { ballId: 'ball 1' })._private;
      assert('smoke bank pot awards ball', bank.p1Balls === 1 && faded(bank, 'ball 1'));
      const bankAfterRespot = applyImpromptuCommand(bank, 'respot_ball', { ballId: 'ball 1' });
      assert(
        'smoke bank respot keeps score',
        bankAfterRespot.state.p1Balls === 1 && !faded(bankAfterRespot.state, 'ball 1'),
      );
      // First-to-8 from a clean rack (respot path already asserted above).
      bank = start('game5');
      for (let i = 1; i <= 8; i += 1) {
        bank = applyImpromptuCommand(bank, 'toggle_pot', { ballId: `ball ${i}` })._private;
      }
      assert(
        'smoke bank first-to-8 awards rack + clears',
        bank.p1Score === 1 && bank.p1Balls === 0 && bank.awaitingBreaker === true && !anyFaded(bank),
      );

      // One Pocket foul: −1 balls + switch.
      let op = start('game6');
      op = applyImpromptuCommand(op, 'toggle_pot', { ballId: 'ball 2' })._private;
      op = applyImpromptuCommand(op, 'pool_foul', {})._private;
      assert(
        'smoke one-pocket foul deducts and switches',
        op.p1Balls === 0 && op.activePlayer === '2' && op.foulsP1 === 1,
      );

      // Straight: pot +1; 14.1 re-rack at one left.
      let st = start('game4');
      st = applyImpromptuCommand(st, 'toggle_pot', { ballId: 'ball 5' })._private;
      assert('smoke straight pot +1', st.p1Score === 1);
      for (let n = 1; n <= 14; n += 1) {
        if (n === 5) continue;
        st = applyImpromptuCommand(st, 'toggle_pot', { ballId: `ball ${n}` })._private;
      }
      assert(
        'smoke straight 14.1 re-rack',
        st.p1Score === 14 && st.rackBreakerSlot === '1' && !anyFaded(st),
        `score=${st.p1Score} potted=${JSON.stringify(st._potted)}`,
      );

      // Straight Pool scores balls (points), not racks — manual + must not re-prompt breaker.
      let stManual = start('game4');
      stManual = applyImpromptuCommand(stManual, 'score_add', { player: '1' })._private;
      assert(
        'smoke straight score_add keeps breaker (balls not racks)',
        stManual.p1Score === 1
          && stManual.awaitingBreaker === false
          && stManual.rackBreakerSlot === '1'
          && stManual.playerSlotMode === 'active',
        `score=${stManual.p1Score} await=${stManual.awaitingBreaker} breaker=${stManual.rackBreakerSlot}`,
      );
      stManual = applyImpromptuCommand(stManual, 'score_add', { player: '1' })._private;
      assert(
        'smoke straight score_add still no breaker prompt',
        stManual.p1Score === 2 && stManual.awaitingBreaker === false && stManual.rackBreakerSlot === '1',
      );

      // Negative scores allowed (dock foul / postBalls / postScore parity).
      // Straight: fouls and manual − on primary Balls may go below 0.
      let stNeg = start('game4');
      stNeg = applyImpromptuCommand(stNeg, 'score_sub', { player: '1' })._private;
      assert('smoke straight score_sub goes negative', stNeg.p1Score === -1, `score=${stNeg.p1Score}`);
      stNeg = applyImpromptuCommand(stNeg, 'score_add', { player: '1' })._private;
      assert('smoke straight score_add recovers from negative', stNeg.p1Score === 0);
      stNeg = applyImpromptuCommand(stNeg, 'pool_foul', {})._private;
      assert(
        'smoke straight foul goes negative',
        stNeg.p1Score === -1 && stNeg.activePlayer === '2',
        `score=${stNeg.p1Score}`,
      );

      // One Pocket / Bank: secondary balls counters may go below 0 (fouls & manual −).
      let opNeg = start('game6');
      opNeg = applyImpromptuCommand(opNeg, 'balls_sub', { player: '1' })._private;
      assert('smoke one-pocket balls_sub goes negative', opNeg.p1Balls === -1, `balls=${opNeg.p1Balls}`);
      opNeg = applyImpromptuCommand(opNeg, 'pool_foul', {})._private;
      assert(
        'smoke one-pocket foul goes more negative',
        opNeg.p1Balls === -2 && opNeg.activePlayer === '2',
        `balls=${opNeg.p1Balls}`,
      );

      let bankNeg = start('game5');
      bankNeg = applyImpromptuCommand(bankNeg, 'balls_sub', { player: '1' })._private;
      assert('smoke bank balls_sub goes negative', bankNeg.p1Balls === -1, `balls=${bankNeg.p1Balls}`);
      bankNeg = applyImpromptuCommand(bankNeg, 'pool_foul', {})._private;
      assert(
        'smoke bank foul goes more negative',
        bankNeg.p1Balls === -2 && bankNeg.activePlayer === '2',
        `balls=${bankNeg.p1Balls}`,
      );

      // Manual score_add clears tracker for next rack.
      let rack = start('game1');
      rack = applyImpromptuCommand(rack, 'toggle_pot', { ballId: 'ball 1' })._private;
      rack = applyImpromptuCommand(rack, 'score_add', { player: '1' })._private;
      assert(
        'smoke score_add clears balls',
        rack.p1Score === 1 && rack.awaitingBreaker === true && !anyFaded(rack),
      );

      // 9-ball early option / reject / in-order win + cooldown clear.
      let nineEarly = start('game2', { earlyGameBallEnabled: false });
      nineEarly = applyImpromptuCommand(nineEarly, 'toggle_pot', { ballId: 'ball 9' })._private;
      assert(
        'smoke early-9 rejected',
        nineEarly.p1Score === 0 && nineEarly._cooldown?.mode === 'early_reject',
      );
      nineEarly = applyImpromptuCommand(nineEarly, 'clear_tracker_cooldown', {})._private;
      assert('smoke early-9 revive', !faded(nineEarly, 'ball 9'));

      let nineWin = start('game2', { earlyGameBallEnabled: true });
      nineWin = applyImpromptuCommand(nineWin, 'toggle_pot', { ballId: 'ball 9' })._private;
      assert('smoke early-9 option awards', nineWin.p1Score === 1 && nineWin._cooldown?.mode === 'rack_win');
      assert(
        'smoke early-9 counts game-ball pot',
        nineWin._matchBallsP1 === 1 && nineWin._matchRacks?.[0]?.ballsP1 === 1,
        `balls=${nineWin._matchBallsP1}`,
      );
      nineWin = applyImpromptuCommand(nineWin, 'clear_tracker_cooldown', {})._private;
      assert('smoke game-ball cooldown clears', !anyFaded(nineWin));

      // 8-ball: illegal → opponent; ball-set + legal 8 → active.
      let bad8 = start('game1');
      assert('smoke 8-ball defaults useBallSet on', bad8.useBallSet === true);
      bad8 = applyImpromptuCommand(bad8, 'toggle_pot', { ballId: 'ball 1' })._private;
      bad8 = applyImpromptuCommand(bad8, 'toggle_pot', { ballId: 'ball 8' })._private;
      assert(
        'smoke illegal 8 → opponent rack',
        bad8.p1Score === 0 && bad8.p2Score === 1,
        `p1=${bad8.p1Score} p2=${bad8.p2Score}`,
      );

      let set8 = start('game1', { playerBallSet: 'p1Open' });
      set8 = applyImpromptuCommand(set8, 'toggle_pot', { ballId: 'ball 3' })._private;
      set8 = applyImpromptuCommand(set8, 'toggle_pot', { ballId: 'ball 5' })._private;
      assert(
        'smoke ball-set asks on 2nd pot',
        set8.playerBallSet === 'p1Open' && set8.pendingBallElection?.suggestedSet === 'p1red/smalls',
      );
      set8 = applyImpromptuCommand(set8, 'resolve_ball_election', { choice: 'p1red/smalls' })._private;
      assert('smoke ball-set confirm sets solids', set8.playerBallSet === 'p1red/smalls');
      assert('smoke ball-set published for badges', set8.useBallSet === true);
      for (const n of [1, 2, 4, 6, 7]) {
        set8 = applyImpromptuCommand(set8, 'toggle_pot', { ballId: `ball ${n}` })._private;
      }
      set8 = applyImpromptuCommand(set8, 'toggle_pot', { ballId: 'ball 8' })._private;
      assert('smoke legal 8 awards active', set8.p1Score === 1 && set8.p2Score === 0);
      assert(
        'smoke legal 8 includes game ball',
        set8._matchBallsP1 === 8 && set8._matchRacks?.[0]?.ballsP1 === 8,
        `balls=${set8._matchBallsP1}`,
      );

      // Grid sizes
      assert('smoke 9-ball grid size', (start('game2').ballGrid?.balls || []).filter((b) => /^ball \d+$/.test(b.id)).length === 9);
      assert('smoke 10-ball grid size', (start('game3').ballGrid?.balls || []).filter((b) => /^ball \d+$/.test(b.id)).length === 10);
      assert(
        'smoke unity ball file',
        (start('game1', { ballSelection: 'unity' }).ballGrid?.balls || [])
          .find((b) => b.id === 'ball 1')?.file === '1-ball-unity-small.png',
      );
      const goldSmoke = createDefaultImpromptuState({
        player1Name: 'A', player2Name: 'B', gameType: 'game8', ballSelection: 'snooker',
        snookerGoldEnabled: true, p1Balls: 147, rackBreakerSlot: '1', activePlayer: '1',
        _snookerRedsPotted: 15, _snookerPhase: 'red',
        _snookerCleared: {
          'ball 2': true, 'ball 3': true, 'ball 4': true,
          'ball 5': true, 'ball 6': true, 'ball 7': true,
        },
      });
      assert(
        'smoke gold ball available at 147',
        ((goldSmoke.ballGrid?.balls || []).find((b) => b.id === 'ball 8') || {}).disabled === false,
      );

      // Stats smoke: rack breakdown + Straight longest run on session:end.
      let statsPool = start('game1');
      statsPool = applyImpromptuCommand(statsPool, 'score_add', { player: '1' })._private;
      statsPool = applyImpromptuCommand(statsPool, 'select_breaker', { slot: '1' })._private;
      statsPool = applyImpromptuCommand(statsPool, 'toggle_active_player', { isP1: false })._private;
      statsPool = applyImpromptuCommand(statsPool, 'score_add', { player: '2' })._private;
      const poolEnd = applyImpromptuCommand(statsPool, 'end_match', {});
      const poolEndPayload = (poolEnd.sessionEvents || []).find((ev) => ev.action === 'end')?.payload;
      assert(
        'smoke session:end racks + B&R',
        poolEndPayload?.racks?.length === 2
          && poolEndPayload.racks[0].breakAndRun === true
          && poolEndPayload.breakAndRunsP1 === 1
          && poolEndPayload.scores?.p1 === 1
          && poolEndPayload.scores?.p2 === 1,
        JSON.stringify(poolEndPayload),
      );

      let statsStraight = start('game4');
      for (const n of [1, 2, 3, 4]) {
        statsStraight = applyImpromptuCommand(statsStraight, 'toggle_pot', { ballId: `ball ${n}` })._private;
      }
      statsStraight = applyImpromptuCommand(statsStraight, 'toggle_active_player', { isP1: false })._private;
      statsStraight = applyImpromptuCommand(statsStraight, 'toggle_pot', { ballId: 'ball 6' })._private;
      const stEnd = applyImpromptuCommand(statsStraight, 'end_match', {});
      const stEndPayload = (stEnd.sessionEvents || []).find((ev) => ev.action === 'end')?.payload;
      assert(
        'smoke straight highestRun on session:end',
        stEndPayload?.highestRunP1 === 4
          && stEndPayload?.highestRunP2 === 1
          && Array.isArray(stEndPayload?.racks)
          && stEndPayload.racks.length === 0,
        JSON.stringify(stEndPayload),
      );

      let statsFrame = start('game8', { ballSelection: 'snooker' });
      statsFrame = applyImpromptuCommand(statsFrame, 'snooker_ball', { ballId: 'ball 1' })._private;
      statsFrame = applyImpromptuCommand(statsFrame, 'snooker_ball', { ballId: 'ball 7' })._private;
      statsFrame = applyImpromptuCommand(statsFrame, 'score_add', { player: '1' })._private;
      const snEnd = applyImpromptuCommand(statsFrame, 'end_match', {});
      const snEndPayload = (snEnd.sessionEvents || []).find((ev) => ev.action === 'end')?.payload;
      assert(
        'smoke snooker frame racks + HB on session:end',
        snEndPayload?.racks?.length === 1
          && snEndPayload.racks[0].highestBreakP1 === 8
          && snEndPayload.highestBreakP1 === 8,
        JSON.stringify(snEndPayload),
      );
    }

    // Create named OBS Dock Key (required label; default role trusted_operator)
    let apiKey = null;
    let apiKeyId = null;
    const missingLabel = await fetchJson('/api/api-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert('POST /api/api-keys requires name', missingLabel.status === 400);

    const badRole = await fetchJson('/api/api-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'bad-role', role: 'owner' }),
    });
    assert('POST /api/api-keys invalid role 400', badRole.status === 400);

    const primaryKeyLabel = `smoke-test-${Date.now()}`;
    const keyRes = await fetchJson('/api/api-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: primaryKeyLabel }),
    });
    if (keyRes.ok) {
      assert('POST /api/api-keys', keyRes.body.key?.length === 32);
      assert(
        'POST /api/api-keys default role trusted_operator',
        keyRes.body.role === 'trusted_operator',
        String(keyRes.body.role)
      );
      apiKey = keyRes.body.key;
      apiKeyId = keyRes.body.id;
      const viewRes = await fetchJson(`/api/api-keys/${keyRes.body.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert('GET /api/api-keys/:keyId', viewRes.ok && viewRes.body.key === apiKey);
      const duplicateLabel = await fetchJson('/api/api-keys', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: `  ${primaryKeyLabel.toUpperCase()}  ` }),
      });
      assert(
        'POST /api/api-keys rejects duplicate label case-insensitively',
        duplicateLabel.status === 409 && duplicateLabel.body.code === 'duplicate_key_label',
        JSON.stringify(duplicateLabel.body)
      );
      const revokeForReuse = await fetchJson(`/api/api-keys/${apiKeyId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert('DELETE /api/api-keys frees its label', revokeForReuse.ok);
      const reusedLabel = await fetchJson('/api/api-keys', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: primaryKeyLabel.toUpperCase() }),
      });
      assert(
        'POST /api/api-keys permits a revoked label',
        reusedLabel.ok && reusedLabel.body.key?.length === 32,
        JSON.stringify(reusedLabel.body)
      );
      if (reusedLabel.ok) {
        apiKey = reusedLabel.body.key;
        apiKeyId = reusedLabel.body.id;
      }
    } else {
      assert('POST /api/api-keys at limit or ok', keyRes.status === 403 && keyRes.body.code === 'api_key_limit');
      // Need a key for dock tests — create by revoking one first
      const keys = me.body.api_keys || [];
      if (keys[0]) {
        await fetchJson(`/api/api-keys/${keys[0].id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        const retry = await fetchJson('/api/api-keys', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ label: 'smoke-test-retry' }),
        });
        assert('POST /api/api-keys after revoke', retry.ok && retry.body.key?.length === 32);
        apiKey = retry.body.key;
        apiKeyId = retry.body.id;
      } else {
        assert('Have API key for dock tests', false, 'no keys and create failed');
      }
    }

    // Dock without key rejected; dock with key creates room
    const smokeInstance = `smoke-${Date.now()}`;
    try {
      await wsJoin({ client: 'dock', accessToken: token, instanceId: 'smoke-no-key' });
      assert('Dock join without api_key rejected', false, 'should have failed');
    } catch (e) {
      assert(
        'Dock join without api_key rejected',
        e.code === 'dock_key_required' || /dock key/i.test(e.message),
        e.message
      );
    }
    if (apiKey) {
      try {
        const boot = await wsJoin({ client: 'dock', apiKey, instanceId: smokeInstance });
        roomId = boot.data.room_id;
        assert('Dock join creates room', !!roomId);
        const pongP = waitForWsMessage(boot.ws, (m) => m.type === 'pong', 3000);
        boot.ws.send(JSON.stringify({ type: 'ping' }));
        const pong = await pongP;
        assert('Hub answers ping with pong', pong && pong.type === 'pong');
        boot.ws.close();
        await sleep(150);
      } catch (e) {
        assert('Dock join creates room', false, e.message);
      }
      // Stale room UUID from another/deleted table must not block Dock Key join.
      try {
        const stale = await wsJoin({
          client: 'dock',
          apiKey,
          instanceId: smokeInstance,
          roomId: '00000000-0000-4000-8000-000000000099',
        });
        assert(
          'Dock join ignores stale room_id',
          !!stale.data?.room_id && stale.data.room_id === roomId,
          JSON.stringify(stale.data)
        );
        stale.ws.close();
        await sleep(150);
      } catch (e) {
        assert('Dock join ignores stale room_id', false, e.message);
      }
    }

    // Remove regenerate path — seat id stays stable; compromise = Remove then Create
    if (apiKeyId && apiKey && roomId) {
      let dockToKick = null;
      try {
        dockToKick = await wsJoin({ client: 'dock', apiKey, instanceId: smokeInstance });
        const dockKeyId = dockToKick.data.api_key_id || apiKeyId;
        assert('Dock join reports api_key_id', !!dockToKick.data.api_key_id, JSON.stringify(dockToKick.data));
        assert(
          'Dock join includes role/permissions',
          dockToKick.data.role === 'trusted_operator' && !!dockToKick.data.permissions,
          JSON.stringify({ role: dockToKick.data.role, permissions: dockToKick.data.permissions })
        );
        const regenGone = await fetchJson(`/api/api-keys/${dockKeyId}/regenerate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
        assert('POST /api/api-keys/:id/regenerate removed', regenGone.status === 404);

        // Default OBS Dock Owner guest token created on first dock join
        const guestLinks = await fetchJson(`/api/rooms/${roomId}/guest-links`, {
          headers: { 'X-Api-Key': apiKey },
        });
        assert('GET guest-links via dock key', guestLinks.ok);
        const owners = (guestLinks.body.guest_links || []).filter((g) => g.label === 'OBS Dock Owner');
        assert('Dock join creates OBS Dock Owner once', owners.length === 1, `count=${owners.length}`);
        dockToKick.ws.close();
        await sleep(150);
        const dockAgain = await wsJoin({ client: 'dock', apiKey, instanceId: smokeInstance });
        const guestLinks2 = await fetchJson(`/api/rooms/${roomId}/guest-links`, {
          headers: { 'X-Api-Key': apiKey },
        });
        const owners2 = (guestLinks2.body.guest_links || []).filter((g) => g.label === 'OBS Dock Owner');
        assert('Second dock join does not mint second OBS Dock Owner', owners2.length === 1);
        dockAgain.ws.close();
        await sleep(100);
      } catch (e) {
        assert('Dock join role + OBS Dock Owner guest', false, e.message);
        if (dockToKick) try { dockToKick.ws.close(); } catch (_) { /* ignore */ }
      }
    }

    if (apiKeyId) {
      try {
        const renamed = await fetchJson(`/api/api-keys/${apiKeyId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ label: 'browser-test-shared' }),
        });
        assert(
          'PATCH /api/api-keys/:id rename',
          renamed.ok && renamed.body.label === 'browser-test-shared',
          `status=${renamed.status} body=${JSON.stringify(renamed.body)}`,
        );
        const meAfterRename = await fetchJson('/api/me', { headers: { Authorization: `Bearer ${token}` } });
        const keyRow = (meAfterRename.body.api_keys || []).find((k) => k.id === apiKeyId);
        assert('Renamed key appears in /api/me', keyRow?.label === 'browser-test-shared');
      } catch (e) {
        assert('PATCH /api/api-keys/:id rename', false, e.message);
      }
    }

    if (apiKey && smokeInstance && roomId) {
      try {
        const dockReuse = await wsJoin({ client: 'dock', apiKey, instanceId: smokeInstance });
        assert('Dock reconnect same instance reuses room', dockReuse.data.room_id === roomId);
        dockReuse.ws.close();
        await sleep(100);
      } catch (e) {
        assert('Dock reconnect same instance reuses room', false, e.message);
      }
    }

    // Removing a Dock Key must kick the live dock and delete its table immediately.
    try {
      const tempKeyRes = await fetchJson('/api/api-keys', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: 'revoke-kick-temp' }),
      });
      assert('POST temp key for revoke kick', tempKeyRes.ok && !!tempKeyRes.body.key, JSON.stringify(tempKeyRes.body));
      const tempKey = tempKeyRes.body.key;
      const tempKeyId = tempKeyRes.body.id;
      const tempDock = await wsJoin({
        client: 'dock',
        apiKey: tempKey,
        instanceId: `revoke-kick-${Date.now()}`,
      });
      const tempRoomId = tempDock.data.room_id;
      assert('Temp dock creates room', !!tempRoomId);
      const kickP = waitForWsErrorThenClose(tempDock.ws);
      const revoked = await fetchJson(`/api/api-keys/${tempKeyId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert('DELETE api-key kicks dock', revoked.ok && Number(revoked.body.kicked) >= 1, JSON.stringify(revoked.body));
      assert('DELETE api-key deletes room', revoked.body.room_deleted === true, JSON.stringify(revoked.body));
      assert(
        'DELETE response drops key and room',
        !(revoked.body.api_keys || []).some((k) => k.id === tempKeyId)
          && !(revoked.body.rooms || []).some((r) => r.id === tempRoomId),
        JSON.stringify({ keys: revoked.body.api_keys, rooms: revoked.body.rooms })
      );
      const kick = await kickP;
      assert(
        'Live dock receives revoke/close',
        kick.code === 'api_key_revoked' || kick.code === 'room_deleted' || kick.code === 'closed',
        JSON.stringify(kick)
      );
      const meAfterRevoke = await fetchJson('/api/me', { headers: { Authorization: `Bearer ${token}` } });
      assert(
        'Revoked key and room gone from /api/me',
        !(meAfterRevoke.body.api_keys || []).some((k) => k.id === tempKeyId)
          && !(meAfterRevoke.body.rooms || []).some((r) => r.id === tempRoomId)
      );
    } catch (e) {
      assert('Remove Dock Key kicks connection and deletes table', false, e.message);
    }

    if (!roomId) {
      assert('Have roomId for remaining tests', false, 'dock did not create a room');
    }

    // Invalidate sessions — old token dies, fresh token works
    const invalidated = await fetchJson('/api/sessions/invalidate-all', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert('POST /api/sessions/invalidate-all', invalidated.ok);
    assert('Sign Out Everywhere does not keep this session', !invalidated.body.access_token);
    assert(
      'Sign Out Everywhere reports guests_revoked count',
      typeof invalidated.body.guests_revoked === 'number',
      String(invalidated.body.guests_revoked)
    );
    const staleMe = await fetchJson('/api/me', { headers: { Authorization: `Bearer ${token}` } });
    assert('Old token rejected after invalidate', staleMe.status === 401);
    const relogin = await fetchJson('/api/auth/dev-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: devSecret }),
    });
    assert(
      'Relogin does not mint api_key',
      relogin.ok && relogin.body.api_key == null,
      String(relogin.body.api_key)
    );
    let tokenFresh = relogin.body.access_token;
    const meFresh = await fetchJson('/api/me', { headers: { Authorization: `Bearer ${tokenFresh}` } });
    assert('Fresh login works after invalidate', meFresh.ok);

    // Live admin mobile is disconnected (not just token-invalidated)
    try {
      const mobileLive = await wsJoin({ roomId, client: 'mobile', accessToken: tokenFresh });
      assert('WS join mobile + dev token', mobileLive.data.room_id === roomId);
      const kickedP = waitForWsErrorThenClose(mobileLive.ws);
      const kickInv = await fetchJson('/api/sessions/invalidate-all', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      assert('Sign Out Everywhere ok', kickInv.ok && !kickInv.body.access_token);
      const kicked = await kickedP;
      assert('Sign Out Everywhere disconnects mobile WS', kicked.code === 'session_revoked');
      const relogin2 = await fetchJson('/api/auth/dev-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: devSecret }),
      });
      tokenFresh = relogin2.body.access_token;
    } catch (e) {
      assert('WS join mobile + disconnect on Sign Out Everywhere', false, e.message);
    }

    // Option A: one key = one dock seat (reject second dock; keep first)
    if (apiKey) {
      let seatA;
      try {
        seatA = await wsJoin({
          client: 'dock',
          apiKey,
          instanceId: smokeInstance,
          clientSessionId: 'dock-sess-a',
          clientVersion: '8.4.0-test',
        });
        let rejected = false;
        try {
          await wsJoin({
            client: 'dock',
            apiKey,
            instanceId: `${smokeInstance}-b`,
            clientSessionId: 'dock-sess-b',
          });
        } catch (e) {
          rejected = e.code === 'api_key_in_use' || /already in use/i.test(e.message);
          assert('Same API key rejects second dock', rejected, e.message);
        }
        if (!rejected) {
          assert('Same API key rejects second dock', false, 'second dock was allowed');
        }
        assert('First dock kept after conflict', seatA.ws.readyState === 1);

        // Same client_session_id reclaim displaces the first seat.
        const seatReclaim = await assertSeatDisplace(
          'Same session reclaim',
          seatA.ws,
          () => wsJoin({
            client: 'dock',
            apiKey,
            instanceId: `${smokeInstance}-reclaim`,
            clientSessionId: 'dock-sess-a',
            clientVersion: '8.4.0-reclaim',
          })
        );
        assert('Same session reclaim joins dock', !!seatReclaim.data.room_id);
        seatReclaim.ws.close();
        await new Promise((r) => setTimeout(r, 100));

        // Different session + takeover displaces the holder.
        const holder = await wsJoin({
          client: 'dock',
          apiKey,
          instanceId: smokeInstance,
          clientSessionId: 'dock-sess-holder',
        });
        const taker = await assertSeatDisplace(
          'Dock takeover',
          holder.ws,
          () => wsJoin({
            client: 'dock',
            apiKey,
            instanceId: `${smokeInstance}-take`,
            clientSessionId: 'dock-sess-taker',
            takeover: true,
          })
        );
        assert('Dock takeover joins', !!taker.data.room_id);
        taker.ws.close();
        await new Promise((r) => setTimeout(r, 100));

        // Last connection detail survives on the api_key even after disconnect.
        if (apiKeyId) {
          const localDb = new Database(SQLITE_PATH);
          const keyRow = localDb.prepare(
            'SELECT last_client_version, last_seen_at FROM api_keys WHERE id = ?'
          ).get(apiKeyId);
          localDb.close();
          assert(
            'api_keys.last_client_version persisted',
            !!(keyRow && keyRow.last_client_version),
            keyRow?.last_client_version || 'missing'
          );
          assert(
            'api_keys.last_seen_at persisted',
            !!(keyRow && keyRow.last_seen_at),
            keyRow?.last_seen_at || 'missing'
          );
        }
      } catch (e) {
        assert('Same API key rejects second dock', false, e.message);
        if (seatA) try { seatA.ws.close(); } catch (_) { /* ignore */ }
      }
    }

    // Keys = tables: two Dock Keys with the same instance_id get two rooms
    if (apiKey) {
      const keyBRes = await fetchJson('/api/api-keys', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: `table-b-${Date.now().toString(36)}` }),
      });
      if (keyBRes.ok) {
        let dockA;
        let dockB;
        try {
          dockA = await wsJoin({ client: 'dock', apiKey, instanceId: 'default' });
          dockB = await wsJoin({ client: 'dock', apiKey: keyBRes.body.key, instanceId: 'default' });
          assert(
            'Two keys + default instance → two rooms',
            !!dockA.data.room_id &&
              !!dockB.data.room_id &&
              dockA.data.room_id !== dockB.data.room_id,
            `${dockA.data.room_id} vs ${dockB.data.room_id}`
          );
          const roomA = dockA.data.room_id;
          dockA.ws.close();
          await sleep(100);
          const reconnect = await wsJoin({ client: 'dock', apiKey, instanceId: 'default' });
          assert(
            'Same key reconnect reuses room',
            reconnect.data.room_id === roomA,
            reconnect.data.room_id
          );
          reconnect.ws.close();
          dockA = null;
        } catch (e) {
          assert('Two keys + default instance → two rooms', false, e.message);
        } finally {
          try { dockA?.ws.close(); } catch (_) { /* ignore */ }
          try { dockB?.ws.close(); } catch (_) { /* ignore */ }
          await sleep(100);
          if (keyBRes.body.id) {
            await fetchJson(`/api/api-keys/${keyBRes.body.id}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${tokenFresh}` },
            });
          }
          // Prune rooms from this check so later seat tests have headroom.
          const meAfterTwoKeys = await fetchJson('/api/me', {
            headers: { Authorization: `Bearer ${tokenFresh}` },
          });
          for (const room of meAfterTwoKeys.body.rooms || []) {
            await fetchJson(`/api/rooms/${room.id}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${tokenFresh}` },
            });
          }
          roomId = null;
        }
      } else {
        assert(
          'Two keys + default instance → two rooms',
          false,
          `second key create failed: ${keyBRes.status} ${JSON.stringify(keyBRes.body)}`
        );
      }
    }

    // WebSocket: dock api key
    let dockJoin;
    try {
      dockJoin = await wsJoin({ client: 'dock', apiKey, instanceId: smokeInstance });
      assert('WS join dock + api_key', !!dockJoin.data.room_id);
      roomId = dockJoin.data.room_id;
    } catch (e) {
      assert('WS join dock + api_key', false, e.message);
    }

    // Command relay dock → mobile
    if (dockJoin) {
      try {
        const mobile2 = await wsJoin({ roomId, client: 'mobile', accessToken: tokenFresh });
        const cmdPromise = wsOnce(mobile2.ws);
        dockJoin.ws.send(JSON.stringify({
          type: 'command',
          room_id: roomId,
          action: 'score_add',
          payload: { player: '1' },
          source: 'dock',
        }));
        const received = await cmdPromise;
        assert('Command relay dock → mobile', received.type === 'command' && received.action === 'score_add');
        mobile2.ws.close();
        dockJoin.ws.close();
      } catch (e) {
        assert('Command relay dock → mobile', false, e.message);
        dockJoin.ws.close();
      }
    }

    // Invalid dev token rejected gracefully (no 500)
    try {
      await wsJoin({ roomId, client: 'mobile', accessToken: 'dev:' });
      assert('Empty dev token rejected', false, 'should have failed');
    } catch (e) {
      assert('Empty dev token rejected', /invalid|token|access/i.test(e.message), e.message);
    }

    // Wrong room forbidden
    try {
      await wsJoin({
        roomId: '00000000-0000-0000-0000-000000000000',
        client: 'mobile',
        accessToken: tokenFresh,
      });
      assert('Wrong room rejected', false, 'should have failed');
    } catch (e) {
      assert('Wrong room rejected', /room|forbidden|not found|no access|table/i.test(e.message), e.message);
    }

    // Session + state persistence
    const dock2 = await wsJoin({ client: 'dock', apiKey, instanceId: smokeInstance }).catch(() => null);
    if (dock2) {
      if (duplicatePlayers.length === 2) {
        const duplicateSessionId = `same-name-${Date.now().toString(36)}`;
        dock2.ws.send(JSON.stringify({
          type: 'session',
          room_id: roomId,
          action: 'start',
          payload: {
            gameType: 'game1',
            player1: duplicatePlayerName,
            player2: duplicatePlayerName,
            player1Id: duplicatePlayers[0].id,
            player2Id: duplicatePlayers[1].id,
            sessionId: duplicateSessionId,
          },
        }));
        dock2.ws.send(JSON.stringify({
          type: 'session',
          room_id: roomId,
          action: 'end',
          payload: {
            matchId: duplicateSessionId,
            sessionId: duplicateSessionId,
            winnerSlot: '1',
            scores: { p1: 3, p2: 1 },
            reason: 'race_complete',
          },
        }));
        await sleep(200);
        const duplicateStats = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const duplicateMatch = (duplicateStats.body.matches || []).find(
          (match) => match.id === duplicateSessionId,
        );
        const playerIds = new Set((duplicateStats.body.players || []).map((player) => player.id));
        assert(
          'Same-name match remains assigned to selected UUIDs',
          duplicateStats.ok
            && duplicateMatch?.player1Id === duplicatePlayers[0].id
            && duplicateMatch?.player2Id === duplicatePlayers[1].id
            && playerIds.has(duplicatePlayers[0].id)
            && playerIds.has(duplicatePlayers[1].id),
          JSON.stringify(duplicateMatch || duplicateStats.body),
        );
      }
      dock2.ws.send(JSON.stringify({
        type: 'session',
        room_id: roomId,
        action: 'start',
        payload: { gameType: 'game1', player1: 'A', player2: 'B', sessionId: 'smoke-match' },
      }));
      dock2.ws.send(JSON.stringify({
        type: 'state',
        room_id: roomId,
        state: { player1Name: 'A', player2Name: 'B', p1Score: 1, p2Score: 0, gameType: 'game1' },
      }));
      await sleep(200);
      dock2.ws.send(JSON.stringify({
        type: 'session',
        room_id: roomId,
        action: 'end',
        payload: { matchId: 'smoke-match', sessionId: 'smoke-match', winnerSlot: '1', scores: { p1: 5, p2: 2 }, reason: 'race_complete' },
      }));
      await sleep(200);
      const events = await fetchJson(`/api/rooms/${roomId}/events?limit=5`, {
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      assert('Events persisted', events.ok && Array.isArray(events.body) && events.body.length > 0);

      // Round-trip: unique match → GET /api/stats returns player W/L + match history
      const rtSuffix = Date.now().toString(36).slice(-6);
      const rtSessionId = `stats-rt-${rtSuffix}`;
      const rtP1Name = `RtP1_${rtSuffix}`;
      const rtP2Name = `RtP2_${rtSuffix}`;
      dock2.ws.send(JSON.stringify({
        type: 'session',
        room_id: roomId,
        action: 'start',
        payload: {
          gameType: 'game1',
          player1: rtP1Name,
          player2: rtP2Name,
          sessionId: rtSessionId,
          gameInfo: `CloudStatsRT ${rtSuffix}`,
        },
      }));
      await sleep(1100);
      dock2.ws.send(JSON.stringify({
        type: 'session',
        room_id: roomId,
        action: 'end',
        payload: {
          matchId: rtSessionId,
          sessionId: rtSessionId,
          winnerSlot: '1',
          scores: { p1: 2, p2: 1 },
          reason: 'race_complete',
          breakAndRunsP1: 1,
          tableRunsP2: 1,
          ballsP1: 9,
          ballsP2: 6,
        },
      }));
      await sleep(300);
      const rtStats = await fetchJson('/api/stats', {
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      assert(
        'Stats round-trip GET /api/stats',
        rtStats.ok && Array.isArray(rtStats.body.players) && Array.isArray(rtStats.body.matches)
      );
      const rtMatch = (rtStats.body.matches || []).find(
        (m) => m.status === 'completed' &&
          ((m.id === rtSessionId) || (m.player1Name === rtP1Name && m.player2Name === rtP2Name))
      );
      assert('Stats round-trip match in history', !!rtMatch, `session=${rtSessionId}`);
      assert(
        'Stats round-trip match score 2-1',
        !!(rtMatch && rtMatch.scores && rtMatch.scores.p1 === 2 && rtMatch.scores.p2 === 1),
        rtMatch && JSON.stringify(rtMatch.scores)
      );
      assert(
        'Stats round-trip winnerSlot P1',
        !!(rtMatch && String(rtMatch.winnerSlot) === '1'),
        rtMatch && String(rtMatch.winnerSlot)
      );
      const rtPlayer1 = (rtStats.body.players || []).find((p) => p.name === rtP1Name);
      const rtPlayer2 = (rtStats.body.players || []).find((p) => p.name === rtP2Name);
      assert('Stats round-trip P1 on leaderboard', !!rtPlayer1);
      assert('Stats round-trip P2 on leaderboard', !!rtPlayer2);
      assert(
        'Stats leaderboard players include date added',
        !Number.isNaN(Date.parse(rtPlayer1?.createdAt))
          && !Number.isNaN(Date.parse(rtPlayer2?.createdAt)),
        JSON.stringify({ p1: rtPlayer1?.createdAt, p2: rtPlayer2?.createdAt }),
      );
      assert(
        'Stats round-trip P1 gamesWon ≥ 1',
        !!(rtPlayer1 && rtPlayer1.gamesWon >= 1),
        rtPlayer1 && JSON.stringify(rtPlayer1)
      );
      assert(
        'Stats round-trip P2 gamesLost ≥ 1',
        !!(rtPlayer2 && rtPlayer2.gamesLost >= 1),
        rtPlayer2 && JSON.stringify(rtPlayer2)
      );
      assert(
        'Stats round-trip P1 racksWon ≥ 2',
        !!(rtPlayer1 && rtPlayer1.racksWon >= 2),
        rtPlayer1 && String(rtPlayer1.racksWon)
      );
      assert(
        'Stats round-trip match player ids present',
        !!(rtMatch && rtMatch.player1Id && rtMatch.player2Id &&
          rtMatch.player1Id !== rtMatch.player2Id),
        rtMatch && `${rtMatch.player1Id}/${rtMatch.player2Id}`
      );
      assert(
        'Stats round-trip stamps api_key_id',
        !!(rtMatch && rtMatch.api_key_id === apiKeyId),
        rtMatch && String(rtMatch.api_key_id)
      );

      const statsUnauth = await fetchJson('/api/stats');
      assert('GET /api/stats unauthorized', statsUnauth.status === 401);
      const stats = await fetchJson('/api/stats', {
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      assert('GET /api/stats', stats.ok && Array.isArray(stats.body.players) && Array.isArray(stats.body.matches));

      // Public player / event leaderboard share smoke
      const publicPlayerMissing = await fetchJson('/api/public/players/00000000-0000-4000-8000-000000000099');
      assert('GET /api/public/players/:id unknown', publicPlayerMissing.status === 404);
      const playerPage = await fetch(`${BASE}/player/00000000-0000-4000-8000-000000000099`);
      assert('GET /player/:id serves HTML', playerPage.ok && String(playerPage.headers.get('content-type') || '').includes('text/html'));
      const boardPage = await fetch(`${BASE}/l/lb_missing_token`);
      assert('GET /l/:token serves HTML', boardPage.ok && String(boardPage.headers.get('content-type') || '').includes('text/html'));
      const shareUnauth = await fetchJson('/api/stats/leaderboard-shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventQuery: 'Open' }),
      });
      assert('POST /api/stats/leaderboard-shares unauthorized', shareUnauth.status === 401);
      const shareEmpty = await fetchJson('/api/stats/leaderboard-shares', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert('POST /api/stats/leaderboard-shares rejects empty scope', shareEmpty.status === 400);
      const shareOk = await fetchJson('/api/stats/leaderboard-shares', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ eventQuery: 'Cloud API Smoke Event' }),
      });
      assert(
        'POST /api/stats/leaderboard-shares',
        shareOk.ok && !!shareOk.body.token && !!shareOk.body.url,
        JSON.stringify(shareOk.body)
      );
      const publicBoard = await fetchJson(`/api/public/leaderboards/${encodeURIComponent(shareOk.body.token)}`);
      assert(
        'GET /api/public/leaderboards/:token',
        publicBoard.ok
          && publicBoard.body.eventQuery === 'Cloud API Smoke Event'
          && Array.isArray(publicBoard.body.players),
        JSON.stringify(publicBoard.body)
      );
      const rosterPlayer = (stats.body.players || []).find((p) => p?.id);
      if (rosterPlayer?.id) {
        const publicPlayer = await fetchJson(`/api/public/players/${encodeURIComponent(rosterPlayer.id)}`);
        assert(
          'GET /api/public/players/:id',
          publicPlayer.ok
            && publicPlayer.body.player?.id === rosterPlayer.id
            && Array.isArray(publicPlayer.body.matches),
          JSON.stringify(publicPlayer.body?.player)
        );
      }

      const editable = (stats.body.matches || []).find((m) => m.startEventId && m.status === 'completed');
      if (editable) {
        const patched = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: 'Alice',
            player2Name: 'Bob',
            gameType: 'game1',
            scores: { p1: 3, p2: 7 },
          }),
        });
        assert('PATCH /api/stats/matches/:id', patched.ok && patched.body.ok === true);
        const patchedWithExtras = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: 'Alice',
            player2Name: 'Bob',
            gameType: 'game1',
            scores: { p1: 3, p2: 7 },
            breakAndRunsP1: 1,
            breakAndRunsP2: 0,
            tableRunsP1: 0,
            tableRunsP2: 2,
            ballsP1: 12,
            ballsP2: 18,
          }),
        });
        assert('PATCH match extras', patchedWithExtras.ok && patchedWithExtras.body.ok === true);
        const statsAfterExtras = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const updatedMatch = (statsAfterExtras.body.matches || []).find((m) => m.startEventId === editable.startEventId);
        assert(
          'Stats include B&R / TR / balls',
          !!updatedMatch &&
            updatedMatch.breakAndRunsP1 === 1 &&
            updatedMatch.tableRunsP2 === 2 &&
            updatedMatch.ballsP2 === 18
        );
        assert(
          'Winner derived from scores',
          !!updatedMatch && updatedMatch.winnerSlot === '2'
        );
        assert(
          'PATCH keeps match completed (not Live)',
          !!updatedMatch && updatedMatch.status === 'completed',
          updatedMatch ? `status=${updatedMatch.status}` : 'match missing'
        );

        // Play → edit: rack durations survive PATCH when clients omit timing.
        {
          const durSuffix = Date.now().toString(36).slice(-6);
          const durSessionId = `stats-dur-${durSuffix}`;
          const durP1 = `DurP1_${durSuffix}`;
          const durP2 = `DurP2_${durSuffix}`;
          dock2.ws.send(JSON.stringify({
            type: 'session',
            room_id: roomId,
            action: 'start',
            payload: {
              gameType: 'game1',
              player1: durP1,
              player2: durP2,
              sessionId: durSessionId,
              gameInfo: `CloudDur ${durSuffix}`,
            },
          }));
          await sleep(300);
          dock2.ws.send(JSON.stringify({
            type: 'session',
            room_id: roomId,
            action: 'end',
            payload: {
              matchId: durSessionId,
              sessionId: durSessionId,
              winnerSlot: '1',
              scores: { p1: 2, p2: 1 },
              reason: 'race_complete',
              breakAndRunsP1: 1,
              tableRunsP2: 1,
              ballsP1: 16,
              ballsP2: 7,
              racks: [
                {
                  rackNumber: 1,
                  winnerSlot: '1',
                  breakAndRun: true,
                  ballsP1: 8,
                  ballsP2: 0,
                  foulsP1: 0,
                  foulsP2: 0,
                  startedAt: '2026-09-01T12:00:00.000Z',
                  timestamp: '2026-09-01T12:05:00.000Z',
                  durationSeconds: 300,
                },
                {
                  rackNumber: 2,
                  winnerSlot: '2',
                  tableRun: true,
                  ballsP1: 0,
                  ballsP2: 7,
                  foulsP1: 0,
                  foulsP2: 1,
                  startedAt: '2026-09-01T12:05:00.000Z',
                  timestamp: '2026-09-01T12:12:00.000Z',
                  durationSeconds: 420,
                },
                {
                  rackNumber: 3,
                  winnerSlot: '1',
                  ballsP1: 8,
                  ballsP2: 0,
                  foulsP1: 0,
                  foulsP2: 0,
                  startedAt: '2026-09-01T12:12:00.000Z',
                  timestamp: '2026-09-01T12:18:00.000Z',
                  durationSeconds: 360,
                },
              ],
            },
          }));
          await sleep(400);
          const durStats = await fetchJson('/api/stats', {
            headers: { Authorization: `Bearer ${tokenFresh}` },
          });
          const durMatch = (durStats.body.matches || []).find(
            (m) => m.status === 'completed' &&
              ((m.id === durSessionId) || (m.player1Name === durP1 && m.player2Name === durP2)),
          );
          assert('Duration match in history', !!durMatch && !!durMatch.startEventId, `session=${durSessionId}`);
          assert(
            'Duration match seeded rack timings',
            !!(durMatch && Array.isArray(durMatch.racks) &&
              Number(durMatch.racks[0]?.durationSeconds) === 300 &&
              Number(durMatch.racks[1]?.durationSeconds) === 420 &&
              Number(durMatch.racks[2]?.durationSeconds) === 360),
            durMatch && JSON.stringify(durMatch.racks),
          );
          const beforeCareerP1 = (durStats.body.players || []).find((p) => p.name === durP1);
          const beforeCareerP2 = (durStats.body.players || []).find((p) => p.name === durP2);
          assert('Duration match P1 career win', !!(beforeCareerP1 && beforeCareerP1.gamesWon >= 1));

          // PATCH racks without timing (legacy editor) — durations must be preserved.
          const omitPatch = await fetchJson(`/api/stats/matches/${durMatch.startEventId}`, {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${tokenFresh}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              player1Name: durP1,
              player2Name: durP2,
              gameType: 'game1',
              racks: [
                { winnerSlot: '1', breakAndRun: true, ballsP1: 8, ballsP2: 0, foulsP1: 0, foulsP2: 0 },
                { winnerSlot: '1', ballsP1: 8, ballsP2: 0, foulsP1: 0, foulsP2: 0 },
                { winnerSlot: '1', ballsP1: 8, ballsP2: 0, foulsP1: 0, foulsP2: 0 },
              ],
            }),
          });
          assert('PATCH omit-duration ok', omitPatch.ok && omitPatch.body.ok === true, JSON.stringify(omitPatch.body));
          const afterOmit = await fetchJson('/api/stats', {
            headers: { Authorization: `Bearer ${tokenFresh}` },
          });
          const omitMatch = (afterOmit.body.matches || []).find((m) => m.startEventId === durMatch.startEventId);
          assert(
            'PATCH omit-duration preserves rack durations',
            !!(omitMatch &&
              Number(omitMatch.racks?.[0]?.durationSeconds) === 300 &&
              Number(omitMatch.racks?.[1]?.durationSeconds) === 420 &&
              Number(omitMatch.racks?.[2]?.durationSeconds) === 360),
            omitMatch && JSON.stringify(omitMatch.racks),
          );
          assert(
            'PATCH omit-duration preserves startedAt',
            omitMatch?.racks?.[0]?.startedAt === '2026-09-01T12:00:00.000Z',
            omitMatch && String(omitMatch.racks?.[0]?.startedAt),
          );
          assert(
            'PATCH omit-duration updates score to 3-0',
            !!(omitMatch && omitMatch.scores?.p1 === 3 && omitMatch.scores?.p2 === 0),
            omitMatch && JSON.stringify(omitMatch.scores),
          );
          const afterOmitP1 = (afterOmit.body.players || []).find((p) => p.name === durP1);
          const afterOmitP2 = (afterOmit.body.players || []).find((p) => p.name === durP2);
          assert(
            'Career still shows P1 win after timed edit',
            !!(afterOmitP1 && afterOmitP1.gamesWon >= (beforeCareerP1?.gamesWon || 1)),
            JSON.stringify({ before: beforeCareerP1, after: afterOmitP1 }),
          );
          assert(
            'Career still shows P2 loss after timed edit',
            !!(afterOmitP2 && afterOmitP2.gamesLost >= (beforeCareerP2?.gamesLost || 1)),
            JSON.stringify({ before: beforeCareerP2, after: afterOmitP2 }),
          );

          // PATCH with explicit durations — new values must stick.
          const includePatch = await fetchJson(`/api/stats/matches/${durMatch.startEventId}`, {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${tokenFresh}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              player1Name: durP1,
              player2Name: durP2,
              gameType: 'game1',
              racks: [
                {
                  winnerSlot: '1',
                  breakAndRun: true,
                  ballsP1: 8,
                  ballsP2: 0,
                  foulsP1: 0,
                  foulsP2: 0,
                  durationSeconds: 111,
                  startedAt: '2026-09-02T10:00:00.000Z',
                  timestamp: '2026-09-02T10:01:51.000Z',
                },
                {
                  winnerSlot: '2',
                  ballsP1: 0,
                  ballsP2: 7,
                  foulsP1: 0,
                  foulsP2: 0,
                  durationSeconds: 222,
                  startedAt: '2026-09-02T10:01:51.000Z',
                  timestamp: '2026-09-02T10:05:33.000Z',
                },
              ],
            }),
          });
          assert('PATCH include-duration ok', includePatch.ok && includePatch.body.ok === true, JSON.stringify(includePatch.body));
          const afterInclude = await fetchJson('/api/stats', {
            headers: { Authorization: `Bearer ${tokenFresh}` },
          });
          const includeMatch = (afterInclude.body.matches || []).find((m) => m.startEventId === durMatch.startEventId);
          assert(
            'PATCH include-duration updates rack timings',
            !!(includeMatch &&
              Number(includeMatch.racks?.[0]?.durationSeconds) === 111 &&
              Number(includeMatch.racks?.[1]?.durationSeconds) === 222 &&
              includeMatch.racks?.[0]?.startedAt === '2026-09-02T10:00:00.000Z'),
            includeMatch && JSON.stringify(includeMatch.racks),
          );
          assert(
            'PATCH include-duration updates score to 1-1',
            !!(includeMatch && includeMatch.scores?.p1 === 1 && includeMatch.scores?.p2 === 1),
            includeMatch && JSON.stringify(includeMatch.scores),
          );
        }

        // Regression: date-picker noon UTC must not move end before start (Live orphan).
        {
          const forceDb = new Database(SQLITE_PATH);
          const startEv = forceDb.prepare(
            'SELECT id, session_id, payload FROM match_events WHERE id = ?'
          ).get(editable.startEventId);
          const startPayload = JSON.parse(startEv?.payload || '{}');
          const matchKey = String(startPayload.sessionId || startPayload.matchId || startEv?.session_id || '');
          forceDb.prepare(
            `UPDATE match_events SET created_at = '2030-06-15 20:00:00' WHERE id = ?`
          ).run(editable.startEventId);
          const endEv = forceDb.prepare(
            `SELECT id, payload FROM match_events
             WHERE event_type = 'session:end'
               AND (session_id = ? OR payload LIKE ?)
             ORDER BY created_at DESC LIMIT 1`
          ).get(matchKey, `%"${matchKey}"%`);
          if (endEv?.id) {
            forceDb.prepare(
              `UPDATE match_events SET created_at = '2030-06-15 20:05:00' WHERE id = ?`
            ).run(endEv.id);
          }
          forceDb.close();
          if (endEv?.id) {
            const earlyDatePatch = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${tokenFresh}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                player1Name: 'Alice',
                player2Name: 'Bob',
                gameType: 'game1',
                scores: { p1: 3, p2: 7 },
                completedAt: '2030-06-15T12:00:00.000Z',
              }),
            });
            assert('PATCH early calendar noon accepted', earlyDatePatch.ok && earlyDatePatch.body.ok === true);
            const statsAfterEarlyDate = await fetchJson('/api/stats', {
              headers: { Authorization: `Bearer ${tokenFresh}` },
            });
            const afterEarly = (statsAfterEarlyDate.body.matches || [])
              .find((m) => m.startEventId === editable.startEventId);
            assert(
              'PATCH date edit keeps completed (end not before start)',
              !!afterEarly && afterEarly.status === 'completed',
              afterEarly ? `status=${afterEarly.status}` : 'match missing'
            );
          }
        }

        const drawPatch = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: 'Alice',
            player2Name: 'Bob',
            gameType: 'game1',
            scores: { p1: 4, p2: 4 },
          }),
        });
        assert('PATCH match draw scores', drawPatch.ok && drawPatch.body.ok === true);
        const statsAfterDraw = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const drawMatch = (statsAfterDraw.body.matches || []).find((m) => m.startEventId === editable.startEventId);
        assert(
          'Draw winnerSlot from equal scores',
          !!drawMatch && drawMatch.winnerSlot === 'draw' &&
            drawMatch.scores && drawMatch.scores.p1 === 4 && drawMatch.scores.p2 === 4
        );

        const drawRacksPatch = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: 'Alice',
            player2Name: 'Bob',
            gameType: 'game1',
            racks: [
              { rackNumber: 1, winnerSlot: '1' },
              { rackNumber: 2, winnerSlot: '2' },
            ],
          }),
        });
        assert('PATCH match draw via racks', drawRacksPatch.ok && drawRacksPatch.body.ok === true);
        const statsAfterDrawRacks = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const drawRacksMatch = (statsAfterDrawRacks.body.matches || []).find((m) => m.startEventId === editable.startEventId);
        assert(
          'Draw winnerSlot from tied racks',
          !!drawRacksMatch && drawRacksMatch.winnerSlot === 'draw' &&
            drawRacksMatch.scores && drawRacksMatch.scores.p1 === 1 && drawRacksMatch.scores.p2 === 1
        );

        const snookerExtras = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: 'Alice',
            player2Name: 'Bob',
            gameType: 'game8',
            scores: { p1: 3, p2: 2 },
            highestBreakP1: 42,
            highestBreakP2: 28,
            foulsP1: 4,
            foulsP2: 1,
            ballsP1: 20,
            ballsP2: 15,
          }),
        });
        assert('PATCH snooker foul extras', snookerExtras.ok && snookerExtras.body.ok === true);
        const statsAfterSnooker = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const snookerMatch = (statsAfterSnooker.body.matches || []).find((m) => m.startEventId === editable.startEventId);
        assert(
          'Stats include snooker fouls',
          !!snookerMatch &&
            snookerMatch.gameType === 'game8' &&
            snookerMatch.foulsP1 === 4 &&
            snookerMatch.foulsP2 === 1 &&
            snookerMatch.highestBreakP1 === 42
        );
        assert(
          'Snooker edit clears prior B&R/TR',
          !!snookerMatch &&
            Number(snookerMatch.breakAndRunsP1 || 0) === 0 &&
            Number(snookerMatch.breakAndRunsP2 || 0) === 0 &&
            Number(snookerMatch.tableRunsP1 || 0) === 0 &&
            Number(snookerMatch.tableRunsP2 || 0) === 0
        );

        const snookerRejectRunOuts = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: 'Alice',
            player2Name: 'Bob',
            gameType: 'game8',
            racks: [
              { winnerSlot: '1', breakAndRun: true, highestBreakP1: 50, highestBreakP2: 0 },
              { winnerSlot: '2', tableRun: true, highestBreakP1: 0, highestBreakP2: 40 },
            ],
            breakAndRunsP1: 9,
            tableRunsP2: 9,
          }),
        });
        assert('PATCH snooker ignores B&R/TR', snookerRejectRunOuts.ok && snookerRejectRunOuts.body.ok === true);
        const statsAfterSnookerRunOuts = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const snookerNoRunOut = (statsAfterSnookerRunOuts.body.matches || [])
          .find((m) => m.startEventId === editable.startEventId);
        assert(
          'Snooker match stores no B&R/TR',
          !!snookerNoRunOut &&
            Number(snookerNoRunOut.breakAndRunsP1 || 0) === 0 &&
            Number(snookerNoRunOut.breakAndRunsP2 || 0) === 0 &&
            Number(snookerNoRunOut.tableRunsP1 || 0) === 0 &&
            Number(snookerNoRunOut.tableRunsP2 || 0) === 0 &&
            !(snookerNoRunOut.racks || []).some((r) => r.breakAndRun || r.tableRun),
          JSON.stringify({
            br: snookerNoRunOut?.breakAndRunsP1,
            tr: snookerNoRunOut?.tableRunsP2,
            racks: snookerNoRunOut?.racks,
          }),
        );
        const alicePlayer = (statsAfterSnooker.body.players || []).find((p) => p.name === 'Alice');
        assert(
          'Player rollup includes fouls',
          !!alicePlayer && alicePlayer.fouls === 4,
          alicePlayer ? String(alicePlayer.fouls) : 'missing'
        );
        assert('Player has stable id', !!alicePlayer?.id && alicePlayer.id !== 'alice');
        const renamed = await fetchJson('/api/stats/players', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ id: alicePlayer.id, to: 'Alicia' }),
        });
        assert('PATCH /api/stats/players', renamed.ok && renamed.body.updated >= 1);
        const caseOnlyRename = await fetchJson('/api/stats/players', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ id: alicePlayer.id, to: 'ALICIA' }),
        });
        assert(
          'PATCH /api/stats/players case-only',
          caseOnlyRename.ok && caseOnlyRename.body.updated >= 1,
          JSON.stringify(caseOnlyRename.body),
        );
        const statsAfterCase = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const aliciaPlayer = (statsAfterCase.body.players || []).find(
          (p) => p.id === alicePlayer.id,
        );
        assert(
          'Case-only rename updates roster display',
          !!aliciaPlayer && aliciaPlayer.name === 'ALICIA',
          aliciaPlayer ? aliciaPlayer.name : 'missing',
        );
        const dupA = crypto.randomUUID();
        const dupB = crypto.randomUUID();
        // Same display name, two ids — allowed in match edit
        const sameNameEdit = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: 'John',
            player2Name: 'John',
            player1Id: dupA,
            player2Id: dupB,
            gameType: 'game1',
            scores: { p1: 1, p2: 0 },
          }),
        });
        assert(
          'PATCH allows duplicate display names with distinct ids',
          sameNameEdit.ok && sameNameEdit.body.ok === true,
          JSON.stringify(sameNameEdit.body),
        );
        const deleted = await fetchJson(`/api/stats/matches/${editable.startEventId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert('DELETE /api/stats/matches/:id', deleted.ok && deleted.body.ok === true);

        // Dedicated player + match for DELETE /api/stats/players/:id
        const victimPlayerId = crypto.randomUUID();
        const opponentPlayerId = crypto.randomUUID();
        const deleteVictimStart = crypto.randomUUID();
        const deleteVictimEnd = crypto.randomUUID();
        const deleteVictimSession = `del-player-${deleteVictimStart.slice(0, 8)}`;
        const seedDb = new Database(SQLITE_PATH);
        seedDb.pragma('foreign_keys = ON');
        seedDb.prepare(
          `INSERT INTO account_players (id, account_id, name, name_normalized, last_seen_at)
           VALUES (?, ?, ?, ?, datetime('now'))`
        ).run(victimPlayerId, accountId, 'DeleteMe', 'deleteme');
        seedDb.prepare(
          `INSERT INTO account_players (id, account_id, name, name_normalized, last_seen_at)
           VALUES (?, ?, ?, ?, datetime('now'))`
        ).run(opponentPlayerId, accountId, 'KeepMe', 'keepme');
        seedDb.prepare(
          `INSERT INTO match_events (id, account_id, room_id, session_id, event_type, payload, source_client)
           VALUES (?, ?, ?, ?, 'session:start', ?, 'dock')`
        ).run(
          deleteVictimStart,
          accountId,
          roomId,
          deleteVictimSession,
          JSON.stringify({
            sessionId: deleteVictimSession,
            player1: 'DeleteMe',
            player2: 'KeepMe',
            player1Id: victimPlayerId,
            player2Id: opponentPlayerId,
            gameType: 'game1',
          }),
        );
        seedDb.prepare(
          `INSERT INTO match_events (id, account_id, room_id, session_id, event_type, payload, source_client)
           VALUES (?, ?, ?, ?, 'session:end', ?, 'dock')`
        ).run(
          deleteVictimEnd,
          accountId,
          roomId,
          deleteVictimSession,
          JSON.stringify({
            matchId: deleteVictimSession,
            sessionId: deleteVictimSession,
            scores: { p1: 2, p2: 1 },
            winner: '1',
          }),
        );
        seedDb.close();

        const deletedPlayer = await fetchJson(`/api/stats/players/${encodeURIComponent(victimPlayerId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'DELETE /api/stats/players/:id',
          deletedPlayer.ok && deletedPlayer.body.ok === true && deletedPlayer.body.rosterDeleted === true,
          JSON.stringify(deletedPlayer.body),
        );
        assert(
          'DELETE player removes matches',
          Number(deletedPlayer.body.deletedMatches) >= 1,
          String(deletedPlayer.body.deletedMatches),
        );
        const statsAfterDeletePlayer = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Deleted player gone from roster',
          !(statsAfterDeletePlayer.body.players || []).some((p) => p.id === victimPlayerId),
        );
        assert(
          'Deleted player matches gone',
          !(statsAfterDeletePlayer.body.matches || []).some(
            (m) => m.player1Id === victimPlayerId || m.player2Id === victimPlayerId,
          ),
        );
        const rosterCheck = new Database(SQLITE_PATH, { readonly: true });
        const victimRow = rosterCheck.prepare(
          'SELECT id FROM account_players WHERE id = ? AND account_id = ?'
        ).get(victimPlayerId, accountId);
        const keepRow = rosterCheck.prepare(
          'SELECT id FROM account_players WHERE id = ? AND account_id = ?'
        ).get(opponentPlayerId, accountId);
        rosterCheck.close();
        assert('Deleted player removed from account_players', !victimRow);
        assert('Peer player kept in account_players', !!keepRow);

        // Zero-stat roster players still appear in GET /api/stats (for delete / browse).
        const zeroStatId = crypto.randomUUID();
        const zeroStatDb = new Database(SQLITE_PATH);
        zeroStatDb.pragma('foreign_keys = ON');
        zeroStatDb.prepare(
          `INSERT INTO account_players (id, account_id, name, name_normalized, last_seen_at)
           VALUES (?, ?, ?, ?, datetime('now'))`
        ).run(zeroStatId, accountId, 'ZeroStatZed', 'zerostatzed');
        zeroStatDb.close();
        const statsWithZero = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const zeroPlayer = (statsWithZero.body.players || []).find((p) => p.id === zeroStatId);
        assert(
          'Zero-stat roster player in GET /api/stats',
          !!zeroPlayer && zeroPlayer.name === 'ZeroStatZed'
            && Number(zeroPlayer.gamesWon || 0) === 0
            && Number(zeroPlayer.gamesLost || 0) === 0,
          JSON.stringify(zeroPlayer),
        );
        const rankedBeforeZero = (statsWithZero.body.players || []).findIndex((p) =>
          (Number(p.gamesWon) || 0) + (Number(p.gamesDrawn) || 0) + (Number(p.gamesLost) || 0) > 0
        );
        const zeroIndex = (statsWithZero.body.players || []).findIndex((p) => p.id === zeroStatId);
        let orderOk = true;
        let seenUnplayed = false;
        for (const p of statsWithZero.body.players || []) {
          const played = (Number(p.gamesWon) || 0) + (Number(p.gamesDrawn) || 0) + (Number(p.gamesLost) || 0) > 0;
          if (!played) seenUnplayed = true;
          else if (seenUnplayed) orderOk = false;
        }
        assert(
          'Zero-stat player listed after ranked players',
          zeroIndex >= 0 && orderOk && (rankedBeforeZero < 0 || zeroIndex > rankedBeforeZero),
          `zero=${zeroIndex} ranked=${rankedBeforeZero} orderOk=${orderOk}`,
        );
      } else {
        assert('PATCH /api/stats/matches/:id', false, 'no completed match to edit');
      }

      // Abandon an in-progress (unended) match — stats-only discard of session:start
      const abandonStartId = crypto.randomUUID();
      const abandonSession = `abandon-${abandonStartId.slice(0, 8)}`;
      const abandonDb = new Database(SQLITE_PATH);
      abandonDb.pragma('foreign_keys = ON');
      abandonDb.prepare(
        `INSERT INTO match_events (id, account_id, room_id, session_id, event_type, payload, source_client)
         VALUES (?, ?, ?, ?, 'session:start', ?, 'dock')`
      ).run(
        abandonStartId,
        accountId,
        roomId,
        abandonSession,
        JSON.stringify({ sessionId: abandonSession, gameType: 'game1', player1: 'LiveP1', player2: 'LiveP2' })
      );
      abandonDb.close();
      const beforeAbandon = await fetchJson('/api/stats', {
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      const liveBefore = (beforeAbandon.body.matches || []).find((m) => m.startEventId === abandonStartId);
      assert('Active match appears in stats', !!liveBefore && liveBefore.status === 'active');
      const abandonCmdP = waitForWsMessage(
        dock2.ws,
        (d) => d.type === 'command' && d.action === 'abandon_match'
      );
      const abandoned = await fetchJson(`/api/stats/matches/${abandonStartId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      assert('Abandon in-progress match', abandoned.ok && abandoned.body.ok === true && abandoned.body.abandoned === true);
      assert(
        'Abandon notifies connected dock',
        abandoned.body.dockNotified === true
      );
      try {
        const abandonCmd = await abandonCmdP;
        assert(
          'Abandon relays abandon_match command',
          abandonCmd.action === 'abandon_match' &&
            String(abandonCmd.payload?.matchId || '') === abandonSession,
          JSON.stringify(abandonCmd.payload || {})
        );
      } catch (e) {
        assert('Abandon relays abandon_match command', false, e.message);
      }
      const afterAbandon = await fetchJson('/api/stats', {
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      const liveAfter = (afterAbandon.body.matches || []).find((m) => m.startEventId === abandonStartId);
      assert('Abandoned match removed from stats', !liveAfter);

      dock2.ws.close();
    } else {
      assert('Events persisted', false, 'dock join failed');
    }

    // Dock key roles: dashboard JWT-only, operator/trusted/admin mutation gates, guest-link rules
    // Reuse the primary key + one second seat for role checks.
    try {
      await wsJoin({ client: 'dashboard', apiKey });
      assert('Dashboard WS join with API key rejected', false, 'should have failed');
    } catch (e) {
      assert(
        'Dashboard WS join with API key rejected',
        e.code === 'dashboard_jwt_required' || /dashboard|sign-in|jwt/i.test(e.message),
        e.message
      );
    }

    let secondKey = null;
    let secondKeyId = null;
    const secondRes = await fetchJson('/api/api-keys', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenFresh}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'smoke-second', role: 'trusted_operator' }),
    });
    if (secondRes.ok && secondRes.body.key) {
      secondKey = secondRes.body.key;
      secondKeyId = secondRes.body.id;
      assert('Create second trusted key', secondRes.body.role === 'trusted_operator');
    } else {
      assert(
        'Create second trusted key',
        false,
        secondRes.body?.code || secondRes.body?.error || `status=${secondRes.status}`
      );
    }

    const ownMatch = (await fetchJson('/api/stats', {
      headers: { Authorization: `Bearer ${tokenFresh}` },
    })).body?.matches?.find((m) => m.api_key_id === apiKeyId && m.status === 'completed' && m.startEventId);

    if (ownMatch && apiKey) {
      const trustedPatch = await fetchJson(`/api/stats/matches/${ownMatch.startEventId}`, {
        method: 'PATCH',
        headers: {
          'X-Api-Key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          player1Name: ownMatch.player1Name,
          player2Name: ownMatch.player2Name,
          gameType: ownMatch.gameType || 'game1',
          scores: ownMatch.scores || { p1: 2, p2: 1 },
        }),
      });
      assert('Trusted PATCH own match OK', trustedPatch.ok, JSON.stringify(trustedPatch.body));
    } else {
      assert('Trusted PATCH own match OK', false, 'no stamped own match');
    }

    if (secondKey && secondKeyId && apiKey) {
      const otherInst = `${smokeInstance}-other`;
      try {
        const otherDock = await wsJoin({ client: 'dock', apiKey: secondKey, instanceId: otherInst });
        const otherRoom = otherDock.data.room_id;
        const otherSession = `other-write-${Date.now().toString(36)}`;
        otherDock.ws.send(JSON.stringify({
          type: 'session',
          room_id: otherRoom,
          action: 'start',
          payload: {
            gameType: 'game1',
            player1: 'OtherP1',
            player2: 'OtherP2',
            sessionId: otherSession,
          },
        }));
        await sleep(200);
        otherDock.ws.send(JSON.stringify({
          type: 'session',
          room_id: otherRoom,
          action: 'end',
          payload: {
            matchId: otherSession,
            sessionId: otherSession,
            winnerSlot: '2',
            scores: { p1: 0, p2: 1 },
            reason: 'race_complete',
          },
        }));
        await sleep(250);
        otherDock.ws.close();
        await sleep(100);
        const otherStats = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const otherMatch = (otherStats.body.matches || []).find(
          (m) => m.api_key_id === secondKeyId && m.status === 'completed'
        );
        assert('Other trusted match stamped', !!otherMatch?.startEventId);
        if (otherMatch) {
          const crossPatch = await fetchJson(`/api/stats/matches/${otherMatch.startEventId}`, {
            method: 'PATCH',
            headers: {
              'X-Api-Key': apiKey,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              player1Name: otherMatch.player1Name,
              player2Name: otherMatch.player2Name,
              gameType: 'game1',
              scores: { p1: 3, p2: 3 },
            }),
          });
          assert('Trusted PATCH other key match 403', crossPatch.status === 403);
          const trustedPlayerDel = await fetchJson(
            `/api/stats/players/${encodeURIComponent(otherMatch.player1Id)}`,
            {
              method: 'DELETE',
              headers: { 'X-Api-Key': apiKey },
            }
          );
          assert('Trusted player delete 403', trustedPlayerDel.status === 403);
        }
      } catch (e) {
        assert('Trusted other-key mutation gates', false, e.message);
      }

      // Flip second seat to operator
      const toOp = await fetchJson(`/api/api-keys/${secondKeyId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'operator' }),
      });
      assert('PATCH second key to operator', toOp.ok && toOp.body.role === 'operator');

      if (ownMatch) {
        const opPatch = await fetchJson(`/api/stats/matches/${ownMatch.startEventId}`, {
          method: 'PATCH',
          headers: {
            'X-Api-Key': secondKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: ownMatch.player1Name,
            player2Name: ownMatch.player2Name,
            gameType: ownMatch.gameType || 'game1',
            scores: { p1: 9, p2: 0 },
          }),
        });
        assert('Operator PATCH match 403', opPatch.status === 403);
        const opDel = await fetchJson(`/api/stats/matches/${ownMatch.startEventId}`, {
          method: 'DELETE',
          headers: { 'X-Api-Key': secondKey },
        });
        assert('Operator DELETE match 403', opDel.status === 403);
        const opPlayer = await fetchJson('/api/stats/players', {
          method: 'PATCH',
          headers: {
            'X-Api-Key': secondKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ id: ownMatch.player1Id, to: 'Nope' }),
        });
        assert('Operator player rename 403', opPlayer.status === 403);
      }

      try {
        // Reuse the second seat's existing room (selfhost table cap is 2).
        const opDock = await wsJoin({
          client: 'dock',
          apiKey: secondKey,
          instanceId: otherInst,
        });
        const opRoom = opDock.data.room_id;
        const opSession = `op-write-${Date.now().toString(36)}`;
        opDock.ws.send(JSON.stringify({
          type: 'session',
          room_id: opRoom,
          action: 'start',
          payload: { gameType: 'game1', player1: 'OpP1', player2: 'OpP2', sessionId: opSession },
        }));
        await sleep(200);
        opDock.ws.send(JSON.stringify({
          type: 'session',
          room_id: opRoom,
          action: 'end',
          payload: {
            matchId: opSession,
            sessionId: opSession,
            winnerSlot: '1',
            scores: { p1: 1, p2: 0 },
            reason: 'race_complete',
          },
        }));
        await sleep(250);
        const opList = await fetchJson(`/api/rooms/${opRoom}/guest-links`, {
          headers: { 'X-Api-Key': secondKey },
        });
        assert('Operator GET default guest link OK', opList.ok);
        const owners = (opList.body.guest_links || []).filter((g) => g.label === 'OBS Dock Owner');
        assert('Operator room has OBS Dock Owner', owners.length >= 1);
        const opCreate = await fetchJson(`/api/rooms/${opRoom}/guest-link`, {
          method: 'POST',
          headers: {
            'X-Api-Key': secondKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ label: 'op-extra' }),
        });
        assert('Operator POST guest-link 403', opCreate.status === 403);
        if (owners[0]?.token) {
          const opRevoke = await fetchJson(`/api/guest-links/${owners[0].token}`, {
            method: 'DELETE',
            headers: { 'X-Api-Key': secondKey },
          });
          assert('Operator DELETE guest-link 403', opRevoke.status === 403);
        }
        opDock.ws.close();
        await sleep(100);
        const opStats = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const opMatch = (opStats.body.matches || []).find((m) => m.id === opSession || m.player1Name === 'OpP1');
        assert('Operator session write still OK', !!opMatch && opMatch.api_key_id === secondKeyId);
      } catch (e) {
        assert('Operator session write / guest gates', false, e.message);
      }

      // Flip second seat to administrator — can mutate matches written by the primary key
      const toAdmin = await fetchJson(`/api/api-keys/${secondKeyId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'administrator' }),
      });
      assert('PATCH second key to administrator', toAdmin.ok && toAdmin.body.role === 'administrator');
      if (ownMatch) {
        const adminPatch = await fetchJson(`/api/stats/matches/${ownMatch.startEventId}`, {
          method: 'PATCH',
          headers: {
            'X-Api-Key': secondKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: ownMatch.player1Name,
            player2Name: ownMatch.player2Name,
            gameType: ownMatch.gameType || 'game1',
            scores: ownMatch.scores || { p1: 2, p2: 1 },
          }),
        });
        assert('Administrator key PATCH any match OK', adminPatch.ok, JSON.stringify(adminPatch.body));
      }
    }

    if (apiKeyId) {
      const rolePatch = await fetchJson(`/api/api-keys/${apiKeyId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'administrator' }),
      });
      assert(
        'PATCH /api/api-keys/:id role',
        rolePatch.ok && rolePatch.body.role === 'administrator',
        JSON.stringify(rolePatch.body)
      );

      if (apiKey && roomId) {
        let liveDock = null;
        try {
          liveDock = await wsJoin({
            client: 'dock',
            apiKey,
            instanceId: smokeInstance || `role-live-${Date.now()}`,
          });
          const roleWait = waitForWsMessage(liveDock.ws, (d) => d.type === 'role_updated', 5000);
          const livePatch = await fetchJson(`/api/api-keys/${apiKeyId}`, {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${tokenFresh}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ role: 'operator' }),
          });
          assert(
            'PATCH role while dock connected',
            livePatch.ok && livePatch.body.role === 'operator' && Number(livePatch.body.notified) >= 1,
            JSON.stringify(livePatch.body)
          );
          const roleMsg = await roleWait;
          assert(
            'Live dock receives role_updated',
            roleMsg.role === 'operator' &&
              roleMsg.permissions &&
              roleMsg.permissions.canEditOwnMatch === false &&
              roleMsg.permissions.canCreateGuestLinks === false,
            JSON.stringify(roleMsg)
          );
          liveDock.ws.close();
          await sleep(100);
        } catch (e) {
          assert('Live dock role update push', false, e.message);
          if (liveDock) try { liveDock.ws.close(); } catch (_) { /* ignore */ }
        }
      }

      await fetchJson(`/api/api-keys/${apiKeyId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'trusted_operator' }),
      });
    }

    if (apiKey && roomId) {
      const trustedExtra = await fetchJson(`/api/rooms/${roomId}/guest-link`, {
        method: 'POST',
        headers: {
          'X-Api-Key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: 'trusted-extra' }),
      });
      assert('Trusted create extra guest link on own room OK', trustedExtra.ok && !!trustedExtra.body.token);
      const fakeRoom = '00000000-0000-0000-0000-000000000099';
      const otherRoom = await fetchJson(`/api/rooms/${fakeRoom}/guest-link`, {
        method: 'POST',
        headers: {
          'X-Api-Key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: 'nope' }),
      });
      assert('Trusted guest-link other room 403', otherRoom.status === 403 || otherRoom.status === 404);
    }

    const guestLink = await fetchJson(`/api/rooms/${roomId}/guest-link`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenFresh}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'smoke-guest' }),
    });
    assert('POST /api/rooms/:roomId/guest-link', guestLink.ok && !!guestLink.body.token);

    const guestLinkNoName = await fetchJson(`/api/rooms/${roomId}/guest-link`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenFresh}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: '   ' }),
    });
    assert('POST guest-link requires name', guestLinkNoName.status === 400);

    if (guestLink.ok && guestLink.body.token) {
      const revokeEmptyJson = await fetchJson(`/api/guest-links/${guestLink.body.token}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
      });
      assert(
        'DELETE guest-link with empty JSON content-type',
        revokeEmptyJson.ok,
        JSON.stringify(revokeEmptyJson.body)
      );

      const guestLink2 = await fetchJson(`/api/rooms/${roomId}/guest-link`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ label: 'smoke-guest-2' }),
      });
      assert('POST replacement guest-link', guestLink2.ok && !!guestLink2.body.token);

      try {
        const guestWs = await wsJoin({
          guestToken: guestLink2.body.token,
          clientSessionId: 'guest-sess-a',
        });
        assert('WS join guest token', guestWs.data.client === 'mobile_guest');

        let secondRejected = false;
        try {
          await wsJoin({
            guestToken: guestLink2.body.token,
            clientSessionId: 'guest-sess-b',
          });
        } catch (e) {
          secondRejected = e.code === 'guest_link_in_use';
          assert('Second guest join rejected while first active', secondRejected, e.message);
        }
        if (!secondRejected) {
          assert('Second guest join rejected while first active', false, 'expected guest_link_in_use');
        }

        const guestReclaim = await assertSeatDisplace(
          'Guest same-session reclaim',
          guestWs.ws,
          () => wsJoin({
            guestToken: guestLink2.body.token,
            clientSessionId: 'guest-sess-a',
          })
        );
        assert('Guest same-session reclaim joins', guestReclaim.data.client === 'mobile_guest');

        const guestTake = await assertSeatDisplace(
          'Guest takeover',
          guestReclaim.ws,
          () => wsJoin({
            guestToken: guestLink2.body.token,
            clientSessionId: 'guest-sess-take',
            takeover: true,
          })
        );
        assert('Guest takeover joins', guestTake.data.client === 'mobile_guest');

        guestTake.ws.close();
        await new Promise((r) => setTimeout(r, 150));
        const guestWs2 = await wsJoin({ guestToken: guestLink2.body.token });
        assert('Guest can reconnect after prior session closes', guestWs2.data.client === 'mobile_guest');

        const guestKickedP = waitForWsErrorThenClose(guestWs2.ws);
        const revAll = await fetchJson('/api/guest-links/revoke-all', {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert('POST /api/guest-links/revoke-all', revAll.ok && Number(revAll.body.revoked) >= 1);
        const guestKick = await guestKickedP;
        assert('Guest kicked on revoke-all', guestKick.code === 'guest_revoked');
      } catch (e) {
        assert('Guest token join / one-device / revoke-all', false, e.message);
      }
    }

    // DELETE /api/rooms — disconnects clients; match history kept (tested below via FK)
    if (roomId) {
      const delRoom = await fetchJson(`/api/rooms/${roomId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      assert('DELETE /api/rooms/:roomId', delRoom.ok && delRoom.body.ok === true);
      const meAfterDel = await fetchJson('/api/me', {
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      const stillThere = (meAfterDel.body.rooms || []).some((r) => r.id === roomId);
      assert('Deleted room removed from /api/me', !stillThere);
    }

    // Match history is account-scoped: deleting a room must not wipe events (ON DELETE SET NULL).
    if (accountId) {
      try {
        const ephemeralRoomId = crypto.randomUUID();
        const startId = crypto.randomUUID();
        const endId = crypto.randomUUID();
        const sessionKey = `survive-${startId.slice(0, 8)}`;
        const localDb = new Database(SQLITE_PATH);
        localDb.pragma('foreign_keys = ON');
        localDb.prepare(
          'INSERT INTO rooms (id, account_id, label) VALUES (?, ?, ?)'
        ).run(ephemeralRoomId, accountId, 'ephemeral-stats-room');
        localDb.prepare(
          `INSERT INTO match_events (id, account_id, room_id, session_id, event_type, payload, source_client, created_at)
           VALUES (?, ?, ?, ?, 'session:start', ?, 'dock', ?)`
        ).run(
          startId,
          accountId,
          ephemeralRoomId,
          sessionKey,
          JSON.stringify({ sessionId: sessionKey, gameType: 'game1', player1: 'SurvP1', player2: 'SurvP2' }),
          '2026-01-01 12:00:00'
        );
        localDb.prepare(
          `INSERT INTO match_events (id, account_id, room_id, session_id, event_type, payload, source_client, created_at)
           VALUES (?, ?, ?, ?, 'session:end', ?, 'dock', ?)`
        ).run(
          endId,
          accountId,
          ephemeralRoomId,
          sessionKey,
          JSON.stringify({
            matchId: sessionKey,
            sessionId: sessionKey,
            winnerSlot: '1',
            scores: { p1: 5, p2: 1 },
            reason: 'race_complete',
          }),
          '2026-01-01 12:00:01'
        );
        localDb.prepare('DELETE FROM rooms WHERE id = ?').run(ephemeralRoomId);
        const nulled = localDb.prepare(
          'SELECT account_id, room_id FROM match_events WHERE id = ?'
        ).get(startId);
        localDb.close();
        assert(
          'Room delete nulls match_events.room_id',
          !!nulled && nulled.account_id === accountId && nulled.room_id == null
        );
        const statsSurvive = await fetchJson('/api/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        const survived = (statsSurvive.body.matches || []).find((m) => m.startEventId === startId);
        assert('GET /api/stats keeps match after room delete', !!survived && survived.player1Name === 'SurvP1');
        assert('Stats players array after room delete', statsSurvive.ok && Array.isArray(statsSurvive.body.players));

        // Cross-check: PATCH still finds match by account_id even with null room_id.
        const patchOrphan = await fetchJson(`/api/stats/matches/${startId}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            player1Name: 'SurvP1',
            player2Name: 'SurvP2',
            gameType: 'game1',
            scores: { p1: 6, p2: 2 },
          }),
        });
        assert(
          'PATCH match with null room_id',
          patchOrphan.ok && patchOrphan.body.ok === true,
          `${patchOrphan.status} ${JSON.stringify(patchOrphan.body)}`
        );
      } catch (e) {
        assert('Stats survive room delete', false, e.message);
      }
    }

    // --- Billing checkout / portal gates + inactive dock-key gate ---
    {
      const checkoutNoTerms = await fetchJson('/api/billing/checkout', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tier: 'streamer', acceptedTerms: false }),
      });
      // Self-host rejects before terms; managed without Stripe rejects as not configured;
      // managed with Stripe rejects terms_required.
      assert(
        'POST /api/billing/checkout without terms rejected',
        checkoutNoTerms.status === 400 || checkoutNoTerms.status === 503,
        `${checkoutNoTerms.status} ${JSON.stringify(checkoutNoTerms.body)}`
      );
      if (config.body.allowDevAuth) {
        assert(
          'Self-host checkout blocked',
          checkoutNoTerms.body?.code === 'selfhost_no_checkout'
            || /self-host/i.test(String(checkoutNoTerms.body?.error || '')),
          JSON.stringify(checkoutNoTerms.body)
        );
      } else if (checkoutNoTerms.status === 400 && checkoutNoTerms.body?.code === 'terms_required') {
        assert('Managed checkout requires terms acceptance', true);
      }

      const checkoutBadTier = await fetchJson('/api/billing/checkout', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenFresh}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tier: 'network_organization', acceptedTerms: true }),
      });
      assert(
        'Network Organization is not self-serve checkout',
        checkoutBadTier.status === 400 || checkoutBadTier.status === 503,
        `${checkoutBadTier.status} ${JSON.stringify(checkoutBadTier.body)}`
      );

      const portal = await fetchJson('/api/billing/portal', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      assert(
        'POST /api/billing/portal without customer rejected or unavailable',
        portal.status === 400 || portal.status === 503,
        `${portal.status} ${JSON.stringify(portal.body)}`
      );

      const webhookNoSig = await fetchJson('/api/stripe/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'ping' }),
      });
      assert(
        'POST /api/stripe/webhook without valid signature fails',
        webhookNoSig.status === 400 || webhookNoSig.status === 503,
        `${webhookNoSig.status}`
      );

      if (accountId) {
        const db = new Database(SQLITE_PATH);
        const before = db.prepare(
          'SELECT subscription_status, trial_ends_at FROM accounts WHERE id = ?'
        ).get(accountId);
        try {
          db.prepare(
            `UPDATE accounts SET subscription_status = 'inactive', trial_ends_at = NULL WHERE id = ?`
          ).run(accountId);
          const blockedKey = await fetchJson('/api/api-keys', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tokenFresh}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ label: 'Should Fail Inactive' }),
          });
          const meGate = await fetchJson('/api/me', {
            headers: { Authorization: `Bearer ${tokenFresh}` },
          });
          if (meGate.body?.is_platform_admin) {
            assert(
              'Platform admin can create Dock Key while inactive',
              blockedKey.ok && !!blockedKey.body?.key,
              `${blockedKey.status} ${JSON.stringify(blockedKey.body)}`
            );
            if (blockedKey.body?.id) {
              await fetchJson(`/api/api-keys/${encodeURIComponent(blockedKey.body.id)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${tokenFresh}` },
              }).catch(() => {});
            }
          } else {
            assert(
              'Inactive account cannot create OBS Dock Key',
              blockedKey.status === 403 && blockedKey.body?.code === 'subscription_required',
              `${blockedKey.status} ${JSON.stringify(blockedKey.body)}`
            );
          }
        } finally {
          db.prepare(
            `UPDATE accounts SET subscription_status = ?, trial_ends_at = ? WHERE id = ?`
          ).run(before?.subscription_status || 'active', before?.trial_ends_at ?? null, accountId);
          db.close();
        }
      }
    }

    // --- Platform admin + support trial / Stripe access gate ---
    {
      const { hasCloudSubscriptionAccess } = await import('../src/lib/subscription-access.js');
      assert(
        'Access gate: active allowed',
        hasCloudSubscriptionAccess({ subscription_status: 'active', trial_ends_at: null })
      );
      assert(
        'Access gate: trialing allowed',
        hasCloudSubscriptionAccess({ subscription_status: 'trialing', trial_ends_at: null })
      );
      assert(
        'Access gate: inactive blocked',
        !hasCloudSubscriptionAccess({ subscription_status: 'inactive', trial_ends_at: null })
      );
      {
        const { config } = await import('../src/config.js');
        const adminEmail = config.platformAdminEmails[0];
        if (adminEmail && !config.allowDevAuth) {
          assert(
            'Access gate: platform admin bypasses inactive',
            hasCloudSubscriptionAccess({
              subscription_status: 'inactive',
              trial_ends_at: null,
              email: adminEmail,
            })
          );
        } else {
          assert(
            'Access gate: non-managed email stays blocked when inactive',
            !hasCloudSubscriptionAccess({
              subscription_status: 'inactive',
              trial_ends_at: null,
              email: adminEmail || 'not-an-admin@example.com',
            })
          );
        }
      }
      const future = new Date(Date.now() + 86400000).toISOString();
      const past = new Date(Date.now() - 86400000).toISOString();
      assert(
        'Access gate: admin support trial unlocks inactive',
        hasCloudSubscriptionAccess({ subscription_status: 'inactive', trial_ends_at: future })
      );
      assert(
        'Access gate: expired support trial blocked',
        !hasCloudSubscriptionAccess({ subscription_status: 'inactive', trial_ends_at: past })
      );

      const adminUnauth = await fetchJson('/api/admin/accounts');
      assert('GET /api/admin/accounts unauthorized', adminUnauth.status === 401);

      const meAdmin = await fetchJson('/api/me', {
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      const isAdmin = !!meAdmin.body.is_platform_admin;
      assert('is_platform_admin reflects allowlist', typeof isAdmin === 'boolean');

      if (!isAdmin) {
        const denied = await fetchJson('/api/admin/accounts', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Non-admin GET /api/admin/accounts 403',
          denied.status === 403,
          `${denied.status} ${JSON.stringify(denied.body)}`
        );
        const deniedTrial = await fetchJson(`/api/admin/accounts/${accountId}/trial`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ days: 7 }),
        });
        assert('Non-admin POST trial 403', deniedTrial.status === 403);
        const deniedAllTables = await fetchJson('/api/admin/tables', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert('Non-admin GET /api/admin/tables 403', deniedAllTables.status === 403);
        const deniedAllStats = await fetchJson('/api/admin/stats', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert('Non-admin GET /api/admin/stats 403', deniedAllStats.status === 403);
        const deniedAllPlayers = await fetchJson('/api/admin/players?q=&limit=8', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert('Non-admin GET /api/admin/players 403', deniedAllPlayers.status === 403);
        const { config: runtimeConfig } = await import('../src/config.js');
        const simPlanRes = await fetchJson('/api/me/simulated-plan', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tier: 'streamer' }),
        });
        if (runtimeConfig.allowDevAuth) {
          assert(
            'Self-host owner PATCH simulated-plan allowed',
            simPlanRes.ok && simPlanRes.body.simulated_plan === 'streamer',
            JSON.stringify(simPlanRes.body)
          );
          await fetchJson('/api/me/simulated-plan', {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${tokenFresh}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ tier: 'unrestricted' }),
          });
        } else {
          assert('Non-admin PATCH simulated-plan 403', simPlanRes.status === 403);
        }
      } else {
        const listed = await fetchJson('/api/admin/accounts', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET /api/admin/accounts',
          listed.ok && Array.isArray(listed.body.accounts),
          JSON.stringify(listed.body)
        );
        assert(
          'Admin list includes self',
          (listed.body.accounts || []).some((a) => a.id === accountId)
        );
        const selfRow = (listed.body.accounts || []).find((a) => a.id === accountId);
        assert(
          'Admin list marks self as platform admin',
          selfRow?.is_platform_admin === true,
          JSON.stringify(selfRow)
        );
        const detail = await fetchJson(`/api/admin/accounts/${accountId}`, {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET account detail',
          detail.ok && detail.body.account?.id === accountId && detail.body.quota?.limits,
          JSON.stringify(detail.body)
        );
        assert(
          'Admin detail marks self as platform admin',
          detail.body.account?.is_platform_admin === true
        );
        const selfDelete = await fetchJson(`/api/admin/accounts/${accountId}/delete`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ confirmEmail: detail.body.account?.email }),
        });
        assert('Admin cannot delete self', selfDelete.status === 403);

        const deleteTargetId = crypto.randomUUID();
        const deleteTargetRoomId = crypto.randomUUID();
        const deleteTargetEmail = `admin-delete-target-${Date.now()}@example.com`;
        {
          const db = new Database(SQLITE_PATH);
          try {
            db.prepare(
              `INSERT INTO accounts (id, email, subscription_tier, subscription_status)
               VALUES (?, ?, 'streamer', 'inactive')`
            ).run(deleteTargetId, deleteTargetEmail);
            db.prepare('INSERT INTO rooms (id, account_id, label) VALUES (?, ?, ?)')
              .run(deleteTargetRoomId, deleteTargetId, 'Delete target room');
          } finally {
            db.close();
          }
        }
        const wrongDeleteEmail = await fetchJson(`/api/admin/accounts/${deleteTargetId}/delete`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ confirmEmail: 'wrong@example.com' }),
        });
        assert('Admin deletion requires exact email', wrongDeleteEmail.status === 400);
        const deleteTarget = await fetchJson(`/api/admin/accounts/${deleteTargetId}/delete`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            confirmEmail: deleteTargetEmail,
            blockFutureSignups: true,
          }),
        });
        assert('Admin deletes another account', deleteTarget.ok, JSON.stringify(deleteTarget.body));
        {
          const db = new Database(SQLITE_PATH);
          try {
            assert(
              'Admin deletion cascades account data',
              !db.prepare('SELECT id FROM accounts WHERE id = ?').get(deleteTargetId)
                && !db.prepare('SELECT id FROM rooms WHERE id = ?').get(deleteTargetRoomId)
            );
            assert(
              'Admin deletion stores signup block fingerprint',
              (db.prepare(
                'SELECT COUNT(*) AS n FROM account_identity_records WHERE blocked_at IS NOT NULL'
              ).get()?.n || 0) > 0
            );
          } finally {
            db.close();
          }
        }
        const unblockDeletedEmail = await fetchJson('/api/admin/account-blocks/unblock', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email: deleteTargetEmail }),
        });
        assert(
          'Admin can unblock deleted email',
          unblockDeletedEmail.ok && unblockDeletedEmail.body.unblocked === true,
          JSON.stringify(unblockDeletedEmail.body)
        );
        const selfTrialBlocked = await fetchJson(`/api/admin/accounts/${accountId}/trial`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ days: 7, tier: 'streamer' }),
        });
        assert(
          'Admin cannot give complimentary access on self',
          selfTrialBlocked.status === 403
            && selfTrialBlocked.body.code === 'admin_self_mutation_forbidden',
          JSON.stringify(selfTrialBlocked.body)
        );
        const adminStats = await fetchJson(`/api/admin/accounts/${accountId}/stats`, {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET account stats',
          adminStats.ok && Array.isArray(adminStats.body.players),
          JSON.stringify(adminStats.body)
        );
        const adminTables = await fetchJson(`/api/admin/accounts/${accountId}/tables`, {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET account tables',
          adminTables.ok && Array.isArray(adminTables.body.rooms),
          JSON.stringify(adminTables.body)
        );
        const adminPlayers = await fetchJson(`/api/admin/accounts/${accountId}/players?q=&limit=8`, {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET account players',
          adminPlayers.ok && Array.isArray(adminPlayers.body.players),
          JSON.stringify(adminPlayers.body)
        );
        const allTables = await fetchJson('/api/admin/tables?limit=200', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET all tables',
          allTables.ok && Array.isArray(allTables.body.rooms),
          JSON.stringify(allTables.body)
        );
        const allStats = await fetchJson('/api/admin/stats?accountLimit=50&limitPerAccount=500', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET all stats',
          allStats.ok
            && Array.isArray(allStats.body.players)
            && Array.isArray(allStats.body.matches)
            && allStats.body.summary
            && typeof allStats.body.summary.accounts === 'number',
          JSON.stringify(allStats.body)
        );
        // Default bulk limitPerAccount is 500 (no query override); syncRoster skipped server-side.
        const allStatsDefault = await fetchJson('/api/admin/stats?accountLimit=50', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET all stats default limit',
          allStatsDefault.ok
            && Array.isArray(allStatsDefault.body.players)
            && Array.isArray(allStatsDefault.body.matches)
            && allStatsDefault.body.summary
            && typeof allStatsDefault.body.summary.accounts === 'number',
          JSON.stringify(allStatsDefault.body)
        );
        const allPlayers = await fetchJson('/api/admin/players?q=&limit=8', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin GET all players',
          allPlayers.ok && Array.isArray(allPlayers.body.players),
          JSON.stringify(allPlayers.body)
        );

        // Platform admin may spectate another tenant's table (view-only, no seat quota).
        {
          const foreignAccountId = crypto.randomUUID();
          const foreignEmail = `tenant-view-${Date.now()}@example.com`;
          const foreignKeyId = crypto.randomUUID();
          const foreignKeyPlain = `cssb_fk_${crypto.randomBytes(12).toString('hex')}`;
          const foreignKeyHash = bcrypt.hashSync(foreignKeyPlain, 10);
          const seedDb = new Database(SQLITE_PATH);
          try {
            seedDb.prepare(
              `INSERT INTO accounts (id, email, subscription_tier, subscription_status)
               VALUES (?, ?, 'streamer', 'active')`
            ).run(foreignAccountId, foreignEmail);
            seedDb.prepare(
              `INSERT INTO api_keys (id, account_id, key_hash, key_plaintext, label, role)
               VALUES (?, ?, ?, ?, 'Foreign Table', 'trusted_operator')`
            ).run(foreignKeyId, foreignAccountId, foreignKeyHash, foreignKeyPlain);
          } finally {
            seedDb.close();
          }
          let foreignRoomId = null;
          let foreignDock = null;
          try {
            foreignDock = await wsJoin({
              client: 'dock',
              apiKey: foreignKeyPlain,
              instanceId: 'foreign-view',
            });
            foreignRoomId = foreignDock.data.room_id;
            assert('Foreign tenant dock joined', !!foreignRoomId);
          } catch (e) {
            assert('Foreign tenant dock joined', false, e.message);
          }
          if (foreignRoomId) {
            try {
              const adminView = await wsJoin({
                roomId: foreignRoomId,
                client: 'mobile',
                accessToken: tokenFresh,
              });
              assert(
                'Platform admin joins foreign room view-only',
                adminView.data.view_only === true
                  && adminView.data.permissions?.canControlGame === false
                  && adminView.data.permissions?.viewOnly === true,
                JSON.stringify({
                  view_only: adminView.data.view_only,
                  permissions: adminView.data.permissions,
                })
              );
              const cmdPromise = waitForWsMessage(
                adminView.ws,
                (m) => m.type === 'error' && m.code === 'view_only',
                3000
              );
              adminView.ws.send(JSON.stringify({
                type: 'command',
                action: 'score_add',
                payload: { player: 1 },
              }));
              try {
                await cmdPromise;
                assert('Platform admin foreign view rejects commands', true);
              } catch (e) {
                assert('Platform admin foreign view rejects commands', false, e.message);
              }
              adminView.ws.close();
              await sleep(80);
            } catch (e) {
              assert('Platform admin joins foreign room view-only', false, e.message);
            }
          }
          if (foreignDock) {
            try { foreignDock.ws.close(); } catch (_) { /* ignore */ }
          }
        }

        const simDefault = await fetchJson('/api/me', {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin me includes simulated_plan unrestricted by default',
          simDefault.ok
            && simDefault.body.account?.simulated_plan === 'unrestricted'
            && simDefault.body.quota?.platform_admin_unlimited === true
            && Array.isArray(simDefault.body.simulated_plan_options),
          JSON.stringify(simDefault.body.account)
        );
        const simStreamer = await fetchJson('/api/me/simulated-plan', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tier: 'streamer' }),
        });
        assert(
          'Admin PATCH simulated-plan to streamer',
          simStreamer.ok
            && simStreamer.body.simulated_plan === 'streamer'
            && simStreamer.body.quota?.platform_admin_unlimited === false
            && simStreamer.body.quota?.limits?.maxApiKeys != null,
          JSON.stringify(simStreamer.body)
        );
        const simReset = await fetchJson('/api/me/simulated-plan', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tier: 'unrestricted' }),
        });
        assert(
          'Admin PATCH simulated-plan back to unrestricted',
          simReset.ok && simReset.body.simulated_plan === 'unrestricted'
            && simReset.body.quota?.platform_admin_unlimited === true,
          JSON.stringify(simReset.body)
        );
        const grantTargetId = crypto.randomUUID();
        const grantTargetEmail = `admin-trial-target-${Date.now()}@example.com`;
        {
          const db = new Database(SQLITE_PATH);
          try {
            db.prepare(
              `INSERT INTO accounts (id, email, subscription_tier, subscription_status)
               VALUES (?, ?, 'streamer', 'inactive')`
            ).run(grantTargetId, grantTargetEmail);
          } finally {
            db.close();
          }
        }
        const grant = await fetchJson(`/api/admin/accounts/${grantTargetId}/trial`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ days: 7, tier: 'tournament_organizer' }),
        });
        assert(
          'Admin give complimentary access',
          grant.ok && !!grant.body.trial_ends_at
            && grant.body.subscription_tier === 'tournament_organizer',
          JSON.stringify(grant.body)
        );
        const badDays = await fetchJson(`/api/admin/accounts/${grantTargetId}/trial`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ days: 999, tier: 'streamer' }),
        });
        assert('Admin complimentary days clamped 400', badDays.status === 400);
        const badTier = await fetchJson(`/api/admin/accounts/${grantTargetId}/trial`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ days: 3, tier: 'not_a_tier' }),
        });
        assert('Admin complimentary bad tier 400', badTier.status === 400);
        const endTrial = await fetchJson(`/api/admin/accounts/${grantTargetId}/trial`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert('Admin revoke complimentary access', endTrial.ok && endTrial.body.trial_ends_at == null);

        const otherStartId = crypto.randomUUID();
        const otherEndId = crypto.randomUUID();
        const otherPlayerId = crypto.randomUUID();
        {
          const db = new Database(SQLITE_PATH);
          try {
            db.prepare(
              `INSERT INTO account_players (id, account_id, name, name_normalized)
               VALUES (?, ?, 'Other P1', 'other p1')`
            ).run(otherPlayerId, grantTargetId);
            db.prepare(
              `INSERT INTO match_events (id, account_id, session_id, event_type, payload, source_client)
               VALUES (?, ?, ?, 'session:start', ?, 'test')`
            ).run(
              otherStartId,
              grantTargetId,
              crypto.randomUUID(),
              JSON.stringify({
                player1: 'Other P1',
                player2: 'Other P2',
                player1Id: otherPlayerId,
                player2Id: crypto.randomUUID(),
                gameType: 'game1',
              })
            );
            db.prepare(
              `INSERT INTO match_events (id, account_id, session_id, event_type, payload, source_client)
               VALUES (?, ?, (SELECT session_id FROM match_events WHERE id = ?), 'session:end', ?, 'test')`
            ).run(
              otherEndId,
              grantTargetId,
              otherStartId,
              JSON.stringify({ winnerSlot: '1', scores: { p1: 1, p2: 0 } })
            );
          } finally {
            db.close();
          }
        }
        const otherStats = await fetchJson(`/api/admin/accounts/${grantTargetId}/stats`, {
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Admin account stats namespaces player ids',
          (otherStats.body.players || []).some((p) => p.id === `${grantTargetId}:${otherPlayerId}`),
          JSON.stringify(otherStats.body.players)
        );
        const delOther = await fetchJson(`/api/stats/matches/${otherStartId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenFresh}` },
        });
        assert(
          'Platform admin can delete other account match',
          delOther.ok && delOther.body.account_id === grantTargetId,
          JSON.stringify(delOther.body)
        );
        const delOtherPlayer = await fetchJson(
          `/api/stats/players/${encodeURIComponent(`${grantTargetId}:${otherPlayerId}`)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${tokenFresh}` },
          }
        );
        assert(
          'Platform admin can delete other account player',
          delOtherPlayer.ok && delOtherPlayer.body.account_id === grantTargetId,
          JSON.stringify(delOtherPlayer.body)
        );
      }

      // Self-host simulated-plan downgrade (unrestricted → streamer) revokes Dock Keys.
      // Mint a fresh key so subscription-gate + revoke-all still have a live seat to exercise.
      {
        const gateKeyRes = await fetchJson('/api/api-keys', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            label: `Gate Key ${Date.now()}`,
            role: 'trusted_operator',
          }),
        });
        if (gateKeyRes.ok && gateKeyRes.body?.key) {
          apiKey = gateKeyRes.body.key;
        }
      }

      // WS subscription gate: inactive + support trial / trialing (mutate SQLite, restore after)
      if (accountId && apiKey) {
        let gateRoomId = roomId;
        let gateDock = null;
        try {
          // Prefer a fresh dock room — earlier tests may have deleted roomId.
          gateDock = await wsJoin({
            client: 'dock',
            apiKey,
            instanceId: `admin-gate-${Date.now()}`,
          });
          gateRoomId = gateDock.data.room_id;
        } catch (e) {
          assert('Dock ready for subscription gate tests', false, e.message);
          gateRoomId = null;
        }
        if (gateRoomId) {
          const db = new Database(SQLITE_PATH);
          const before = db.prepare(
            'SELECT subscription_status, trial_ends_at FROM accounts WHERE id = ?'
          ).get(accountId);
          const meGateWs = await fetchJson('/api/me', {
            headers: { Authorization: `Bearer ${tokenFresh}` },
          });
          const platformAdminWs = !!meGateWs.body?.is_platform_admin;
          try {
            db.prepare(
              `UPDATE accounts SET subscription_status = 'inactive', trial_ends_at = NULL WHERE id = ?`
            ).run(accountId);
            try {
              const inactiveJoin = await wsJoin({
                roomId: gateRoomId,
                client: 'mobile',
                accessToken: tokenFresh,
              });
              if (platformAdminWs) {
                assert('Platform admin mobile join while inactive', !!inactiveJoin.data?.room_id);
                inactiveJoin.ws.close();
                await sleep(80);
              } else {
                assert('Inactive blocks mobile join', false, 'should have failed');
              }
            } catch (e) {
              if (platformAdminWs) {
                assert('Platform admin mobile join while inactive', false, e.message);
              } else {
                assert(
                  'Inactive blocks mobile join',
                  e.code === 'subscription_required' || /subscription/i.test(e.message),
                  e.message
                );
              }
            }

            const trialIso = new Date(Date.now() + 2 * 86400000).toISOString();
            db.prepare(
              `UPDATE accounts SET trial_ends_at = ? WHERE id = ?`
            ).run(trialIso, accountId);
            try {
              const unlocked = await wsJoin({
                roomId: gateRoomId,
                client: 'mobile',
                accessToken: tokenFresh,
              });
              assert('Support trial unlocks mobile', !!unlocked.data?.room_id);
              unlocked.ws.close();
              await sleep(80);
            } catch (e) {
              assert('Support trial unlocks mobile', false, e.message);
            }

            const expiredIso = new Date(Date.now() - 86400000).toISOString();
            db.prepare(
              `UPDATE accounts SET trial_ends_at = ? WHERE id = ?`
            ).run(expiredIso, accountId);
            try {
              const expiredJoin = await wsJoin({
                roomId: gateRoomId,
                client: 'mobile',
                accessToken: tokenFresh,
              });
              if (platformAdminWs) {
                assert('Platform admin mobile join with expired trial', !!expiredJoin.data?.room_id);
                expiredJoin.ws.close();
                await sleep(80);
              } else {
                assert('Expired support trial blocks mobile', false, 'should have failed');
              }
            } catch (e) {
              if (platformAdminWs) {
                assert('Platform admin mobile join with expired trial', false, e.message);
              } else {
                assert(
                  'Expired support trial blocks mobile',
                  e.code === 'subscription_required' || /subscription/i.test(e.message),
                  e.message
                );
              }
            }

            // Expired-trial auth fire-and-forgets complimentary expiry, which revokes Dock Keys
            // and deletes dock rooms. Wait, then rebuild a seat before Stripe trialing checks.
            await sleep(200);
            if (gateDock?.ws) {
              try { gateDock.ws.close(); } catch { /* ignore */ }
              gateDock = null;
              await sleep(80);
            }
            db.prepare(
              `UPDATE accounts SET subscription_status = 'trialing', trial_ends_at = NULL WHERE id = ?`
            ).run(accountId);
            {
              const rebuildKey = await fetchJson('/api/api-keys', {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${tokenFresh}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  label: `Trialing Gate ${Date.now()}`,
                  role: 'trusted_operator',
                }),
              });
              if (rebuildKey.ok && rebuildKey.body?.key) {
                apiKey = rebuildKey.body.key;
                try {
                  gateDock = await wsJoin({
                    client: 'dock',
                    apiKey,
                    instanceId: `admin-gate-trialing-${Date.now()}`,
                  });
                  gateRoomId = gateDock.data.room_id;
                } catch (e) {
                  assert('Dock ready for Stripe trialing gate', false, e.message);
                  gateRoomId = null;
                }
              }
            }
            try {
              const trialing = await wsJoin({
                roomId: gateRoomId,
                client: 'mobile',
                accessToken: tokenFresh,
              });
              assert('Stripe trialing unlocks mobile', !!trialing.data?.room_id);
              trialing.ws.close();
              await sleep(80);
            } catch (e) {
              assert('Stripe trialing unlocks mobile', false, e.message);
            }
          } finally {
            db.prepare(
              `UPDATE accounts SET subscription_status = ?, trial_ends_at = ? WHERE id = ?`
            ).run(before?.subscription_status || 'active', before?.trial_ends_at ?? null, accountId);
            db.close();
          }
        }
        if (gateDock?.ws) {
          try { gateDock.ws.close(); } catch { /* ignore */ }
          await sleep(80);
        }
      }
    }

    // Ensure at least one live key remains for revoke-all (expiry may have cleared seats).
    {
      const meKeys = await fetchJson('/api/me', {
        headers: { Authorization: `Bearer ${tokenFresh}` },
      });
      const activeKeys = Array.isArray(meKeys.body?.api_keys)
        ? meKeys.body.api_keys.filter((k) => !k.revoked_at)
        : [];
      if (!activeKeys.length) {
        await fetchJson('/api/api-keys', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenFresh}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            label: `Revoke-All Seed ${Date.now()}`,
            role: 'trusted_operator',
          }),
        });
      }
    }

    const revokeAllDockKeys = await fetchJson('/api/api-keys/revoke-all', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenFresh}` },
    });
    assert(
      'POST /api/api-keys/revoke-all',
      revokeAllDockKeys.ok
        && Number(revokeAllDockKeys.body.revoked) >= 1
        && Array.isArray(revokeAllDockKeys.body.api_keys)
        && revokeAllDockKeys.body.api_keys.length === 0,
      JSON.stringify(revokeAllDockKeys.body)
    );
  }

  const streams = await fetchJson('/api/streams');
  assert('GET /api/streams', streams.ok && Array.isArray(streams.body));

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed > 0 ? 1 : 0);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

run().catch((err) => {
  console.error('Test runner error:', err);
  process.exit(1);
});
