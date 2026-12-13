import { Router, Request, Response } from "express";
import { z } from "zod";
import { Db, all, exec, get, run, SqlClient } from "./db.js";
import { asyncH } from "./async-handler.js";
import { requireRole } from "./auth/middleware.js";

/**
 * Textos de diálogo (sección «Textos»).
 *
 * Cada texto es una conversación hablada por hasta MAX_TEXT_SPEAKERS
 * interlocutores. Cada línea guarda las tres representaciones del enunciado:
 *
 *   - kanji:    japonés tal como se escribe (con kanji)
 *   - hiragana: japonés en hiragana (lectura)
 *   - spanish:  traducción al español
 *
 * Además, a cada interlocutor se le asigna una voz TTS japonesa distinta
 * (nombre de voz del navegador, p. ej. "Kyoko"), de modo que la web pueda
 * reproducir el diálogo con una voz diferente por personaje.
 *
 * Todo el contenido se serializa en JSON en la columna `content` de la tabla
 * `texts`; el esquema del JSON se valida con zod en cada lectura/escritura.
 */

export const MAX_TEXT_SPEAKERS = 5;
export const MAX_TEXT_LINES = 500;

export interface TextLine {
  /** Número de interlocutor: 1..MAX_TEXT_SPEAKERS */
  speaker: number;
  /** Japonés con kanji */
  kanji: string;
  /** Japonés en hiragana */
  hiragana: string;
  /** Traducción al español */
  spanish: string;
}

export interface TextContent {
  lines: TextLine[];
  /** speaker (como string) → nombre de la voz TTS japonesa asignada */
  voices: Record<string, string>;
  /** speaker (como string) → nombre visible del interlocutor (opcional) */
  names: Record<string, string>;
}

// ===== Esquema JSON del contenido (zod) =====

const SpeakerKey = z.string().regex(/^[1-5]$/, "El interlocutor debe ser 1-5");

export const TextLineSchema = z.object({
  speaker: z
    .number()
    .int()
    .min(1, "El interlocutor debe ser 1-5")
    .max(MAX_TEXT_SPEAKERS, `Máximo ${MAX_TEXT_SPEAKERS} interlocutores`),
  kanji: z.string().min(1, "El japonés con kanji es obligatorio").max(2000),
  hiragana: z.string().min(1, "El hiragana es obligatorio").max(2000),
  spanish: z.string().min(1, "La traducción al español es obligatoria").max(2000),
});

export const TextContentSchema = z.object({
  lines: z
    .array(TextLineSchema)
    .min(1, "El texto necesita al menos una línea")
    .max(MAX_TEXT_LINES, `Máximo ${MAX_TEXT_LINES} líneas por texto`),
  voices: z.record(SpeakerKey, z.string().min(1).max(200)).optional().default({}),
  names: z.record(SpeakerKey, z.string().min(1).max(100)).optional().default({}),
});

export const TextCreateSchema = z.object({
  title: z.string().min(1, "El título es obligatorio").max(200),
  description: z.string().max(1000).optional().default(""),
  content: TextContentSchema,
});

export const TextUpdateSchema = TextCreateSchema;

// ===== Serialización JSON =====

export function serializeContent(content: TextContent): string {
  return JSON.stringify(content);
}

/** Acepta string (como lo devuelve mysql2 para columnas JSON) u objeto. */
export function parseContent(raw: unknown): TextContent {
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  return TextContentSchema.parse(parsed);
}

/** Resumen del contenido para el listado: nº de líneas e interlocutores. */
export function summarizeContent(content: TextContent): {
  lineCount: number;
  speakerCount: number;
  speakers: number[];
} {
  const speakers = [...new Set(content.lines.map((l) => l.speaker))].sort(
    (a, b) => a - b,
  );
  return {
    lineCount: content.lines.length,
    speakerCount: speakers.length,
    speakers,
  };
}

// ===== Esquema de la tabla =====

export async function ensureTextsSchema(db: SqlClient): Promise<void> {
  await exec(db, `
    CREATE TABLE IF NOT EXISTS texts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      description VARCHAR(1000) NOT NULL DEFAULT '',
      content JSON NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

// ===== Rutas =====

export function createTextsRoutes(db: Db): Router {
  const router = Router();

  interface TextRow {
    id: number;
    title: string;
    description: string;
    content: string;
    created_at: string;
    updated_at: string;
  }

  /** Resumen sin el JSON pesado, para el listado. Ignora filas corruptas. */
  function rowToSummary(row: TextRow) {
    const content = parseContent(row.content);
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      created_at: row.created_at,
      updated_at: row.updated_at,
      ...summarizeContent(content),
    };
  }

  /** Texto completo con el contenido parseado. */
  function rowToText(row: TextRow) {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      content: parseContent(row.content),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // GET /api/texts?search= → listado de textos (sin el contenido completo)
  router.get("/texts", asyncH(async (req: Request, res: Response) => {
    const search = (req.query.search as string | undefined)?.trim() ?? "";
    let where = "";
    let params: any[] = [];
    if (search) {
      where = "WHERE title LIKE ? OR description LIKE ?";
      const like = `%${search}%`;
      params = [like, like];
    }
    const rows = await all<TextRow[]>(
      db,
      `SELECT * FROM texts ${where} ORDER BY id DESC`,
      params,
    );
    const items = [];
    for (const row of rows) {
      try {
        items.push(rowToSummary(row));
      } catch (err: any) {
        console.warn(`[texts] Fila ${row.id} con contenido JSON inválido: ${err?.message}`);
      }
    }
    res.json({ items, total: items.length });
  }));

  // GET /api/texts/:id → texto completo (contenido JSON incluido)
  router.get("/texts/:id", asyncH(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id" });
    const row = await get<TextRow>(db, "SELECT * FROM texts WHERE id = ?", [id]);
    if (!row) return res.status(404).json({ error: "Not found" });
    try {
      res.json(rowToText(row));
    } catch (err: any) {
      console.error(`[texts] Texto ${id} con contenido JSON inválido: ${err?.message}`);
      res.status(500).json({ error: "El contenido del texto está corrupto" });
    }
  }));

  // POST /api/texts → crear texto (ADMIN)
  router.post("/texts", requireRole("ADMIN"), asyncH(async (req: Request, res: Response) => {
    const parsed = TextCreateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { title, description, content } = parsed.data;
    const info = await run(
      db,
      "INSERT INTO texts (title, description, content) VALUES (?, ?, ?)",
      [title, description, serializeContent(content)],
    );
    const row = await get<TextRow>(db, "SELECT * FROM texts WHERE id = ?", [
      info.lastInsertRowid,
    ]);
    res.status(201).json(rowToText(row!));
  }));

  // PUT /api/texts/:id → actualizar texto (ADMIN)
  router.put("/texts/:id", requireRole("ADMIN"), asyncH(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id" });
    const parsed = TextUpdateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const existing = await get<TextRow>(db, "SELECT id FROM texts WHERE id = ?", [id]);
    if (!existing) return res.status(404).json({ error: "Not found" });
    const { title, description, content } = parsed.data;
    await run(
      db,
      "UPDATE texts SET title=?, description=?, content=? WHERE id=?",
      [title, description, serializeContent(content), id],
    );
    const row = await get<TextRow>(db, "SELECT * FROM texts WHERE id = ?", [id]);
    res.json(rowToText(row!));
  }));

  // DELETE /api/texts/:id → eliminar texto (ADMIN)
  router.delete("/texts/:id", requireRole("ADMIN"), asyncH(async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "Invalid id" });
    const info = await run(db, "DELETE FROM texts WHERE id=?", [id]);
    if (info.changes === 0) return res.status(404).json({ error: "Not found" });
    res.json({ ok: true });
  }));

  return router;
}
