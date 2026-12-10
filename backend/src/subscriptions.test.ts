import test, { after } from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";

process.env.SUBSCRIPTIONS_ENFORCED = "true";
process.env.LEGACY_TRIAL_HOURS = "48";

// El backend ahora usa MySQL: las pruebas de suscripción se ejecutan contra un
// servidor MySQL/MariaDB real, en una base de datos temporal que se elimina al
// terminar. Si no hay servidor disponible, la suite se salta (no falla).
const MYSQL_HOST = process.env.MYSQL_HOST || "127.0.0.1";
const MYSQL_PORT = Number(process.env.MYSQL_PORT || 3306);
const MYSQL_USER = process.env.MYSQL_USER || "root";
const MYSQL_PASSWORD = process.env.MYSQL_PASSWORD ?? "root";
const TEST_DB = `jp_test_${Date.now().toString(36)}`;

const { ensureSubscriptionSchema, getEntitlement } = await import("./subscriptions.js");

async function adminConn() {
  return mysql.createConnection({
    host: MYSQL_HOST,
    port: MYSQL_PORT,
    user: MYSQL_USER,
    password: MYSQL_PASSWORD,
    charset: "utf8mb4_unicode_ci",
  });
}

async function tryConnect(): Promise<boolean> {
  try {
    const conn = await adminConn();
    await conn.end();
    return true;
  } catch {
    return false;
  }
}

const mysqlAvailable = await tryConnect();

if (mysqlAvailable) {
  const conn = await adminConn();
  await conn.query(
    `CREATE DATABASE IF NOT EXISTS \`${TEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  await conn.end();
  after(async () => {
    const cleanup = await adminConn();
    await cleanup.query(`DROP DATABASE IF EXISTS \`${TEST_DB}\``);
    await cleanup.end();
  });
} else {
  console.warn(
    `[subscriptions.test] Sin MySQL en ${MYSQL_HOST}:${MYSQL_PORT}; las pruebas que requieren base de datos se omiten.`,
  );
}

/** Pool efímero sobre la BD temporal, con las tablas mínimas preparadas. */
async function makeDb(seedUsers = true, keepTrial = false): Promise<mysql.Pool> {
  const pool = mysql.createPool({
    host: MYSQL_HOST,
    port: MYSQL_PORT,
    user: MYSQL_USER,
    password: MYSQL_PASSWORD,
    database: TEST_DB,
    charset: "utf8mb4_unicode_ci",
  });
  // Cada prueba parte de una base «limpia»: recreamos las tablas de suscripción.
  await pool.query("SET FOREIGN_KEY_CHECKS = 0");
  for (const t of [
    "subscriptions",
    "subscription_customers",
    "subscription_events",
    "legacy_trials",
    "app_settings",
  ]) {
    await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
  }
  await pool.query("SET FOREIGN_KEY_CHECKS = 1");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(24) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(10) NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  if (seedUsers) {
    await pool.query("TRUNCATE users");
    await pool.query(
      "INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)",
      ["alumno", "x", "USER"],
    );
    await pool.query(
      "INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)",
      ["admin", "x", "ADMIN"],
    );
  }
  await ensureSubscriptionSchema(pool);
  // La prueba legacy se concede a todos al inicializar; la quitamos para los
  // casos que prueban ausencia de acceso.
  if (!keepTrial) await pool.query("DELETE FROM legacy_trials WHERE user_id = 1");
  return pool;
}

async function addSubscription(
  db: mysql.Pool,
  overrides: Partial<{
    status: string;
    currentPeriodEnd: string | null;
    trialEnd: string | null;
    autoRenew: boolean;
  }> = {},
) {
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO subscriptions
      (user_id, provider, provider_subscription_id, product_id, status,
       current_period_start, current_period_end, trial_start, trial_end,
       auto_renew, cancel_at_period_end, raw, created_at, updated_at)
     VALUES (1, 'mock', 'sub-test', 'mock_monthly', ?, ?, ?, NULL, ?, ?, 0, NULL, ?, ?)`,
    [
      overrides.status ?? "active",
      now,
      overrides.currentPeriodEnd ?? null,
      overrides.trialEnd ?? null,
      overrides.autoRenew === false ? 0 : 1,
      now,
      now,
    ],
  );
}

test(
  "una suscripción activa concede acceso",
  { skip: !mysqlAvailable },
  async () => {
    const db = await makeDb();
    try {
      await addSubscription(db, {
        status: "active",
        currentPeriodEnd: new Date(Date.now() + 10 * 86400000).toISOString(),
      });
      const entitlement = await getEntitlement(db, 1, "USER");
      assert.equal(entitlement.active, true);
      assert.equal(entitlement.source, "subscription");
      assert.equal(entitlement.status, "active");
    } finally {
      await db.end();
    }
  },
);

test(
  "sin suscripción ni prueba el usuario queda bloqueado",
  { skip: !mysqlAvailable },
  async () => {
    const db = await makeDb();
    try {
      const entitlement = await getEntitlement(db, 1, "USER");
      assert.equal(entitlement.active, false);
      assert.equal(entitlement.source, "none");
    } finally {
      await db.end();
    }
  },
);

test(
  "una suscripción vencida no concede acceso",
  { skip: !mysqlAvailable },
  async () => {
    const db = await makeDb();
    try {
      await addSubscription(db, {
        status: "canceled",
        currentPeriodEnd: new Date(Date.now() - 86400000).toISOString(),
      });
      const entitlement = await getEntitlement(db, 1, "USER");
      assert.equal(entitlement.active, false);
    } finally {
      await db.end();
    }
  },
);

test(
  "trialing cuenta como acceso y expone los días restantes",
  { skip: !mysqlAvailable },
  async () => {
    const db = await makeDb();
    try {
      await addSubscription(db, {
        status: "trialing",
        trialEnd: new Date(Date.now() + 2 * 86400000).toISOString(),
        currentPeriodEnd: new Date(Date.now() + 2 * 86400000).toISOString(),
      });
      const entitlement = await getEntitlement(db, 1, "USER");
      assert.equal(entitlement.active, true);
      assert.equal(entitlement.status, "trialing");
      assert.equal(entitlement.daysRemaining, 2);
    } finally {
      await db.end();
    }
  },
);

test(
  "la prueba legacy de 48 h concede acceso a cuentas existentes",
  { skip: !mysqlAvailable },
  async () => {
    // makeDb ya deja legacy_trials recién creados: ensureSubscriptionSchema la
    // habrá concedido a los usuarios sembrados. Solo comprobamos el resultado.
    const db = await makeDb(true, true);
    try {
      const entitlement = await getEntitlement(db, 1, "USER");
      assert.equal(entitlement.active, true);
      assert.equal(entitlement.source, "legacy_trial");
      assert.ok(entitlement.trialEndsAt);
    } finally {
      await db.end();
    }
  },
);

test(
  "el admin siempre tiene acceso aunque no pague",
  { skip: !mysqlAvailable },
  async () => {
    const db = await makeDb();
    try {
      const entitlement = await getEntitlement(db, 2, "ADMIN");
      assert.equal(entitlement.active, true);
      assert.equal(entitlement.source, "admin");
    } finally {
      await db.end();
    }
  },
);
