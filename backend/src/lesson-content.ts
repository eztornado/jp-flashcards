/**
 * Parser de las lecciones HTML de JP Flashcards.
 *
 * Las lecciones son documentos estáticos con una estructura bastante estable:
 *  - <h1> título
 *  - <meta name="description"> descripción
 *  - <h2> secciones de gramática
 *  - <div class="ej"> ejemplos (japonés + rōmaji + traducción)
 *  - tabla de vocabulario bajo "Vocabulario de la lección"
 *  - <div class="repaso"> repaso final
 *
 * Este módulo es puro (no toca Express ni SQLite) para poder testearlo y para
 * reutilizarlo desde la API de niveles y la de ejercicios.
 */

export interface LessonVocabItem {
  japanese: string;
  romaji: string;
  translation: string;
}

export interface LessonExample {
  japanese: string;
  romaji: string;
  translation: string;
}

export interface LessonTopic {
  title: string;
  summary: string;
}

export type ExerciseType =
  | "translate_choice"
  | "build_sentence"
  | "particle_choice";

export interface LessonExercise {
  id: string;
  type: ExerciseType;
  /** Enunciado principal que ve el alumno. */
  prompt: string;
  /** Lectura opcional del enunciado (rōmaji). */
  promptRomaji: string;
  /** Traducción de apoyo (nunca la respuesta cuando se pregunta por ella). */
  translation: string;
  /** Respuesta correcta (texto). */
  answer: string;
  /** Opciones para los ejercicios de elección múltiple. */
  options: string[];
  /** Tokens para el ejercicio de construir la frase. */
  tokens: string[];
  /** Explicación breve que se muestra al corregir. */
  explanation: string;
}

export interface ParsedLesson {
  id: string;
  title: string;
  description: string;
  topics: LessonTopic[];
  vocab: LessonVocabItem[];
  examples: LessonExample[];
  exercises: LessonExercise[];
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  laquo: "«",
  raquo: "»",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  middot: "·",
};

export function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return "";
      }
    })
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

export function stripTags(input: string): string {
  return decodeEntities(input.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function firstMatch(html: string, re: RegExp): string {
  return stripTags(html.match(re)?.[1] ?? "");
}

/** Convierte katakana a hiragana y normaliza para comparar. */
export function normalizeKana(input: string): string {
  const normalized = (input ?? "").normalize("NFKC");
  const hira = Array.from(normalized)
    .map((ch) => {
      const code = ch.charCodeAt(0);
      // ァ (0x30a1) .. ヶ (0x30f6) -> hiragana
      if (code >= 0x30a1 && code <= 0x30f6) {
        return String.fromCharCode(code - 0x60);
      }
      return ch;
    })
    .join("");
  return hira
    .toLowerCase()
    .replace(/[\s~〜・、。,.!?！？「」『』()（）\[\]{}<>:;'"“”‘’\-–—_/\\]/g, "");
}

export function normalizeTranslation(input: string): string {
  const ascii = (input ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/^(el|la|los|las|un|una|unos|unas)\s+/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return ascii;
}

const KANA_ROMAJI: Record<string, string> = {
  あ: "a", い: "i", う: "u", え: "e", お: "o",
  か: "ka", き: "ki", く: "ku", け: "ke", こ: "ko",
  が: "ga", ぎ: "gi", ぐ: "gu", げ: "ge", ご: "go",
  さ: "sa", し: "shi", す: "su", せ: "se", そ: "so",
  ざ: "za", じ: "ji", ず: "zu", ぜ: "ze", ぞ: "zo",
  た: "ta", ち: "chi", つ: "tsu", て: "te", と: "to",
  だ: "da", ぢ: "ji", づ: "zu", で: "de", ど: "do",
  な: "na", に: "ni", ぬ: "nu", ね: "ne", の: "no",
  は: "ha", ひ: "hi", ふ: "fu", へ: "he", ほ: "ho",
  ば: "ba", び: "bi", ぶ: "bu", べ: "be", ぼ: "bo",
  ぱ: "pa", ぴ: "pi", ぷ: "pu", ぺ: "pe", ぽ: "po",
  ま: "ma", み: "mi", む: "mu", め: "me", も: "mo",
  や: "ya", ゆ: "yu", よ: "yo",
  ら: "ra", り: "ri", る: "ru", れ: "re", ろ: "ro",
  わ: "wa", を: "wo", ん: "n", ゔ: "vu",
  ぁ: "a", ぃ: "i", ぅ: "u", ぇ: "e", ぉ: "o",
  ゃ: "ya", ゅ: "yu", ょ: "yo", ゎ: "wa",
};

const DIGRAPHS: Record<string, string> = {
  きゃ: "kya", きゅ: "kyu", きょ: "kyo",
  ぎゃ: "gya", ぎゅ: "gyu", ぎょ: "gyo",
  しゃ: "sha", しゅ: "shu", しょ: "sho",
  じゃ: "ja", じゅ: "ju", じょ: "jo",
  ちゃ: "cha", ちゅ: "chu", ちょ: "cho",
  にゃ: "nya", にゅ: "nyu", にょ: "nyo",
  ひゃ: "hya", ひゅ: "hyu", ひょ: "hyo",
  びゃ: "bya", びゅ: "byu", びょ: "byo",
  ぴゃ: "pya", ぴゅ: "pyu", ぴょ: "pyo",
  みゃ: "mya", みゅ: "myu", みょ: "myo",
  りゃ: "rya", りゅ: "ryu", りょ: "ryo",
  てぃ: "ti", でぃ: "di", ふぁ: "fa", ふぃ: "fi",
  ふぇ: "fe", ふぉ: "fo", うぇ: "we", うぃ: "wi",
};

/**
 * Romanización Hepburn simplificada (sin macrones) para respuestas de quiz.
 * Acepta kana o texto latino (al que le quita los diacríticos).
 */
export function toRomaji(input: string): string {
  const raw = (input ?? "").normalize("NFKC").trim();
  if (!raw) return "";
  const kana = Array.from(raw)
    .map((ch) => {
      const code = ch.charCodeAt(0);
      if (code >= 0x30a1 && code <= 0x30f6) {
        return String.fromCharCode(code - 0x60);
      }
      return ch;
    })
    .join("");

  if (!/[\u3040-\u309f]/.test(kana)) {
    return raw
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9' -]/g, "")
      .trim()
      .toLowerCase();
  }

  let out = "";
  let i = 0;
  while (i < kana.length) {
    const ch = kana[i];
    if (ch === "っ") {
      // Sokuon: duplica la consonante siguiente.
      const next = kana[i + 1] ?? "";
      const pair = DIGRAPHS[next + (kana[i + 2] ?? "")] ?? "";
      const single = KANA_ROMAJI[next] ?? "";
      const nextRomaji = pair || single;
      if (nextRomaji) out += nextRomaji[0];
      i += 1;
      continue;
    }
    if (ch === "ー") {
      const last = out.match(/[aeiou]$/);
      if (last) out += last[0];
      i += 1;
      continue;
    }
    const pair = DIGRAPHS[ch + (kana[i + 1] ?? "")];
    if (pair) {
      out += pair;
      i += 2;
      continue;
    }
    const single = KANA_ROMAJI[ch];
    if (single) {
      // ん seguida de vocal o y se escribe n' (shin'you) para no confundir.
      if (single === "n" && /^[aeiouy]/.test(kana[i + 1] ?? "")) {
        out += "n'";
      } else {
        out += single;
      }
      i += 1;
      continue;
    }
    if (/[a-zA-Z0-9]/.test(ch)) out += ch.toLowerCase();
    i += 1;
  }
  return out.replace(/\s+/g, " ").trim();
}

export function tokenizeJapanese(sentence: string): string[] {
  return sentence
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((t) => t.trim())
    .filter(Boolean);
}

const PARTICLES = ["は", "が", "を", "に", "で", "へ", "と", "も", "の", "か", "から", "まで", "より", "や", "ね", "よ"];

function normalizeSentence(s: string): string {
  return s.replace(/\s+/g, " ").replace(/[。！？!?]+$/g, "").trim();
}

/**
 * Genera ejercicios de gramática deterministas a partir de los ejemplos de la
 * lección. La app los presenta al estilo Duolingo (elección, banco de palabras
 * y partículas).
 */
export function buildExercises(lesson: ParsedLesson): LessonExercise[] {
  const exercises: LessonExercise[] = [];
  const translations = Array.from(
    new Set(
      lesson.examples
        .map((e) => e.translation)
        .filter((t) => t.length > 1 && t.length <= 140),
    ),
  );
  const vocabTranslations = lesson.vocab
    .map((v) => v.translation)
    .filter((t) => t.length > 1 && t.length <= 80);
  const sentencePool = Array.from(new Set(translations));
  const fallbackPool = Array.from(new Set([...translations, ...vocabTranslations]));

  const pickDistractors = (correct: string, count = 3): string[] => {
    const picked: string[] = [];
    // Primero frases completas (los distractores de una sola palabra delatan
    // demasiado la respuesta). Solo si faltan usamos vocabulario suelto.
    for (const pool of [sentencePool, fallbackPool]) {
      const candidates = pool.filter(
        (t) =>
          normalizeTranslation(t) !== normalizeTranslation(correct) &&
          !picked.includes(t),
      );
      for (let step = 0; step < candidates.length && picked.length < count; step++) {
        // Rotación determinista: no usamos Math.random para que el mismo
        // ejercicio sea reproducible entre sesiones/dispositivos.
        picked.push(candidates[(correct.length + step * 7) % candidates.length]);
      }
      if (picked.length >= count) break;
    }
    return picked.slice(0, count);
  };

  lesson.examples.forEach((example, index) => {
    const jp = normalizeSentence(example.japanese);
    const translation = example.translation.trim();
    if (!jp || !translation) return;

    // 1) Elegir la traducción correcta.
    if (jp.length <= 90 && translation.length <= 140) {
      const distractors = pickDistractors(translation);
      if (distractors.length >= 2) {
        exercises.push({
          id: `${lesson.id}-tr-${index}`,
          type: "translate_choice",
          prompt: jp,
          promptRomaji: example.romaji,
          translation: "",
          answer: translation,
          options: [translation, ...distractors],
          tokens: [],
          explanation: "Fíjate en la partícula y en la forma verbal de la frase.",
        });
      }
    }

    // 2) Construir la frase con un banco de palabras.
    const tokens = tokenizeJapanese(jp);
    if (tokens.length >= 3 && tokens.length <= 12 && jp.length <= 70) {
      exercises.push({
        id: `${lesson.id}-build-${index}`,
        type: "build_sentence",
        prompt: translation,
        promptRomaji: "",
        translation: example.romaji,
        answer: jp,
        options: [],
        tokens,
        explanation: `Orden correcto: ${jp}`,
      });
    }

    // 3) Elegir la partícula que falta.
    const tokenIndex = tokens.findIndex((token) => {
      if (token.length < 2) return false;
      const last = token.slice(-1);
      return PARTICLES.includes(last) && !/^[!?！？。、「」]+$/.test(last);
    });
    if (tokenIndex >= 0) {
      const original = tokens[tokenIndex];
      const answer = original.slice(-1);
      const masked = [...tokens];
      masked[tokenIndex] = `${original.slice(0, -1)}＿`;
      const options = [answer, ...PARTICLES.filter((p) => p !== answer).slice(0, 5)].slice(0, 4);
      exercises.push({
        id: `${lesson.id}-particle-${index}`,
        type: "particle_choice",
        prompt: masked.join(" "),
        promptRomaji: example.romaji,
        translation,
        answer,
        options,
        tokens: [],
        explanation: `La frase completa es: ${jp}`,
      });
    }
  });

  return exercises;
}

export function parseLessonHtml(id: string, html: string): ParsedLesson {
  const title =
    firstMatch(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i) ||
    firstMatch(html, /<title[^>]*>([\s\S]*?)<\/title>/i) ||
    id;
  const description =
    decodeEntities(
      html.match(/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i)?.[1] ?? "",
    ).trim();

  const topics: LessonTopic[] = [];
  const topicRe = /<h2[^>]*>([\s\S]*?)<\/h2>/gi;
  let topicMatch: RegExpExecArray | null;
  while ((topicMatch = topicRe.exec(html))) {
    const heading = stripTags(topicMatch[1]);
    if (!heading) continue;
    if (/^vocabulario de la lección/i.test(heading)) continue;
    if (/^repaso final/i.test(heading)) continue;
    topics.push({ title: heading, summary: "" });
  }

  const vocab: LessonVocabItem[] = [];
  const vocabSection = html.match(
    /Vocabulario de la lección([\s\S]*?)(?:<h2[^>]*>[\s\S]*?Repaso final|<div class="repaso"|$)/i,
  )?.[1];
  if (vocabSection) {
    const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let row: RegExpExecArray | null;
    while ((row = rowRe.exec(vocabSection))) {
      const cells: string[] = [];
      const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      let cell: RegExpExecArray | null;
      while ((cell = cellRe.exec(row[1]))) cells.push(stripTags(cell[1]));
      if (cells.length < 3) continue;
      const [japanese, romaji, translation] = cells;
      if (!japanese || !translation) continue;
      if (/^(japonés|japanese|kanji)$/i.test(japanese)) continue;
      vocab.push({ japanese, romaji, translation });
    }
  }

  const examples: LessonExample[] = [];
  const exampleBlockRe = /<div[^>]*class=["'][^"']*\bej\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/gi;
  let block: RegExpExecArray | null;
  while ((block = exampleBlockRe.exec(html))) {
    const paragraphRe = /<p[^>]*>([\s\S]*?)<\/p>/gi;
    let paragraph: RegExpExecArray | null;
    while ((paragraph = paragraphRe.exec(block[1]))) {
      const raw = paragraph[1];
      const romaji = stripTags(raw.match(/<span[^>]*class=["'][^"']*\brom\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1] ?? "");
      let japaneseHtml = raw.split(/<br\s*\/?>/i)[0] ?? raw;
      let translationHtml = "";
      if (/<br\s*\/?>/i.test(raw)) {
        translationHtml = raw.split(/<br\s*\/?>/i).slice(1).join(" ");
      }
      // Quita el rōmaji del bloque de traducción y separa por el guion largo.
      translationHtml = translationHtml.replace(
        /<span[^>]*class=["'][^"']*\brom\b[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
        "",
      );
      const dash = translationHtml.search(/[—–]| - /);
      if (dash >= 0) translationHtml = translationHtml.slice(dash + 1);
      const japanese = stripTags(japaneseHtml);
      const translation = stripTags(translationHtml);
      if (!japanese || !translation) continue;
      if (japanese.length > 200 || translation.length > 220) continue;
      examples.push({ japanese, romaji, translation });
    }
  }

  const parsed: ParsedLesson = {
    id,
    title,
    description,
    topics,
    vocab,
    examples,
    exercises: [],
  };
  parsed.exercises = buildExercises(parsed);
  return parsed;
}
