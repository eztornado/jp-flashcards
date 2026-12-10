import { Router, Request, Response, NextFunction } from "express";
import fs from "fs";
import { z } from "zod";
import { google } from "googleapis";
import Stripe from "stripe";
import { Db, exec, get, run, SqlClient, all, withTransaction, ensureIndex } from "./db.js";
import { asyncH } from "./async-handler.js";

/**
 * Suscripciones y control de acceso.
 *
 * Fuentes de verdad:
 *  - Google Play Billing (Android). El servidor verifica el purchaseToken con
 *    la Google Play Developer API y recibe RTDN por Pub/Sub.
 *  - Stripe (web). Checkout + Customer Portal + webhooks.
 *  - Legacy: 48 h de acceso para las cuentas que ya existían cuando se activa
 *    la suscripción por primera vez.
 *
 * La app nunca decide si tiene acceso: solo pinta lo que dice /subscription/status.
 */

export interface Entitlement {
  active: boolean;
  enforced: boolean;
  source: "disabled" | "admin" | "subscription" | "legacy_trial" | "none";
  status: string;
  provider: string | null;
  productId: string | null;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  autoRenew: boolean;
  cancelAtPeriodEnd: boolean;
  daysRemaining: number | null;
  checkedAt: string;
}

interface SubscriptionRow {
  id: number;
  user_id: number;
  provider: string;
  provider_subscription_id: string;
  product_id: string | null;
  status: string;
  current_period_start: string | null;
  current_period_end: string | null;
  trial_start: string | null;
  trial_end: string | null;
  auto_renew: number;
  cancel_at_period_end: number;
  raw: string | null;
  created_at: string;
  updated_at: string;
}

const ENFORCED = process.env.SUBSCRIPTIONS_ENFORCED === "true";
const MOCK = process.env.BILLING_MOCK === "true";
const LEGACY_TRIAL_HOURS = Math.max(
  1,
  Number(process.env.LEGACY_TRIAL_HOURS || "48"),
);
const DAY_MS = 24 * 60 * 60 * 1000;
const STRIPE_GRACE_DAYS = 3;

const GOOGLE_PACKAGE = process.env.GOOGLE_PLAY_PACKAGE_NAME || "";
const GOOGLE_PRODUCTS = (process.env.GOOGLE_PLAY_PRODUCT_IDS || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const GOOGLE_RTDN_SECRET = process.env.GOOGLE_RTDN_SECRET || "";
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
const STRIPE_PRICE_MONTHLY = process.env.STRIPE_PRICE_MONTHLY || "";
const STRIPE_PRICE_YEARLY = process.env.STRIPE_PRICE_YEARLY || "";
const PUBLIC_APP_URL = (process.env.PUBLIC_APP_URL || "https://vocabulariojapones.com").replace(/\/$/, "");
const TERMS_URL = process.env.TERMS_URL || `${PUBLIC_APP_URL}/terminos`;
const PRIVACY_URL = process.env.PRIVACY_URL || `${PUBLIC_APP_URL}/privacidad`;

let googlePublisher: ReturnType<typeof google.androidpublisher> | null = null;
let stripeClient: Stripe | null = null;

function getGoogleServiceAccount(): Record<string, unknown> | null {
  const inline = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (inline) {
    try {
      return JSON.parse(inline);
    } catch {
      console.error("[subscriptions] GOOGLE_PLAY_SERVICE_ACCOUNT_JSON no es JSON válido");
      return null;
    }
  }
  const file = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE;
  if (file) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      console.error("[subscriptions] no se pudo leer la cuenta de servicio", error);
      return null;
    }
  }
  return null;
}

function getGooglePublisher() {
  if (googlePublisher) return googlePublisher;
  if (!GOOGLE_PACKAGE) return null;
  const credentials = getGoogleServiceAccount();
  if (!credentials) return null;
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/androidpublisher"],
  });
  googlePublisher = google.androidpublisher({ version: "v3", auth });
  return googlePublisher;
}

function getStripe(): Stripe | null {
  if (!STRIPE_SECRET_KEY) return null;
  if (!stripeClient) stripeClient = new Stripe(STRIPE_SECRET_KEY);
  return stripeClient;
}

function getStripePrice(plan: string): string | null {
  if (plan === "yearly" || plan === "annual") return STRIPE_PRICE_YEARLY || null;
  return STRIPE_PRICE_MONTHLY || null;
}

export function googlePlayConfigured(): boolean {
  return !!GOOGLE_PACKAGE && !!getGoogleServiceAccount();
}

export function stripeConfigured(): boolean {
  return !!STRIPE_SECRET_KEY && !!getStripePrice("monthly");
}

export function subscriptionsEnforced(): boolean {
  return ENFORCED;
}

export function billingMockEnabled(): boolean {
  return MOCK;
}

export async function ensureSubscriptionSchema(db: SqlClient): Promise<void> {
  await exec(db, `
    CREATE TABLE IF NOT EXISTS subscriptions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      provider VARCHAR(20) NOT NULL CHECK(provider IN ('google_play', 'stripe', 'manual', 'mock')),
      provider_subscription_id VARCHAR(255) NOT NULL,
      product_id VARCHAR(255) NULL,
      status VARCHAR(20) NOT NULL,
      current_period_start VARCHAR(40) NULL,
      current_period_end VARCHAR(40) NULL,
      trial_start VARCHAR(40) NULL,
      trial_end VARCHAR(40) NULL,
      auto_renew TINYINT NOT NULL DEFAULT 0,
      cancel_at_period_end TINYINT NOT NULL DEFAULT 0,
      raw LONGTEXT NULL,
      created_at VARCHAR(40) NOT NULL,
      updated_at VARCHAR(40) NOT NULL,
      UNIQUE KEY uq_subscriptions_provider_sub (provider, provider_subscription_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureIndex(
    db,
    "subscriptions",
    "idx_subscriptions_user",
    // El prefijo (20) permite indexar aunque la columna sea TEXT (BD migrada desde SQLite).
    "CREATE INDEX idx_subscriptions_user ON subscriptions (user_id, status(20))",
  ).catch(() => {
    // El índice ya existe en arranques posteriores.
  });
  await exec(db, `
    CREATE TABLE IF NOT EXISTS subscription_customers (
      user_id INT NOT NULL,
      provider VARCHAR(20) NOT NULL,
      customer_id VARCHAR(255) NOT NULL,
      created_at VARCHAR(40) NOT NULL,
      PRIMARY KEY (user_id, provider),
      UNIQUE KEY uq_subscription_customers_customer (provider, customer_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await exec(db, `
    CREATE TABLE IF NOT EXISTS subscription_events (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NULL,
      provider VARCHAR(20) NOT NULL,
      event_type VARCHAR(64) NOT NULL,
      payload LONGTEXT NULL,
      created_at VARCHAR(40) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await exec(db, `
    CREATE TABLE IF NOT EXISTS legacy_trials (
      user_id INT PRIMARY KEY,
      started_at VARCHAR(40) NOT NULL,
      ends_at VARCHAR(40) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await exec(db, `
    CREATE TABLE IF NOT EXISTS app_settings (
      \`key\` VARCHAR(191) PRIMARY KEY,
      value TEXT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  // Las cuentas existentes reciben 48 h una sola vez, justo cuando se activa
  // la suscripción por primera vez. Si la enforcement está apagada no se toca
  // nada, para no gastar la prueba antes de tiempo.
  if (!ENFORCED) return;
  const key = "legacy_trial_granted_at";
  const already = await get(db, "SELECT value FROM app_settings WHERE `key` = ?", [key]);
  if (already) return;

  const now = new Date();
  const ends = new Date(now.getTime() + LEGACY_TRIAL_HOURS * 60 * 60 * 1000);
  const users = await all<Array<{ id: number }>>(
    db,
    "SELECT id FROM users WHERE role = 'USER'",
  );
  await withTransaction(db as Db, async (tx) => {
    for (const user of users) {
      const hasSubscription = await get(
        tx,
        "SELECT 1 FROM subscriptions WHERE user_id = ? LIMIT 1",
        [user.id],
      );
      if (!hasSubscription)
        await run(
          tx,
          "INSERT IGNORE INTO legacy_trials (user_id, started_at, ends_at) VALUES (?, ?, ?)",
          [user.id, now.toISOString(), ends.toISOString()],
        );
    }
    await run(tx, "INSERT INTO app_settings (`key`, value) VALUES (?, ?)", [
      key,
      now.toISOString(),
    ]);
  });
  console.log(
    `[subscriptions] prueba legacy de ${LEGACY_TRIAL_HOURS} h concedida a ${users.length} cuentas`,
  );
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isSubscriptionActive(row: SubscriptionRow, now: Date): boolean {
  const end = parseDate(row.current_period_end) || parseDate(row.trial_end);
  if (row.status === "active" || row.status === "trialing" || row.status === "grace") {
    return !end || end.getTime() > now.getTime();
  }
  if (row.status === "past_due") {
    if (!end) return true;
    return end.getTime() + STRIPE_GRACE_DAYS * DAY_MS > now.getTime();
  }
  if (row.status === "canceled") {
    return !!end && end.getTime() > now.getTime();
  }
  return false;
}

function subscriptionDto(row: SubscriptionRow) {
  return {
    provider: row.provider,
    productId: row.product_id,
    status: row.status,
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    trialStart: row.trial_start,
    trialEnd: row.trial_end,
    autoRenew: !!row.auto_renew,
    cancelAtPeriodEnd: !!row.cancel_at_period_end,
    updatedAt: row.updated_at,
  };
}

function daysRemaining(until: Date | null, now: Date): number | null {
  if (!until) return null;
  return Math.max(0, Math.ceil((until.getTime() - now.getTime()) / DAY_MS));
}

export async function getEntitlement(
  db: SqlClient,
  userId: number,
  role: string,
  now = new Date(),
): Promise<Entitlement> {
  const checkedAt = now.toISOString();
  if (!ENFORCED) {
    return {
      active: true,
      enforced: false,
      source: "disabled",
      status: "active",
      provider: null,
      productId: null,
      trialEndsAt: null,
      currentPeriodEnd: null,
      autoRenew: false,
      cancelAtPeriodEnd: false,
      daysRemaining: null,
      checkedAt,
    };
  }
  if (role === "ADMIN") {
    return {
      active: true,
      enforced: true,
      source: "admin",
      status: "active",
      provider: null,
      productId: null,
      trialEndsAt: null,
      currentPeriodEnd: null,
      autoRenew: false,
      cancelAtPeriodEnd: false,
      daysRemaining: null,
      checkedAt,
    };
  }

  const rows = await all<SubscriptionRow[]>(
    db,
    `SELECT * FROM subscriptions WHERE user_id = ?
     ORDER BY CASE status
       WHEN 'active' THEN 0 WHEN 'trialing' THEN 0 WHEN 'grace' THEN 1
       WHEN 'past_due' THEN 2 WHEN 'canceled' THEN 3 ELSE 4 END,
       COALESCE(current_period_end, trial_end, '') DESC`,
    [userId],
  );
  const activeRow = rows.find((row) => isSubscriptionActive(row, now));
  if (activeRow) {
    const until =
      parseDate(activeRow.trial_end) ||
      parseDate(activeRow.current_period_end) ||
      null;
    return {
      active: true,
      enforced: true,
      source: "subscription",
      status: activeRow.status,
      provider: activeRow.provider,
      productId: activeRow.product_id,
      trialEndsAt:
        activeRow.status === "trialing" ? activeRow.trial_end : null,
      currentPeriodEnd: activeRow.current_period_end,
      autoRenew: !!activeRow.auto_renew,
      cancelAtPeriodEnd: !!activeRow.cancel_at_period_end,
      daysRemaining: daysRemaining(until, now),
      checkedAt,
    };
  }

  const trial = await get<{ started_at: string; ends_at: string }>(
    db,
    "SELECT * FROM legacy_trials WHERE user_id = ?",
    [userId],
  );
  const trialEnd = parseDate(trial?.ends_at);
  if (trialEnd && trialEnd.getTime() > now.getTime()) {
    return {
      active: true,
      enforced: true,
      source: "legacy_trial",
      status: "trialing",
      provider: null,
      productId: null,
      trialEndsAt: trial!.ends_at,
      currentPeriodEnd: null,
      autoRenew: false,
      cancelAtPeriodEnd: false,
      daysRemaining: daysRemaining(trialEnd, now),
      checkedAt,
    };
  }

  return {
    active: false,
    enforced: true,
    source: "none",
    status: rows[0]?.status || "none",
    provider: rows[0]?.provider || null,
    productId: rows[0]?.product_id || null,
    trialEndsAt: null,
    currentPeriodEnd: null,
    autoRenew: false,
    cancelAtPeriodEnd: false,
    daysRemaining: 0,
    checkedAt,
  };
}

export function requireEntitlement(db: SqlClient) {
  return asyncH(async (req: Request, res: Response, next: NextFunction) => {
    if (!ENFORCED) return next();
    if (!req.user) return res.status(401).json({ error: "No token provided" });
    const entitlement = await getEntitlement(db, req.user.id, req.user.role);
    if (entitlement.active) return next();
    return res.status(402).json({
      error: "subscription_required",
      message: "Tu prueba ha terminado. Suscríbete para seguir estudiando.",
      entitlement,
    });
  });
}

async function upsertSubscription(
  db: SqlClient,
  data: {
    userId: number;
    provider: "google_play" | "stripe" | "manual" | "mock";
    providerSubscriptionId: string;
    productId: string | null;
    status: string;
    currentPeriodStart?: string | null;
    currentPeriodEnd?: string | null;
    trialStart?: string | null;
    trialEnd?: string | null;
    autoRenew?: boolean;
    cancelAtPeriodEnd?: boolean;
    raw?: unknown;
  },
): Promise<SubscriptionRow> {
  const now = new Date().toISOString();
  const existing = await get<SubscriptionRow>(
    db,
    `SELECT * FROM subscriptions
     WHERE provider = ? AND provider_subscription_id = ?`,
    [data.provider, data.providerSubscriptionId],
  );

  if (existing) {
    await run(
      db,
      `UPDATE subscriptions SET
        user_id = ?, product_id = ?, status = ?, current_period_start = ?,
        current_period_end = ?, trial_start = ?, trial_end = ?,
        auto_renew = ?, cancel_at_period_end = ?, raw = ?, updated_at = ?
       WHERE id = ?`,
      [
        data.userId,
        data.productId,
        data.status,
        data.currentPeriodStart ?? existing.current_period_start,
        data.currentPeriodEnd ?? existing.current_period_end,
        data.trialStart ?? existing.trial_start,
        data.trialEnd ?? existing.trial_end,
        data.autoRenew ? 1 : 0,
        data.cancelAtPeriodEnd ? 1 : 0,
        data.raw === undefined ? existing.raw : JSON.stringify(data.raw),
        now,
        existing.id,
      ],
    );
  } else {
    await run(
      db,
      `INSERT INTO subscriptions
        (user_id, provider, provider_subscription_id, product_id, status,
         current_period_start, current_period_end, trial_start, trial_end,
         auto_renew, cancel_at_period_end, raw, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        data.userId,
        data.provider,
        data.providerSubscriptionId,
        data.productId,
        data.status,
        data.currentPeriodStart ?? null,
        data.currentPeriodEnd ?? null,
        data.trialStart ?? null,
        data.trialEnd ?? null,
        data.autoRenew ? 1 : 0,
        data.cancelAtPeriodEnd ? 1 : 0,
        data.raw === undefined ? null : JSON.stringify(data.raw),
        now,
        now,
      ],
    );
  }

  await run(
    db,
    `INSERT INTO subscription_events (user_id, provider, event_type, payload, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [
      data.userId,
      data.provider,
      "subscription.updated",
      JSON.stringify({ status: data.status, productId: data.productId }),
      now,
    ],
  );

  return (await get<SubscriptionRow>(
    db,
    `SELECT * FROM subscriptions
     WHERE provider = ? AND provider_subscription_id = ?`,
    [data.provider, data.providerSubscriptionId],
  )) as SubscriptionRow;
}

function mapGoogleState(
  state: string | null | undefined,
  expiry: Date | null,
  now: Date,
): string {
  switch (state) {
    case "SUBSCRIPTION_STATE_ACTIVE":
      return "active";
    case "SUBSCRIPTION_STATE_IN_GRACE_PERIOD":
      return "grace";
    case "SUBSCRIPTION_STATE_CANCELED":
      return expiry && expiry.getTime() > now.getTime() ? "canceled" : "expired";
    case "SUBSCRIPTION_STATE_ON_HOLD":
      return "on_hold";
    case "SUBSCRIPTION_STATE_PAUSED":
      return "paused";
    case "SUBSCRIPTION_STATE_EXPIRED":
      return "expired";
    case "SUBSCRIPTION_STATE_PENDING":
    case "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED":
      return "pending";
    default:
      return "expired";
  }
}

async function importGoogleSubscription(
  db: SqlClient,
  userId: number,
  purchaseToken: string,
  expectedProductId?: string,
) {
  const publisher = getGooglePublisher();
  if (!publisher || !GOOGLE_PACKAGE) {
    throw new Error("google_play_not_configured");
  }
  const response = await publisher.purchases.subscriptionsv2.get({
    packageName: GOOGLE_PACKAGE,
    token: purchaseToken,
  });
  const data = response.data;
  const lineItems = data.lineItems || [];
  const lineItem =
    lineItems.find((item) => item.productId === expectedProductId) ||
    lineItems.find((item) => GOOGLE_PRODUCTS.includes(item.productId || "")) ||
    lineItems[0];
  const productId = lineItem?.productId || expectedProductId || null;
  if (GOOGLE_PRODUCTS.length > 0 && productId && !GOOGLE_PRODUCTS.includes(productId)) {
    throw new Error("google_product_not_allowed");
  }
  const now = new Date();
  const expiry = parseDate(lineItem?.expiryTime);
  let status = mapGoogleState(data.subscriptionState, expiry, now);
  const offerTags = lineItem?.offerDetails?.offerTags || [];
  if (status === "active" && offerTags.some((tag) => /trial|prueba/i.test(tag))) {
    status = "trialing";
  }
  const product = upsertSubscription(db, {
    userId,
    provider: "google_play",
    providerSubscriptionId: purchaseToken,
    productId,
    status,
    currentPeriodStart: data.startTime ?? null,
    currentPeriodEnd: lineItem?.expiryTime ?? null,
    trialStart:
      status === "trialing" ? data.startTime ?? null : null,
    trialEnd: status === "trialing" ? lineItem?.expiryTime ?? null : null,
    autoRenew: !!(data as any).autoRenewing,
    cancelAtPeriodEnd: false,
    raw: data,
  });

  // Acknowledge best-effort. Google exige reconocer la compra en 3 días.
  if (productId && data.acknowledgementState !== "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED") {
    try {
      await publisher.purchases.subscriptions.acknowledge({
        packageName: GOOGLE_PACKAGE,
        subscriptionId: productId,
        token: purchaseToken,
      });
    } catch (error) {
      console.warn("[subscriptions] no se pudo acknowledgear la compra", error);
    }
  }
  return product;
}

function mapStripeStatus(status: Stripe.Subscription.Status): string {
  switch (status) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
      return "past_due";
    case "canceled":
      return "canceled";
    case "unpaid":
    case "incomplete_expired":
      return "expired";
    case "incomplete":
      return "pending";
    case "paused":
      return "paused";
    default:
      return status;
  }
}

function timestampToIso(value: number | null | undefined): string | null {
  if (!value) return null;
  return new Date(value * 1000).toISOString();
}

async function upsertStripeSubscription(db: SqlClient, subscription: Stripe.Subscription) {
  const customerId =
    typeof subscription.customer === "string"
      ? subscription.customer
      : subscription.customer.id;
  let userId = Number(subscription.metadata?.user_id || 0);
  if (!userId) {
    const row = await get<{ user_id: number }>(
      db,
      `SELECT user_id FROM subscription_customers
       WHERE provider = 'stripe' AND customer_id = ?`,
      [customerId],
    );
    userId = row?.user_id || 0;
  }
  if (!userId) {
    console.warn("[subscriptions] suscripción Stripe sin user_id", subscription.id);
    return null;
  }
  const item = subscription.items.data[0];
  const currentPeriodStart =
    (item as any)?.current_period_start ?? (subscription as any).current_period_start;
  const currentPeriodEnd =
    (item as any)?.current_period_end ?? (subscription as any).current_period_end;
  return upsertSubscription(db, {
    userId,
    provider: "stripe",
    providerSubscriptionId: subscription.id,
    productId: item?.price?.id ?? item?.price?.product?.toString() ?? null,
    status: mapStripeStatus(subscription.status),
    currentPeriodStart: timestampToIso(currentPeriodStart),
    currentPeriodEnd: timestampToIso(currentPeriodEnd),
    trialStart: timestampToIso(subscription.trial_start),
    trialEnd: timestampToIso(subscription.trial_end),
    autoRenew: !subscription.cancel_at_period_end,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    raw: subscription,
  });
}

async function handleStripeEvent(db: SqlClient, event: Stripe.Event) {
  const stripe = getStripe();
  if (!stripe) return;
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.mode !== "subscription") break;
      const subscriptionId =
        typeof session.subscription === "string"
          ? session.subscription
          : session.subscription?.id;
      if (!subscriptionId) break;
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      const userId = Number(
        session.client_reference_id || subscription.metadata?.user_id || 0,
      );
      if (userId && !subscription.metadata?.user_id) {
        subscription.metadata = { ...subscription.metadata, user_id: String(userId) };
      }
      if (userId && session.customer) {
        const customerId =
          typeof session.customer === "string" ? session.customer : session.customer.id;
        await run(
          db,
          `INSERT INTO subscription_customers (user_id, provider, customer_id, created_at)
           VALUES (?, 'stripe', ?, ?)
           ON DUPLICATE KEY UPDATE customer_id = VALUES(customer_id)`,
          [userId, customerId, new Date().toISOString()],
        );
      }
      await upsertStripeSubscription(db, subscription);
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const subscription = event.data.object as Stripe.Subscription;
      await upsertStripeSubscription(db, subscription);
      break;
    }
    case "invoice.paid":
    case "invoice.payment_failed": {
      const invoice = event.data.object as Stripe.Invoice;
      const subscriptionId =
        typeof (invoice as any).subscription === "string"
          ? (invoice as any).subscription
          : (invoice as any).subscription?.id;
      if (!subscriptionId) break;
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      await upsertStripeSubscription(db, subscription);
      break;
    }
    default:
      break;
  }
}

export function createSubscriptionRoutes(db: SqlClient): Router {
  const router = Router();

  // GET /api/subscription/status
  router.get("/subscription/status", asyncH(async (req: Request, res: Response) => {
    if (!req.user) return res.status(401).json({ error: "No autenticado" });
    const entitlement = await getEntitlement(db, req.user.id, req.user.role);
    const subscription = await get<SubscriptionRow>(
      db,
      `SELECT * FROM subscriptions WHERE user_id = ?
       ORDER BY updated_at DESC LIMIT 1`,
      [req.user.id],
    );
    const trial = await get<{ started_at: string; ends_at: string }>(
      db,
      "SELECT * FROM legacy_trials WHERE user_id = ?",
      [req.user.id],
    );
    res.json({
      enforced: ENFORCED,
      entitlement,
      subscription: subscription ? subscriptionDto(subscription) : null,
      legacyTrial: trial
        ? {
            startedAt: trial.started_at,
            endsAt: trial.ends_at,
            active: !!entitlement.trialEndsAt && entitlement.source === "legacy_trial",
          }
        : null,
      providers: {
        googlePlay: googlePlayConfigured(),
        stripe: stripeConfigured(),
      },
      products: {
        googlePlay: GOOGLE_PRODUCTS.map((id) => ({
          id,
          period: /year|annual|anual/i.test(id) ? "yearly" : "monthly",
          trialDays: 2,
        })),
        stripe: [
          STRIPE_PRICE_MONTHLY
            ? { id: STRIPE_PRICE_MONTHLY, period: "monthly", trialDays: 2 }
            : null,
          STRIPE_PRICE_YEARLY
            ? { id: STRIPE_PRICE_YEARLY, period: "yearly", trialDays: 2 }
            : null,
        ].filter(Boolean),
      },
      legacyTrialHours: LEGACY_TRIAL_HOURS,
      mock: MOCK,
      termsUrl: TERMS_URL,
      privacyUrl: PRIVACY_URL,
    });
  }));

  // POST /api/subscription/google/verify
  const GoogleVerify = z.object({
    purchaseToken: z.string().min(10),
    productId: z.string().optional(),
  });
  router.post("/subscription/google/verify", asyncH(async (req: Request, res: Response) => {
    if (!req.user) return res.status(401).json({ error: "No autenticado" });
    if (!googlePlayConfigured()) {
      return res.status(503).json({
        error: "google_play_not_configured",
        message: "Google Play Billing no está configurado en el servidor.",
      });
    }
    const parsed = GoogleVerify.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    try {
      await importGoogleSubscription(
        db,
        req.user.id,
        parsed.data.purchaseToken,
        parsed.data.productId,
      );
      const entitlement = await getEntitlement(db, req.user.id, req.user.role);
      return res.json({ ok: true, entitlement });
    } catch (error: any) {
      console.error("[subscriptions/google]", error?.message || error);
      const message = String(error?.message || "");
      if (message === "google_play_not_configured") {
        return res.status(503).json({ error: message });
      }
      if (message === "google_product_not_allowed") {
        return res.status(400).json({ error: message });
      }
      return res.status(502).json({
        error: "google_verification_failed",
        message: "No se pudo verificar la compra con Google Play.",
      });
    }
  }));

  // POST /api/subscription/stripe/checkout
  const StripeCheckout = z.object({
    plan: z.string().optional().default("monthly"),
  });
  router.post("/subscription/stripe/checkout", asyncH(async (req: Request, res: Response) => {
    if (!req.user) return res.status(401).json({ error: "No autenticado" });
    const stripe = getStripe();
    if (!stripe) {
      return res.status(503).json({
        error: "stripe_not_configured",
        message: "Stripe no está configurado en el servidor.",
      });
    }
    const parsed = StripeCheckout.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const price = getStripePrice(parsed.data.plan);
    if (!price) return res.status(400).json({ error: "plan_not_available" });
    try {
      let customerRow = await get<{ customer_id: string }>(
        db,
        `SELECT customer_id FROM subscription_customers
         WHERE user_id = ? AND provider = 'stripe'`,
        [req.user.id],
      );
      let customerId = customerRow?.customer_id;
      if (!customerId) {
        const customer = await stripe.customers.create({
          metadata: { user_id: String(req.user.id), username: req.user.username },
        });
        customerId = customer.id;
        await run(
          db,
          `INSERT INTO subscription_customers (user_id, provider, customer_id, created_at)
           VALUES (?, 'stripe', ?, ?)
           ON DUPLICATE KEY UPDATE customer_id = VALUES(customer_id)`,
          [req.user.id, customerId, new Date().toISOString()],
        );
      }
      const session = await stripe.checkout.sessions.create({
        customer: customerId,
        mode: "subscription",
        line_items: [{ price, quantity: 1 }],
        client_reference_id: String(req.user.id),
        allow_promotion_codes: true,
        subscription_data: {
          trial_period_days: 2,
          metadata: { user_id: String(req.user.id) },
        },
        success_url: `${PUBLIC_APP_URL}/suscripcion?success=1`,
        cancel_url: `${PUBLIC_APP_URL}/suscripcion?canceled=1`,
      });
      return res.json({ url: session.url });
    } catch (error: any) {
      console.error("[subscriptions/stripe-checkout]", error?.message || error);
      return res.status(502).json({
        error: "stripe_checkout_failed",
        message: "No se pudo iniciar el pago con Stripe.",
      });
    }
  }));

  // POST /api/subscription/stripe/portal
  router.post("/subscription/stripe/portal", asyncH(async (req: Request, res: Response) => {
    if (!req.user) return res.status(401).json({ error: "No autenticado" });
    const stripe = getStripe();
    if (!stripe) return res.status(503).json({ error: "stripe_not_configured" });
    const row = await get<{ customer_id: string }>(
      db,
      `SELECT customer_id FROM subscription_customers
       WHERE user_id = ? AND provider = 'stripe'`,
      [req.user.id],
    );
    if (!row) return res.status(404).json({ error: "stripe_customer_not_found" });
    try {
      const session = await stripe.billingPortal.sessions.create({
        customer: row.customer_id,
        return_url: `${PUBLIC_APP_URL}/suscripcion`,
      });
      return res.json({ url: session.url });
    } catch (error: any) {
      console.error("[subscriptions/stripe-portal]", error?.message || error);
      return res.status(502).json({ error: "stripe_portal_failed" });
    }
  }));

  // POST /api/subscription/mock/activate (solo con BILLING_MOCK=true)
  const MockActivate = z.object({
    trial: z.boolean().optional().default(true),
    plan: z.string().optional().default("monthly"),
  });
  router.post("/subscription/mock/activate", asyncH(async (req: Request, res: Response) => {
    if (!MOCK) return res.status(404).json({ error: "Not found" });
    if (!req.user) return res.status(401).json({ error: "No autenticado" });
    const parsed = MockActivate.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const now = new Date();
    const trial = parsed.data.trial;
    const trialEnd = new Date(now.getTime() + 2 * DAY_MS);
    const periodEnd = new Date(now.getTime() + 30 * DAY_MS);
    await upsertSubscription(db, {
      userId: req.user.id,
      provider: "mock",
      providerSubscriptionId: `mock-${req.user.id}-${parsed.data.plan}`,
      productId: `mock_${parsed.data.plan}`,
      status: trial ? "trialing" : "active",
      currentPeriodStart: now.toISOString(),
      currentPeriodEnd: trial ? trialEnd.toISOString() : periodEnd.toISOString(),
      trialStart: trial ? now.toISOString() : null,
      trialEnd: trial ? trialEnd.toISOString() : null,
      autoRenew: true,
      cancelAtPeriodEnd: false,
      raw: { mock: true },
    });
    return res.json({
      ok: true,
      entitlement: await getEntitlement(db, req.user.id, req.user.role),
    });
  }));

  router.post("/subscription/mock/reset", asyncH(async (req: Request, res: Response) => {
    if (!MOCK) return res.status(404).json({ error: "Not found" });
    if (!req.user) return res.status(401).json({ error: "No autenticado" });
    await run(db, "DELETE FROM subscriptions WHERE user_id = ? AND provider = 'mock'", [
      req.user.id,
    ]);
    return res.json({
      ok: true,
      entitlement: await getEntitlement(db, req.user.id, req.user.role),
    });
  }));

  // POST /api/subscription/google/rtdn (Pub/Sub push)
  router.post("/subscription/google/rtdn", asyncH(async (req: Request, res: Response) => {
    if (!GOOGLE_RTDN_SECRET) {
      return res.status(503).json({ error: "google_rtdn_not_configured" });
    }
    const secret =
      req.header("x-rtdn-secret") || String(req.query.secret || "");
    if (secret !== GOOGLE_RTDN_SECRET) {
      return res.status(401).json({ error: "invalid_rtdn_secret" });
    }
    try {
      const encoded = req.body?.message?.data;
      if (!encoded) return res.status(400).json({ error: "missing_message_data" });
      const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
      const notification = payload.subscriptionNotification;
      if (!notification?.purchaseToken) {
        return res.status(200).json({ ok: true, ignored: true });
      }
      const row = await get<{ user_id: number }>(
        db,
        `SELECT user_id FROM subscriptions
         WHERE provider = 'google_play' AND provider_subscription_id = ?`,
        [notification.purchaseToken],
      );
      if (row?.user_id) {
        await importGoogleSubscription(
          db,
          row.user_id,
          notification.purchaseToken,
          notification.subscriptionId,
        );
      }
      return res.json({ ok: true });
    } catch (error: any) {
      console.error("[subscriptions/rtdn]", error?.message || error);
      // Devolvemos 200 para que Pub/Sub no reintente indefinidamente un evento
      // que no podemos procesar; queda registrado en logs.
      return res.json({ ok: false });
    }
  }));

  // POST /api/webhooks/stripe (raw body capturado en express.json)
  router.post("/webhooks/stripe", asyncH(async (req: Request, res: Response) => {
    const stripe = getStripe();
    if (!stripe || !STRIPE_WEBHOOK_SECRET) {
      return res.status(503).json({ error: "stripe_webhook_not_configured" });
    }
    const signature = req.header("stripe-signature");
    if (!signature) return res.status(400).json({ error: "missing_stripe_signature" });
    const rawBody = (req as any).rawBody as Buffer | undefined;
    if (!rawBody) return res.status(400).json({ error: "missing_raw_body" });
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, STRIPE_WEBHOOK_SECRET);
    } catch (error: any) {
      console.error("[subscriptions/stripe-webhook] firma inválida", error?.message);
      return res.status(400).json({ error: "invalid_signature" });
    }
    try {
      await handleStripeEvent(db, event);
      return res.json({ received: true });
    } catch (error: any) {
      console.error("[subscriptions/stripe-webhook]", error?.message || error);
      return res.status(500).json({ error: "webhook_processing_failed" });
    }
  }));

  return router;
}
