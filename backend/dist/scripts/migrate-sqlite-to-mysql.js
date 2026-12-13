/**
 * Migración one-shot: SQLite → MySQL.
 *
 * Copia todas las tablas del fichero words.sqlite (incluyendo columnas
 * extra como reading/romaji_latin/source/lesson_id y tablas ad-hoc como
 * lesson_vocabulary) a una base de datos MySQL ya creada.
 *
 * Uso:
 *   npm run migrate:sqlite
 *   SQLITE_PATH=/ruta/words.sqlite npm run migrate:sqlite
 *
 * Requiere las variables MYSQL_* (MYSQL_HOST, MYSQL_PORT, MYSQL_USER,
 * MYSQL_PASSWORD, MYSQL_DATABASE) cargadas del .env raíz.
 *
 * better-sqlite3 es devDependency SOLO para esta herramienta: el backend en
 * producción ya no depende de SQLite en absoluto.
 */
import Database from "better-sqlite3";
import mysql from "mysql2/promise";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Carga .env del backend o de la raíz del repo.
for (const candidate of [
    process.env.DOTENV_CONFIG_PATH,
    path.resolve(__dirname, "..", "..", ".env"),
    path.resolve(__dirname, "..", "..", "..", ".env"),
]) {
    if (candidate && fs.existsSync(candidate)) {
        dotenv.config({ path: candidate });
        break;
    }
}
const SQLITE_PATH = process.env.SQLITE_PATH || path.resolve(__dirname, "..", "..", "data", "words.sqlite");
const TABLE_ORDER = [
    "words",
    "kanji",
    "users",
    "chat_sessions",
    "chat_messages",
    "user_progress",
    "user_lesson_progress",
    "user_daily_stats",
    "lesson_vocabulary",
    "subscriptions",
    "subscription_customers",
    "subscription_events",
    "legacy_trials",
    "app_settings",
];
function translateType(sqliteType, colName, inPkOrUnique) {
    const t = sqliteType.toUpperCase();
    // INTEGER PRIMARY KEY AUTOINCREMENT necesita INT: se comprueba antes que
    // la conversión a VARCHAR de columnas indexadas.
    if (t.startsWith("INT"))
        return "INT"; // INTEGER, INT, BIGINT, SMALLINT...
    if (t.startsWith("REAL") || t.startsWith("FLOAT") || t.startsWith("DOUBLE"))
        return "DOUBLE";
    if (t.startsWith("DATETIME") || t.startsWith("TIMESTAMP"))
        return "DATETIME";
    if (t.startsWith("DATE"))
        return "DATE";
    if (t.startsWith("BOOLEAN") || t.startsWith("BOOL"))
        return "TINYINT(1)";
    if (t.startsWith("DECIMAL") || t.startsWith("NUMERIC")) {
        // Conserva la precisión declarada (p. ej. importes monetarios);
        // sin parámetros cae a DOUBLE, suficiente para ratios como ease.
        const m = t.match(/\((\d+)\s*,\s*(\d+)\)/);
        return m ? `DECIMAL(${m[1]},${m[2]})` : "DOUBLE";
    }
    if (inPkOrUnique)
        return "VARCHAR(255)"; // TEXT no puede ser indexado sin prefijo
    if (/^VARCHAR\s*\(\d+\)/.test(t))
        return t.replace(/\s+/, ""); // VARCHAR(n) tal cual
    if (t.startsWith("TEXT"))
        return "LONGTEXT";
    if (t.startsWith("BLOB"))
        return "LONGBLOB";
    return "LONGTEXT";
}
// Extrae la cláusula DEFAULT del resto de la definición de columna, si existe.
// MySQL no admite DEFAULT literal sobre TEXT/BLOB: se omite en ese caso.
function translateDefault(rest, mysqlType) {
    const m = rest.match(/\bDEFAULT\s+('(?:[^']|'')*'|"(?:[^"]|")*"|CURRENT_TIMESTAMP|\([^)]*\)|[-\w.]+)/i);
    if (!m)
        return "";
    if (/^(LONGTEXT|LONGBLOB)$/i.test(mysqlType))
        return "";
    // El escapado de comillas de SQLite ('') es válido también en MySQL.
    return ` DEFAULT ${m[1]}`;
}
/** Convierte el CREATE TABLE de sqlite en uno compatible con MySQL. */
function translateCreateTable(sqliteDdl, table, indexedCols = new Set(), uniqueCols = new Set()) {
    const bodyMatch = sqliteDdl.match(/\(([\s\S]*)\)\s*$/);
    if (!bodyMatch)
        throw new Error(`No se pudo parsear el DDL de ${table}`);
    const body = bodyMatch[1];
    // Detecta columnas que participan en PRIMARY KEY (...) o UNIQUE (...) a nivel de tabla.
    const constraintCols = new Set(indexedCols);
    for (const m of body.matchAll(/\b(?:PRIMARY\s+KEY|UNIQUE)\s*\(([^)]*)\)/gi)) {
        for (const col of m[1].split(",")) {
            const name = col.trim().replace(/["'`[\]]/g, "").split(/\s+/)[0];
            if (name)
                constraintCols.add(name.toLowerCase());
        }
    }
    const parts = [];
    const columnDefs = [];
    const tableConstraints = [];
    // Divide por comas a nivel superior (sin contar paréntesis anidados).
    const defs = [];
    let depth = 0;
    let current = "";
    for (const ch of body) {
        if (ch === "(")
            depth++;
        if (ch === ")")
            depth--;
        if (ch === "," && depth === 0) {
            defs.push(current);
            current = "";
        }
        else {
            current += ch;
        }
    }
    if (current.trim())
        defs.push(current);
    for (const def of defs) {
        const d = def.trim();
        if (/^(PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY)/i.test(d)) {
            // Restricciones de tabla: se conservan con pequeñas traducciones.
            let translated = d
                .replace(/AUTOINCREMENT/gi, "AUTO_INCREMENT")
                .replace(/ON\s+CONFLICT\s+[^(]+/gi, "");
            if (!/CHECK/i.test(d))
                tableConstraints.push(translated);
            continue;
        }
        const colMatch = d.match(/^["'`]?(\w+)["'`]?\s+(\w+[\s\S]*)$/);
        if (!colMatch)
            continue;
        const [, name, rest] = colMatch;
        const typeMatch = rest.match(/^\s*(\w+)/);
        const sqliteType = typeMatch ? typeMatch[1] : "TEXT";
        // Inline o a nivel de tabla: PRIMARY KEY / UNIQUE obligan a VARCHAR indexable.
        const isPkCol = constraintCols.has(name.toLowerCase()) ||
            /\bPRIMARY\s+KEY\b/i.test(rest) ||
            /\bUNIQUE\b/i.test(rest);
        const mysqlType = translateType(sqliteType, name, isPkCol);
        let colDef = `\`${name}\` ${mysqlType}`;
        // El UNIQUE de SQLite es byte a byte; el default de la tabla
        // (utf8mb4_unicode_ci) equipara kana con/sin dakuten (ひる≡ビル,
        // hiragana≡katakana) y convertiría palabras distintas en duplicados.
        // Colación a nivel columna = binaria en cualquier sabor (MySQL/MariaDB);
        // el índice plano que se copia después la hereda.
        if (uniqueCols.has(name.toLowerCase()) && /CHAR|TEXT/i.test(mysqlType)) {
            colDef += " COLLATE utf8mb4_bin";
        }
        if (/\bPRIMARY\s+KEY\b/i.test(rest))
            colDef += " PRIMARY KEY";
        if (/\bAUTOINCREMENT\b/i.test(rest))
            colDef += " AUTO_INCREMENT";
        // El UNIQUE ya queda cubierto por el tipo VARCHAR(255) + índice copiado después;
        // sobre LONGTEXT no se puede crear un UNIQUE sin prefijo.
        if (/\bNOT\s+NULL\b/i.test(rest))
            colDef += " NOT NULL";
        colDef += translateDefault(rest, mysqlType);
        columnDefs.push(colDef);
    }
    parts.push(...columnDefs, ...tableConstraints);
    return `CREATE TABLE IF NOT EXISTS \`${table}\` (\n  ${parts.join(",\n  ")}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
}
async function main() {
    var _a;
    if (!fs.existsSync(SQLITE_PATH)) {
        console.error(`[migrate] No existe el fichero SQLite: ${SQLITE_PATH}`);
        console.error("[migrate] Especifica SQLITE_PATH=/ruta/words.sqlite");
        process.exit(1);
    }
    const sqlite = new Database(SQLITE_PATH, { readonly: true });
    const mysqlConn = await mysql.createConnection({
        host: process.env.MYSQL_HOST || "127.0.0.1",
        port: Number(process.env.MYSQL_PORT || 3306),
        user: process.env.MYSQL_USER || "jp",
        password: process.env.MYSQL_PASSWORD || "",
        database: process.env.MYSQL_DATABASE || "jp_flashcards",
        charset: "utf8mb4_unicode_ci",
        multipleStatements: false,
    });
    console.log(`[migrate] Origen : ${SQLITE_PATH}`);
    console.log(`[migrate] Destino : ${process.env.MYSQL_HOST || "127.0.0.1"}:${process.env.MYSQL_PORT || 3306}/${process.env.MYSQL_DATABASE || "jp_flashcards"}`);
    const sqliteTables = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((r) => r.name);
    // Índices declarados aparte, agrupados por tabla.
    const sqliteIndexesByTable = {};
    for (const idx of sqlite
        .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
        .all()) {
        (sqliteIndexesByTable[_a = idx.tbl_name] ?? (sqliteIndexesByTable[_a] = [])).push(idx);
    }
    const ordered = [
        ...TABLE_ORDER.filter((t) => sqliteTables.includes(t)),
        ...sqliteTables.filter((t) => !TABLE_ORDER.includes(t)),
    ];
    let totalRows = 0;
    let totalIgnored = 0;
    const migratedTables = new Set();
    for (const table of ordered) {
        const ddlRow = sqlite
            .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?")
            .get(table);
        const ddl = String(ddlRow?.sql ?? "");
        // Columnas referenciadas por índices declarados aparte (CREATE INDEX):
        // deben ser VARCHAR(255), no TEXT/LONGTEXT, para poder indexarse en MySQL.
        const indexedCols = new Set();
        for (const idx of sqliteIndexesByTable[table] ?? []) {
            const cols = String(idx.sql).match(/\(([^)]*)\)/);
            if (cols) {
                for (const col of cols[1].split(",")) {
                    const name = col.trim().replace(/["'`[\]]/g, "").split(/\s+/)[0];
                    if (name)
                        indexedCols.add(name.toLowerCase());
                }
            }
        }
        // Columnas de índices UNIQUE declarados aparte: requieren utf8mb4_bin.
        const uniqueCols = new Set();
        for (const idx of sqliteIndexesByTable[table] ?? []) {
            if (!/^\s*CREATE\s+UNIQUE\s+INDEX\b/i.test(String(idx.sql)))
                continue;
            const cols = String(idx.sql).match(/\(([^)]*)\)/);
            if (cols) {
                for (const col of cols[1].split(",")) {
                    const name = col.trim().replace(/["'`[\]]/g, "").split(/\s+/)[0];
                    if (name)
                        uniqueCols.add(name.toLowerCase());
                }
            }
        }
        // ¿Existe la tabla destino?
        const [rows] = await mysqlConn.query("SELECT COUNT(*) AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?", [table]);
        const exists = Number(rows[0]?.c ?? 0) > 0;
        if (!exists) {
            const createSql = translateCreateTable(ddl, table, indexedCols, uniqueCols);
            await mysqlConn.query(createSql);
            console.log(`[migrate] Tabla creada en MySQL: ${table}`);
        }
        // Columnas de cada lado.
        const sqliteColInfo = sqlite.prepare(`PRAGMA table_info(${table})`).all();
        const sqliteCols = sqliteColInfo.map((c) => c.name);
        // Alias en minúsculas: MySQL 8 devuelve las claves de information_schema
        // en MAYÚSCULAS (COLUMN_NAME) y MariaDB en minúsculas; el alias fija el
        // nombre de la clave igual en ambos sabores.
        const [mysqlColsRows] = await mysqlConn.query("SELECT column_name AS col_name, column_type AS col_type, is_nullable AS col_nullable, column_default AS col_default, collation_name AS col_collation FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?", [table]);
        const mysqlColInfo = mysqlColsRows;
        const mysqlCols = new Set(mysqlColInfo.map((r) => String(r.col_name).toLowerCase()));
        // Columnas de SQLite que faltan en MySQL: se añaden con ALTER TABLE en
        // lugar de descartar sus datos en silencio. Se respeta NOT NULL/DEFAULT
        // para que las filas ya existentes no queden a NULL (evita NaN en el SRS).
        const missing = sqliteColInfo.filter((c) => !mysqlCols.has(String(c.name).toLowerCase()));
        for (const col of missing) {
            const name = String(col.name);
            const mysqlType = translateType(String(col.type || "TEXT"), name, indexedCols.has(name.toLowerCase()));
            let colDef = `\`${name}\` ${mysqlType}`;
            if (uniqueCols.has(name.toLowerCase()) && /CHAR|TEXT/i.test(mysqlType)) {
                colDef += " COLLATE utf8mb4_bin";
            }
            const notNull = Number(col.notnull) === 1;
            const dflt = col.dflt_value != null ? String(col.dflt_value) : null;
            // DEFAULT literal solo en tipos que lo admiten (TEXT/BLOB no).
            const acceptsDefault = !/^(LONGTEXT|LONGBLOB)$/i.test(mysqlType);
            if (notNull && dflt != null && acceptsDefault)
                colDef += ` NOT NULL DEFAULT ${dflt}`;
            await mysqlConn.query(`ALTER TABLE \`${table}\` ADD COLUMN ${colDef}`);
            // Backfill: si no se pudo declarar NOT NULL DEFAULT, rellena los NULL
            // de las filas preexistentes con el default del esquema original.
            if (dflt != null && (!acceptsDefault || !(notNull && acceptsDefault))) {
                await mysqlConn.query(`UPDATE \`${table}\` SET \`${name}\` = ? WHERE \`${name}\` IS NULL`, [dflt]);
            }
            if (notNull && dflt == null) {
                console.warn(`[migrate] ${table}.${name}: columna NOT NULL sin DEFAULT; las filas preexistentes quedan a NULL`);
            }
            mysqlCols.add(name.toLowerCase());
            console.log(`[migrate] ${table}: columna añadida \`${name}\``);
        }
        // Tablas ya existentes (p. ej. de una migración anterior que falló al
        // crear índices): sus columnas UNIQUE quedaron en utf8mb4_unicode_ci y
        // el índice seguiría fallando, porque CREATE TABLE IF NOT EXISTS no las
        // toca. MODIFY convierte la colación; el índice se reconstruye con ella.
        for (const name of uniqueCols) {
            const info = mysqlColInfo.find((r) => String(r.col_name).toLowerCase() === name);
            if (!info || info.col_collation === "utf8mb4_bin")
                continue;
            if (info.col_default != null) {
                console.warn(`[migrate] ${table}.${name}: MODIFY descartaría el DEFAULT ${info.col_default}; no se convierte`);
                continue;
            }
            await mysqlConn.query(`ALTER TABLE \`${table}\` MODIFY \`${name}\` ${info.col_type} COLLATE utf8mb4_bin${info.col_nullable === "NO" ? " NOT NULL" : ""}`);
            console.log(`[migrate] ${table}.${name}: colación convertida a utf8mb4_bin`);
        }
        const shared = sqliteCols.filter((c) => mysqlCols.has(c.toLowerCase()));
        if (shared.length === 0) {
            console.warn(`[migrate] ${table}: sin columnas comunes, se omite`);
            continue;
        }
        const colList = shared.map((c) => `\`${c}\``).join(", ");
        const placeholders = shared.map(() => "?").join(", ");
        const sqliteRows = sqlite
            .prepare(`SELECT ${shared.map((c) => `"${c}"`).join(", ")} FROM "${table}"`)
            .all();
        if (sqliteRows.length > 0) {
            const [countRows] = await mysqlConn.query(`SELECT COUNT(*) AS c FROM \`${table}\``);
            const existing = Number(countRows[0]?.c ?? 0);
            if (existing > 0) {
                console.warn(`[migrate] ${table}: la tabla destino ya tiene ${existing} filas; INSERT IGNORE puede saltar filas con ids duplicados. Ejecuta contra una base vacía para una copia exacta.`);
            }
        }
        const batchSize = 500;
        let inserted = 0;
        let ignored = 0;
        for (let i = 0; i < sqliteRows.length; i += batchSize) {
            const batch = sqliteRows.slice(i, i + batchSize);
            const valuesSql = batch.map(() => `(${placeholders})`).join(", ");
            const params = [];
            for (const row of batch) {
                for (const col of shared)
                    params.push(row[col] ?? null);
            }
            const [result] = await mysqlConn.query(`INSERT IGNORE INTO \`${table}\` (${colList}) VALUES ${valuesSql}`, params);
            const affected = Number(result.affectedRows ?? 0);
            // INSERT IGNORE: affectedRows cuenta solo las insertadas de verdad; las
            // descartadas (duplicados/truncados) no aparecen.
            inserted += affected;
            ignored += batch.length - affected;
        }
        totalRows += inserted;
        totalIgnored += ignored;
        migratedTables.add(table);
        if (ignored > 0) {
            console.warn(`[migrate] ${table}: ${inserted} filas copiadas, ${ignored} IGNORADAS (duplicados o datos inválidos)`);
        }
        else {
            console.log(`[migrate] ${table}: ${inserted} filas copiadas`);
        }
    }
    // Copiar índices (los UNIQUE son imprescindibles para que los upserts
    // ON DUPLICATE KEY UPDATE funcionen igual que en SQLite).
    const sqliteIndexes = sqlite
        .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
        .all();
    for (const idx of sqliteIndexes) {
        if (!migratedTables.has(idx.tbl_name))
            continue;
        const [existsRows] = await mysqlConn.query("SELECT COUNT(*) AS c FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?", [idx.tbl_name, idx.name]);
        if (Number(existsRows[0]?.c ?? 0) > 0)
            continue;
        // CREATE [UNIQUE] INDEX nombre ON tabla (col, ...)
        const indexDdl = String(idx.sql)
            .replace(/IF\s+NOT\s+EXISTS\s+/gi, "")
            .replace(/\bCOLLATE\s+\w+/gi, "")
            .replace(/\bAUTOINCREMENT\b/gi, "");
        const isUnique = /^\s*CREATE\s+UNIQUE\s+INDEX\b/i.test(indexDdl);
        try {
            await mysqlConn.query(indexDdl);
            console.log(`[migrate] Índice creado: ${idx.name} en ${idx.tbl_name}`);
        }
        catch (err) {
            if (isUnique) {
                throw new Error(`[migrate] No se pudo crear el índice UNIQUE ${idx.name} en ${idx.tbl_name}: ${err?.message}. ` +
                    "Sin ese UNIQUE los upserts ON DUPLICATE KEY UPDATE insertarían duplicados en lugar de actualizar; se aborta la migración.");
            }
            console.warn(`[migrate] Índice ${idx.name} no creado: ${err?.message}`);
        }
    }
    let summary = `\n[migrate] Migración completada: ${totalRows} filas copiadas en ${migratedTables.size} tablas`;
    if (totalIgnored > 0) {
        summary += `, ${totalIgnored} filas IGNORADAS por INSERT IGNORE (revisa los avisos por tabla)`;
    }
    console.log(summary);
    await mysqlConn.end();
    sqlite.close();
}
main().catch(async (err) => {
    console.error("[migrate] Error:", err);
    process.exit(1);
});
