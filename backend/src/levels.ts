import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { all, SqlClient } from "./db.js";
import { asyncH } from "./async-handler.js";
import {
  normalizeKana,
  normalizeTranslation,
  parseLessonHtml,
  ParsedLesson,
  toRomaji,
} from "./lesson-content.js";

/**
 * Niveles = capítulos de las lecciones (L1-1 … L30-3).
 *
 * El menú de niveles se construye a partir de los ficheros HTML: cada capítulo
 * agrupa sus lecciones, su gramática y el vocabulario de cada lección. El
 * vocabulario se cruza con la tabla `words` para poder practicarlo con el
 * mismo motor SRS que el resto de la app.
 */

interface WordRow {
  id: number;
  kanji: string;
  romaji: string | null;
  translation: string;
  reading?: string | null;
  romaji_latin?: string | null;
}

interface WordIndex {
  byKana: Map<string, WordRow[]>;
  byTranslation: Map<string, WordRow[]>;
}

interface LessonMeta {
  id: string;
  chapter: number;
  order: number;
  parsed: ParsedLesson;
}

interface CachedLesson {
  mtimeMs: number;
  parsed: ParsedLesson;
}

const lessonCache = new Map<string, CachedLesson>();

function listLessonFiles(lessonsPath: string): string[] {
  if (!fs.existsSync(lessonsPath)) return [];
  return fs
    .readdirSync(lessonsPath)
    .filter((f) => f.endsWith(".html"))
    .sort();
}

function loadParsed(lessonsPath: string, id: string): ParsedLesson | null {
  const file = path.join(lessonsPath, `${id}.html`);
  try {
    const stat = fs.statSync(file);
    const cached = lessonCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.parsed;
    const parsed = parseLessonHtml(id, fs.readFileSync(file, "utf8"));
    lessonCache.set(file, { mtimeMs: stat.mtimeMs, parsed });
    return parsed;
  } catch {
    return null;
  }
}

function collectLessons(lessonsPath: string): LessonMeta[] {
  const out: LessonMeta[] = [];
  for (const file of listLessonFiles(lessonsPath)) {
    const id = file.slice(0, -5);
    const match = id.match(/^L(\d+)-(\d+)$/i);
    if (!match) continue;
    const parsed = loadParsed(lessonsPath, id);
    if (!parsed) continue;
    out.push({
      id,
      chapter: Number(match[1]),
      order: Number(match[2]),
      parsed,
    });
  }
  return out.sort((a, b) => a.chapter - b.chapter || a.order - b.order);
}

async function buildWordIndex(db: SqlClient): Promise<WordIndex> {
  const rows = await all<WordRow[]>(
    db,
    "SELECT id, kanji, romaji, translation, reading, romaji_latin FROM words",
  );
  const byKana = new Map<string, WordRow[]>();
  const byTranslation = new Map<string, WordRow[]>();
  const push = (map: Map<string, WordRow[]>, key: string, row: WordRow) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  };
  for (const row of rows) {
    push(byKana, normalizeKana(row.kanji), row);
    if (row.romaji) push(byKana, normalizeKana(row.romaji), row);
    if (row.reading) push(byKana, normalizeKana(row.reading), row);
    push(byTranslation, normalizeTranslation(row.translation), row);
  }
  return { byKana, byTranslation };
}

function matchWord(index: WordIndex, japanese: string, translation: string): WordRow | undefined {
  const kana = normalizeKana(japanese);
  const direct = index.byKana.get(kana);
  if (direct?.length) {
    // Preferimos la entrada cuya traducción se parezca más (evita homófonos).
    const wanted = normalizeTranslation(translation);
    return (
      direct.find((w) => normalizeTranslation(w.translation) === wanted) ??
      direct.find((w) => normalizeTranslation(w.translation).includes(wanted)) ??
      direct[0]
    );
  }
  const byTr = index.byTranslation.get(normalizeTranslation(translation));
  return byTr?.[0];
}

function wordDto(row: WordRow) {
  const storedReading = (row.reading ?? "").trim();
  const reading =
    storedReading ||
    (/[\u3040-\u30ff]/.test(row.romaji ?? "") ? row.romaji ?? "" : "");
  const storedLatin = (row.romaji_latin ?? "").trim();
  return {
    id: row.id,
    type: "word" as const,
    japanese: row.kanji,
    reading,
    romaji: storedLatin || (reading ? toRomaji(reading) : toRomaji(row.romaji ?? "")),
    translation: row.translation,
  };
}

function chapterTitle(chapter: number): string {
  return `Capítulo ${chapter}`;
}

function chapterSubtitle(lessons: LessonMeta[]): string {
  const topics: string[] = [];
  for (const lesson of lessons) {
    for (const topic of lesson.parsed.topics) {
      const clean = topic.title.replace(/^\d+\.\s*/, "").trim();
      if (clean && !topics.includes(clean)) topics.push(clean);
    }
  }
  return topics.slice(0, 2).join(" · ");
}

async function userLessonProgress(db: SqlClient, userId: number): Promise<Map<string, any>> {
  const rows = await all<any[]>(
    db,
    "SELECT * FROM user_lesson_progress WHERE user_id = ?",
    [userId],
  );
  return new Map(rows.map((row) => [row.lesson_id, row]));
}

function lessonSummary(meta: LessonMeta, index: WordIndex, progress?: any) {
  const vocab = meta.parsed.vocab.map((item) => {
    const word = matchWord(index, item.japanese, item.translation);
    return {
      ...item,
      wordId: word?.id ?? null,
      word: word ? wordDto(word) : null,
    };
  });
  return {
    id: meta.id,
    chapter: meta.chapter,
    order: meta.order,
    title: meta.parsed.title,
    description: meta.parsed.description,
    topics: meta.parsed.topics,
    vocabCount: vocab.length,
    exercisesCount: meta.parsed.exercises.length,
    completed: !!progress?.completed,
    bestScore: progress?.best_score ?? 0,
    attempts: progress?.attempts ?? 0,
    vocab,
  };
}

export function createLevelsRoutes(
  db: SqlClient,
  lessonsPath: string,
): Router {
  const router = Router();

  // GET /api/levels
  router.get("/levels", asyncH(async (req: Request, res: Response) => {
    const userId = Number(req.user?.id ?? 0);
    const lessons = collectLessons(lessonsPath);
    const index = await buildWordIndex(db);
    const progress = userId ? await userLessonProgress(db, userId) : new Map();

    const byChapter = new Map<number, LessonMeta[]>();
    for (const lesson of lessons) {
      const list = byChapter.get(lesson.chapter);
      if (list) list.push(lesson);
      else byChapter.set(lesson.chapter, [lesson]);
    }

    const chapters = Array.from(byChapter.entries())
      .sort(([a], [b]) => a - b)
      .map(([chapter, chapterLessons]) => {
        const vocabIds = new Set<number>();
        let vocabCount = 0;
        for (const lesson of chapterLessons) {
          for (const vocab of lesson.parsed.vocab) {
            vocabCount += 1;
            const word = matchWord(index, vocab.japanese, vocab.translation);
            if (word) vocabIds.add(word.id);
          }
        }
        const completedLessons = chapterLessons.filter(
          (lesson) => progress.get(lesson.id)?.completed,
        ).length;
        const bestScores = chapterLessons
          .map((lesson) => Number(progress.get(lesson.id)?.best_score ?? 0))
          .filter((score) => score > 0);
        return {
          id: chapter,
          title: chapterTitle(chapter),
          subtitle: chapterSubtitle(chapterLessons),
          lessonCount: chapterLessons.length,
          vocabularyCount: vocabCount,
          practiceWordCount: vocabIds.size,
          progress: chapterLessons.length
            ? Math.round((completedLessons / chapterLessons.length) * 100)
            : 0,
          completedLessons,
          bestScore: bestScores.length
            ? Math.max(...bestScores)
            : 0,
          lessonIds: chapterLessons.map((lesson) => lesson.id),
        };
      });

    res.json({ chapters, totalLessons: lessons.length });
  }));

  // GET /api/levels/:chapter
  router.get("/levels/:chapter", asyncH(async (req: Request, res: Response) => {
    const chapter = parseInt(req.params.chapter, 10);
    if (!Number.isFinite(chapter) || chapter < 1) {
      return res.status(400).json({ error: "Capítulo no válido" });
    }
    const userId = Number(req.user?.id ?? 0);
    const lessons = collectLessons(lessonsPath).filter((l) => l.chapter === chapter);
    if (lessons.length === 0) {
      return res.status(404).json({ error: "Capítulo no encontrado" });
    }
    const index = await buildWordIndex(db);
    const progress = userId ? await userLessonProgress(db, userId) : new Map();
    const summaries = lessons.map((lesson) =>
      lessonSummary(lesson, index, progress.get(lesson.id)),
    );
    res.json({
      id: chapter,
      title: chapterTitle(chapter),
      subtitle: chapterSubtitle(lessons),
      lessons: summaries,
      progress: summaries.length
        ? Math.round(
            (summaries.filter((lesson) => lesson.completed).length / summaries.length) * 100,
          )
        : 0,
    });
  }));

  // GET /api/lessons/:id/exercises
  router.get("/lessons/:id/exercises", asyncH(async (req: Request, res: Response) => {
    const id = req.params.id;
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      return res.status(400).json({ error: "Lección no válida" });
    }
    const parsed = loadParsed(lessonsPath, id);
    if (!parsed) return res.status(404).json({ error: "Lección no encontrada" });
    const index = await buildWordIndex(db);
    const vocab = parsed.vocab.map((item) => {
      const word = matchWord(index, item.japanese, item.translation);
      return {
        ...item,
        wordId: word?.id ?? null,
        word: word ? wordDto(word) : null,
      };
    });
    let html = "";
    try {
      html = fs.readFileSync(path.join(lessonsPath, `${id}.html`), "utf8");
    } catch {
      // La lección existe porque loadParsed la pudo leer; si falla, seguimos
      // devolviendo los ejercicios sin HTML.
    }
    res.json({
      id,
      title: parsed.title,
      description: parsed.description,
      topics: parsed.topics,
      vocab,
      examples: parsed.examples,
      exercises: parsed.exercises,
      html,
    });
  }));

  // GET /api/levels/:chapter/practice?limit=20&mode=due
  // Práctica SRS restringida al vocabulario del capítulo.
  router.get("/levels/:chapter/practice", asyncH(async (req: Request, res: Response) => {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: "No autenticado" });
    const chapter = parseInt(req.params.chapter, 10);
    if (!Number.isFinite(chapter) || chapter < 1) {
      return res.status(400).json({ error: "Capítulo no válido" });
    }
    const limit = Math.min(
      Math.max(parseInt(String(req.query.limit ?? "20"), 10) || 20, 1),
      50,
    );
    const mode = String(req.query.mode ?? "due");
    const lessons = collectLessons(lessonsPath).filter((l) => l.chapter === chapter);
    if (lessons.length === 0) {
      return res.status(404).json({ error: "Capítulo no encontrado" });
    }
    const index = await buildWordIndex(db);
    const ids = new Set<number>();
    for (const lesson of lessons) {
      for (const vocab of lesson.parsed.vocab) {
        const word = matchWord(index, vocab.japanese, vocab.translation);
        if (word) ids.add(word.id);
      }
    }
    const idList = Array.from(ids);
    if (idList.length === 0) {
      return res.json({ items: [], chapter, mode, total: 0 });
    }
    const placeholders = idList.map(() => "?").join(",");
    const nowIso = new Date().toISOString();
    const order =
      mode === "weak"
        ? `ORDER BY p.wrong / (p.correct + p.wrong + 1) DESC,
                   p.ease ASC, p.lapses DESC`
        : mode === "new"
          ? "ORDER BY RAND()"
          : `ORDER BY CASE WHEN p.due_at IS NOT NULL AND p.due_at <= ? THEN 0
                           WHEN p.item_type IS NULL THEN 1 ELSE 2 END,
                     p.due_at ASC, p.difficulty DESC, RAND()`;
    const params: any[] = [userId, ...idList];
    const paramsForOrder = mode !== "weak" && mode !== "new" ? [nowIso] : [];
    // Los parámetros del ORDER BY van después de los del WHERE en MySQL.
    const rows = await all<any[]>(
      db,
      `SELECT i.*, p.item_type AS progress_item_type,
              p.ease, p.interval_days, p.repetitions, p.lapses,
              p.correct, p.wrong, p.last_grade, p.last_response_ms,
              p.last_reviewed_at, p.due_at, p.difficulty
       FROM words i
       LEFT JOIN user_progress p
         ON p.item_id = i.id AND p.user_id = ? AND p.item_type = 'word'
       WHERE i.id IN (${placeholders})
       ${order}
       LIMIT ${limit}`,
      [...params, ...paramsForOrder],
    );
    res.json({
      chapter,
      mode,
      total: idList.length,
      items: rows.map((row) => ({
        ...wordDto(row),
        progress: row.progress_item_type
          ? {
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
              accuracy:
                row.correct + row.wrong > 0
                  ? Number((row.correct / (row.correct + row.wrong)).toFixed(2))
                  : 0,
            }
          : null,
      })),
    });
  }));

  return router;
}
