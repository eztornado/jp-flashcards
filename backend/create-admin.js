#!/usr/bin/env node
import mysql from "mysql2/promise";
import bcrypt from "bcrypt";
import readline from "readline";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Carga el .env raíz si existe (igual que el backend) y permite
// sobreescribirlo con DOTENV_CONFIG_PATH.
import dotenv from "dotenv";
dotenv.config({
  path: process.env.DOTENV_CONFIG_PATH || path.resolve(__dirname, "..", ".env"),
});

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function question(query) {
  return new Promise((resolve) => rl.question(query, resolve));
}

async function main() {
  console.log("\n🔐 Crear nuevo administrador\n");

  const username = await question("Username: ");
  if (!username || username.length < 3) {
    console.error("❌ Username debe tener al menos 3 caracteres");
    process.exit(1);
  }

  const password = await question("Password (mínimo 8 caracteres): ");
  if (!password || password.length < 8) {
    console.error("❌ Password debe tener al menos 8 caracteres");
    process.exit(1);
  }

  const confirm = await question("Confirmar password: ");
  if (password !== confirm) {
    console.error("❌ Los passwords no coinciden");
    process.exit(1);
  }

  const db = await mysql.createConnection({
    host: process.env.MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || "jp",
    password: process.env.MYSQL_PASSWORD || "",
    database: process.env.MYSQL_DATABASE || "jp_flashcards",
    charset: "utf8mb4_unicode_ci",
  });

  try {
    // One-time bootstrap: solo crear si no existe ningún ADMIN
    const [adminRows] = await db.query(
      "SELECT COUNT(*) as count FROM users WHERE role = 'ADMIN'"
    );
    const existingAdmin = adminRows[0];
    if (Number(existingAdmin?.count) > 0) {
      console.error("❌ Ya existe un administrador. Usa la API para crear más usuarios.");
      console.error("   Para resetear, modifica la BD directamente.");
      process.exit(1);
    }

    const [userRows] = await db.query("SELECT * FROM users WHERE username = ?", [
      username,
    ]);
    const existing = userRows[0];
    if (existing) {
      console.error(`❌ El usuario '${username}' ya existe`);
      process.exit(1);
    }

    const password_hash = await bcrypt.hash(password, 10);

    const [result] = await db.query(
      "INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'ADMIN')",
      [username, password_hash]
    );

    console.log(`\n✅ Administrador creado (ID: ${result.insertId})`);
    console.log(`   Username: ${username}`);
    console.log(`   Role: ADMIN\n`);

    rl.close();
    await db.end();
  } finally {
    await db.end().catch(() => {});
  }
}

main().catch(console.error);
