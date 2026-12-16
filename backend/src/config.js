import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

function parseEnvMs(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseEmailList(value) {
  return String(value || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Accept a YouTube watch / youtu.be / embed URL or bare video id.
 * Returns a youtube-nocookie embed URL, or '' when unset/invalid.
 */
export function parseYoutubeEmbedUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let id = '';
  if (/^[\w-]{11}$/.test(raw)) {
    id = raw;
  } else {
    try {
      const withScheme = /^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`;
      const u = new URL(withScheme);
      const host = u.hostname.replace(/^www\./, '').toLowerCase();
      if (host === 'youtu.be') {
        id = u.pathname.split('/').filter(Boolean)[0] || '';
      } else if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
        if (u.pathname.startsWith('/embed/')) {
          id = u.pathname.split('/')[2] || '';
        } else if (u.pathname.startsWith('/shorts/')) {
          id = u.pathname.split('/')[2] || '';
        } else {
          id = u.searchParams.get('v') || '';
        }
      }
    } catch {
      return '';
    }
  }
  if (!/^[\w-]{11}$/.test(id)) return '';
  return `https://www.youtube-nocookie.com/embed/${id}`;
}

const supportContactEmails = parseEmailList(process.env.SUPPORT_CONTACT_EMAIL);
const landingPromoYoutubeEmbedUrl = parseYoutubeEmbedUrl(process.env.LANDING_PROMO_YOUTUBE_URL);

/** GA4 measurement ID. Empty or invalid means analytics stays off. */
export function parseGaMeasurementId(raw) {
  const id = String(raw || '').trim();
  return /^G-[A-Z0-9]+$/.test(id) ? id : '';
}

export const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '0.0.0.0',
  publicUrl: (process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, ''),
  dbDriver: process.env.DB_DRIVER || 'sqlite',
  sqlitePath: process.env.SQLITE_PATH || path.join(__dirname, '..', 'data', 'cuesport.db'),
  supabaseUrl: process.env.SUPABASE_URL || '',
  /** Publishable key (`sb_publishable_…`) — browser OAuth + server createClient (non-admin). */
  supabasePublishableKey: process.env.SUPABASE_PUBLISHABLE_KEY || '',
  /** Secret key (`sb_secret_…`) — server-only; never pass to browser createClient / public config. */
  supabaseSecretKey: process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  supabaseJwtSecret: process.env.SUPABASE_JWT_SECRET || '',
  /**
   * Google OAuth Web Client ID (same client as Supabase Auth → Google provider).
   * Used by the official GIS Sign in with Google button on the dashboard.
   * Public — exposed via /api/config/public.
   */
  googleOAuthClientId: (process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim(),
  allowDevAuth: process.env.ALLOW_DEV_AUTH !== 'false',
  devAuthSecret: process.env.DEV_AUTH_SECRET || '',
  devAuthAccountEmail: (process.env.DEV_AUTH_ACCOUNT_EMAIL || '').trim(),
  /** HMAC key for privacy-safe trial/deletion/blocklist email fingerprints. */
  accountFingerprintSecret: process.env.ACCOUNT_FINGERPRINT_SECRET
    || (process.env.ALLOW_DEV_AUTH !== 'false' ? process.env.DEV_AUTH_SECRET || '' : ''),
  accountIdentityRetentionDays: Math.max(
    1,
    parseInt(process.env.ACCOUNT_IDENTITY_RETENTION_DAYS || '1095', 10) || 1095,
  ),
  tierDefault: process.env.TIER_DEFAULT || '',
  /**
   * Comma-separated Google account emails allowed to use /api/admin and the Admin dashboard tab.
   * Compared case-insensitively to accounts.email.
   */
  platformAdminEmails: String(process.env.PLATFORM_ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
  /** After last dock leaves a room, wait this long before deleting the room row. */
  roomCleanupGraceMs: parseEnvMs(process.env.ROOM_CLEANUP_GRACE_MS, 45 * 60 * 1000),
  /** Delete mapped rooms whose last_seen_at is older than this (even if grace already passed). */
  roomIdleTtlMs: parseEnvMs(process.env.ROOM_IDLE_TTL_MS, 14 * 24 * 60 * 60 * 1000),
  /** Delete abandoned impromptu rooms with no session activity older than this. */
  impromptuAbandonedTtlMs: parseEnvMs(process.env.IMPROMPTU_ABANDONED_TTL_MS, 24 * 60 * 60 * 1000),
  /** How often the sweeper looks for rooms to prune. */
  roomCleanupSweeperMs: parseEnvMs(process.env.ROOM_CLEANUP_SWEEPER_MS, 10 * 60 * 1000),
  /** How often to revoke Dock Keys after complimentary access expires. */
  complimentaryExpirySweeperMs: parseEnvMs(process.env.COMPLIMENTARY_EXPIRY_SWEEPER_MS, 5 * 60 * 1000),
  /** Stripe (managed cloud billing). Leave empty on self-host. */
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  stripePriceStreamer: process.env.STRIPE_PRICE_STREAMER || '',
  stripePriceTournamentOrganizer: process.env.STRIPE_PRICE_TOURNAMENT_ORGANIZER || '',
  stripePriceLeagueDirector: process.env.STRIPE_PRICE_LEAGUE_DIRECTOR || '',
  /** When true, show Network Organization on /api/billing/plans (contact-for-pricing card). Default off. */
  billingShowNetworkOrganization: process.env.BILLING_SHOW_NETWORK_ORGANIZATION === 'true',
  /**
   * Network Organization “Contact for pricing” href.
   * Prefer mailto: — falls back to LEGAL_CONTACT_EMAIL when unset.
   */
  billingContactUrl: (() => {
    const raw = String(process.env.BILLING_CONTACT_URL || '').trim();
    if (raw.startsWith('mailto:')) return raw;
    if (raw.includes('@') && !/^[a-z]+:\/\//i.test(raw)) return `mailto:${raw}`;
    // Do not use http(s) site URLs for pricing contact unless explicitly intended —
    // empty/missing → legal contact email.
    if (raw && !/^https?:\/\//i.test(raw)) return raw;
    const email = String(process.env.LEGAL_CONTACT_EMAIL || '').trim();
    return email ? `mailto:${email}` : '';
  })(),
  supportIssuesUrl: process.env.SUPPORT_ISSUES_URL
    || 'https://github.com/iainsmacleod/CueSport-Scoreboard/issues',
  /**
   * Dashboard “Having trouble?” mailto recipients (comma-separated).
   * First address is To; remaining addresses are Cc. Exposed via /api/config/public.
   */
  supportContactEmails,
  supportContactUrl: (() => {
    if (!supportContactEmails.length) return '';
    const [to, ...cc] = supportContactEmails;
    return cc.length ? `mailto:${to}?cc=${cc.join(',')}` : `mailto:${to}`;
  })(),
  /**
   * Optional homepage Promotional Video tab (YouTube).
   * Set LANDING_PROMO_YOUTUBE_URL to a watch/youtu.be/embed URL or 11-char id.
   * Empty/invalid → tab hidden. Exposed via /api/config/public.
   */
  landingPromoYoutubeEmbedUrl,
  /** GA4 measurement ID (G-…). Empty keeps the tag off. Exposed via /api/config/public. */
  gaMeasurementId: parseGaMeasurementId(process.env.GA_MEASUREMENT_ID),
  legalContactEmail: process.env.LEGAL_CONTACT_EMAIL || '',
  legalEntityName: process.env.LEGAL_ENTITY_NAME || 'CueSport Scoreboard Cloud',
  legalGoverningLaw: process.env.LEGAL_GOVERNING_LAW || '[Operator province/country — fill before publish]',
  /** Google / Supabase Auth is usable when URL + publishable key are set. */
  isSupabase: () => !!(process.env.SUPABASE_URL && process.env.SUPABASE_PUBLISHABLE_KEY),
};
