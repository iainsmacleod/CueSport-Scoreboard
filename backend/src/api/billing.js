import * as sqlite from '../db/sqlite.js';
import { config } from '../config.js';
import { isAccountAdminAuth } from '../lib/dock-roles.js';
import {
  accessEndsAtFromSubscription,
  subscriptionStartedAtIso,
  buildPlansCatalogFromStripe,
  customerHasPriorSubscription,
  getStripe,
  getSubscriptionBillingSummary,
  isStripeConfigured,
  mapStripeSubscriptionStatus,
  tierFromSubscription,
  tierToPriceId,
  trialDaysForTier,
} from '../lib/stripe-billing.js';
import { isAdminSupportTrialActive } from '../lib/subscription-access.js';
import { revokeDockKeysIfNoCloudAccess } from '../lib/complimentary-expiry.js';
import { isTierDowngrade } from '../quotas.js';
import { resetAccountSeatsForPlanDowngrade } from '../ws/room-hub.js';

async function resolveAccountAuth(request) {
  const auth = request.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;

  if (token.startsWith('dev:')) {
    const { resolveDevAccountFromToken } = await import('../dev-auth.js');
    const account = resolveDevAccountFromToken(token);
    if (!account) return null;
    return { account, authMethod: 'dev' };
  }

  const { authenticateJoin } = await import('../ws/auth.js');
  const result = await authenticateJoin({ accessToken: token, client: 'dashboard' });
  if (result.error) return null;
  return { account: result.account, authMethod: result.authMethod || 'jwt' };
}

async function ensureStripeCustomer(account) {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe is not configured');

  const existingId = account.stripe_customer_id;
  if (existingId) {
    try {
      const existing = await stripe.customers.retrieve(existingId);
      if (!existing?.deleted) return existingId;
    } catch (err) {
      const missing = err?.code === 'resource_missing'
        || /no such customer/i.test(String(err?.raw?.message || err?.message || ''));
      if (!missing) throw err;
      // Stale ID after Stripe Test data wipe / sandbox reset.
    }
    const status = String(account.subscription_status || '').toLowerCase();
    const clearPaidStatus = status === 'active' || status === 'trialing' || status === 'past_due';
    sqlite.updateAccountSubscription(account.id, {
      stripeSubscriptionId: null,
      cancelAtPeriodEnd: false,
      accessEndsAt: null,
      ...(clearPaidStatus ? { subscriptionStatus: 'inactive' } : {}),
    });
  }

  const customer = await stripe.customers.create({
    email: account.email,
    metadata: { account_id: account.id },
  });
  sqlite.setAccountStripeCustomerId(account.id, customer.id);
  account.stripe_customer_id = customer.id;
  return customer.id;
}

async function syncAccountFromSubscription(accountId, subscription) {
  if (!accountId || !subscription) return null;
  const status = mapStripeSubscriptionStatus(subscription.status);
  const tier = tierFromSubscription(subscription);
  const account = sqlite.getAccountById(accountId);
  if (!account || sqlite.isAccountDeleting(account)) return account;
  if (status === 'trialing') {
    sqlite.recordEmailTrialUse(account.email);
  }
  const previousTier = account.subscription_tier;
  const nextTier = tier || previousTier;
  const nextAccess = accessEndsAtFromSubscription(subscription, status);
  const updated = sqlite.updateAccountSubscription(accountId, {
    subscriptionStatus: status,
    subscriptionTier: tier || undefined,
    stripeCustomerId: typeof subscription.customer === 'string'
      ? subscription.customer
      : subscription.customer?.id,
    stripeSubscriptionId: subscription.id,
    cancelAtPeriodEnd: status === 'inactive' ? false : !!subscription.cancel_at_period_end,
    // A payload with no period end must not wipe a date we already stored.
    accessEndsAt: (nextAccess == null && status !== 'inactive') ? undefined : nextAccess,
  });
  const startedAt = subscriptionStartedAtIso(subscription);
  if (startedAt) sqlite.noteSubscriptionStartedAt(accountId, startedAt);
  if (
    (status === 'active' || status === 'trialing' || status === 'past_due')
    && isTierDowngrade(previousTier, nextTier)
  ) {
    const reset = resetAccountSeatsForPlanDowngrade(accountId);
    console.info(
      '[billing] plan downgrade reset seats',
      JSON.stringify({
        accountId,
        from: previousTier,
        to: nextTier,
        ...reset,
      }),
    );
  } else if (status === 'inactive') {
    // Trial ended unpaid / canceled / incomplete_expired — revoke keys unless complimentary remains.
    // past_due is intentionally not revoked (payment retry window).
    const seatReset = await revokeDockKeysIfNoCloudAccess(accountId);
    if (seatReset.revoked) {
      console.info(
        '[billing] subscription inactive — revoked dock keys',
        JSON.stringify({ accountId, ...seatReset }),
      );
    }
  }
  return updated;
}

export async function registerBillingRoutes(app) {
  app.get('/api/billing/plans', async (request) => {
    const plans = await buildPlansCatalogFromStripe();
    const streamer = plans.find((p) => p.id === 'streamer');
    const catalogTrialDays = streamer?.trialDays ?? null;

    let trialEligible = catalogTrialDays != null;
    const auth = await resolveAccountAuth(request);
    if (auth?.account && isAccountAdminAuth(auth) && catalogTrialDays != null) {
      const customerId = auth.account.stripe_customer_id;
      if (sqlite.hasEmailUsedTrial(auth.account.email)
        || (customerId && await customerHasPriorSubscription(customerId))) {
        trialEligible = false;
      }
    }

    const plansForCaller = trialEligible
      ? plans
      : plans.map((plan) => (plan.id === 'streamer' ? { ...plan, trialDays: null } : plan));

    return {
      plans: plansForCaller,
      /** Streamer trial days offered to this caller (null if none or already used). */
      trialDays: trialEligible ? catalogTrialDays : null,
      /** False when this Stripe customer already had a subscription (one trial per email). */
      trialEligible,
      /** True when Streamer Product metadata defines a trial (regardless of caller eligibility). */
      trialConfigured: catalogTrialDays != null,
      stripeConfigured: isStripeConfigured(),
      contactUrl: config.billingContactUrl || null,
      termsUrl: `${config.publicUrl}/terms`,
      privacyUrl: `${config.publicUrl}/privacy`,
    };
  });

  app.get('/api/billing/summary', async (request, reply) => {
    const auth = await resolveAccountAuth(request);
    if (!auth?.account) return reply.code(401).send({ error: 'Unauthorized' });
    if (!isAccountAdminAuth(auth)) {
      return reply.code(403).send({ error: 'Account sign-in required' });
    }
    const summary = await getSubscriptionBillingSummary(auth.account);
    return {
      complimentary: isAdminSupportTrialActive(auth.account),
      trial_ends_at: auth.account.trial_ends_at || null,
      stripe: summary,
    };
  });

  app.post('/api/billing/checkout', async (request, reply) => {
    const auth = await resolveAccountAuth(request);
    if (!auth?.account) return reply.code(401).send({ error: 'Unauthorized' });
    if (!isAccountAdminAuth(auth)) {
      return reply.code(403).send({ error: 'Account sign-in required' });
    }
    if (config.allowDevAuth) {
      return reply.code(400).send({
        error: 'Stripe Checkout is disabled while ALLOW_DEV_AUTH=true. Set ALLOW_DEV_AUTH=false on the managed cloud server, recreate the container, and sign in with Google.',
        code: 'selfhost_no_checkout',
      });
    }
    if (!isStripeConfigured()) {
      return reply.code(503).send({
        error: 'Stripe billing is not configured on this server',
        code: 'stripe_not_configured',
      });
    }

    const acceptedTerms = !!(request.body?.acceptedTerms);
    if (!acceptedTerms) {
      return reply.code(400).send({
        error: 'You must accept the Terms of Service and Privacy Policy to continue',
        code: 'terms_required',
      });
    }

    const tier = String(request.body?.tier || '').trim();
    const priceId = tierToPriceId(tier);
    if (!priceId) {
      return reply.code(400).send({
        error: 'Choose Streamer, Tournament Organizer, or League Director',
        code: 'invalid_tier',
      });
    }

    const stripe = getStripe();
    const customerId = await ensureStripeCustomer(auth.account);
    const successUrl = `${config.publicUrl}/dashboard?billing=success`;
    const cancelUrl = `${config.publicUrl}/dashboard?billing=cancel`;
    const catalogTrialDays = await trialDaysForTier(tier);
    const priorSub = catalogTrialDays != null
      ? (sqlite.hasEmailUsedTrial(auth.account.email)
        || await customerHasPriorSubscription(customerId))
      : false;
    const trialDays = catalogTrialDays != null && !priorSub ? catalogTrialDays : null;

    const subscriptionData = {
      metadata: {
        account_id: auth.account.id,
        tier,
      },
    };
    if (trialDays != null) {
      subscriptionData.trial_period_days = trialDays;
    }

    let session;
    try {
      session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: customerId,
        client_reference_id: auth.account.id,
        success_url: successUrl,
        cancel_url: cancelUrl,
        line_items: [{ price: priceId, quantity: 1 }],
        subscription_data: subscriptionData,
        metadata: {
          account_id: auth.account.id,
          tier,
        },
        allow_promotion_codes: true,
        // Stripe Tax: address required; B2B customers can enter a tax ID at Checkout.
        billing_address_collection: 'required',
        customer_update: {
          address: 'auto',
          name: 'auto',
        },
        automatic_tax: { enabled: true },
        tax_id_collection: { enabled: true },
      });
    } catch (err) {
      const stripeMsg = err?.raw?.message || err?.message || 'Checkout session failed';
      request.log.warn({ err, tier, priceId }, 'Stripe Checkout session create failed');
      return reply.code(400).send({
        error: stripeMsg,
        code: err?.code || 'stripe_checkout_failed',
      });
    }

    return { url: session.url, id: session.id };
  });

  app.post('/api/billing/portal', async (request, reply) => {
    const auth = await resolveAccountAuth(request);
    if (!auth?.account) return reply.code(401).send({ error: 'Unauthorized' });
    if (!isAccountAdminAuth(auth)) {
      return reply.code(403).send({ error: 'Account sign-in required' });
    }
    if (!isStripeConfigured()) {
      return reply.code(503).send({
        error: 'Stripe billing is not configured on this server',
        code: 'stripe_not_configured',
      });
    }
    if (!auth.account.stripe_customer_id) {
      return reply.code(400).send({
        error: 'No billing customer yet — choose a plan first',
        code: 'no_customer',
      });
    }

    const stripe = getStripe();
    try {
      await stripe.customers.retrieve(auth.account.stripe_customer_id);
    } catch (err) {
      const missing = err?.code === 'resource_missing'
        || /no such customer/i.test(String(err?.raw?.message || err?.message || ''));
      if (!missing) throw err;
      sqlite.updateAccountSubscription(auth.account.id, {
        stripeSubscriptionId: null,
        subscriptionStatus: 'inactive',
        cancelAtPeriodEnd: false,
        accessEndsAt: null,
      });
      sqlite.setAccountStripeCustomerId(auth.account.id, null);
      return reply.code(400).send({
        error: 'Billing customer was reset in Stripe — choose a plan again to continue',
        code: 'no_customer',
      });
    }

    const session = await stripe.billingPortal.sessions.create({
      customer: auth.account.stripe_customer_id,
      return_url: `${config.publicUrl}/dashboard`,
    });
    return { url: session.url };
  });

  app.post('/api/stripe/webhook', { config: { rawBody: true } }, async (request, reply) => {
    const stripe = getStripe();
    if (!stripe || !config.stripeWebhookSecret) {
      return reply.code(503).send({ error: 'Stripe webhook not configured' });
    }

    const signature = request.headers['stripe-signature'];
    let event;
    try {
      const raw = request.rawBody;
      if (!raw) {
        return reply.code(400).send({ error: 'Missing raw body for webhook signature' });
      }
      event = stripe.webhooks.constructEvent(raw, signature, config.stripeWebhookSecret);
    } catch (err) {
      request.log.warn({ err }, 'Stripe webhook signature verification failed');
      return reply.code(400).send({ error: `Webhook Error: ${err.message}` });
    }

    try {
      await handleStripeEvent(event, request.log);
    } catch (err) {
      request.log.error({ err, type: event.type }, 'Stripe webhook handler failed');
      return reply.code(500).send({ error: 'Webhook handler failed' });
    }

    return { received: true };
  });
}

async function handleStripeEvent(event, log) {
  const type = event.type;
  const obj = event.data?.object;

  if (type === 'checkout.session.completed') {
    const accountId = obj?.metadata?.account_id || obj?.client_reference_id;
    const customerId = typeof obj?.customer === 'string' ? obj.customer : obj?.customer?.id;
    const subscriptionId = typeof obj?.subscription === 'string' ? obj.subscription : obj?.subscription?.id;
    if (accountId && customerId) {
      const account = sqlite.getAccountById(accountId);
      if (account && !sqlite.isAccountDeleting(account)) {
        sqlite.setAccountStripeCustomerId(accountId, customerId);
      }
    }
    if (accountId && subscriptionId) {
      const stripe = getStripe();
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      await syncAccountFromSubscription(accountId, subscription);
    }
    return;
  }

  if (
    type === 'customer.subscription.created'
    || type === 'customer.subscription.updated'
    || type === 'customer.subscription.deleted'
  ) {
    const subscription = obj;
    const accountId = subscription?.metadata?.account_id
      || sqlite.findAccountIdByStripeCustomerId(
        typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id
      );
    if (!accountId) {
      log?.warn({ type, subscriptionId: subscription?.id }, 'Stripe subscription event with no account');
      return;
    }
    const account = sqlite.getAccountById(accountId);
    if (!account || sqlite.isAccountDeleting(account)) {
      log?.warn({ type, accountId }, 'Ignoring Stripe event for deleting or deleted account');
      return;
    }
    if (type === 'customer.subscription.deleted') {
      sqlite.updateAccountSubscription(accountId, {
        subscriptionStatus: 'inactive',
        stripeSubscriptionId: subscription.id,
        stripeCustomerId: typeof subscription.customer === 'string'
          ? subscription.customer
          : subscription.customer?.id,
        cancelAtPeriodEnd: false,
        accessEndsAt: null,
      });
      // Period ended / canceled — revoke keys unless complimentary access remains.
      const seatReset = await revokeDockKeysIfNoCloudAccess(accountId);
      if (seatReset.revoked) {
        log?.info(
          { accountId, keys: seatReset.keysRevoked.length },
          'Stripe subscription deleted — revoked dock keys',
        );
      }
      return;
    }
    await syncAccountFromSubscription(accountId, subscription);
    return;
  }

  if (type === 'invoice.payment_failed' || type === 'invoice.paid') {
    const customerId = typeof obj?.customer === 'string' ? obj.customer : obj?.customer?.id;
    const parentSub = obj?.parent?.subscription_details?.subscription;
    const subscriptionId = (typeof obj?.subscription === 'string' ? obj.subscription : obj?.subscription?.id)
      || (typeof parentSub === 'string' ? parentSub : parentSub?.id);
    if (!subscriptionId) return;
    const stripe = getStripe();
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const accountId = subscription.metadata?.account_id
      || sqlite.findAccountIdByStripeCustomerId(customerId);
    if (accountId) await syncAccountFromSubscription(accountId, subscription);
  }
}
