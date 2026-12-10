import { Router } from 'express';
import { z } from 'zod';
import { get, run } from '../db.js';
import { asyncH } from '../async-handler.js';
import { comparePassword, createToken, hashPassword } from './utils.js';
const LoginSchema = z.object({
    username: z.string().min(3).max(24).regex(/^[a-zA-Z0-9]+$/, 'Username must be alphanumeric'),
    password: z.string().min(8).max(72),
});
const RegisterSchema = z.object({
    username: z.string().min(3).max(24).regex(/^[a-zA-Z0-9]+$/, 'Username must be alphanumeric'),
    password: z.string().min(8).max(72),
});
export function createAuthRoutes(db) {
    const router = Router();
    const toPayload = (user) => ({
        id: user.id,
        username: user.username,
        role: user.role,
    });
    const publicUser = (user) => ({
        id: user.id,
        username: user.username,
        role: user.role,
    });
    router.post('/login', asyncH(async (req, res) => {
        // Validate request body
        const parsed = LoginSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({ error: 'Invalid username or password format' });
        }
        const { username, password } = parsed.data;
        // Find user
        const userRow = await get(db, 'SELECT * FROM users WHERE username = ?', [username]);
        if (!userRow) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        const user = userRow;
        // Verify password
        const isValid = await comparePassword(password, user.password_hash);
        if (!isValid) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        const userPayload = toPayload(user);
        const token = createToken(userPayload);
        res.json({
            token,
            user: publicUser(user),
        });
    }));
    router.post('/register', asyncH(async (req, res) => {
        const parsed = RegisterSchema.safeParse(req.body);
        if (!parsed.success) {
            return res.status(400).json({
                error: 'El usuario debe tener 3-24 caracteres alfanuméricos y la contraseña al menos 8.',
            });
        }
        const { username, password } = parsed.data;
        const existing = await get(db, 'SELECT id FROM users WHERE username = ?', [username]);
        if (existing) {
            return res.status(409).json({ error: 'Ese nombre de usuario ya existe' });
        }
        try {
            const passwordHash = await hashPassword(password);
            const info = await run(db, "INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'USER')", [username, passwordHash]);
            const user = {
                id: Number(info.lastInsertRowid),
                username,
                role: 'USER',
            };
            const token = createToken(user);
            return res.status(201).json({ token, user: publicUser(user) });
        }
        catch {
            return res.status(409).json({ error: 'No se pudo crear la cuenta' });
        }
    }));
    router.get('/me', asyncH(async (req, res) => {
        if (!req.user)
            return res.status(401).json({ error: 'No autenticado' });
        const row = await get(db, 'SELECT id, username, role, created_at FROM users WHERE id = ?', [req.user.id]);
        if (!row)
            return res.status(404).json({ error: 'Usuario no encontrado' });
        res.json({
            user: { id: row.id, username: row.username, role: row.role, created_at: row.created_at },
        });
    }));
    return router;
}
