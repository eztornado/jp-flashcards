import mysql from "mysql2/promise";
import path from "path";
import { fileURLToPath } from "url";
import readline from "readline";
import { hashPassword } from "../auth/utils.js";
import { mysqlConfigFromEnv } from "../db.js";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Permitimos sobreescribir con DOTENV_CONFIG_PATH como en el resto del backend.
import dotenv from "dotenv";
dotenv.config({
    path: process.env.DOTENV_CONFIG_PATH || path.resolve(__dirname, "..", "..", ".env"),
});
const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
});
function question(query) {
    return new Promise((resolve) => {
        rl.question(query, resolve);
    });
}
function hideQuery(query) {
    return new Promise((resolve) => {
        const stdin = process.stdin;
        const stdout = process.stdout;
        stdin.setRawMode(true);
        stdout.write(query);
        let password = "";
        const onData = (char) => {
            const charStr = char.toString();
            if (charStr === "\n" || charStr === "\r" || charStr === "\x04") {
                stdin.setRawMode(false);
                stdin.removeListener("data", onData);
                stdout.write("\n");
                rl.close();
                resolve(password);
            }
            else if (charStr === "\x03") {
                // Ctrl+C
                process.exit();
            }
            else if (charStr === "\x7f") {
                // Backspace
                if (password.length > 0) {
                    password = password.slice(0, -1);
                }
            }
            else {
                password += charStr;
            }
        };
        stdin.on("data", onData);
    });
}
async function main() {
    console.log("\n=== Create Admin User ===\n");
    const username = await question("Username (min 3 chars, alphanumeric): ");
    if (username.length < 3) {
        console.error("Error: Username must be at least 3 characters");
        process.exit(1);
    }
    if (!/^[a-zA-Z0-9]+$/.test(username)) {
        console.error("Error: Username must be alphanumeric");
        process.exit(1);
    }
    const db = await mysql.createConnection(mysqlConfigFromEnv());
    try {
        // Check if user exists
        const [rows] = await db.query("SELECT id FROM users WHERE username = ?", [username]);
        const existingUser = rows[0];
        if (existingUser) {
            console.error("Error: User already exists");
            process.exit(1);
        }
        const password = await hideQuery("Password (min 8 chars): ");
        if (password.length < 8) {
            console.error("Error: Password must be at least 8 characters");
            process.exit(1);
        }
        const confirmPassword = await hideQuery("Confirm password: ");
        if (password !== confirmPassword) {
            console.error("Error: Passwords do not match");
            process.exit(1);
        }
        const passwordHash = await hashPassword(password);
        const [result] = await db.query("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)", [username, passwordHash, "ADMIN"]);
        console.log(`\n✓ Admin user created successfully (ID: ${result.insertId})`);
        console.log(`  Username: ${username}`);
        console.log(`  Role: ADMIN\n`);
        await db.end();
        process.exit(0);
    }
    finally {
        await db.end().catch(() => { });
    }
}
main().catch((err) => {
    console.error("Error:", err);
    process.exit(1);
});
