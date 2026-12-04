import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

process.env.SUBSCRIPTIONS_ENFORCED = "true";
process.env.LEGACY_TRIAL_HOURS = "48";
const { ensureSubscriptionSchema, getEntitlement } = await import("./subscriptions.js");

function makeDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)").run(
    "alumno",
    "x",
    "USER",
  );
  db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)").run(
    "admin",
    "x",
    "ADMIN",
  );
  ensureSubscriptionSchema(db);
  // La prueba legacy se concede a todos al inicializar; la quitamos para los
  // casos que prueban ausencia de acceso.
  db.prepare("DELETE FROM legacy_trials WHERE user_id = 1").run();
  return db;
}

function addSubscription(
  db: Database.Database,
  overrides: Partial<{
    status: string;
    currentPeriodEnd: string | null;
    trialEnd: string | null;
    autoRenew: boolean;
  }> = {},
) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO subscriptions
      (user_id, provider, provider_subscription_id, product_id, status,
       current_period_start, current_period_end, trial_start, trial_end,
       auto_renew, cancel_at_period_end, raw, created_at, updated_at)
     VALUES (1, 'mock', 'sub-test', 'mock_monthly', ?, ?, ?, NULL, ?, ?, 0, NULL, ?, ?)`,
  ).run(
    overrides.status ?? "active",
    now,
    overrides.currentPeriodEnd ?? null,
    overrides.trialEnd ?? null,
    overrides.autoRenew === false ? 0 : 1,
    now,
    now,
  );
}

test("sin suscripción ni prueba el usuario queda bloqueado", () => {
  const db = makeDb();
  const entitlement = getEntitlement(db, 1, "USER");
  assert.equal(entitlement.active, false);
  assert.equal(entitlement.source, "none");
  db.close();
});

test("una suscripción activa concede acceso", () => {
  const db = makeDb();
  addSubscription(db, {
    status: "active",
    currentPeriodEnd: new Date(Date.now() + 10 * 86400000).toISOString(),
  });
  const entitlement = getEntitlement(db, 1, "USER");
  assert.equal(entitlement.active, true);
  assert.equal(entitlement.source, "subscription");
  assert.equal(entitlement.status, "active");
  db.close();
});

test("una suscripción vencida no concede acceso", () => {
  const db = makeDb();
  addSubscription(db, {
    status: "canceled",
    currentPeriodEnd: new Date(Date.now() - 86400000).toISOString(),
  });
  const entitlement = getEntitlement(db, 1, "USER");
  assert.equal(entitlement.active, false);
  db.close();
});

test("trialing cuenta como acceso y expone los días restantes", () => {
  const db = makeDb();
  addSubscription(db, {
    status: "trialing",
    trialEnd: new Date(Date.now() + 2 * 86400000).toISOString(),
    currentPeriodEnd: new Date(Date.now() + 2 * 86400000).toISOString(),
  });
  const entitlement = getEntitlement(db, 1, "USER");
  assert.equal(entitlement.active, true);
  assert.equal(entitlement.status, "trialing");
  assert.equal(entitlement.daysRemaining, 2);
  db.close();
});

test("la prueba legacy de 48 h concede acceso a cuentas existentes", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('legacy', 'x', 'USER')").run();
  ensureSubscriptionSchema(db);
  const entitlement = getEntitlement(db, 1, "USER");
  assert.equal(entitlement.active, true);
  assert.equal(entitlement.source, "legacy_trial");
  assert.ok(entitlement.trialEndsAt);
  db.close();
});

test("el admin siempre tiene acceso aunque no pague", () => {
  const db = makeDb();
  const entitlement = getEntitlement(db, 2, "ADMIN");
  assert.equal(entitlement.active, true);
  assert.equal(entitlement.source, "admin");
  db.close();
});
