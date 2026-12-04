import { Router, Request, Response } from "express";
import Database from "better-sqlite3";
import { z } from "zod";
import { toRomaji } from "./lesson-content.js";

/**
 * Progreso de estudio por usuario.
 *
 * El algoritmo es un SM-2 simplificado con cuatro respuestas:
 *   0 = otra vez  · 1 = difícil  · 2 = bien  · 3 = fácil
 *
 * Además de la programación de repasos guardamos aciertos/fallos y un índice
 * de dificultad para que la app pueda mostrar «lo que más te cuesta» y
 * «lo que ya dominas».
 */

export type ItemType = "word" | "kanji";

export interface ReviewState {
  ease: number;
  intervalDays: number;
  repetitions: number;
  lapses: number;
}

export interface NextReview extends ReviewState {
  dueAt: string;
  lastGrade: number;
  difficulty: number;
}

export const MIN_EASE = 1.3;
export const MAX_EASE = 3.2;
const DAY_MS = 24 * 60 * 60 * 1000;

export function computeNextReview(
  previous: ReviewState | null,
  grade: number,
  now: number = Date.now(),
): NextReview {
  const safeGrade = Math.max(0, Math.min(3, Math.round(grade)));
  let ease = previous?.ease ?? 2.5;
  let intervalDays = previous?.intervalDays ?? 0;
  let repetitions = previous?.repetitions ?? 0;
  let lapses = previous?.lapses ?? 0;

  if (safeGrade === 0) {
    repetitions = 0;
    lapses += 1;
    intervalDays = 10 / (24 * 60); // 10 minutos
    ease = Math.max(MIN_EASE, ease - 0.2);
  } else {
    if (repetitions === 0) intervalDays = 1;
    else if (repetitions === 1) intervalDays = 3;
    else intervalDays = Math.max(1, intervalDays * ease);

    if (safeGrade === 1) {
      intervalDays = Math.max(1, intervalDays * 1.1);
      ease = Math.max(MIN_EASE, ease - 0.05);
    } else if (safeGrade === 3) {
      intervalDays = intervalDays * 1.35;
      ease = Math.min(MAX_EASE, ease + 0.08);
    } else {
      ease = Math.min(MAX_EASE, ease + 0.02);
    }

    intervalDays = Math.min(365, Math.max(1, intervalDays));
    repetitions += 1;
  }

  const dueAt = new Date(now + intervalDays * DAY_MS).toISOString();
  const difficulty = Math.max(
    0,
    Math.min(1, 0.15 + (1 - (ease - MIN_EASE) / (MAX_EASE - MIN_EASE)) * 0.55 + lapses * 0.08),
  );

  return {
    ease: Number(ease.toFixed(3)),
    intervalDays: Number(intervalDays.toFixed(5)),
    repetitions,
    lapses,
    dueAt,
    lastGrade: safeGrade,
    difficulty: Number(difficulty.toFixed(3)),
  };
}

export function ensureProgressSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_progress (
      user_id INTEGER NOT NULL,
      item_type TEXT NOT NULL CHECK(item_type IN ('word', 'kanji')),
      item_id INTEGER NOT NULL,
      ease REAL NOT NULL DEFAULT 2.5,
      interval_days REAL NOT NULL DEFAULT 0,
      repetitions INTEGER NOT NULL DEFAULT 0,
      lapses INTEGER NOT NULL DEFAULT 0,
      correct INTEGER NOT NULL DEFAULT 0,
      wrong INTEGER NOT NULL DEFAULT 0,
      last_grade INTEGER,
      last_response_ms INTEGER,
      last_reviewed_at TEXT,
      due_at TEXT,
      difficulty REAL NOT NULL DEFAULT 0.3,
      PRIMARY KEY (user_id, item_type, item_id)
    );
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_user_progress_due
    ON user_progress (user_id, item_type, due_at);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_lesson_progress (
      user_id INTEGER NOT NULL,
      lesson_id TEXT NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0,
      best_score INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_at TEXT NOT NULL,
      PRIMARY KEY (user_id, lesson_id)
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_daily_stats (
      user_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      xp INTEGER NOT NULL DEFAULT 0,
      reviews INTEGER NOT NULL DEFAULT 0,
      correct INTEGER NOT NULL DEFAULT 0,
      lessons INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    );
  `);
}

function tableFor(type: ItemType): "words" | "kanji" {
  return type === "word" ? "words" : "kanji";
}

function isKana(text: string): boolean {
  return /[\u3040-\u30ff]/.test(text);
}

function todayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function rowToPracticeItem(type: ItemType, row: any) {
  if (type === "word") {
    const storedReading = typeof row.reading === "string" ? row.reading.trim() : "";
    const reading =
      storedReading || (isKana(row.romaji ?? "") ? row.romaji : "");
    const storedLatin =
      typeof row.romaji_latin === "string" ? row.romaji_latin.trim() : "";
    return {
      id: Number(row.id),
      type,
      japanese: row.kanji,
      reading,
      romaji:
        storedLatin || (reading ? toRomaji(reading) : toRomaji(row.romaji ?? "")),
      translation: row.translation,
    };
  }
  const reading = row.kunyomi || row.onyomi || "";
  return {
    id: Number(row.id),
    type,
    japanese: row.kanji,
    reading,
    romaji: toRomaji(reading),
    onyomi: row.onyomi ?? "",
    kunyomi: row.kunyomi ?? "",
    translation: row.translation,
  };
}

export interface ProgressRow {
  ease: number;
  interval_days: number;
  repetitions: number;
  lapses: number;
  correct: number;
  wrong: number;
  last_grade: number | null;
  last_response_ms: number | null;
  last_reviewed_at: string | null;
  due_at: string | null;
  difficulty: number;
}

function progressDto(row: ProgressRow | undefined | null) {
  if (!row) {
    return {
      seen: false,
      ease: 2.5,
      intervalDays: 0,
      repetitions: 0,
      lapses: 0,
      correct: 0,
      wrong: 0,
      lastGrade: null,
      lastReviewedAt: null,
      dueAt: null,
      difficulty: 0.5,
      accuracy: 0,
    };
  }
  const total = row.correct + row.wrong;
  return {
    seen: true,
    ease: row.ease,
    intervalDays: row.interval_days,
    repetitions: row.repetitions,
    lapses: row.lapses,
    correct: row.correct,
    wrong: row.wrong,
    lastGrade: row.last_grade,
    lastReviewedAt: row.last_reviewed_at,
    dueAt: row.due_at,
    difficulty: row.difficulty,
    accuracy: total > 0 ? Number((row.correct / total).toFixed(2)) : 0,
  };
}

function getProgressRow(
  db: Database.Database,
  userId: number,
  type: ItemType,
  itemId: number,
): ProgressRow | undefined {
  return db
    .prepare(
      `SELECT * FROM user_progress
       WHERE user_id = ? AND item_type = ? AND item_id = ?`,
    )
    .get(userId, type, itemId) as ProgressRow | undefined;
}

function getStreak(db: Database.Database, userId: number, now = new Date()): number {
  const rows = db
    .prepare(
      `SELECT day FROM user_daily_stats
       WHERE user_id = ? AND (reviews > 0 OR lessons > 0)
       ORDER BY day DESC LIMIT 400`,
    )
    .all(userId) as Array<{ day: string }>;
  if (rows.length === 0) return 0;

  const days = new Set(rows.map((r) => r.day));
  const cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const key = (d: Date) => d.toISOString().slice(0, 10);

  // La racha sigue viva si ayer hubo actividad aunque hoy aún no.
  if (!days.has(key(cursor))) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    if (!days.has(key(cursor))) return 0;
  }

  let streak = 0;
  while (days.has(key(cursor))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

function addDailyStats(
  db: Database.Database,
  userId: number,
  values: { xp: number; reviews: number; correct: number; lessons: number },
): void {
  const day = todayKey();
  db.prepare(
    `INSERT INTO user_daily_stats (user_id, day, xp, reviews, correct, lessons)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, day) DO UPDATE SET
       xp = xp + excluded.xp,
       reviews = reviews + excluded.reviews,
       correct = correct + excluded.correct,
       lessons = lessons + excluded.lessons`,
  ).run(userId, day, values.xp, values.reviews, values.correct, values.lessons);
}

function xpForGrade(grade: number): number {
  if (grade <= 0) return 2;
  if (grade === 1) return 6;
  if (grade === 2) return 10;
  return 12;
}

const AnswerBody = z.object({
  itemType: z.enum(["word", "kanji"]),
  itemId: z.number().int().positive(),
  grade: z.number().int().min(0).max(3).optional(),
  correct: z.boolean().optional(),
  mode: z.string().max(40).optional().default("practice"),
  responseMs: z.number().int().min(0).max(10 * 60 * 1000).optional(),
});

const LessonBody = z.object({
  lessonId: z.string().min(1).max(60),
  score: z.number().min(0),
  total: z.number().min(1),
});

export function createProgressRoutes(db: Database.Database): Router {
  const router = Router();

  // POST /api/progress/answer
  router.post("/progress/answer", (req: Request, res: Response) => {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: "No autenticado" });
    const parsed = AnswerBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    const { itemType, itemId, mode, responseMs } = parsed.data;
    const grade =
      parsed.data.grade ??
      (parsed.data.correct === undefined ? 2 : parsed.data.correct ? 2 : 0);

    const item = db
      .prepare(`SELECT * FROM ${tableFor(itemType)} WHERE id = ?`)
      .get(itemId);
    if (!item) return res.status(404).json({ error: "Elemento no encontrado" });

    const previous = getProgressRow(db, userId, itemType, itemId);
    const review = computeNextReview(
      previous
        ? {
            ease: previous.ease,
            intervalDays: previous.interval_days,
            repetitions: previous.repetitions,
            lapses: previous.lapses,
          }
        : null,
      grade,
    );
    const nowIso = new Date().toISOString();
    const isCorrect = grade > 0 ? 1 : 0;
    const xp = xpForGrade(grade);

    db.prepare(
      `INSERT INTO user_progress
        (user_id, item_type, item_id, ease, interval_days, repetitions, lapses,
         correct, wrong, last_grade, last_response_ms, last_reviewed_at, due_at, difficulty)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, item_type, item_id) DO UPDATE SET
         ease = excluded.ease,
         interval_days = excluded.interval_days,
         repetitions = excluded.repetitions,
         lapses = excluded.lapses,
         correct = user_progress.correct + excluded.correct,
         wrong = user_progress.wrong + excluded.wrong,
         last_grade = excluded.last_grade,
         last_response_ms = COALESCE(excluded.last_response_ms, user_progress.last_response_ms),
         last_reviewed_at = excluded.last_reviewed_at,
         due_at = excluded.due_at,
         difficulty = excluded.difficulty`,
    ).run(
      userId,
      itemType,
      itemId,
      review.ease,
      review.intervalDays,
      review.repetitions,
      review.lapses,
      isCorrect,
      isCorrect ? 0 : 1,
      grade,
      responseMs ?? null,
      nowIso,
      review.dueAt,
      review.difficulty,
    );

    addDailyStats(db, userId, {
      xp,
      reviews: 1,
      correct: isCorrect,
      lessons: 0,
    });

    const updated = getProgressRow(db, userId, itemType, itemId);
    res.json({
      ok: true,
      grade,
      xpGained: xp,
      streak: getStreak(db, userId),
      progress: progressDto(updated),
      item: rowToPracticeItem(itemType, item),
      mode,
    });
  });

  // POST /api/progress/lesson
  router.post("/progress/lesson", (req: Request, res: Response) => {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: "No autenticado" });
    const parsed = LessonBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    const { lessonId, score, total } = parsed.data;
    const percent = Math.max(0, Math.min(100, Math.round((score / total) * 100)));
    const completed = percent >= 70 ? 1 : 0;
    const xp = completed ? 25 + Math.round(percent / 10) : 5;
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO user_lesson_progress
        (user_id, lesson_id, completed, best_score, attempts, last_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(user_id, lesson_id) DO UPDATE SET
         completed = MAX(user_lesson_progress.completed, excluded.completed),
         best_score = MAX(user_lesson_progress.best_score, excluded.best_score),
         attempts = user_lesson_progress.attempts + 1,
         last_at = excluded.last_at`,
    ).run(userId, lessonId, completed, percent, now);

    addDailyStats(db, userId, {
      xp,
      reviews: 0,
      correct: 0,
      lessons: completed,
    });

    res.json({
      ok: true,
      lessonId,
      percent,
      completed: !!completed,
      xpGained: xp,
      streak: getStreak(db, userId),
    });
  });

  // GET /api/practice/next?type=word&limit=20&mode=due|new|weak|mixed
  router.get("/practice/next", (req: Request, res: Response) => {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: "No autenticado" });
    const type: ItemType = req.query.type === "kanji" ? "kanji" : "word";
    const mode = String(req.query.mode ?? "due");
    const limit = Math.min(
      Math.max(parseInt(String(req.query.limit ?? "20"), 10) || 20, 1),
      50,
    );
    const table = tableFor(type);
    const nowIso = new Date().toISOString();

    let where = "";
    let order = "";
    if (mode === "new") {
      where = "WHERE p.item_type IS NULL";
      order = "ORDER BY RANDOM()";
    } else if (mode === "weak") {
      where = "WHERE p.item_type IS NOT NULL";
      order = `ORDER BY
        CAST(p.wrong AS REAL) / (p.correct + p.wrong + 1) DESC,
        p.ease ASC, p.lapses DESC, p.last_reviewed_at ASC`;
    } else if (mode === "due") {
      order = `ORDER BY
        CASE WHEN p.due_at IS NOT NULL AND p.due_at <= ? THEN 0
             WHEN p.item_type IS NULL THEN 1 ELSE 2 END,
        p.due_at ASC, p.difficulty DESC, RANDOM()`;
    } else {
      order = `ORDER BY
        CASE WHEN p.due_at IS NOT NULL AND p.due_at <= ? THEN 0
             WHEN p.item_type IS NULL THEN 1 ELSE 2 END,
        p.difficulty DESC, RANDOM()`;
    }

    const params: any[] = [userId, type];
    if (mode === "due" || mode === "mixed") params.push(nowIso);
    const sql = `SELECT i.*, p.item_type AS progress_item_type,
                        p.ease, p.interval_days, p.repetitions, p.lapses,
                        p.correct, p.wrong, p.last_grade, p.last_response_ms,
                        p.last_reviewed_at, p.due_at, p.difficulty
                 FROM ${table} i
                 LEFT JOIN user_progress p
                   ON p.item_id = i.id AND p.user_id = ? AND p.item_type = ?
                 ${where}
                 ${order}
                 LIMIT ${limit}`;

    const rows = db.prepare(sql).all(...params) as any[];
    const items = rows.map((row) => ({
      ...rowToPracticeItem(type, row),
      progress: progressDto(row.progress_item_type ? (row as ProgressRow) : null),
    }));

    const dueCount = db
      .prepare(
        `SELECT COUNT(*) AS c FROM user_progress
         WHERE user_id = ? AND item_type = ? AND due_at <= ?`,
      )
      .get(userId, type, nowIso) as any;
    const unseenCount = db
      .prepare(
        `SELECT COUNT(*) AS c FROM ${table} i
         LEFT JOIN user_progress p
           ON p.item_id = i.id AND p.user_id = ? AND p.item_type = ?
         WHERE p.item_type IS NULL`,
      )
      .get(userId, type) as any;

    res.json({
      items,
      mode,
      type,
      due: Number(dueCount?.c ?? 0),
      unseen: Number(unseenCount?.c ?? 0),
    });
  });

  // GET /api/progress/overview
  router.get("/progress/overview", (req: Request, res: Response) => {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: "No autenticado" });
    const nowIso = new Date().toISOString();
    const today = todayKey();

    const totalWords = Number(
      (db.prepare("SELECT COUNT(*) AS c FROM words").get() as any)?.c ?? 0,
    );
    const totalKanji = Number(
      (db.prepare("SELECT COUNT(*) AS c FROM kanji").get() as any)?.c ?? 0,
    );
    const wordRow = db
      .prepare(
        `SELECT COUNT(*) AS seen,
                SUM(CASE WHEN due_at <= ? THEN 1 ELSE 0 END) AS due,
                SUM(CASE WHEN repetitions >= 2 THEN 1 ELSE 0 END) AS learned,
                SUM(CASE WHEN interval_days >= 21 THEN 1 ELSE 0 END) AS mastered
         FROM user_progress WHERE user_id = ? AND item_type = 'word'`,
      )
      .get(nowIso, userId) as any;
    const kanjiRow = db
      .prepare(
        `SELECT COUNT(*) AS seen,
                SUM(CASE WHEN due_at <= ? THEN 1 ELSE 0 END) AS due,
                SUM(CASE WHEN repetitions >= 2 THEN 1 ELSE 0 END) AS learned,
                SUM(CASE WHEN interval_days >= 21 THEN 1 ELSE 0 END) AS mastered
         FROM user_progress WHERE user_id = ? AND item_type = 'kanji'`,
      )
      .get(nowIso, userId) as any;
    const todayRow = db
      .prepare(
        `SELECT xp, reviews, correct, lessons FROM user_daily_stats
         WHERE user_id = ? AND day = ?`,
      )
      .get(userId, today) as any;
    const totals = db
      .prepare(
        `SELECT COALESCE(SUM(xp),0) AS xp, COALESCE(SUM(reviews),0) AS reviews,
                COALESCE(SUM(lessons),0) AS lessons
         FROM user_daily_stats WHERE user_id = ?`,
      )
      .get(userId) as any;

    const weakWords = db
      .prepare(
        `SELECT i.*, p.* FROM user_progress p JOIN words i ON i.id = p.item_id
         WHERE p.user_id = ? AND p.item_type = 'word'
         ORDER BY CAST(p.wrong AS REAL) / (p.correct + p.wrong + 1) DESC,
                  p.ease ASC, p.lapses DESC LIMIT 5`,
      )
      .all(userId) as any[];
    const weakKanji = db
      .prepare(
        `SELECT i.*, p.* FROM user_progress p JOIN kanji i ON i.id = p.item_id
         WHERE p.user_id = ? AND p.item_type = 'kanji'
         ORDER BY CAST(p.wrong AS REAL) / (p.correct + p.wrong + 1) DESC,
                  p.ease ASC, p.lapses DESC LIMIT 5`,
      )
      .all(userId) as any[];

    const lessonStats = db
      .prepare(
        `SELECT COUNT(*) AS completed FROM user_lesson_progress
         WHERE user_id = ? AND completed = 1`,
      )
      .get(userId) as any;

    const xp = Number(totals?.xp ?? 0);
    const level = Math.floor(Math.sqrt(xp / 50)) + 1;

    res.json({
      user: req.user,
      totals: {
        words: totalWords,
        kanji: totalKanji,
        lessonsCompleted: Number(lessonStats?.completed ?? 0),
      },
      words: {
        seen: Number(wordRow?.seen ?? 0),
        due: Number(wordRow?.due ?? 0),
        learned: Number(wordRow?.learned ?? 0),
        mastered: Number(wordRow?.mastered ?? 0),
      },
      kanji: {
        seen: Number(kanjiRow?.seen ?? 0),
        due: Number(kanjiRow?.due ?? 0),
        learned: Number(kanjiRow?.learned ?? 0),
        mastered: Number(kanjiRow?.mastered ?? 0),
      },
      today: {
        xp: Number(todayRow?.xp ?? 0),
        reviews: Number(todayRow?.reviews ?? 0),
        correct: Number(todayRow?.correct ?? 0),
        lessons: Number(todayRow?.lessons ?? 0),
      },
      global: {
        xp,
        level,
        reviews: Number(totals?.reviews ?? 0),
        lessons: Number(totals?.lessons ?? 0),
        streak: getStreak(db, userId),
      },
      weak: {
        words: weakWords.map((row) => ({
          ...rowToPracticeItem("word", row),
          progress: progressDto(row),
        })),
        kanji: weakKanji.map((row) => ({
          ...rowToPracticeItem("kanji", row),
          progress: progressDto(row),
        })),
      },
    });
  });

  // GET /api/progress/items?type=word&sort=hardest&limit=50
  router.get("/progress/items", (req: Request, res: Response) => {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: "No autenticado" });
    const type: ItemType = req.query.type === "kanji" ? "kanji" : "word";
    const sort = String(req.query.sort ?? "hardest");
    const limit = Math.min(
      Math.max(parseInt(String(req.query.limit ?? "50"), 10) || 50, 1),
      100,
    );
    const table = tableFor(type);
    const order =
      sort === "easiest"
        ? "ORDER BY p.ease DESC, p.correct DESC"
        : sort === "recent"
          ? "ORDER BY p.last_reviewed_at DESC"
          : sort === "due"
            ? "ORDER BY p.due_at ASC"
            : `ORDER BY CAST(p.wrong AS REAL) / (p.correct + p.wrong + 1) DESC,
               p.ease ASC, p.lapses DESC`;
    const rows = db
      .prepare(
        `SELECT i.*, p.* FROM user_progress p JOIN ${table} i ON i.id = p.item_id
         WHERE p.user_id = ? AND p.item_type = ?
         ${order} LIMIT ${limit}`,
      )
      .all(userId, type) as any[];
    res.json({
      type,
      sort,
      items: rows.map((row) => ({
        ...rowToPracticeItem(type, row),
        progress: progressDto(row),
      })),
    });
  });

  // GET /api/progress/history?days=30
  router.get("/progress/history", (req: Request, res: Response) => {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: "No autenticado" });
    const days = Math.min(
      Math.max(parseInt(String(req.query.days ?? "30"), 10) || 30, 1),
      365,
    );
    const rows = db
      .prepare(
        `SELECT day, xp, reviews, correct, lessons FROM user_daily_stats
         WHERE user_id = ? ORDER BY day DESC LIMIT ?`,
      )
      .all(userId, days) as any[];
    res.json({ days: rows.reverse() });
  });

  return router;
}
