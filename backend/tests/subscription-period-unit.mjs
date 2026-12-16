#!/usr/bin/env node
/**
 * Entitlement end must follow the current paid period, including Stripe payloads
 * that put current_period_end on the subscription item instead of the subscription.
 */
import {
  accessEndsAtFromSubscription,
  subscriptionPeriodEndUnix,
  subscriptionStartedAtIso,
} from '../src/lib/stripe-billing.js';

let failed = 0;
function assert(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const firstTrialEnd = 1_700_000_000;
const renewedPeriodEnd = 1_800_000_000;

const renewedOnItem = {
  status: 'active',
  trial_end: firstTrialEnd,
  items: { data: [{ current_period_end: renewedPeriodEnd }] },
};

assert(
  'item period end is used when the subscription field is missing',
  subscriptionPeriodEndUnix(renewedOnItem) === renewedPeriodEnd,
);
assert(
  'active entitlement ignores the original trial end',
  accessEndsAtFromSubscription(renewedOnItem, 'active')
    === new Date(renewedPeriodEnd * 1000).toISOString(),
);

const legacy = {
  status: 'active',
  current_period_end: renewedPeriodEnd,
  trial_end: firstTrialEnd,
};
assert(
  'legacy subscription current_period_end still wins',
  subscriptionPeriodEndUnix(legacy) === renewedPeriodEnd,
);

const trialing = {
  status: 'trialing',
  trial_end: firstTrialEnd,
  items: { data: [{ current_period_end: renewedPeriodEnd }] },
};
assert(
  'trialing entitlement stays on trial end',
  accessEndsAtFromSubscription(trialing, 'trialing')
    === new Date(firstTrialEnd * 1000).toISOString(),
);

const firstStart = 1_600_000_000;
assert(
  'subscription start prefers start_date over created',
  subscriptionStartedAtIso({ start_date: firstStart, created: firstStart + 86_400 })
    === new Date(firstStart * 1000).toISOString(),
);
assert(
  'subscription start falls back to created',
  subscriptionStartedAtIso({ created: firstStart })
    === new Date(firstStart * 1000).toISOString(),
);

if (failed) {
  console.error(`${failed} failed`);
  process.exit(1);
}
console.log('subscription period unit tests passed');
