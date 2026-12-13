import mysql from "mysql2/promise";

/**
 * Capa de acceso a datos (MySQL).
 *
 * Sustituye a better-sqlite3. El pool se configura con las variables de
 * entorno MYSQL_* y expone helpers con la misma semántica que usaba el
 * driver anterior:
 *
 *   get(db, sql, params)  → primera fila o undefined
 *   all(db, sql, params)  → array de filas
 *   run(db, sql, params)  → { changes, lastInsertRowid }
 *   exec(db, sql)         → sentencia suelta (DDL/admin), sin placeholders
 *   withTransaction(...)  → transacción con rollback automático
 *
 * Se usa pool.query() (escapado en cliente) en lugar de execute() porque
 * MySQL rechaza placeholders en LIMIT/OFFSET dentro de sentencias
 * preparadas; el escapado de mysql2 evita inyección igualmente.
 */

export type Db = mysql.Pool;

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

/** Cliente transaccional: mismas operaciones pero sobre una conexión fija. */
export interface TxClient {
  run(sql: string, params?: unknown[]): Promise<RunResult>;
  get<T = any>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = any[]>(sql: string, params?: unknown[]): Promise<T>;
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

/** Cualquier cosa sobre la que se pueden lanzar consultas: pool o transacción. */
export type SqlClient = Db | TxClient;

export function mysqlConfigFromEnv() {
  return {
    host: process.env.MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || "jp",
    password: process.env.MYSQL_PASSWORD || "",
    database: process.env.MYSQL_DATABASE || "jp_flashcards",
  };
}

export function createDb(): Db {
  const cfg = mysqlConfigFromEnv();
  if (!process.env.MYSQL_PASSWORD) {
    console.warn(
      "[db] MYSQL_PASSWORD no está definida: se intentará conectar con contraseña vacía. " +
        "Define MYSQL_PASSWORD en el .env (en Docker el compose ya la exige).",
    );
  }
  return mysql.createPool({
    ...cfg,
    connectionLimit: Number(process.env.MYSQL_CONNECTION_LIMIT || 10),
    charset: "utf8mb4_unicode_ci",
    // MySQL 8 (caching_sha2_password) exige RSA/TLS para intercambiar la
    // contraseña; sin SSL, el cliente necesita recuperar la clave pública del
    // servidor. Sin este flag la conexión falla con
    // PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED en entornos sin TLS (local/Compose).
    allowPublicKeyRetrieval: true,
    waitForConnections: true,
    queueLimit: 0,
    timezone: "Z",
    // Sin CLIENT_FOUND_ROWS, affectedRows en ON DUPLICATE KEY UPDATE devuelve
    // filas CAMBIADAS: 1 = insert, 2 = update, 0 = sin cambios. Con el flag
    // activado (default de mysql2) insert y sin-cambios devolverían ambos 1.
    flags: ["-FOUND_ROWS"],
  });
}

// Espera a que MySQL acepte conexiones (en Docker puede arrancar después
// que el backend). Reintenta hasta `attempts` veces.
export async function waitForDb(db: Db, attempts = 30, delayMs = 2_000): Promise<void> {
  for (let i = 1; i <= attempts; i++) {
    try {
      await db.query("SELECT 1");
      return;
    } catch (err: any) {
      if (i === attempts) throw err;
      console.warn(
        `[db] MySQL aún no está disponible (intento ${i}/${attempts}): ${err?.code || err?.message}. Reintentando en ${delayMs} ms...`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function toRunResult(result: unknown): RunResult {
  const header = result as mysql.ResultSetHeader;
  return {
    changes: header.affectedRows ?? 0,
    lastInsertRowid: Number(header.insertId ?? 0),
  };
}

export async function run(
  db: SqlClient,
  sql: string,
  params: unknown[] = [],
): Promise<RunResult> {
  const [result] = await (db as Db).query(sql, params);
  return toRunResult(result);
}

export async function get<T = any>(
  db: SqlClient,
  sql: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  const [rows] = await (db as Db).query(sql, params);
  const list = rows as T[];
  return list.length > 0 ? list[0] : undefined;
}

export async function all<T = any[]>(
  db: SqlClient,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  const [rows] = await (db as Db).query(sql, params);
  return rows as T;
}

/** Ejecuta una sentencia sin placeholders (DDL, mantenimiento, etc.). */
export async function exec(db: SqlClient, sql: string): Promise<void> {
  await (db as Db).query(sql);
}

/**
 * Ejecuta `fn` dentro de una transacción sobre una conexión dedicada.
 * Si `fn` lanza o rechaza, se hace rollback y se propaga el error.
 */
export async function withTransaction<T>(
  db: Db,
  fn: (tx: TxClient) => Promise<T>,
): Promise<T> {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const tx: TxClient = {
      run: async (sql: string, params: unknown[] = []) =>
        toRunResult((await conn.query(sql, params))[0]),
      get: async <T,>(sql: string, params: unknown[] = []) => {
        const [rows] = await conn.query(sql, params);
        const list = rows as T[];
        return list.length > 0 ? list[0] : undefined;
      },
      all: async <T,>(sql: string, params: unknown[] = []) =>
        (await conn.query(sql, params))[0] as T,
      query: async (sql: string, params: unknown[] = []) =>
        (await conn.query(sql, params)) as unknown,
    };
    const out = await fn(tx);
    await conn.commit();
    return out;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // Si la conexión murió no se puede hacer rollback: se propaga el error original.
    }
    throw err;
  } finally {
    conn.release();
  }
}

// ===== Esquema de tablas nucleares (el resto vive en progress.ts y subscriptions.ts) =====

// MySQL no soporta CREATE INDEX IF NOT EXISTS: comprobamos information_schema.
async function ensureIndex(
  db: SqlClient,
  table: string,
  index: string,
  ddl: string,
): Promise<void> {
  const row = await get(db, "SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ? LIMIT 1", [table, index]);
  if (!row) await exec(db, ddl);
}

export { ensureIndex };

// Las columnas de índices UNIQUE van a utf8mb4_bin: la colación de la tabla
// (utf8mb4_unicode_ci) equipara kana con/sin dakuten (ひる≡ビル,
// hiragana≡katakana) y convertiría palabras distintas en duplicados, rompiendo
// el upsert ON DUPLICATE KEY UPDATE. SQLite era binaria; esto restaura eso.
async function ensureColumnCollation(
  db: SqlClient,
  table: string,
  column: string,
): Promise<void> {
  // Alias en minúsculas: MySQL 8 devuelve las claves de information_schema
  // en MAYÚSCULAS y MariaDB en minúsculas; el alias iguala ambos sabores.
  const row = (await get(
    db,
    "SELECT column_type AS col_type, is_nullable AS col_nullable, column_default AS col_default, collation_name AS col_collation FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?",
    [table, column],
  )) as any;
  if (!row || row.col_collation === "utf8mb4_bin") return;
  // MODIFY reescribe la definición completa: con DEFAULT habría que
  // restituirlo y el literal requiere re-escapado; no se toca en ese caso.
  if (row.col_default != null) {
    console.warn(
      `[db] ${table}.${column}: tiene DEFAULT (${row.col_default}); no se convierte a utf8mb4_bin`,
    );
    return;
  }
  await exec(
    db,
    `ALTER TABLE \`${table}\` MODIFY \`${column}\` ${row.col_type} COLLATE utf8mb4_bin${row.col_nullable === "NO" ? " NOT NULL" : ""}`,
  );
}

export async function ensureCoreSchema(db: Db): Promise<void> {
  await exec(db, `
    CREATE TABLE IF NOT EXISTS words (
      id INT AUTO_INCREMENT PRIMARY KEY,
      kanji VARCHAR(255) COLLATE utf8mb4_bin NOT NULL,
      romaji VARCHAR(255) COLLATE utf8mb4_bin NULL,
      reading VARCHAR(255) NULL,
      romaji_latin VARCHAR(255) NULL,
      source VARCHAR(255) NULL,
      lesson_id VARCHAR(60) NULL,
      translation TEXT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // Repara instalaciones previas cuyo índice UNIQUE quedó en unicode_ci.
  await ensureColumnCollation(db, "words", "kanji");
  await ensureColumnCollation(db, "words", "romaji");
  await ensureIndex(
    db,
    "words",
    "idx_words_kanji_romaji",
    "CREATE UNIQUE INDEX idx_words_kanji_romaji ON words (kanji, romaji)",
  );
  await exec(db, `
    CREATE TABLE IF NOT EXISTS kanji (
      id INT AUTO_INCREMENT PRIMARY KEY,
      kanji VARCHAR(255) COLLATE utf8mb4_bin NOT NULL,
      onyomi VARCHAR(255) NULL,
      kunyomi VARCHAR(255) NULL,
      translation TEXT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnCollation(db, "kanji", "kanji");
  await ensureIndex(db, "kanji", "idx_kanji_kanji", "CREATE UNIQUE INDEX idx_kanji_kanji ON kanji (kanji)");
  await exec(db, `
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      topic VARCHAR(255) NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await exec(db, `
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      session_id INT NOT NULL,
      role VARCHAR(20) NOT NULL,
      content TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await exec(db, `
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(24) COLLATE utf8mb4_bin NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(10) NOT NULL CHECK(role IN ('USER', 'ADMIN')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // Sin el atributo UNIQUE en el MODIFY: el índice inline de username ya
  // existe y MySQL lo conserva/reconstruye con la colación nueva.
  await ensureColumnCollation(db, "users", "username");
  await ensureIndex(db, "users", "idx_users_username", "CREATE UNIQUE INDEX idx_users_username ON users (username)");
}
