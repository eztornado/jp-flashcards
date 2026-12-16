import { Router, Request, Response } from "express";
import axios from "axios";
import { Db, all, run, SqlClient } from "./db.js";
import { asyncH } from "./async-handler.js";
import { requireRole } from "./auth/middleware.js";
import {
  TextContentSchema,
  TextCreateSchema,
  serializeContent,
  type TextContent,
} from "./texts.js";
import type {
  LlmChatFn,
  LlmMessage,
  LlmToolDef,
} from "./llm.js";

/**
 * Generador diario de textos (sección «Textos») — versión agéntica.
 *
 * Una vez al día, un agente LLM (callLLMWithTools: llama.cpp > Ollama > zAI)
 * escribe un diálogo nuevo con la estructura multiparlante de la sección
 * Textos. En lugar de recibir un prompt cerrado, el modelo INTERACTÚA con el
 * modelo de datos real de la app mediante herramientas (function calling):
 *
 *   - consultar_noticias: titulares del día (NHK News Web Easy).
 *   - buscar_vocabulario: consulta la tabla `words` (búsqueda, azar, kanji).
 *   - buscar_kanji: consulta la tabla `kanji`.
 *   - textos_recientes: temas ya publicados, para no repetirse.
 *   - validar_texto: valida un borrador (esquema zod + reglas del diario) y
 *     devuelve la lista de problemas.
 *   - publicar_texto: valida y guarda en `texts` (solo acepta borradores
 *     válidos); es el paso que cierra la tarea.
 *
 * El agente itera (consultar → redactar → validar → corregir) hasta que el
 * propio modelo considera el texto válido y lo publica, con un tope de pasos
 * (DAILY_TEXT_MAX_STEPS) y un fallback que acepta el JSON final directamente
 * por si el modelo no domina las herramientas.
 *
 * El nivel JLPT del texto se toma de DAILY_TEXT_JLPT_LEVEL (por defecto N4).
 * La deduplicación se basa en el prefijo del título (DAILY_TEXT_TITLE_PREFIX,
 * "Diario" por defecto): solo puede existir un texto diario por fecha.
 *
 * La lógica pura (config, prompt, herramientas, validación, bucle) está
 * separada de los efectos para poder testearla sin MySQL ni LLM.
 */

// ===== Tipos =====

export const JLPT_LEVELS = ["N5", "N4", "N3", "N2", "N1"] as const;
export type JlptLevel = (typeof JLPT_LEVELS)[number];

export interface NewsItem {
  title: string;
  url?: string;
}

export interface DailyTextConfig {
  level: JlptLevel;
  enabled: boolean;
  /** Hora local (0-23) a la que se genera el texto diario. */
  hour: number;
  /** Objetivo recomendado de caracteres japoneses del diálogo (informativo). */
  targetChars: number;
  /** Interlocutores recomendados (2-5, informativo; el esquema permite 1-5). */
  speakers: number;
  /** Tope de pasos del bucle agéntico (una vuelta por llamada al LLM). */
  maxSteps: number;
  newsUrl: string;
  /** Prefijo del título que marca los textos diarios (deduplicación). */
  titlePrefix: string;
  maxNewsItems: number;
}

export interface TextValidation {
  valid: boolean;
  /** Problemas que impiden publicar (esquema inválido). */
  issues: string[];
  /** Avisos de calidad que NO impiden publicar (longitud, interlocutores). */
  warnings: string[];
  stats: { chars: number; lines: number; speakers: number };
}

export interface PublishedInfo {
  publicado: boolean;
  id?: number;
  titulo?: string;
  issues?: string[];
}

export type GenerateResult =
  | { status: "created"; id?: number; title?: string; steps: number }
  | { status: "skipped"; reason: "already-generated" };

// ===== Configuración desde el entorno =====

// NHK cerró el JSON de News Web Easy tras JWT (news-list.json redirige a una
// API con missing_token); el RSS público de titulares es estable y sin auth.
export const DEFAULT_NEWS_URL = "https://www3.nhk.or.jp/rss/news/cat0.xml";

/** Parsea un nivel JLPT ("n4", "N4"...). Devuelve null si es inválido. */
export function parseJlptLevel(raw: string | undefined | null): JlptLevel | null {
  const value = String(raw ?? "").trim().toUpperCase();
  return (JLPT_LEVELS as readonly string[]).includes(value)
    ? (value as JlptLevel)
    : null;
}

export function readDailyTextConfig(
  env: NodeJS.ProcessEnv = process.env,
): DailyTextConfig {
  const level = parseJlptLevel(env.DAILY_TEXT_JLPT_LEVEL) ?? "N4";
  // OJO: `Number("")` es 0 y con `|| 0` una variable vacía (los compose la
  // propagan tal cual) fijaría medianoche en vez del default 8.
  const rawHour = env.DAILY_TEXT_HOUR ? Number(env.DAILY_TEXT_HOUR) : NaN;
  const hour = Number.isFinite(rawHour)
    ? Math.min(23, Math.max(0, Math.round(rawHour)))
    : 8;
  const targetChars = Math.max(
    100,
    Number(env.DAILY_TEXT_TARGET_CHARS ?? 500) || 500,
  );
  const speakers = Math.min(
    5,
    Math.max(2, Number(env.DAILY_TEXT_SPEAKERS ?? 3) || 3),
  );
  const maxSteps = Math.max(
    4,
    Number(env.DAILY_TEXT_MAX_STEPS ?? 12) || 12,
  );
  return {
    level,
    enabled: (env.DAILY_TEXT_ENABLED ?? "true").toLowerCase() !== "false",
    hour,
    targetChars,
    speakers,
    maxSteps,
    newsUrl: env.DAILY_TEXT_NEWS_URL || DEFAULT_NEWS_URL,
    titlePrefix: env.DAILY_TEXT_TITLE_PREFIX || "Diario",
    maxNewsItems: 5,
  };
}

// ===== Utilidades puras =====

export function clampInt(
  raw: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Cuenta los caracteres japoneses (kana + kanji) de un contenido: sirve para
 * el informe de longitud del validador y para los logs.
 */
export function countJapaneseChars(content: TextContent): number {
  const isJapanese = (ch: string) => {
    const code = ch.codePointAt(0) ?? 0;
    return (
      (code >= 0x3040 && code <= 0x30ff) || // hiragana + katakana
      (code >= 0x3400 && code <= 0x4dbf) || // CJK extensión A
      (code >= 0x4e00 && code <= 0x9fff) || // CJK unificado
      code === 0x3005 || // 々
      code === 0x30fc // ー
    );
  };
  let count = 0;
  for (const line of content.lines) {
    for (const ch of line.kanji) if (isJapanese(ch)) count++;
    for (const ch of line.hiragana) if (isJapanese(ch)) count++;
  }
  return count;
}

/**
 * Extrae el objeto JSON de una respuesta del LLM: tolera bloques markdown,
 * razonamiento previo ("thinking") y texto alrededor del JSON. Se usa en el
 * fallback de modelos que no saben (o no quieren) usar herramientas.
 */
export function extractJson(raw: string): unknown {
  const text = String(raw ?? "")
    .replace(/```(?:json)?/gi, "")
    .trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("La respuesta del modelo no contiene un objeto JSON");
  }
  return JSON.parse(text.slice(start, end + 1));
}

/** Quita etiquetas (ruby/rt) y espacios de un titular. */
const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Decodifica las entidades XML básicas y numéricas de un titular. */
/**
 * Convierte un code point numérico en su carácter, descartando los inválidos
 * en XML: fuera del rango Unicode (p. ej. &#99999999;), surrogates sueltos
 * (&#xD800;) y NUL (&#0;). String.fromCodePoint lanzaría RangeError con los
 * primeros y abortaría el parseo del feed entero; devolver "" los ignora
 * (misma estrategia que decodeEntities en lesson-content.ts).
 */
function safeFromCodePoint(code: number): string {
  return Number.isInteger(code) &&
    code >= 0x1 &&
    code <= 0x10ffff &&
    !(code >= 0xd800 && code <= 0xdfff)
    ? String.fromCodePoint(code)
    : "";
}

export function decodeXmlEntities(s: string): string {
  return String(s ?? "")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) =>
      safeFromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) => safeFromCodePoint(parseInt(dec, 10)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_m, name: string) => XML_ENTITIES[name]);
}

export function cleanNewsTitle(raw: string): string {
  // La decodificación va AL FINAL: un titular con "&lt;algo&gt;" no debe
  // perderse al quitar etiquetas.
  return decodeXmlEntities(
    String(raw ?? "")
      .replace(/<rt>[\s\S]*?<\/rt>/gi, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

/**
 * Parseo tolerante del listado de NHK News Web Easy. El formato exacto ha
 * cambiado varias veces (objeto por fecha, array de {key, value}...), así que
 * se recorren todas las ramas buscando objetos con titular.
 */
export function parseNewsTitles(data: unknown, max = 5): NewsItem[] {
  const out: NewsItem[] = [];
  const visit = (node: unknown): void => {
    if (out.length >= max) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node && typeof node === "object") {
      const obj = node as Record<string, any>;
      const title = cleanNewsTitle(obj.title ?? "");
      if (title) {
        const id = typeof obj.news_id === "string" ? obj.news_id : "";
        out.push({
          title,
          url: id
            ? `https://www3.nhk.or.jp/news/easy/${id}/${id}.html`
            : undefined,
        });
      }
      for (const value of Object.values(obj)) visit(value);
    }
  };
  visit(data);
  return out.slice(0, max);
}

/** Extrae el contenido de la primera etiqueta <tag> del segmento. */
function extractTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? m[1].trim() : "";
}

/**
 * Sustituye el contenido de los bloques CDATA por su equivalente escapado
 * (& < >), igual que haría un parser XML al tratarlo como texto. Así el
 * split de parseRssTitles no ve etiquetas falsas dentro de CDATA (p. ej.
 * <description><![CDATA[<item>...]]></description>). La decodificación de
 * entidades al extraer el titular (cleanNewsTitle) restaura el texto.
 */
function maskCdata(xml: string): string {
  return xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, content: string) =>
    content.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  );
}

/**
 * Parsea un feed RSS 2.0/Atom mínimo: titular y enlace de cada item.
 *
 * Trocea por etiquetas de apertura en vez de emparejar cierres: tolera items
 * autocerrados (<item/>), feeds truncados (último item sin </item>) y varios
 * <channel>. Un segmento sin <title> se descarta (p. ej. <item/>).
 */
export function parseRssTitles(xml: string, max = 5): NewsItem[] {
  const out: NewsItem[] = [];
  // (?=[\s/>]) evita falsos positivos tipo <itemizedlist>; el cierre </item>
  // no cuadra porque tras "<" viene "/".
  const parts = maskCdata(String(xml ?? "")).split(/<(?:item|entry)(?=[\s/>])/gi);
  for (let i = 1; i < parts.length && out.length < max; i++) {
    const title = cleanNewsTitle(extractTag(parts[i], "title"));
    if (!title) continue;
    const link = cleanNewsTitle(extractTag(parts[i], "link"));
    out.push({ title, url: link || undefined });
  }
  return out;
}

/**
 * Elige el parser según el formato de la respuesta: XML (RSS/Atom) o JSON.
 *
 * axios devuelve string para XML y objeto para JSON; la detección busca las
 * etiquetas del feed EN EL CONTENIDO (no solo al principio), así que tolera
 * comentarios, <!DOCTYPE> o BOM antes del <rss>. Un JSON que llegue como
 * string (content-type no JSON) se parsea antes de recorrerlo.
 */
export function parseNewsResponse(data: unknown, max = 5): NewsItem[] {
  if (typeof data === "string" && /<(rss|feed|channel|item)[\s/>]/i.test(data)) {
    const items = parseRssTitles(data, max);
    if (items.length) return items;
  }
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return parseNewsTitles(JSON.parse(trimmed), max);
      } catch {
        return [];
      }
    }
    return [];
  }
  return parseNewsTitles(data, max);
}

/** Descarga los titulares del día. Nunca lanza: devuelve [] si falla. */
export async function fetchNewsTitles(
  url: string,
  max = 5,
  timeoutMs = 10_000,
): Promise<NewsItem[]> {
  try {
    const response = await axios.get(url, {
      timeout: timeoutMs,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; jp-flashcards-daily-text/1.0)",
        Accept: "application/json, application/rss+xml, application/xml, text/xml, */*",
      },
    });
    const titles = parseNewsResponse(response.data, max);
    if (!titles.length) {
      console.warn(`[daily-text] La fuente de noticias no devolvió titulares: ${url}`);
    }
    return titles;
  } catch (err: any) {
    console.warn(
      `[daily-text] No se pudieron consultar noticias (${err?.code || err?.message}): el agente elegirá tema libre`,
    );
    return [];
  }
}

/** Etiqueta de fecha local YYYY-MM-DD para título y logs. */
export function dateLabel(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// ===== Validación de borradores =====

/** Voces TTS japonesas por defecto, por número de interlocutor. */
export const DEFAULT_TEXT_VOICES: Record<string, string> = {
  "1": "Kyoko",
  "2": "Otoya",
  "3": "Mei-Ja",
  "4": "Sayaka",
  "5": "Ichiro",
};

/**
 * Valida un borrador del texto diario.
 *
 *   - issues: errores duros (esquema del texto inválido) → no se publica.
 *   - warnings: calidad (longitud respecto al objetivo, nº de interlocutores)
 *     → se informan al modelo pero no bloquean, porque no hay límite estricto
 *     de longitud; el objetivo es ~DAILY_TEXT_TARGET_CHARS.
 */
export function validateDailyDraft(
  input: unknown,
  cfg: DailyTextConfig,
): TextValidation {
  const issues: string[] = [];
  const warnings: string[] = [];
  let chars = 0;
  let lines = 0;
  let speakerCount = 0;

  const parsed = TextCreateSchema.safeParse({
    title: (input as any)?.title ?? "",
    description: (input as any)?.description ?? "",
    content: (input as any)?.content,
  });
  if (!parsed.success) {
    for (const [field, msgs] of Object.entries(parsed.error.flatten().fieldErrors)) {
      for (const msg of msgs ?? []) issues.push(`${field}: ${msg}`);
    }
  } else {
    const content = parsed.data.content;
    lines = content.lines.length;
    chars = countJapaneseChars(content);
    const speakers = [...new Set(content.lines.map((l) => l.speaker))].sort(
      (a, b) => a - b,
    );
    speakerCount = speakers.length;
    if (speakerCount !== cfg.speakers) {
      warnings.push(
        `Se pidieron ${cfg.speakers} interlocutores y hay ${speakerCount}`,
      );
    }
    const min = Math.round(cfg.targetChars * 0.4);
    const max = Math.round(cfg.targetChars * 1.6);
    if (chars < min) {
      warnings.push(
        `Corto: ${chars} caracteres japoneses (objetivo ~${cfg.targetChars})`,
      );
    } else if (chars > max) {
      warnings.push(
        `Largo: ${chars} caracteres japoneses (objetivo ~${cfg.targetChars})`,
      );
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    warnings,
    stats: { chars, lines, speakers: speakerCount },
  };
}

/**
 * Convierte un borrador en el registro final de `texts`: completa las voces
 * TTS que falten con las voces japonesas por defecto y aplica el prefijo/
 * marcador del texto diario (título "Diario YYYY-MM-DD · ...").
 */
export function buildGeneratedText(
  parsed: unknown,
  opts: { level: JlptLevel; titlePrefix: string; dateLabel: string },
): { title: string; description: string; content: TextContent } {
  const obj = (parsed ?? {}) as Record<string, any>;

  const content: TextContent = TextContentSchema.parse(obj.content);
  const speakers = [...new Set(content.lines.map((l) => l.speaker))].sort(
    (a, b) => a - b,
  );

  // Voces: se respetan las que trae el modelo y se completan las que falten.
  const voices: Record<string, string> = { ...content.voices };
  for (const speaker of speakers) {
    const key = String(speaker);
    if (!voices[key]) voices[key] = DEFAULT_TEXT_VOICES[key] ?? "Kyoko";
  }
  const names = { ...content.names };

  const llmTitle = String(obj.title ?? "").trim();
  const fullTitle = `${opts.titlePrefix} ${opts.dateLabel} · ${llmTitle || "Texto del día"}`;
  const theme = String(obj.description ?? "").trim();
  const description =
    `Texto diario generado automáticamente (JLPT ${opts.level}). Tema: ${theme || "tema libre"}`.slice(
      0,
      1000,
    );

  const draft = {
    title: fullTitle.slice(0, 200),
    description,
    content: { lines: content.lines, voices, names },
  };
  // El resultado final debe cumplir el mismo contrato que la API de textos.
  return TextCreateSchema.parse(draft);
}

// ===== Herramientas del agente =====

interface WordRow {
  kanji: string;
  reading: string | null;
  translation: string;
}

interface KanjiRow {
  kanji: string;
  onyomi: string | null;
  kunyomi: string | null;
  translation: string;
}

/** Filtros de la búsqueda de vocabulario (compartidos por COUNT y SELECT). */
function buildVocabFilter(args: Record<string, unknown>): {
  where: string;
  params: unknown[];
} {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (typeof args.busqueda === "string" && args.busqueda.trim()) {
    conds.push("(kanji LIKE ? OR reading LIKE ? OR translation LIKE ?)");
    const like = `%${args.busqueda.trim()}%`;
    params.push(like, like, like);
  }
  if (args.con_kanji === true) conds.push("kanji RLIKE '[一-龯]'");
  return { where: conds.length ? `WHERE ${conds.join(" AND ")}` : "", params };
}

/**
 * Consulta de vocabulario.
 *
 * ORDER BY RAND() obliga a MySQL a un full scan + sort de toda la tabla en
 * cada llamada del agente; el muestreo aleatorio se resuelve con un OFFSET
 * aleatorio sobre COUNT (ver buscar_vocabulario), así que aquí se ordena por
 * id y, si se da randomOffset, se salta hasta él.
 */
export function buildVocabQuery(
  args: Record<string, unknown>,
  randomOffset?: number,
): { sql: string; params: unknown[] } {
  const limite = clampInt(args.limite, 1, 30, 10);
  const { where, params } = buildVocabFilter(args);
  const offset =
    randomOffset != null && Number.isFinite(randomOffset) && randomOffset > 0
      ? Math.floor(randomOffset)
      : 0;
  return {
    sql: `SELECT kanji, reading, translation FROM words ${where} ORDER BY id LIMIT ${limite}${offset ? ` OFFSET ${offset}` : ""}`,
    params,
  };
}

/** Offset aleatorio para muestrear sin RAND(): 0..max(0, total-limite). */
export function randomOffsetFor(total: number, limite: number): number {
  const t = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  if (t <= limite) return 0;
  return Math.floor(Math.random() * (t - limite));
}

/** Filtros de la búsqueda de kanji (compartidos por COUNT y SELECT). */
function buildKanjiFilter(args: Record<string, unknown>): {
  where: string;
  params: unknown[];
} {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (typeof args.busqueda === "string" && args.busqueda.trim()) {
    conds.push(
      "(kanji LIKE ? OR onyomi LIKE ? OR kunyomi LIKE ? OR translation LIKE ?)",
    );
    const like = `%${args.busqueda.trim()}%`;
    params.push(like, like, like, like);
  }
  return { where: conds.length ? `WHERE ${conds.join(" AND ")}` : "", params };
}

/** Consulta de kanji; mismo razonamiento anti-RAND() que buildVocabQuery. */
export function buildKanjiQuery(
  args: Record<string, unknown>,
  randomOffset?: number,
): { sql: string; params: unknown[] } {
  const limite = clampInt(args.limite, 1, 30, 10);
  const { where, params } = buildKanjiFilter(args);
  const offset =
    randomOffset != null && Number.isFinite(randomOffset) && randomOffset > 0
      ? Math.floor(randomOffset)
      : 0;
  return {
    sql: `SELECT kanji, onyomi, kunyomi, translation FROM kanji ${where} ORDER BY id LIMIT ${limite}${offset ? ` OFFSET ${offset}` : ""}`,
    params,
  };
}

/** Definición de las herramientas, en formato de tool calling (OpenAI). */
export const DAILY_TEXT_TOOLS: LlmToolDef[] = [
  {
    type: "function",
    function: {
      name: "consultar_noticias",
      description:
        "Devuelve los titulares de hoy de NHK (noticias japonesas). Úsala para elegir el tema del día; si la lista viene vacía, elige tú un tema de actualidad o cotidiano.",
      parameters: {
        type: "object",
        properties: {
          limite: { type: "integer", description: "Nº de titulares (1-8)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_vocabulario",
      description:
        "Busca palabras en el vocabulario real de la app (tabla words). Devuelve kanji, lectura y traducción al español. Úsala para elegir el vocabulario del texto y NO inventar palabras.",
      parameters: {
        type: "object",
        properties: {
          busqueda: { type: "string", description: "Texto a buscar (japonés o español)" },
          con_kanji: { type: "boolean", description: "Solo palabras que contengan kanji" },
          aleatorio: { type: "boolean", description: "Muestra aleatoria en vez de las más recientes" },
          limite: { type: "integer", description: "Nº máximo de palabras (1-30)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_kanji",
      description:
        "Busca kanji en el modelo de datos de la app (tabla kanji). Devuelve carácter, lecturas on'yomi/kun'yomi y significado.",
      parameters: {
        type: "object",
        properties: {
          busqueda: { type: "string", description: "Texto a buscar (carácter, lectura o significado)" },
          aleatorio: { type: "boolean", description: "Muestra aleatoria en vez de las más recientes" },
          limite: { type: "integer", description: "Nº máximo de kanji (1-30)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "textos_recientes",
      description:
        "Devuelve los títulos y temas de los últimos textos publicados, para no repetir temas ya tratados.",
      parameters: {
        type: "object",
        properties: {
          limite: { type: "integer", description: "Nº de textos (1-10)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "validar_texto",
      description:
        "Valida un borrador del texto diario contra el esquema de la sección Textos y las reglas del diario. Devuelve valid (bool), issues (errores que impiden publicar), warnings (avisos de calidad) y stats (caracteres japoneses, líneas, interlocutores). Itera hasta obtener valid=true.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Título del texto (en español)" },
          description: { type: "string", description: "Resumen del tema (en español, una frase)" },
          content: {
            type: "object",
            description:
              'Contenido del diálogo: {"lines": [{"speaker": 1, "kanji": "...", "hiragana": "...", "spanish": "..."}], "voices": {"1": "Kyoko"}, "names": {"1": "Yuki"}}',
          },
        },
        required: ["title", "description", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "publicar_texto",
      description:
        "Publica el texto diario en la sección Textos. Solo acepta borradores válidos (misma validación que validar_texto). Es el ÚLTIMO paso: termina la tarea.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Título del texto (en español)" },
          description: { type: "string", description: "Resumen del tema (en español, una frase)" },
          content: {
            type: "object",
            description:
              'Contenido del diálogo: {"lines": [{"speaker": 1, "kanji": "...", "hiragana": "...", "spanish": "..."}], "voices": {"1": "Kyoko"}, "names": {"1": "Yuki"}}',
          },
        },
        required: ["title", "description", "content"],
      },
    },
  },
];

export interface DailyToolContext {
  db: Db;
  cfg: DailyTextConfig;
  now: Date;
}

export type DailyToolFn = (args: Record<string, unknown>) => Promise<unknown>;

/** Publica un borrador si es válido: valida, completa voces, inserta en BD. */
async function publishDraft(
  ctx: DailyToolContext,
  args: Record<string, unknown>,
): Promise<PublishedInfo> {
  const validation = validateDailyDraft(args, ctx.cfg);
  if (!validation.valid) {
    return { publicado: false, issues: validation.issues };
  }
  const draft = buildGeneratedText(args, {
    level: ctx.cfg.level,
    titlePrefix: ctx.cfg.titlePrefix,
    dateLabel: dateLabel(ctx.now),
  });
  const info = await run(
    ctx.db,
    "INSERT INTO texts (title, description, content) VALUES (?, ?, ?)",
    [draft.title, draft.description, serializeContent(draft.content)],
  );
  return { publicado: true, id: info.lastInsertRowid, titulo: draft.title };
}

/** Último recurso: el modelo devolvió el JSON final sin usar herramientas.
 *
 * Solo el fallo de PARSEO se trata como borrador inválido; los errores al
 * publicar (p. ej. BD caída) se propagan: son fallos de infraestructura y no
 * deben enmascararse como «borrador inválido» ni provocar reintentos ciegos.
 */
async function tryDirectPublish(
  ctx: DailyToolContext,
  content: string,
): Promise<PublishedInfo> {
  let obj: unknown;
  try {
    obj = extractJson(content);
  } catch {
    return { publicado: false };
  }
  return await publishDraft(ctx, obj as Record<string, unknown>);
}

/**
 * Ejecutores de las herramientas, ligados al modelo de datos real.
 *
 * Las herramientas de consulta (y validar_texto) no lanzan: los errores se
 * devuelven como resultado para que el agente los corrija. publicar_texto
 * es la excepción deliberada: sus fallos de infraestructura (BD caída) se
 * propagan y abortan la ejecución (ver el bucle de runDailyTextAgent);
 * solo los borradores inválidos ({publicado: false, issues}) se realimentan
 * al modelo.
 */
export function createDailyTextTools(
  ctx: DailyToolContext,
): Record<string, DailyToolFn> {
  let newsCache: NewsItem[] | null = null;
  return {
    consultar_noticias: async (args) => {
      const limite = clampInt(args.limite, 1, 8, ctx.cfg.maxNewsItems);
      if (!newsCache) newsCache = await fetchNewsTitles(ctx.cfg.newsUrl, 20);
      return { noticias: newsCache.slice(0, limite) };
    },
    buscar_vocabulario: async (args) => {
      const limite = clampInt(args.limite, 1, 30, 10);
      if (args.aleatorio === true) {
        // Muestreo barato: COUNT con los mismos filtros + OFFSET aleatorio
        // (ORDER BY RAND() haría un full scan + sort en cada llamada).
        // OJO: el OFFSET cuenta filas del RESULTADO ordenado, no valores de
        // id, así que los huecos en los ids son irrelevantes; el reintento
        // con OFFSET 0 solo cubre borrados concurrentes entre COUNT y SELECT.
        const { where, params: countParams } = buildVocabFilter(args);
        const countRows = await all<{ n: number }[]>(
          ctx.db,
          `SELECT COUNT(*) AS n FROM words ${where}`,
          countParams,
        );
        const offset = randomOffsetFor(Number(countRows[0]?.n ?? 0), limite);
        const { sql, params } = buildVocabQuery(args, offset);
        const palabras = await all<WordRow[]>(ctx.db, sql, params);
        // Con OFFSET sobre el resultado (no sobre ids) no puede haber listas
        // vacías por huecos de id; el único caso posible es que se hayan
        // borrado filas entre el COUNT y el SELECT: reintentamos desde el
        // principio para no dejar al agente sin vocabulario.
        if (palabras.length === 0 && offset > 0) {
          const retry = buildVocabQuery(args, 0);
          return {
            palabras: await all<WordRow[]>(ctx.db, retry.sql, retry.params),
          };
        }
        return { palabras };
      }
      const { sql, params } = buildVocabQuery(args);
      return { palabras: await all<WordRow[]>(ctx.db, sql, params) };
    },
    buscar_kanji: async (args) => {
      const limite = clampInt(args.limite, 1, 30, 10);
      if (args.aleatorio === true) {
        // Mismas notas que en buscar_vocabulario: OFFSET sobre el resultado
        // (no ids) y reintento con OFFSET 0 ante borrados concurrentes.
        const { where, params: countParams } = buildKanjiFilter(args);
        const countRows = await all<{ n: number }[]>(
          ctx.db,
          `SELECT COUNT(*) AS n FROM kanji ${where}`,
          countParams,
        );
        const offset = randomOffsetFor(Number(countRows[0]?.n ?? 0), limite);
        const { sql, params } = buildKanjiQuery(args, offset);
        const kanjis = await all<KanjiRow[]>(ctx.db, sql, params);
        if (kanjis.length === 0 && offset > 0) {
          const retry = buildKanjiQuery(args, 0);
          return {
            kanjis: await all<KanjiRow[]>(ctx.db, retry.sql, retry.params),
          };
        }
        return { kanjis };
      }
      const { sql, params } = buildKanjiQuery(args);
      return { kanjis: await all<KanjiRow[]>(ctx.db, sql, params) };
    },
    textos_recientes: async (args) => {
      const limite = clampInt(args.limite, 1, 10, 5);
      const textos = await all<
        { id: number; title: string; description: string }[]
      >(ctx.db, `SELECT id, title, description FROM texts ORDER BY id DESC LIMIT ${limite}`);
      return { textos };
    },
    validar_texto: async (args) => validateDailyDraft(args, ctx.cfg),
    publicar_texto: async (args) => publishDraft(ctx, args),
  };
}

// ===== Prompt del agente =====

export function buildAgentMessages(
  cfg: DailyTextConfig,
  today: string,
): LlmMessage[] {
  const system = [
    "Eres el editor diario de la sección «Textos» de JP Flashcards: cada día publicas UN diálogo breve en japonés, hablado por varios interlocutores, sobre un tema de actualidad.",
    "",
    "Tienes HERRAMIENTAS para consultar el modelo de datos real de la app. Úsalas; no inventes vocabulario ni kanji que no existan en la base de datos.",
    "",
    "Flujo de trabajo obligatorio:",
    "1. consultar_noticias y elige UN titular como tema del día (si no hay, elige un tema de actualidad o cotidiano).",
    "2. buscar_vocabulario (con_kanji=true, aleatorio=true, y más consultas si quieres afinar por el tema) y buscar_kanji para elegir las palabras y kanji que integrarás NATURALMENTE en el diálogo.",
    "3. Escribe el borrador (título y descripción en español; líneas del diálogo en japonés con su lectura en hiragana y su traducción al español) y compruébalo con validar_texto.",
    "4. Corrige los issues que devuelva la validación y repite hasta obtener valid=true.",
    "5. Guarda el resultado con publicar_texto. Es el último paso y cierra la tarea.",
    "",
    "Reglas del texto:",
    `- Nivel JLPT ${cfg.level}: vocabulario y gramática apropiados para ese nivel.`,
    `- Longitud recomendada del japonés (kanji + hiragana, sin traducciones): ~${cfg.targetChars} caracteres. No hay límite estricto, pero no te desvíes mucho.`,
    `- ${cfg.speakers} interlocutores (speaker 1..${cfg.speakers}), con nombres japoneses (names) y voces TTS japonesas reales (voices: Kyoko, Otoya, Mei-Ja, Sayaka, Ichiro).`,
    '- Cada línea: {"speaker": 1, "kanji": "japonés escrito", "hiragana": "lectura completa de la línea", "spanish": "traducción al español"}.',
    "- Integra el vocabulario y kanji consultados en contexto; no los listes ni los definas.",
    "- Antes de publicar, puedes usar textos_recientes para no repetir tema.",
    "",
    "Trabaja con las herramientas paso a paso y publica en cuanto el borrador sea válido.",
  ].join("\n");

  const user = [
    `Fecha de hoy: ${today}.`,
    "Genera el texto diario de hoy siguiendo el flujo de trabajo. Empieza consultando las noticias.",
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

// ===== Bucle agéntico =====

function toAssistantToolCalls(
  toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[],
): unknown[] {
  return toolCalls.map((tc) => ({
    id: tc.id,
    type: "function",
    function: {
      name: tc.name,
      arguments:
        typeof tc.arguments === "string"
          ? tc.arguments
          : JSON.stringify(tc.arguments ?? {}),
    },
  }));
}

async function executeToolCall(
  tools: Record<string, DailyToolFn>,
  call: { id: string; name: string; arguments: Record<string, unknown> },
): Promise<unknown> {
  const fn = tools[call.name];
  if (!fn) {
    return {
      ok: false,
      error: `Herramienta desconocida: ${call.name}. Herramientas disponibles: ${Object.keys(tools).join(", ")}`,
    };
  }
  // Sin try/catch: los errores de infraestructura (p. ej. BD caída al
  // publicar) se propagan al bucle, que decide según la herramienta.
  return await fn(call.arguments ?? {});
}

export interface AgentRunOptions {
  db: Db;
  /** Función de chat con herramientas (callLLMWithTools); inyectable en tests. */
  chat: LlmChatFn;
  cfg: DailyTextConfig;
  now?: Date;
  /** Herramientas; por defecto las reales contra la BD. Inyectable en tests. */
  tools?: Record<string, DailyToolFn>;
}

export interface AgentRunResult {
  status: "published";
  id?: number;
  title?: string;
  steps: number;
}

/**
 * Bucle del agente: llamada → tool calls → resultados → ... hasta que el
 * modelo publica el texto (o se agotan los pasos; entonces se intenta publicar
 * el último JSON devuelto como fallback).
 */
export async function runDailyTextAgent(
  opts: AgentRunOptions,
): Promise<AgentRunResult> {
  const ctx: DailyToolContext = {
    db: opts.db,
    cfg: opts.cfg,
    now: opts.now ?? new Date(),
  };
  const tools = opts.tools ?? createDailyTextTools(ctx);
  const messages: LlmMessage[] = buildAgentMessages(opts.cfg, dateLabel(ctx.now));

  const llmOptions = { temperature: 0.8, num_ctx: 8192, max_tokens: 4000 };
  let lastContent = "";

  for (let step = 1; step <= opts.cfg.maxSteps; step++) {
    const response = await opts.chat(messages, DAILY_TEXT_TOOLS, llmOptions);
    lastContent = response.content ?? "";

    if (!response.toolCalls.length) {
      // El modelo no llamó a ninguna herramienta: ¿trajo el JSON final?
      console.log(
        `[daily-text] Paso ${step}/${opts.cfg.maxSteps}: respuesta sin tool calls (${lastContent.length} chars)`,
      );
      const direct = await tryDirectPublish(ctx, lastContent);
      if (direct.publicado) {
        console.log(`[daily-text] Publicado por fallback JSON directo (paso ${step})`);
        return { status: "published", id: direct.id, title: direct.titulo, steps: step };
      }
      messages.push({ role: "assistant", content: lastContent.slice(0, 4000) });
      messages.push({
        role: "user",
        content:
          "No has usado ninguna herramienta. Usa validar_texto para comprobar tu borrador y publicar_texto para guardarlo cuando sea válido (es el último paso).",
      });
      continue;
    }

    // Eco del assistant con sus tool_calls (necesario para correlacionar
    // las respuestas role:"tool" en los proveedores OpenAI-compatibles).
    console.log(
      `[daily-text] Paso ${step}/${opts.cfg.maxSteps}: tools=${response.toolCalls.map((c) => c.name).join(", ")}`,
    );
    messages.push({
      role: "assistant",
      content: lastContent,
      tool_calls: toAssistantToolCalls(response.toolCalls),
    });

    let published: PublishedInfo | null = null;
    for (const call of response.toolCalls) {
      let result: unknown;
      try {
        result = await executeToolCall(tools, call);
      } catch (err: any) {
        // publicar_texto es el paso de cierre: un fallo de infraestructura
        // (BD caída) debe abortar la ejecución, no realimentar al modelo para
        // que siga iterando. En el resto de herramientas el error se devuelve
        // como resultado para que el agente lo corrija.
        if (call.name === "publicar_texto") throw err;
        result = { ok: false, error: err?.message || String(err) };
      }
      if (call.name === "publicar_texto") {
        const info = result as PublishedInfo;
        if (info?.publicado) published = info;
        else {
          console.warn(
            `[daily-text] publicar_texto rechazado: ${(info?.issues ?? []).join("; ")}`,
          );
        }
      }
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify(result).slice(0, 8000),
      });
      // Publicado: cortocircuitar el turno. Si el modelo emitió varias
      // publicar_texto seguidas, no se ejecutan las demás (duplicados).
      if (published) break;
    }

    if (published) {
      console.log(`[daily-text] Texto publicado (paso ${step}): ${published.titulo}`);
      return { status: "published", id: published.id, title: published.titulo, steps: step };
    }
  }

  // Pasos agotados: último intento con el último contenido devuelto.
  const direct = await tryDirectPublish(ctx, lastContent);
  if (direct.publicado) {
    console.log("[daily-text] Publicado por fallback JSON tras agotar pasos");
    return { status: "published", id: direct.id, title: direct.titulo, steps: opts.cfg.maxSteps };
  }
  throw new Error(
    `El agente no publicó el texto tras ${opts.cfg.maxSteps} pasos`,
  );
}

// ===== Orquestación (scheduler + endpoint) =====

/** ¿Ya existe el texto diario de `today`? Se filtra por el marcador completo
 * del título ("Prefijo YYYY-MM-DD…"), calculado en la zona local de Node; no
 * se usa CURDATE() porque la zona de la sesión MySQL puede no coincidir con
 * la del proceso (el pool configura timezone: "Z"). */
export async function dailyTextAlreadyGenerated(
  db: SqlClient,
  titlePrefix: string,
  today: string = dateLabel(new Date()),
): Promise<boolean> {
  const rows = await all<{ id: number }[]>(
    db,
    "SELECT id FROM texts WHERE title LIKE ? LIMIT 1",
    [`${titlePrefix} ${today}%`],
  );
  return rows.length > 0;
}

// Cerrojo de generación: solo un agente a la vez por proceso. Scheduler y
// endpoint comparten esta instancia, así que ni el tick del scheduler ni dos
// peticiones admin simultáneas pueden lanzar agentes en paralelo.
let generationBusy = false;

export class DailyTextBusyError extends Error {
  constructor() {
    super("Ya hay una generación de texto diario en curso");
    this.name = "DailyTextBusyError";
  }
}

/** ¿Hay una generación en curso? El scheduler la usa para saltar su tick. */
export function isDailyTextRunning(): boolean {
  return generationBusy;
}

export interface GenerateDailyTextDeps {
  now?: Date;
  tools?: Record<string, DailyToolFn>;
}

/**
 * Genera (si toca) el texto diario: comprueba deduplicación y lanza el
 * agente. Serializado con el cerrojo de generación; lanza DailyTextBusyError
 * si ya hay una generación en curso, y propaga los fallos del agente.
 */
export async function generateDailyText(
  db: Db,
  chat: LlmChatFn,
  cfg: DailyTextConfig,
  deps: GenerateDailyTextDeps = {},
): Promise<GenerateResult> {
  if (generationBusy) throw new DailyTextBusyError();
  generationBusy = true;
  try {
    const now = deps.now ?? new Date();
    const today = dateLabel(now);
    if (await dailyTextAlreadyGenerated(db, cfg.titlePrefix, today)) {
      return { status: "skipped", reason: "already-generated" };
    }
    console.log(
      `[daily-text] Generando texto ${today} (JLPT ${cfg.level}, objetivo ${cfg.targetChars} caracteres, ${cfg.speakers} interlocutores, máx ${cfg.maxSteps} pasos)`,
    );
    const result = await runDailyTextAgent({
      db,
      chat,
      cfg,
      now,
      tools: deps.tools,
    });
    return {
      status: "created",
      id: result.id,
      title: result.title,
      steps: result.steps,
    };
  } finally {
    generationBusy = false;
  }
}

// ===== Scheduler =====

/**
 * Planificador interno: cada DAILY_TEXT_CHECK_INTERVAL_MIN minutos comprueba
 * si ya es la hora configurada y todavía no existe el texto de hoy. Tras un
 * fallo espera la mitad del intervalo antes de reintentar (evita tormentas de
 * llamadas al LLM), y la deduplicación por título/fecha evita duplicados si
 * el backend se reinicia.
 */
export function startDailyTextScheduler(opts: {
  db: Db;
  chat: LlmChatFn;
  config?: DailyTextConfig;
}): void {
  const cfg = opts.config ?? readDailyTextConfig();
  if (!cfg.enabled) {
    console.log("[daily-text] Generador diario desactivado (DAILY_TEXT_ENABLED=false)");
    return;
  }
  const intervalMin = Math.max(
    5,
    Number(process.env.DAILY_TEXT_CHECK_INTERVAL_MIN ?? 10) || 10,
  );
  let lastFailureAt = 0;
  const pauseMs = (intervalMin * 60_000) / 2;

  const check = async (): Promise<void> => {
    const now = new Date();
    if (now.getHours() < cfg.hour) return;
    if (Date.now() - lastFailureAt < pauseMs) return;
    // No solapar: si otra generación (scheduler o endpoint admin) sigue en
    // curso, se espera al siguiente tick. El cerrojo de generateDailyText
    // ya lo impediría, pero así no genera ruido de error.
    if (isDailyTextRunning()) return;
    try {
      if (
        await dailyTextAlreadyGenerated(opts.db, cfg.titlePrefix, dateLabel(now))
      ) {
        return;
      }
      const result = await generateDailyText(opts.db, opts.chat, cfg, { now });
      if (result.status === "created") {
        console.log(`[daily-text] Texto diario creado: ${result.title}`);
      }
    } catch (err: any) {
      lastFailureAt = Date.now();
      console.error(`[daily-text] Falló la generación diaria: ${err?.message}`);
    }
  };

  setInterval(() => {
    void check();
  }, intervalMin * 60_000).unref();

  console.log(
    `[daily-text] Scheduler activo: JLPT ${cfg.level}, a las ${String(cfg.hour).padStart(2, "0")}:00 (hora del servidor), objetivo ${cfg.targetChars} caracteres, revisión cada ${intervalMin} min`,
  );
}

// ===== Rutas =====

/** POST /api/texts/generate-daily → fuerza la generación del texto de hoy. */
export function createDailyTextRoutes(deps: {
  db: Db;
  chat: LlmChatFn;
}): Router {
  const router = Router();

  router.post(
    "/texts/generate-daily",
    requireRole("ADMIN"),
    asyncH(async (_req: Request, res: Response) => {
      const cfg = readDailyTextConfig();
      try {
        const result = await generateDailyText(deps.db, deps.chat, cfg);
        if (result.status === "skipped") {
          return res.status(409).json({
            error: "El texto diario de hoy ya fue generado",
            titlePrefix: cfg.titlePrefix,
          });
        }
        res.status(201).json({
          id: result.id,
          title: result.title,
          steps: result.steps,
        });
      } catch (err: any) {
        if (err instanceof DailyTextBusyError) {
          return res.status(409).json({ error: err.message });
        }
        console.error(`[daily-text] Error en generación manual: ${err?.message}`);
        res.status(502).json({
          error: err?.message || "Error generando el texto diario",
        });
      }
    }),
  );

  return router;
}
