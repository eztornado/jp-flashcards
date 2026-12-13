// Cargar variables de entorno ANTES que cualquier otro módulo.
// Debe ser el primer import (ver src/env.ts).
import "./env.js";
import express from "express";
import cors from "cors";
import fs from "fs";
import { z } from "zod";
import path from "path";
import { fileURLToPath } from "url";
import multer from "multer";
import * as XLSX from "xlsx";
import axios from "axios";
import dotenv from "dotenv";
import { createDb, ensureCoreSchema, exec, get, all, run, waitForDb, withTransaction, } from "./db.js";
import { asyncH } from "./async-handler.js";
import { authMiddleware, requireRole } from "./auth/middleware.js";
import { createAuthRoutes } from "./auth/routes.js";
import { ensureProgressSchema, createProgressRoutes } from "./progress.js";
import { createLevelsRoutes } from "./levels.js";
import { createTextsRoutes, ensureTextsSchema } from "./texts.js";
import { createSubscriptionRoutes, ensureSubscriptionSchema, requireEntitlement, } from "./subscriptions.js";
import { toRomaji } from "./lesson-content.js";
import { sendTablePdf } from "./exports/pdf.js";
import { sendAnkiDeck } from "./exports/anki.js";
import { sendLessonPdf } from "./exports/lesson-pdf.js";
// Las variables de entorno ya se cargaron en src/env.ts (primer import).
// Se mantiene una segunda carga relativa al cwd por compatibilidad con
// despliegues que arrancan desde otra ruta; no sobreescribe valores existentes.
dotenv.config();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Conexión MySQL (configurada con las variables MYSQL_*).
const db = createDb();
console.log(`[INFO] MySQL: ${process.env.MYSQL_HOST || "127.0.0.1"}:${process.env.MYSQL_PORT || 3306}/${process.env.MYSQL_DATABASE || "jp_flashcards"}`);
try {
    await waitForDb(db);
    await ensureCoreSchema(db);
    console.log("[INFO] Database connected successfully");
}
catch (error) {
    console.error("[ERROR] Failed to initialize database:", error);
    process.exit(1);
}
// Directorio de lecciones .html (soporte para Docker y local)
const LESSONS_PATH = process.env.LESSONS_PATH || path.resolve(__dirname, "..", "..", "html");
console.log(`[INFO] Lessons path: ${LESSONS_PATH}`);
// Progreso por usuario (SRS, estadísticas y lecciones).
await ensureProgressSchema(db);
// Suscripciones, prueba legacy y control de acceso.
await ensureSubscriptionSchema(db);
// Textos de diálogo con varios interlocutores y voces TTS.
await ensureTextsSchema(db);
// Configuración de zAI GLM
const ZAI_API_KEY = process.env.ZAI_API_KEY || "";
const ZAI_MODEL = process.env.ZAI_MODEL || "glm-4-flash";
// Modelo con visión (GLM-4V) para validar dibujos a mano alzada del quiz.
const ZAI_VISION_MODEL = process.env.ZAI_VISION_MODEL || "glm-4v-flash";
const ZAI_BASE_URL = "https://open.bigmodel.cn/api/paas/v4";
// Configuración de Ollama Local
const OLLAMA_HOST = process.env.OLLAMA_HOST || "";
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "llama3.1";
// Configuración de llama.cpp (servidor OpenAI-compatible)
// Tiene prioridad sobre Ollama si está configurado
const LLAMACPP_HOST = (process.env.LLAMACPP_HOST || "").replace(/\/$/, "");
const LLAMACPP_MODEL = process.env.LLAMACPP_MODEL || "gemma4:12b";
// Configuración del microservicio OCR (reigreengroup)
const OCR_BASE_URL = (process.env.OCR_BASE_URL || "https://ocr.reigreengroup.com").replace(/\/$/, "");
const OCR_API_KEY = process.env.OCR_API_KEY || "";
// Tipos de documento soportados por el microservicio.
// OJO: "general" y cualquier valor desconocido activan en el servicio un prompt
// orientado a facturas (CUPS/NIF/tarifa), por eso NO se usan para material de
// japonés. "scan" transcripta texto libre y "table" conserva tablas/markdown.
const OCR_SUPPORTED_DOC_TYPES = new Set([
    "general", "contrato", "table", "handwriting", "scan",
    "company_3", "company_5", "company_6", "company_10", "company_15",
    "company_17", "company_19", "company_24", "company_25", "company_26",
    "company_27", "company_28", "company_29",
    "tarifas_15", "tarifas_17", "tarifas_24", "auto_detect",
]);
const OCR_LESSON_DOC_TYPE = process.env.OCR_LESSON_DOC_TYPE || "scan";
const OCR_VOCAB_DOC_TYPE = process.env.OCR_VOCAB_DOC_TYPE || "table";
// Timeouts (ms). El OCR normal tarda 10-60 s por página; el LLM 60-120 s.
const OCR_TIMEOUT_MS = Number(process.env.OCR_TIMEOUT_MS || 300000);
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 600000);
const OLLAMA_CHAT_URL = OLLAMA_HOST
    ? `${OLLAMA_HOST.replace(/\/$/, '')}/api/chat`
    : "";
// Resuelve el identificador real del modelo en el servidor llama.cpp.
// El modelo puede estar cargado con un id tipo ruta ("/root/llama-models/gemma-4-...gguf"),
// así que consultamos /v1/models y buscamos el que coincida con LLAMACPP_MODEL
// por substring (ej: "gemma4:12b" -> gemma-4-12b...). Cacheamos el resultado.
let llamacppModelIdCache = null;
async function resolveLlamacppModel() {
    if (llamacppModelIdCache)
        return llamacppModelIdCache;
    try {
        const r = await axios.get(`${LLAMACPP_HOST}/v1/models`, { timeout: 10000 });
        const ids = (r.data?.data ?? r.data?.models ?? [])
            .map((m) => m.id || m.model || m.name)
            .filter((id) => typeof id === "string" && id.length > 0);
        const wanted = LLAMACPP_MODEL.toLowerCase().replace(/[^a-z0-9]/g, "");
        const found = ids.find((id) => {
            const norm = id.toLowerCase().replace(/[^a-z0-9]/g, "");
            return norm.includes(wanted) || wanted.includes(norm);
        }) || ids[0];
        if (found) {
            console.log(`[llama.cpp] Modelo resuelto: ${found} (buscado: ${LLAMACPP_MODEL})`);
            llamacppModelIdCache = found;
            return found;
        }
    }
    catch (e) {
        console.warn("[llama.cpp] No se pudo listar modelos:", e?.message);
    }
    return LLAMACPP_MODEL;
}
// Función auxiliar para llamar al modelo de IA.
// El proveedor se resuelve AQUÍ (no en los puntos de llamada) según los env:
// prioridad llama.cpp > Ollama > zAI. zAI solo se usa si hay ZAI_API_KEY.
const activeProvider = LLAMACPP_HOST
    ? "llama.cpp"
    : OLLAMA_HOST
        ? "Ollama"
        : ZAI_API_KEY
            ? "zAI"
            : null;
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function isTimeoutError(err) {
    return (err?.code === "ECONNABORTED" ||
        err?.code === "ETIMEDOUT" ||
        /timeout of \d+ms exceeded/i.test(err?.message ?? ""));
}
// Texto legible de un error HTTP: "HTTP 500 (sin cuerpo)", "HTTP 503: no available server"...
function describeHttpError(err) {
    if (err?.response) {
        const data = err.response.data;
        const body = typeof data === "string" ? data : JSON.stringify(data ?? {});
        const trimmed = (body || "").trim();
        const suffix = trimmed && trimmed !== "{}" ? `: ${trimmed.slice(0, 300)}` : " (sin cuerpo)";
        return `HTTP ${err.response.status}${suffix}`;
    }
    const detail = [err?.code, err?.message].filter(Boolean).join(": ");
    return detail || String(err);
}
// Solo reintentamos fallos transitorios. Un timeout NO se reintenta: ya hemos
// esperado varios minutos y duplicarlo empeora la experiencia.
function isRetryableError(err) {
    if (err?.response) {
        const status = err.response.status;
        return status >= 500 || status === 429;
    }
    if (isTimeoutError(err))
        return false;
    return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH/i.test(String(err?.code ?? ""));
}
// Reintenta una llamada externa (el router de llama.cpp devuelve 500 sin cuerpo
// mientras recarga el modelo, y el OCR a veces responde 503 puntualmente).
async function withRetry(label, fn, attempts = 2, delayMs = 4000) {
    let lastError;
    for (let i = 1; i <= attempts; i++) {
        try {
            return await fn();
        }
        catch (err) {
            lastError = err;
            if (i === attempts || !isRetryableError(err))
                throw err;
            console.warn(`[${label}] Intento ${i}/${attempts} falló (${describeHttpError(err)}). Reintentando en ${delayMs * i} ms...`);
            await sleep(delayMs * i);
        }
    }
    throw lastError;
}
async function callLLM(messages, extraOptions) {
    if (!activeProvider) {
        throw new Error("Ningún modelo de IA está configurado: define LLAMACPP_HOST (llama.cpp), OLLAMA_HOST (Ollama) o ZAI_API_KEY (zAI) en el .env");
    }
    try {
        const isLlamacpp = activeProvider === "llama.cpp";
        const isOllama = activeProvider === "Ollama";
        if (isLlamacpp) {
            // Llamada a llama.cpp usando la API OpenAI-compatible /v1/chat/completions
            const llamacppModel = await resolveLlamacppModel();
            console.log("[llama.cpp Request] URL:", `${LLAMACPP_HOST}/v1/chat/completions`);
            console.log("[llama.cpp Request] Model:", llamacppModel);
            const response = await withRetry("llama.cpp", () => axios.post(`${LLAMACPP_HOST}/v1/chat/completions`, {
                model: llamacppModel,
                messages: messages.map((m) => ({ role: m.role, content: m.content })),
                stream: false,
                temperature: extraOptions?.temperature ?? 0.7,
                max_tokens: extraOptions?.max_tokens ?? 2048,
            }, {
                headers: { "Content-Type": "application/json" },
                timeout: LLM_TIMEOUT_MS,
                maxBodyLength: Infinity,
            }), 
            // El router recarga el modelo cuando otro cliente pide uno distinto:
            // 3 intentos cubren los reinicios típicos de ~20 s.
            3, 5000);
            console.log("[llama.cpp Response] Status:", response.status);
            const choice = response.data.choices?.[0];
            console.log("[llama.cpp Response] finish_reason:", choice?.finish_reason, "| reasoning chars:", choice?.message?.reasoning_content?.length ?? 0);
            // Los modelos "thinking" (como gemma4) pueden devolver el texto en
            // reasoning_content si agotan los tokens antes de emitir content.
            const reply = choice?.message?.content || "";
            if (!reply) {
                if (choice?.finish_reason === "length") {
                    throw new Error("El modelo agotó el límite de tokens antes de escribir la respuesta. " +
                        "Prueba con menos capturas o con un modelo sin razonamiento.");
                }
                if (choice?.message?.reasoning_content) {
                    throw new Error("El modelo solo devolvió razonamiento interno (reasoning_content) sin respuesta final. " +
                        "Prueba de nuevo o usa otro modelo.");
                }
                console.error("[llama.cpp Error] Empty response, full data:", JSON.stringify(response.data).slice(0, 1000));
                throw new Error("llama.cpp devolvió una respuesta vacía");
            }
            return reply;
        }
        if (isOllama) {
            // Llamada a Ollama usando /api/chat
            const ollamaMessages = messages.map((m) => ({
                role: m.role,
                content: m.content,
            }));
            console.log("[Ollama Request] URL:", OLLAMA_CHAT_URL);
            console.log("[Ollama Request] Model:", OLLAMA_MODEL);
            console.log("[Ollama Request] Messages:", ollamaMessages);
            const response = await axios.post(OLLAMA_CHAT_URL, {
                model: OLLAMA_MODEL,
                messages: ollamaMessages,
                stream: false,
                options: {
                    temperature: extraOptions?.temperature ?? 0.7,
                    top_p: 0.9,
                    ...(extraOptions?.num_ctx ? { num_ctx: extraOptions.num_ctx } : {}),
                },
            }, {
                headers: {
                    "Content-Type": "application/json",
                },
            });
            console.log("[Ollama Response] Status:", response.status);
            console.log("[Ollama Response] Data:", JSON.stringify(response.data, null, 2));
            const reply = response.data.message?.content || response.data.response || "";
            if (!reply) {
                console.error("[Ollama Error] Empty response, full data:", response.data);
                return "Lo siento, no pude generar una respuesta.";
            }
            return reply;
        }
        else {
            // zAI GLM (retrocompatibilidad, solo si ZAI_API_KEY está seteada)
            const response = await axios.post(`${ZAI_BASE_URL}/chat/completions`, {
                model: ZAI_MODEL,
                messages: messages,
                temperature: extraOptions?.temperature ?? 0.7,
                max_tokens: extraOptions?.max_tokens ?? 500,
                stream: false,
            }, {
                headers: {
                    Authorization: `Bearer ${ZAI_API_KEY}`,
                    "Content-Type": "application/json",
                },
            });
            return (response.data.choices[0]?.message?.content ||
                "Lo siento, no pude generar una respuesta.");
        }
    }
    catch (error) {
        // Errores propios (respuesta vacía, límite de tokens...): se propagan tal cual.
        if (!error?.response && !error?.code)
            throw error;
        const apiMessage = error.response?.data?.error?.message;
        const status = error.response?.status;
        const detail = describeHttpError(error);
        const targetHost = activeProvider === "llama.cpp"
            ? LLAMACPP_HOST
            : activeProvider === "Ollama"
                ? OLLAMA_HOST
                : ZAI_BASE_URL;
        let hint = "";
        if (!error.response) {
            hint = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH/i.test(detail)
                ? ` (¿es alcanzable ${targetHost} desde este servidor? ¿VPN/Netbird conectada?)`
                : "";
        }
        else if (status && status >= 500) {
            hint = " (el servidor del modelo puede estar cargando o reiniciándose; reintenta en unos segundos)";
        }
        console.error(`[LLM Error] ${activeProvider}: ${detail}${hint}`);
        throw new Error(apiMessage
            ? `${apiMessage} (${activeProvider}, HTTP ${status})`
            : `Error al comunicarse con el modelo de IA (${activeProvider}): ${detail}${hint}`);
    }
}
// Repara texto que llega doblemente codificado (UTF-8 interpretado como
// Latin-1). El microservicio OCR devuelve a veces cadenas tipo
// "æ\x9c¬èª\x9e" en lugar de "日本語"; reinterpretando los bytes se recupera.
function fixMojibake(text) {
    if (!text)
        return text;
    const mojibake = text.match(/[ÃÂâ][\u0080-\u00BF\u0152\u0153\u0160\u0161\u0178\u017D\u017E\u0192\u02C6\u02DC\u2013\u2014\u2018\u2019\u201A\u201C\u201D\u201E\u2020\u2021\u2022\u2026\u2030\u2039\u203A\u20AC\u2122]/g);
    if (!mojibake || mojibake.length < 2)
        return text;
    const repaired = Buffer.from(text, "latin1").toString("utf8");
    if (repaired.includes("\uFFFD"))
        return text;
    const countCjk = (s) => (s.match(/[\u3040-\u30FF\u4E00-\u9FFF]/g) || []).length;
    // Marcas típicas del mojibake: "ÃÂ" (2 bytes UTF-8), "ãâåæ" (3 bytes, japonés)
    const countMarks = (s) => (s.match(/[ÃÂãâåæ]/g) || []).length;
    const cjkBefore = countCjk(text);
    const cjkAfter = countCjk(repaired);
    const marksBefore = countMarks(text);
    const marksAfter = countMarks(repaired);
    // Aplicar si aparece japonés que antes no se veía, o si bajan las marcas rotas.
    if (cjkAfter > cjkBefore || (cjkAfter === cjkBefore && marksAfter < marksBefore)) {
        return repaired;
    }
    return text;
}
// Función auxiliar para llamar al microservicio OCR de Reigreengroup.
// Recibe el buffer del archivo (imagen o PDF) y devuelve el texto extraído (ocr_result).
// Usa el endpoint multipart /ocr/pdf: el endpoint JSON /ocr está roto en producción
// (su handler lee request_data.image pero el modelo OCRRequest define `file`).
// Comprobación rápida (cacheada 30 s) para no esperar 5 minutos si el OCR
// está caído: en ese caso fallamos en ~1 s con un mensaje claro.
let ocrHealthCache = { at: 0, ok: true };
async function ensureOCRServiceUp() {
    if (Date.now() - ocrHealthCache.at < 30000) {
        if (!ocrHealthCache.ok)
            throw new Error(ocrHealthCache.error);
        return;
    }
    try {
        await axios.get(`${OCR_BASE_URL}/ocr/health`, { timeout: 8000 });
        ocrHealthCache = { at: Date.now(), ok: true };
    }
    catch (err) {
        const message = `El servicio de OCR no está disponible (${describeHttpError(err)}). Comprueba ${OCR_BASE_URL}/ocr/health`;
        ocrHealthCache = { at: Date.now(), ok: false, error: message };
        throw new Error(message);
    }
}
async function callOCR(fileBuffer, docType = OCR_LESSON_DOC_TYPE, filename = "documento.pdf") {
    if (!OCR_API_KEY)
        throw new Error("El servicio OCR no está configurado (falta OCR_API_KEY)");
    // Nunca enviamos un doc_type desconocido: el servicio lo trataría con el
    // prompt de facturas y devolvería datos sin relación con el documento.
    if (!OCR_SUPPORTED_DOC_TYPES.has(docType)) {
        console.warn(`[OCR] doc_type no soportado "${docType}", usando "${OCR_LESSON_DOC_TYPE}"`);
        docType = OCR_LESSON_DOC_TYPE;
    }
    await ensureOCRServiceUp();
    console.log(`[OCR] POST ${OCR_BASE_URL}/ocr/pdf doc_type=${docType} file=${filename} (${fileBuffer.length} bytes)`);
    let response;
    try {
        const postToOCR = () => withRetry("OCR", () => {
            // FormData nuevo en cada intento: el body no es reutilizable de forma fiable.
            const form = new FormData();
            form.append("file", new Blob([new Uint8Array(fileBuffer)]), filename);
            form.append("doc_type", docType);
            return axios.post(`${OCR_BASE_URL}/ocr/pdf`, form, {
                headers: {
                    "X-API-Key": OCR_API_KEY,
                },
                timeout: OCR_TIMEOUT_MS,
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
            });
        });
        response = await postToOCR();
        // El OCR puede responder 200 con texto vacío cuando el modelo de visión
        // acaba de recargarse. Un segundo intento suele resolverlo.
        const first = typeof response.data?.ocr_result === "string" ? response.data.ocr_result.trim() : null;
        if (first === "") {
            console.warn(`[OCR] Respuesta vacía (modelo ${response.data?.model ?? "?"}, ${Math.round(response.data?.duration_ms ?? 0)} ms), reintentando en 3 s...`);
            await sleep(3000);
            response = await postToOCR();
        }
    }
    catch (err) {
        if (isTimeoutError(err)) {
            throw new Error(`El servicio de OCR no respondió en ${Math.round(OCR_TIMEOUT_MS / 1000)} s (${filename}). ` +
                "Puede estar saturado; reintenta en unos minutos o divide el documento.");
        }
        throw new Error(`Error al comunicarse con el OCR: ${describeHttpError(err)}`);
    }
    const rawResult = response.data?.ocr_result;
    if (typeof rawResult === "string" && rawResult.trim() === "") {
        const model = response.data?.model ? ` (modelo ${response.data.model})` : "";
        console.error("[OCR Error] Texto vacío:", JSON.stringify(response.data).slice(0, 500));
        throw new Error(`El OCR no extrajo texto${model}. Suele pasar cuando el modelo de visión está cargando; ` +
            "reintenta en unos segundos. Si persiste, comprueba el estado del modelo en /api/diagnostics.");
    }
    if (typeof rawResult !== "string") {
        console.error("[OCR Error] Unexpected response:", JSON.stringify(response.data).slice(0, 1000));
        throw new Error("El servicio OCR devolvió una respuesta inesperada (falta ocr_result)");
    }
    // Quitar NULs y reparar codificación antes de pasarlo al LLM
    const ocrResult = fixMojibake(rawResult.replace(/\u0000/g, "")).trim();
    console.log(`[OCR] OK ${filename}: ${ocrResult.length} caracteres`);
    return ocrResult;
}
// Extrae el primer bloque JSON válido del texto de respuesta del modelo
// (soporta ```json ... ```, texto antes/después, etc.)
function extractJson(text) {
    // Quitar fences de código
    const cleaned = text.replace(/```(?:json)?/gi, "").trim();
    try {
        return JSON.parse(cleaned);
    }
    catch { }
    // Buscar primer array u objeto balanceado
    for (const [open, close] of [
        ["[", "]"],
        ["{", "}"],
    ]) {
        const start = cleaned.indexOf(open);
        if (start === -1)
            continue;
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = start; i < cleaned.length; i++) {
            const ch = cleaned[i];
            if (escaped) {
                escaped = false;
                continue;
            }
            if (ch === "\\") {
                escaped = true;
                continue;
            }
            if (ch === '"')
                inString = !inString;
            if (inString)
                continue;
            if (ch === open)
                depth++;
            else if (ch === close) {
                depth--;
                if (depth === 0) {
                    const candidate = cleaned.slice(start, i + 1);
                    return JSON.parse(candidate);
                }
            }
        }
    }
    throw new Error("No se pudo extraer JSON válido de la respuesta del modelo");
}
// ===== Utilidades para la generación de lecciones en HTML =====
// Limpia la respuesta del modelo: quita fences de markdown y cualquier texto
// que haya antes del documento HTML.
function cleanHtmlResponse(text) {
    let s = (text || "").trim();
    s = s.replace(/^\s*```(?:html)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
    const start = s.search(/<!doctype\s+html|<html[\s>]/i);
    if (start > 0)
        s = s.slice(start);
    return s.trim();
}
function htmlStatus(html) {
    const lower = html.toLowerCase();
    return {
        hasHtml: lower.includes("<html"),
        hasClosingHtml: lower.includes("</html>"),
        hasBody: lower.includes("<body"),
        hasClosingBody: lower.includes("</body>"),
    };
}
// Cierra un documento truncado para que al menos sea renderizable y editable.
function closeHtmlDocument(html) {
    let out = html.trimEnd();
    if (!out.toLowerCase().includes("</body>"))
        out += "\n</body>";
    if (!out.toLowerCase().includes("</html>"))
        out += "\n</html>";
    return out;
}
// Comprueba si el texto parece el JSON de factura que devuelve el OCR cuando
// recibe un doc_type no soportado. Sirve como red de seguridad.
function looksLikeInvoiceJson(text) {
    return /"(cups|factura|potencias|tarifa)"\s*:/.test(text) || /datos de factura|factura de suministro/i.test(text);
}
const app = express();
app.use(cors());
// El HTML de las lecciones viaja en JSON al guardar/editar; el límite por
// defecto de Express (100 kb) provoca 413 con lecciones largas.
app.use(express.json({
    limit: "20mb",
    verify: (req, _res, buf) => {
        // Stripe firma el cuerpo crudo; lo conservamos para el webhook.
        req.rawBody = Buffer.from(buf);
    },
}));
// Auth middleware (must be after express.json and before routes)
app.use(authMiddleware);
// Healthcheck endpoint - 200 si la BD responde y 503 si no, para que los
// healthchecks/healthchecks de compose y Coolify detecten un backend sin MySQL
// (sonda cacheada 5 s para no martillear MySQL).
let lastDbCheck = { at: 0, ok: true };
app.get("/health", asyncH(async (req, res) => {
    const now = Date.now();
    if (now - lastDbCheck.at > 5000) {
        try {
            await get(db, "SELECT 1");
            lastDbCheck = { at: now, ok: true };
        }
        catch {
            lastDbCheck = { at: now, ok: false };
        }
    }
    if (!lastDbCheck.ok) {
        return res.status(503).json({ status: "degraded", db: false });
    }
    res.json({ status: "ok", db: lastDbCheck.ok });
}));
// Auth routes
app.use("/api/auth", createAuthRoutes(db));
// Estado de suscripción, verificación de Google Play, Stripe y webhooks.
app.use("/api", createSubscriptionRoutes(db));
// A partir de aquí todo el contenido requiere suscripción o prueba activa
// (los admins pasan siempre). Con SUBSCRIPTIONS_ENFORCED=false no bloquea nada.
app.use("/api", requireEntitlement(db));
// Progreso, SRS y práctica personalizada
app.use("/api", createProgressRoutes(db));
// Menú de niveles, gramática y ejercicios generados desde las lecciones
app.use("/api", createLevelsRoutes(db, LESSONS_PATH));
// Textos de diálogo (hasta 5 interlocutores, voz TTS japonesa por personaje)
app.use("/api", createTextsRoutes(db));
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB
});
// Schemas
const WordCreate = z.object({
    kanji: z.string().min(1),
    romaji: z.string().optional().default(""),
    translation: z.string().min(1),
});
const WordUpdate = z.object({
    kanji: z.string().min(1),
    romaji: z.string().optional().default(""),
    translation: z.string().min(1),
});
const KanjiCreate = z.object({
    kanji: z.string().min(1).max(50),
    onyomi: z.string().max(255).optional(),
    kunyomi: z.string().max(255).optional(),
    translation: z.string().min(1).max(255),
});
const KanjiUpdate = z.object({
    kanji: z.string().min(1).max(50),
    onyomi: z.string().max(255).optional(),
    kunyomi: z.string().max(255).optional(),
    translation: z.string().min(1).max(255),
});
// Helpers
function rowToWord(row) {
    const rawRomaji = row.romaji ?? "";
    const storedReading = typeof row.reading === "string" ? row.reading.trim() : "";
    const reading = storedReading || (/[\u3040-\u30ff]/.test(rawRomaji) ? rawRomaji : "");
    const storedLatin = typeof row.romaji_latin === "string" ? row.romaji_latin.trim() : "";
    return {
        id: row.id,
        kanji: row.kanji,
        romaji: rawRomaji,
        reading,
        romajiLatin: storedLatin || (reading ? toRomaji(reading) : toRomaji(rawRomaji)),
        translation: row.translation,
    };
}
function rowToKanji(row) {
    return {
        id: row.id,
        kanji: row.kanji,
        onyomi: row.onyomi ?? "",
        kunyomi: row.kunyomi ?? "",
        romaji: toRomaji(row.kunyomi || row.onyomi || ""),
        translation: row.translation,
    };
}
// GET /api/random
app.get("/api/random", asyncH(async (req, res) => {
    const row = await get(db, "SELECT * FROM words ORDER BY RAND() LIMIT 1");
    if (!row)
        return res.status(404).json({ error: "No words found" });
    return res.json(rowToWord(row));
}));
// GET /api/words?search=&page=1&pageSize=20
app.get("/api/words", asyncH(async (req, res) => {
    const search = req.query.search?.trim() ?? "";
    const page = Math.max(parseInt(req.query.page || "1", 10), 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize || "20", 10), 1), 100);
    const offset = (page - 1) * pageSize;
    let where = "";
    let params = [];
    if (search) {
        where = "WHERE kanji LIKE ? OR romaji LIKE ? OR translation LIKE ?";
        const like = `%${search}%`;
        params = [like, like, like];
    }
    const totalRow = await get(db, `SELECT COUNT(*) as cnt FROM words ${where}`, params);
    const total = totalRow?.cnt;
    const rows = await all(db, `SELECT * FROM words ${where} ORDER BY id DESC LIMIT ${pageSize} OFFSET ${offset}`, params);
    const items = rows.map(rowToWord);
    res.json({ items, total, page, pageSize });
}));
// POST /api/words
app.post("/api/words", asyncH(async (req, res) => {
    const parsed = WordCreate.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.flatten() });
    const { kanji, romaji, translation } = parsed.data;
    const info = await run(db, "INSERT INTO words (kanji, romaji, translation) VALUES (?, ?, ?)", [kanji, romaji ?? "", translation]);
    const row = await get(db, "SELECT * FROM words WHERE id = ?", [info.lastInsertRowid]);
    res.status(201).json(rowToWord(row));
}));
// PUT /api/words/:id
app.put("/api/words/:id", asyncH(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id))
        return res.status(400).json({ error: "Invalid id" });
    const parsed = WordUpdate.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.flatten() });
    const { kanji, romaji, translation } = parsed.data;
    // Se comprueba existencia aparte: sin CLIENT_FOUND_ROWS, un UPDATE que no
    // cambia valores reporta affectedRows 0 y no sirve para detectar el 404.
    const existing = await get(db, "SELECT id FROM words WHERE id = ?", [id]);
    if (!existing)
        return res.status(404).json({ error: "Not found" });
    await run(db, "UPDATE words SET kanji=?, romaji=?, translation=? WHERE id=?", [kanji, romaji ?? "", translation, id]);
    const row = await get(db, "SELECT * FROM words WHERE id = ?", [id]);
    res.json(rowToWord(row));
}));
// DELETE /api/words/:id
app.delete("/api/words/:id", asyncH(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id))
        return res.status(400).json({ error: "Invalid id" });
    const info = await run(db, "DELETE FROM words WHERE id=?", [id]);
    if (info.changes === 0)
        return res.status(404).json({ error: "Not found" });
    res.json({ ok: true });
}));
// ============ KANJI ENDPOINTS ============
// GET /api/kanji/random
app.get("/api/kanji/random", asyncH(async (req, res) => {
    const row = await get(db, "SELECT * FROM kanji ORDER BY RAND() LIMIT 1");
    if (!row)
        return res.status(404).json({ error: "No kanji found" });
    return res.json(rowToKanji(row));
}));
// GET /api/kanji?search=&page=1&pageSize=20
app.get("/api/kanji", asyncH(async (req, res) => {
    const search = req.query.search?.trim() ?? "";
    const page = Math.max(parseInt(req.query.page || "1", 10), 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize || "20", 10), 1), 100);
    const offset = (page - 1) * pageSize;
    let where = "";
    let params = [];
    if (search) {
        where = "WHERE kanji LIKE ? OR onyomi LIKE ? OR kunyomi LIKE ? OR translation LIKE ?";
        const like = `%${search}%`;
        params = [like, like, like, like];
    }
    const totalRow = await get(db, `SELECT COUNT(*) as cnt FROM kanji ${where}`, params);
    const total = totalRow?.cnt;
    const rows = await all(db, `SELECT * FROM kanji ${where} ORDER BY id DESC LIMIT ${pageSize} OFFSET ${offset}`, params);
    const items = rows.map(rowToKanji);
    res.json({ items, total, page, pageSize });
}));
// POST /api/kanji
app.post("/api/kanji", asyncH(async (req, res) => {
    const parsed = KanjiCreate.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.flatten() });
    const { kanji, onyomi, kunyomi, translation } = parsed.data;
    const info = await run(db, "INSERT INTO kanji (kanji, onyomi, kunyomi, translation) VALUES (?, ?, ?, ?)", [kanji, onyomi ?? "", kunyomi ?? "", translation]);
    const row = await get(db, "SELECT * FROM kanji WHERE id = ?", [info.lastInsertRowid]);
    res.status(201).json(rowToKanji(row));
}));
// PUT /api/kanji/:id
app.put("/api/kanji/:id", asyncH(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id))
        return res.status(400).json({ error: "Invalid id" });
    const parsed = KanjiUpdate.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.flatten() });
    const { kanji, onyomi, kunyomi, translation } = parsed.data;
    const existing = await get(db, "SELECT id FROM kanji WHERE id = ?", [id]);
    if (!existing)
        return res.status(404).json({ error: "Not found" });
    await run(db, "UPDATE kanji SET kanji=?, onyomi=?, kunyomi=?, translation=? WHERE id=?", [kanji, onyomi ?? "", kunyomi ?? "", translation, id]);
    const row = await get(db, "SELECT * FROM kanji WHERE id = ?", [id]);
    res.json(rowToKanji(row));
}));
// DELETE /api/kanji/:id
app.delete("/api/kanji/:id", asyncH(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id))
        return res.status(400).json({ error: "Invalid id" });
    const info = await run(db, "DELETE FROM kanji WHERE id=?", [id]);
    if (info.changes === 0)
        return res.status(404).json({ error: "Not found" });
    res.json({ ok: true });
}));
// DELETE /api/kanji  -> elimina TODOS los kanji
app.delete("/api/kanji", requireRole('ADMIN'), asyncH(async (req, res) => {
    const info = await run(db, "DELETE FROM kanji");
    // Resetea el contador AUTO_INCREMENT (InnoDB no lo reinicia solo al vaciar).
    try {
        await exec(db, "ALTER TABLE kanji AUTO_INCREMENT = 1");
    }
    catch { }
    res.json({ deleted: info.changes });
}));
// ============ EXPORT PDF ENDPOINTS ============
// GET /api/export/words.pdf?search= → PDF con todas las palabras (id ASC)
app.get("/api/export/words.pdf", requireRole("ADMIN"), asyncH(async (req, res) => {
    try {
        const search = req.query.search?.trim() ?? "";
        let where = "";
        let params = [];
        if (search) {
            where = "WHERE kanji LIKE ? OR romaji LIKE ? OR translation LIKE ?";
            const like = `%${search}%`;
            params = [like, like, like];
        }
        const rows = await all(db, `SELECT * FROM words ${where} ORDER BY id ASC`, params);
        sendTablePdf(res, "vocabulario.pdf", {
            title: `Listado de vocabulario${search ? ` — búsqueda: ${search}` : ""}`,
            headers: ["Kanji", "Romaji", "Traducción"],
            colWidths: [0.28, 0.3, 0.42],
            rows: rows.map((row) => [row.kanji, row.romaji ?? "", row.translation]),
            emptyMessage: "No hay palabras que coincidan con la búsqueda.",
        });
    }
    catch (err) {
        console.error("[export/words.pdf]", err);
        res.status(500).json({ error: "Error generando el PDF" });
    }
}));
// GET /api/export/kanji.pdf?search= → PDF con todos los kanji (id ASC)
app.get("/api/export/kanji.pdf", requireRole("ADMIN"), asyncH(async (req, res) => {
    try {
        const search = req.query.search?.trim() ?? "";
        let where = "";
        let params = [];
        if (search) {
            where = "WHERE kanji LIKE ? OR onyomi LIKE ? OR kunyomi LIKE ? OR translation LIKE ?";
            const like = `%${search}%`;
            params = [like, like, like, like];
        }
        const rows = await all(db, `SELECT * FROM kanji ${where} ORDER BY id ASC`, params);
        sendTablePdf(res, "kanji.pdf", {
            title: `Listado de kanji${search ? ` — búsqueda: ${search}` : ""}`,
            headers: ["Kanji", "Onyomi", "Kunyomi", "Traducción"],
            colWidths: [0.14, 0.22, 0.22, 0.42],
            rows: rows.map((row) => [
                row.kanji,
                row.onyomi ?? "",
                row.kunyomi ?? "",
                row.translation,
            ]),
            emptyMessage: "No hay kanji que coincidan con la búsqueda.",
        });
    }
    catch (err) {
        console.error("[export/kanji.pdf]", err);
        res.status(500).json({ error: "Error generando el PDF" });
    }
}));
// GET /api/export/words.apkg?search= → mazo Anki con todas las palabras
app.get("/api/export/words.apkg", requireRole("ADMIN"), asyncH(async (req, res) => {
    try {
        const search = req.query.search?.trim() ?? "";
        let where = "";
        let params = [];
        if (search) {
            where = "WHERE kanji LIKE ? OR romaji LIKE ? OR translation LIKE ?";
            const like = `%${search}%`;
            params = [like, like, like];
        }
        const rows = await all(db, `SELECT * FROM words ${where} ORDER BY id ASC`, params);
        await sendAnkiDeck(res, "vocabulario.apkg", {
            deckName: "JP Flashcards::Vocabulario",
            modelName: "Vocabulario JP",
            fields: ["Palabra", "Romaji", "Traducción"],
            sortField: "Palabra",
            questionFormat: "{{Palabra}}",
            answerFormat: '<div class="reading">{{Romaji}}</div><hr id="answer"><div class="meaning">{{Traducción}}</div>',
            notes: rows.map((row) => ({
                noteId: `words-${row.id}`,
                values: [row.kanji, row.romaji ?? "", row.translation],
            })),
        });
    }
    catch (err) {
        console.error("[export/words.apkg]", err);
        if (!res.headersSent)
            res.status(500).json({ error: "Error generando el mazo Anki" });
    }
}));
// GET /api/export/kanji.apkg?search= → mazo Anki con todos los kanji
app.get("/api/export/kanji.apkg", requireRole("ADMIN"), asyncH(async (req, res) => {
    try {
        const search = req.query.search?.trim() ?? "";
        let where = "";
        let params = [];
        if (search) {
            where = "WHERE kanji LIKE ? OR onyomi LIKE ? OR kunyomi LIKE ? OR translation LIKE ?";
            const like = `%${search}%`;
            params = [like, like, like, like];
        }
        const rows = await all(db, `SELECT * FROM kanji ${where} ORDER BY id ASC`, params);
        await sendAnkiDeck(res, "kanji.apkg", {
            deckName: "JP Flashcards::Kanji",
            modelName: "Kanji JP",
            fields: ["Kanji", "Onyomi", "Kunyomi", "Traducción"],
            sortField: "Kanji",
            questionFormat: "{{Kanji}}",
            answerFormat: '<div class="reading">{{Onyomi}}</div><div class="reading">{{Kunyomi}}</div><hr id="answer"><div class="meaning">{{Traducción}}</div>',
            notes: rows.map((row) => ({
                noteId: `kanji-${row.id}`,
                values: [row.kanji, row.onyomi ?? "", row.kunyomi ?? "", row.translation],
            })),
        });
    }
    catch (err) {
        console.error("[export/kanji.apkg]", err);
        if (!res.headersSent)
            res.status(500).json({ error: "Error generando el mazo Anki" });
    }
}));
// ============ QUIZ ENDPOINTS ============
// GET /api/quiz/matching - Obtener palabras para quiz de unir
app.get("/api/quiz/matching", asyncH(async (req, res) => {
    // Filtrar palabras que no tienen español en el romaji
    const words = await all(db, `
    SELECT * FROM words
    WHERE romaji NOT LIKE '%ción%'
    AND romaji NOT LIKE '%dad%'
    AND romaji NOT LIKE '%mente%'
    AND romaji NOT LIKE '%ar %'
    AND romaji NOT LIKE '%er %'
    AND romaji NOT LIKE '%ir %'
    AND romaji NOT REGEXP _utf8mb4'[áéíóúñÁÉÍÓÚÑ]' COLLATE utf8mb4_bin
    ORDER BY RAND()
    LIMIT 5
  `);
    if (words.length < 5) {
        // Si no hay suficientes palabras filtradas, obtener cualquiera
        const allWords = await all(db, "SELECT * FROM words ORDER BY RAND() LIMIT 5");
        return res.json(allWords.map(rowToWord));
    }
    res.json(words.map(rowToWord));
}));
// GET /api/quiz/translation - Obtener una palabra para quiz de traducción
app.get("/api/quiz/translation", asyncH(async (req, res) => {
    const mode = req.query.mode || "jp-to-es"; // 'jp-to-es' o 'es-to-jp'
    // Obtener una palabra aleatoria (filtrada)
    const word = await get(db, `
    SELECT * FROM words
    WHERE romaji NOT LIKE '%ción%'
    AND romaji NOT REGEXP _utf8mb4'[áéíóúñÁÉÍÓÚÑ]' COLLATE utf8mb4_bin
    ORDER BY RAND()
    LIMIT 1
  `);
    if (!word) {
        const anyWord = await get(db, "SELECT * FROM words ORDER BY RAND() LIMIT 1");
        return res.json({ word: anyWord ? rowToWord(anyWord) : null, mode });
    }
    res.json({ word: rowToWord(word), mode });
}));
// GET /api/quiz/fill-romaji - Obtener palabra para completar romaji
app.get("/api/quiz/fill-romaji", asyncH(async (req, res) => {
    // Solo palabras con romaji válido y de al menos 3 caracteres
    const word = await get(db, `
    SELECT * FROM words
    WHERE romaji != ''
    AND CHAR_LENGTH(romaji) >= 3
    AND romaji NOT LIKE '%ción%'
    AND romaji NOT REGEXP _utf8mb4'[áéíóúñÁÉÍÓÚÑ]' COLLATE utf8mb4_bin
    ORDER BY RAND()
    LIMIT 1
  `);
    if (!word) {
        return res.status(404).json({ error: "No suitable words found" });
    }
    const fullWord = rowToWord(word);
    const romaji = fullWord.romaji || "";
    // Ocultar aproximadamente 40% de los caracteres
    const hideRatio = 0.4;
    const charsToHide = Math.max(1, Math.floor(romaji.length * hideRatio));
    // Crear máscara con guiones bajos
    let maskedRomaji = romaji.split("");
    const positions = new Set();
    // Seleccionar posiciones aleatorias para ocultar
    while (positions.size < charsToHide) {
        positions.add(Math.floor(Math.random() * romaji.length));
    }
    positions.forEach((pos) => {
        maskedRomaji[pos] = "_";
    });
    res.json({
        ...fullWord,
        maskedRomaji: maskedRomaji.join(""),
        positions: Array.from(positions),
    });
}));
// POST /api/quiz/check - Verificar respuesta de quiz
app.post("/api/quiz/check", asyncH(async (req, res) => {
    const { wordId, answer, type } = req.body;
    const row = await get(db, "SELECT * FROM words WHERE id = ?", [wordId]);
    if (!row) {
        return res.status(404).json({ error: "Word not found" });
    }
    const word = rowToWord(row);
    let isCorrect = false;
    let correctAnswer = "";
    switch (type) {
        case "translation-jp-to-es":
            correctAnswer = word.translation;
            isCorrect =
                answer.toLowerCase().trim() === word.translation.toLowerCase().trim();
            break;
        case "translation-es-to-jp":
            correctAnswer = word.kanji;
            isCorrect = answer.trim() === word.kanji.trim();
            break;
        case "fill-romaji":
            correctAnswer = word.romaji || "";
            isCorrect =
                answer.toLowerCase().trim() ===
                    (word.romaji || "").toLowerCase().trim();
            break;
        default:
            return res.status(400).json({ error: "Invalid quiz type" });
    }
    res.json({ isCorrect, correctAnswer });
}));
// GET /api/quiz/stats - Obtener estadísticas de quiz (opcional)
app.get("/api/quiz/stats", asyncH(async (req, res) => {
    // Por ahora solo devolvemos el total de palabras disponibles
    const total = await get(db, "SELECT COUNT(*) as count FROM words");
    const filtered = await get(db, `
    SELECT COUNT(*) as count FROM words
    WHERE romaji NOT REGEXP _utf8mb4'[áéíóúñÁÉÍÓÚÑ]' COLLATE utf8mb4_bin
  `);
    res.json({
        totalWords: total?.count,
        validWords: filtered?.count,
    });
}));
// ============ QUIZ: DIBUJAR KANJI (validación por visión IA, GLM-4V) ============
// Máxima longitud de kanji jugable: dibujar palabras más largas a mano es inviable.
const DRAW_MAX_KANJI_LEN = 4;
// GET /api/quiz/draw - palabra aleatoria para el quiz de dibujo (sin revelar el kanji)
app.get("/api/quiz/draw", asyncH(async (req, res) => {
    const word = await get(db, `
    SELECT * FROM words
    WHERE CHAR_LENGTH(kanji) <= ?
    AND CHAR_LENGTH(kanji) >= 1
    AND (romaji != '' OR translation != '')
    ORDER BY RAND()
    LIMIT 1
  `, [DRAW_MAX_KANJI_LEN]);
    if (!word) {
        return res.status(404).json({ error: "No suitable words found" });
    }
    // IMPORTANTE: no devolvemos kanji; el cliente no debe ver la respuesta.
    res.json({ id: word.id, romaji: word.romaji ?? "", translation: word.translation });
}));
// GET /api/quiz/draw/status - ¿hay modelo de visión configurado?
app.get("/api/quiz/draw/status", (req, res) => {
    res.json({ available: !!ZAI_API_KEY, model: ZAI_API_KEY ? ZAI_VISION_MODEL : null });
});
// POST /api/quiz/draw-check - valida un dibujo (PNG base64) contra el kanji objetivo
const DrawCheckBody = z.object({
    wordId: z.number().int().positive(),
    image: z.string().min(100), // data URL del canvas: "data:image/png;base64,..."
});
app.post("/api/quiz/draw-check", asyncH(async (req, res) => {
    if (!ZAI_API_KEY) {
        return res.status(503).json({ error: "La validación por visión IA no está configurada (falta ZAI_API_KEY)" });
    }
    const parsed = DrawCheckBody.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.flatten() });
    }
    const { wordId, image } = parsed.data;
    if (!/^data:image\/(png|jpeg);base64,/.test(image)) {
        return res.status(400).json({ error: "La imagen debe ser un data URL PNG/JPEG en base64" });
    }
    const row = await get(db, "SELECT * FROM words WHERE id = ?", [wordId]);
    if (!row) {
        return res.status(404).json({ error: "Word not found" });
    }
    const word = rowToWord(row);
    const prompt = "Eres un profesor de japonés corrigiendo el ejercicio de escribir un kanji/palabra a mano alzada. " +
        `El estudiante tenía que escribir con el dedo o ratón la palabra japonesa «${word.kanji}" ` +
        `(lectura: ${word.romaji || "desconocida"}; significado: ${word.translation}). ` +
        "Recibirás la imagen de su dibujo. Compara carácter a carácter con el objetivo. " +
        "Acepta trazos imperfectos: lo importante es que la forma sea reconocible como el carácter correcto. " +
        "Si el dibujo está claramente incompleto, vacío o es otro carácter, marca incorrecto.\n\n" +
        "Responde ÚNICAMENTE con un objeto JSON válido, sin markdown ni explicaciones, con esta forma exacta: " +
        '{"correct": true|false, "feedback": "..."}. ' +
        "En feedback (1-2 frases, en español) explica qué está bien o qué debería corregir el estudiante " +
        "(trazos, proporciones, orden visual, carácter equivocado).";
    try {
        const response = await axios.post(`${ZAI_BASE_URL}/chat/completions`, {
            model: ZAI_VISION_MODEL,
            messages: [
                {
                    role: "user",
                    content: [
                        { type: "image_url", image_url: { url: image } },
                        { type: "text", text: prompt },
                    ],
                },
            ],
            temperature: 0.1,
            max_tokens: 300,
            stream: false,
        }, {
            headers: {
                Authorization: `Bearer ${ZAI_API_KEY}`,
                "Content-Type": "application/json",
            },
            timeout: 60000,
            maxBodyLength: Infinity,
        });
        const reply = response.data?.choices?.[0]?.message?.content || "";
        const verdict = extractJson(String(reply));
        res.json({
            isCorrect: !!verdict.correct,
            feedback: typeof verdict.feedback === "string" ? verdict.feedback : "",
            kanji: word.kanji, // solo tras responder, para el feedback en pantalla
            romaji: word.romaji ?? "",
        });
    }
    catch (err) {
        console.error("[Draw Check] Error:", err?.response?.data || err?.message);
        const detail = describeHttpError(err);
        return res.status(502).json({
            error: `No se pudo validar el dibujo con el modelo de visión (${detail})`,
        });
    }
}));
// POST /api/import (multipart/form-data)  field: file (xlsx)
app.post("/api/import", upload.single("file"), requireRole('ADMIN'), asyncH(async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: "Falta el archivo 'file' (.xlsx)" });
        }
        const wb = XLSX.read(req.file.buffer, { type: "buffer" });
        const sheetName = wb.SheetNames.includes("All") ? "All" : wb.SheetNames[0];
        const ws = wb.Sheets[sheetName];
        if (!ws) {
            return res
                .status(400)
                .json({ error: "No se encontró hoja válida en el Excel" });
        }
        // Obtenemos filas como objetos, manteniendo strings vacíos
        const rows = XLSX.utils.sheet_to_json(ws, { defval: "" });
        // Normalizador de claves flexibles (acepta varias variantes)
        const key = (obj, names) => {
            const keys = Object.keys(obj);
            const found = keys.find((k) => names.includes(String(k).toLowerCase().trim()));
            return found ? String(obj[found]) : "";
        };
        // transacción + sentencias preparadas
        const insertSql = `INSERT INTO words (kanji, romaji, translation) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE translation = VALUES(translation)`;
        let inserted = 0, updated = 0, unchanged = 0, skipped = 0;
        const errors = [];
        await withTransaction(db, async (tx) => {
            for (let i = 0; i < rows.length; i++) {
                const r = rows[i];
                const kanji = key(r, ["japanese", "kanji", "word"]).trim();
                const romaji = key(r, [
                    "pronounciation",
                    "pronunciation",
                    "romaji",
                ]).trim();
                const translation = key(r, [
                    "translation",
                    "spanish",
                    "es",
                    "traduccion",
                ]).trim();
                if (!kanji || !translation) {
                    skipped++;
                    continue;
                }
                try {
                    const info = await tx.run(insertSql, [kanji, romaji, translation]);
                    // mysql2 + ON DUPLICATE KEY UPDATE: affectedRows 1 ⇒ insert,
                    // 2 ⇒ update y 0 ⇒ la fila ya estaba igual (sin cambios).
                    if (info.changes === 1)
                        inserted++;
                    else if (info.changes === 2)
                        updated++;
                    else
                        unchanged++;
                }
                catch (e) {
                    errors.push({
                        row: i + 2 /* +2 por cabecera 1-based */,
                        reason: e?.message || "Error desconocido",
                    });
                }
            }
        });
        return res.json({
            sheet: sheetName,
            totalRows: rows.length,
            inserted,
            updated,
            unchanged,
            skipped,
            errors,
        });
    }
    catch (err) {
        console.error(err);
        return res
            .status(500)
            .json({ error: "Error procesando el Excel", details: err?.message });
    }
}));
// ============ IMPORT POR OCR (microservicio OCR + Ollama) ============
// POST /api/import/ocr (multipart/form-data, campo "file": imagen o PDF)
// Extrae el texto de la imagen vía OCR y lo estructuriza en palabras
// compatibles con la tabla `words`. NO inserta nada: devuelve los items
// para que el admin los revise antes de guardar.
app.post("/api/import/ocr", upload.single("file"), requireRole("ADMIN"), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: "Falta el archivo 'file'" });
        }
        const isImage = req.file.mimetype?.startsWith("image/");
        if (!isImage && req.file.mimetype !== "application/pdf") {
            return res.status(400).json({ error: "El archivo debe ser una imagen o un PDF" });
        }
        const docType = req.body?.doc_type || OCR_VOCAB_DOC_TYPE;
        console.log(`[OCR Import] Procesando ${req.file.originalname} (${req.file.mimetype}, doc_type=${docType})`);
        // 1) Extracción de texto con el microservicio OCR
        const ocrText = await callOCR(req.file.buffer, docType, req.file.originalname);
        if (looksLikeInvoiceJson(ocrText)) {
            return res.status(502).json({
                error: "El OCR devolvió datos de factura en lugar del vocabulario. " +
                    "Usa doc_type 'table' o 'scan' (los tipos personalizados no están soportados por el servicio).",
                ocrTextPreview: ocrText.slice(0, 2000),
            });
        }
        // 2) Estructurización con el modelo de texto de Ollama
        const structured = await callLLM([
            {
                role: "system",
                content: "Eres un asistente experto en japonés y en procesar texto extraído por OCR de libros/hojas de vocabulario. " +
                    "Recibirás texto crudo extraído por OCR de una hoja de vocabulario japonés-español. " +
                    "Tu tarea es devolver UNICAMENTE un array JSON válido (sin markdown, sin explicaciones) con todas las palabras detectadas, " +
                    "con este formato exacto por elemento: {\"kanji\": \"...\", \"romaji\": \"...\", \"translation\": \"...\"}. " +
                    "Reglas: 'kanji' es la palabra japonesa tal como aparece (kanji/kana); 'romaji' es su lectura en rōmaji " +
                    "(si el texto muestra hiragana o furigana, conviértela a rōmaji estilo Hepburn sin macrones); " +
                    "'translation' es la traducción al español (si el material está en otro idioma, tradúcelo al español). " +
                    "Ignora encabezados, números de página, símbolos decorativos y basura de OCR. " +
                    "Si una fila está ilegible u omítela. No inventes palabras que no estén en el texto.",
            },
            {
                role: "user",
                content: `Texto extraído por OCR:\n\n${ocrText}`,
            },
        ]);
        let items = [];
        try {
            items = extractJson(structured)
                .filter((i) => i && typeof i.kanji === "string" && typeof i.translation === "string" && i.kanji.trim() && i.translation.trim())
                .map((i) => ({
                kanji: i.kanji.trim(),
                romaji: (i.romaji ?? "").trim(),
                translation: i.translation.trim(),
            }));
        }
        catch (e) {
            console.error("[OCR Import] Error parseando JSON:", e?.message, "\nRespuesta:", structured);
            return res.status(502).json({
                error: "No se pudo estructurar el texto extraído",
                details: e?.message,
                ocrText,
            });
        }
        res.json({
            totalItems: items.length,
            items,
            ocrTextPreview: ocrText.slice(0, 2000),
        });
    }
    catch (err) {
        console.error("[OCR Import] Error:", err?.response?.data || err?.message);
        return res.status(500).json({
            error: err?.message || "Error procesando la imagen con OCR",
        });
    }
});
// POST /api/import/ocr/save  Body: { items: [{kanji, romaji, translation}] }
// Guarda las palabras revisadas en la BD (upsert sobre kanji+romaji)
const OcrSaveBody = z.object({
    items: z.array(z.object({
        kanji: z.string().min(1),
        romaji: z.string().optional().default(""),
        translation: z.string().min(1),
    })).min(1),
});
app.post("/api/import/ocr/save", requireRole("ADMIN"), asyncH(async (req, res) => {
    const parsed = OcrSaveBody.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.flatten() });
    const insertSql = `INSERT INTO words (kanji, romaji, translation) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE translation = VALUES(translation)`;
    let inserted = 0, updated = 0, unchanged = 0;
    await withTransaction(db, async (tx) => {
        for (const item of parsed.data.items) {
            const info = await tx.run(insertSql, [item.kanji, item.romaji ?? "", item.translation]);
            if (info.changes === 1)
                inserted++;
            else if (info.changes === 2)
                updated++;
            else
                unchanged++;
        }
    });
    res.json({ inserted, updated, unchanged, total: parsed.data.items.length });
}));
// DELETE /api/words  -> elimina TODAS las filas
app.delete("/api/words", requireRole('ADMIN'), asyncH(async (req, res) => {
    // borra todo
    const info = await run(db, "DELETE FROM words");
    // Resetea el contador AUTO_INCREMENT (InnoDB no lo reinicia solo al vaciar).
    try {
        await exec(db, "ALTER TABLE words AUTO_INCREMENT = 1");
    }
    catch { }
    res.json({ deleted: info.changes });
}));
// ============ LECCIONES (ficheros .html en LESSONS_PATH) ============
const LessonCreate = z.object({
    title: z.string().min(1).max(200),
    description: z.string().max(1000).optional().default(""),
    html: z.string().min(1),
});
const LessonUpdate = LessonCreate;
// El id de una lección es el nombre del fichero sin extensión (p. ej. "L1-1").
// La regex excluye /, \ y . para impedir path traversal.
const LESSON_ID_RE = /^[A-Za-z0-9_-]+$/;
const lessonFile = (id) => path.join(LESSONS_PATH, `${id}.html`);
// Orden natural por código L<n>-<m>; el resto al final, alfabético
const lessonKey = (id) => {
    const m = id.match(/^L(\d+)-(\d+)$/i);
    return m ? [Number(m[1]), Number(m[2])] : [Infinity, Infinity];
};
function listLessonIds() {
    if (!fs.existsSync(LESSONS_PATH))
        return [];
    return fs
        .readdirSync(LESSONS_PATH)
        .filter((f) => f.endsWith(".html"))
        .map((f) => f.slice(0, -5))
        .sort((a, b) => {
        const [a1, a2] = lessonKey(a);
        const [b1, b2] = lessonKey(b);
        return a1 - b1 || a2 - b2 || a.localeCompare(b);
    });
}
// Título desde <h1>, descripción desde <meta name="description">
function readLesson(id, includeHtml) {
    const stat = fs.statSync(lessonFile(id));
    const html = fs.readFileSync(lessonFile(id), "utf8");
    const base = {
        id,
        title: html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.trim() ?? id,
        description: html.match(/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i)?.[1] ?? "",
        created_at: stat.birthtime.toISOString(),
        updated_at: stat.mtime.toISOString(),
    };
    return includeHtml ? { ...base, html } : base;
}
const escHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Graba título en el <h1> y descripción en el <meta name="description"> del HTML
function applyMeta(html, title, description) {
    let out = html;
    if (/<h1[^>]*>[\s\S]*?<\/h1>/i.test(out)) {
        out = out.replace(/<h1[^>]*>[\s\S]*?<\/h1>/i, `<h1>${escHtml(title)}</h1>`);
    }
    else if (/<body[^>]*>/i.test(out)) {
        out = out.replace(/<body[^>]*>/i, (m) => `${m}\n<h1>${escHtml(title)}</h1>`);
    }
    const meta = `<meta name="description" content="${escHtml(description)}">`;
    if (/<meta\s+name=["']description["']/i.test(out)) {
        out = out.replace(/<meta\s+name=["']description["'][^>]*>/i, meta);
    }
    else if (/<\/head>/i.test(out)) {
        out = out.replace(/<\/head>/i, `${meta}\n</head>`);
    }
    return out;
}
// GET /api/export/lessons/:id.pdf → PDF de la lección con su diseño original
// Requiere login (cualquier rol, como el resto de endpoints de lecciones y quiz:
// sin requireRole, authMiddleware basta): lo usan el admin y /lecciones/:id
app.get("/api/export/lessons/:id.pdf", async (req, res) => {
    const id = String(req.params.id);
    if (!LESSON_ID_RE.test(id) || !fs.existsSync(lessonFile(id)))
        return res.status(404).json({ error: "Lección no encontrada" });
    try {
        const html = fs.readFileSync(lessonFile(id), "utf8");
        await sendLessonPdf(res, id, html);
    }
    catch (err) {
        console.error("[export/lesson-pdf]", err);
        if (!res.headersSent)
            res.status(500).json({ error: "No se pudo generar el PDF de la lección" });
    }
});
// GET /api/lessons - listado de lecciones (sin el HTML pesado)
app.get("/api/lessons", (req, res) => {
    const lessons = [];
    for (const id of listLessonIds()) {
        try {
            lessons.push(readLesson(id, false));
        }
        catch {
            // ponytail: fichero eliminado entre el listado y la lectura; se omite
        }
    }
    res.json(lessons);
});
// GET /api/lessons/:id - lección completa
app.get("/api/lessons/:id", (req, res) => {
    const { id } = req.params;
    if (!LESSON_ID_RE.test(id) || !fs.existsSync(lessonFile(id)))
        return res.status(404).json({ error: "Not found" });
    res.json(readLesson(id, true));
});
// POST /api/lessons - crear lección (escribe <id>.html en LESSONS_PATH)
app.post("/api/lessons", requireRole("ADMIN"), (req, res) => {
    const parsed = LessonCreate.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.flatten() });
    const { title, description, html } = parsed.data;
    const slug = title
        .toLowerCase()
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "leccion";
    const id = title.match(/\bL\d+-\d+\b/i)?.[0].toUpperCase() ?? slug;
    if (fs.existsSync(lessonFile(id)))
        return res.status(409).json({ error: `Ya existe ${id}` });
    fs.writeFileSync(lessonFile(id), applyMeta(html, title, description ?? ""));
    res.status(201).json(readLesson(id, true));
});
// PUT /api/lessons/:id - actualizar lección (reescribe su .html)
app.put("/api/lessons/:id", requireRole("ADMIN"), (req, res) => {
    const { id } = req.params;
    if (!LESSON_ID_RE.test(id) || !fs.existsSync(lessonFile(id)))
        return res.status(404).json({ error: "Not found" });
    const parsed = LessonUpdate.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: parsed.error.flatten() });
    const { title, description, html } = parsed.data;
    fs.writeFileSync(lessonFile(id), applyMeta(html, title, description ?? ""));
    res.json(readLesson(id, true));
});
// DELETE /api/lessons/:id - elimina el fichero de la lección
app.delete("/api/lessons/:id", requireRole("ADMIN"), (req, res) => {
    const { id } = req.params;
    if (!LESSON_ID_RE.test(id) || !fs.existsSync(lessonFile(id)))
        return res.status(404).json({ error: "Not found" });
    fs.unlinkSync(lessonFile(id));
    res.json({ ok: true });
});
// POST /api/lessons/generate (multipart/form-data, campo "files": imágenes o PDFs)
// Procesa las capturas con OCR y genera una página explicativa HTML completa.
// NO guarda nada: devuelve el HTML para previsualizar/editar antes de crear la lección.
app.post("/api/lessons/generate", upload.array("files"), requireRole("ADMIN"), async (req, res) => {
    try {
        const files = req.files;
        if (!files || files.length === 0) {
            return res.status(400).json({ error: "Falta al menos un archivo en 'files'" });
        }
        for (const f of files) {
            const okType = f.mimetype?.startsWith("image/") || f.mimetype === "application/pdf";
            if (!okType) {
                return res.status(400).json({ error: `Archivo no soportado: ${f.originalname} (${f.mimetype})` });
            }
        }
        // 1) OCR secuencial de cada captura
        const sections = [];
        for (let i = 0; i < files.length; i++) {
            console.log(`[Lesson Generate] OCR ${i + 1}/${files.length}: ${files[i].originalname}`);
            const text = await callOCR(files[i].buffer, OCR_LESSON_DOC_TYPE, files[i].originalname);
            sections.push(`--- CAPTURA ${i + 1} (${files[i].originalname}) ---\n${text}`);
        }
        const ocrText = sections.join("\n\n");
        console.log(`[Lesson Generate] Texto OCR (${ocrText.length} chars): ${ocrText.slice(0, 400).replace(/\s+/g, " ")}`);
        if (looksLikeInvoiceJson(ocrText)) {
            return res.status(502).json({
                error: "El OCR devolvió datos de factura en lugar del contenido de la lección. " +
                    "Revisa OCR_LESSON_DOC_TYPE (usa 'scan' o 'table').",
                ocrTextPreview: ocrText.slice(0, 2000),
            });
        }
        // 2) Generación de la página explicativa completa
        const lessonPrompt = "Eres un profesor de japonés experto en crear material didáctico. " +
            "Recibirás el texto extraído por OCR de una o varias capturas de una lección de japonés (de una escuela o manual). " +
            "Tu tarea es convertir ese contenido en una PÁGINA EXPLICATIVA COMPLETA en HTML para que el estudiante la consulte siempre.\n\n" +
            "REGLA PRINCIPAL: el texto OCR es la ÚNICA fuente. No añadas vocabulario, gramática, ejemplos ni datos que no aparezcan en él. " +
            "Si el texto es breve, la página será breve. No rellenes con contenido de tu conocimiento general.\n\n" +
            "Requisitos del HTML:\n" +
            "- Devuelve UNICAMENTE código HTML completo, empezando por <!DOCTYPE html> y terminando con </html>. Sin markdown ni explicaciones.\n" +
            "- Incluye un <style> interno con diseño limpio, moderno y responsive (fuentes legibles, colores suaves, espaciados generosos, tablas y listas bien estilizadas).\n" +
            "- Estructura: título de la lección (<h1>), índice de contenidos si hay varias secciones, explicaciones claras de gramática y vocabulario, " +
            "tablas de vocabulario (japonés, lectura en rōmaji, español), ejemplos de uso con frases de ejemplo, y puntos clave destacados.\n" +
            "- Recorre TODO el texto OCR de principio a fin y cubre cada una de sus secciones (número/título, vocabulario, encabezados como ぶんけい/文型, " +
            "ejemplos numerados, etc.). No omitas ninguna parte.\n" +
            "- Conserva los ejemplos EXACTAMENTE como aparecen en el OCR; no los sustituyas por otros aunque conozcas alternativas mejores.\n" +
            "- Todo el contenido textual explicativo debe estar EN ESPAÑOL; conserva en japonés (con rōmaji entre paréntesis) las palabras, frases y ejemplos.\n" +
            "- Corrige erratas evidentes del OCR usando el contexto del japonés, pero NO inventes contenido que no esté en la fuente. Si algo es ilegible, indícalo sutilmente.\n" +
            "- Añade una sección final de repaso/resumen con los puntos más importantes de la lección.\n" +
            "- No incluyas bloques ``` alrededor del HTML ni comentes la tarea: empieza directamente por <!DOCTYPE html>.";
        const baseMessages = [
            { role: "system", content: lessonPrompt },
            {
                role: "user",
                content: "Texto extraído por OCR (fuente única; no inventes nada que no esté aquí):\n\n" +
                    `<<<OCR\n${ocrText}\nOCR>>>`,
            },
        ];
        console.log("[Lesson Generate] Llamando al modelo para generar HTML...");
        const llmOptions = { temperature: 0.2, num_ctx: 16384, max_tokens: 8000 };
        let raw = await callLLM(baseMessages, llmOptions);
        let cleanHtml = cleanHtmlResponse(raw);
        let status = htmlStatus(cleanHtml);
        // Reintento único si el modelo respondió con prosa/Markdown en lugar de HTML
        if (!status.hasHtml) {
            console.warn("[Lesson Generate] Respuesta sin HTML, reintentando con instrucción estricta");
            raw = await callLLM([
                ...baseMessages,
                { role: "assistant", content: String(raw).slice(0, 2000) },
                {
                    role: "user",
                    content: "Tu respuesta anterior NO era un documento HTML. Ignora cualquier salida previa y responde " +
                        "ÚNICAMENTE con el documento HTML completo, desde <!DOCTYPE html> hasta </html>, sin markdown ni explicaciones.",
                },
            ], llmOptions);
            cleanHtml = cleanHtmlResponse(raw);
            status = htmlStatus(cleanHtml);
        }
        if (!status.hasHtml) {
            return res.status(502).json({
                error: "El modelo no devolvió un documento HTML válido",
                details: "Revisa el texto extraído por OCR; puede estar vacío o no ser una lección de japonés.",
                rawPreview: String(cleanHtml).slice(0, 1000),
                ocrTextPreview: ocrText.slice(0, 2000),
            });
        }
        // Documento truncado: lo cerramos para que sea visible/editable y avisamos
        const truncated = !status.hasClosingHtml;
        if (truncated) {
            console.warn("[Lesson Generate] HTML truncado, cerrando etiquetas");
            cleanHtml = closeHtmlDocument(cleanHtml);
        }
        // Extraer título del <h1> o <title> si existe
        let suggestedTitle = "";
        const h1Match = cleanHtml.match(/<h1[^>]*>(.*?)<\/h1>/is);
        const titleMatch = cleanHtml.match(/<title[^>]*>(.*?)<\/title>/is);
        const stripTags = (s) => s.replace(/<[^>]+>/g, "").trim();
        suggestedTitle = (h1Match && stripTags(h1Match[1])) || (titleMatch && stripTags(titleMatch[1])) || "";
        console.log(`[Lesson Generate] OK: ${cleanHtml.length} caracteres de HTML, ${files.length} captura(s)`);
        res.json({
            html: cleanHtml,
            suggestedTitle: suggestedTitle.slice(0, 200),
            capturesProcessed: files.length,
            truncated,
        });
    }
    catch (err) {
        console.error("[Lesson Generate] Error:", err?.response?.data || err?.message);
        return res.status(500).json({
            error: err?.message || "Error generando la lección",
        });
    }
});
// ============ CHAT ENDPOINTS ============
// GET /api/chat/test - Verificar que el modelo de IA está configurado correctamente
app.get("/api/chat/test", async (req, res) => {
    // Proveedor activo (prioridad: llama.cpp > Ollama > zAI)
    const provider = activeProvider;
    const localModel = LLAMACPP_HOST ? await resolveLlamacppModel() : OLLAMA_MODEL;
    if (!provider) {
        return res.status(500).json({
            configured: false,
            error: "Ningún modelo de IA está configurado",
            help: "Configura LLAMACPP_HOST (llama.cpp), OLLAMA_HOST (Ollama) o ZAI_API_KEY (zAI).",
        });
    }
    try {
        // Preparar mensajes de prueba
        const testMessages = [{ role: "user", content: "Hola, ¿cómo estás?" }];
        // Llamar al modelo de IA (función unificada)
        const testResponse = await callLLM(testMessages);
        res.json({
            configured: true,
            model: provider === "zAI" ? ZAI_MODEL : localModel,
            service: provider,
            testResponse,
            message: `IA (${provider}) está configurado correctamente!`,
        });
    }
    catch (error) {
        res.status(500).json({
            configured: false,
            error: error.message,
            help: `Verifica la configuración del proveedor ${provider} (llama.cpp: http://cos-alicante.netbird.vpn:8080 | Ollama: http://cos-alicante.netbird.vpn | zAI: https://open.bigmodel.cn/)`,
        });
    }
});
// GET /api/diagnostics (ADMIN) - Comprueba conectividad con los servicios externos.
// Útil para depurar despliegues: distingue "no llego al LLM" de "el LLM responde error".
app.get("/api/diagnostics", requireRole("ADMIN"), async (req, res) => {
    const checks = {
        provider: activeProvider,
        llamacpp: {
            configured: !!LLAMACPP_HOST,
            host: LLAMACPP_HOST || null,
            model_env: LLAMACPP_MODEL,
            reachable: false,
        },
        ocr: {
            base_url: OCR_BASE_URL,
            api_key_configured: !!OCR_API_KEY,
            lesson_doc_type: OCR_LESSON_DOC_TYPE,
            vocab_doc_type: OCR_VOCAB_DOC_TYPE,
            reachable: false,
        },
    };
    if (LLAMACPP_HOST) {
        try {
            const r = await axios.get(`${LLAMACPP_HOST}/v1/models`, { timeout: 10000 });
            checks.llamacpp.reachable = true;
            const models = r.data?.data ?? r.data?.models ?? [];
            checks.llamacpp.models = models
                .map((m) => m.id || m.model || m.name)
                .filter(Boolean);
            checks.llamacpp.resolved_model = await resolveLlamacppModel();
            const resolved = models.find((m) => (m.id || m.model || m.name) === checks.llamacpp.resolved_model);
            checks.llamacpp.model_status = resolved?.status?.value ?? "unknown";
        }
        catch (e) {
            checks.llamacpp.error = [e?.code, e?.message].filter(Boolean).join(": ");
        }
    }
    try {
        const r = await axios.get(`${OCR_BASE_URL}/ocr/health`, { timeout: 10000 });
        checks.ocr.reachable = true;
        checks.ocr.health = r.data;
    }
    catch (e) {
        checks.ocr.error = [e?.code, e?.message].filter(Boolean).join(": ");
    }
    res.json(checks);
});
// GET /api/chat/sessions - Obtener todas las sesiones de chat
app.get("/api/chat/sessions", asyncH(async (req, res) => {
    const sessions = await all(db, `
    SELECT s.*, COUNT(m.id) as message_count
    FROM chat_sessions s
    LEFT JOIN chat_messages m ON s.id = m.session_id
    GROUP BY s.id
    ORDER BY s.updated_at DESC
  `);
    res.json(sessions);
}));
// POST /api/chat/sessions - Crear nueva sesión
app.post("/api/chat/sessions", asyncH(async (req, res) => {
    const { topic } = req.body;
    const info = await run(db, "INSERT INTO chat_sessions (topic) VALUES (?)", [
        topic || "Chat General",
    ]);
    const session = await get(db, "SELECT * FROM chat_sessions WHERE id = ?", [
        info.lastInsertRowid,
    ]);
    res.status(201).json(session);
}));
// GET /api/chat/sessions/:id/messages - Obtener mensajes de una sesión
app.get("/api/chat/sessions/:id/messages", asyncH(async (req, res) => {
    const sessionId = Number(req.params.id);
    const messages = await all(db, "SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC", [sessionId]);
    res.json(messages);
}));
// POST /api/chat/sessions/:id/messages - Enviar mensaje y obtener respuesta
app.post("/api/chat/sessions/:id/messages", asyncH(async (req, res) => {
    const sessionId = Number(req.params.id);
    const { message, language = "ja" } = req.body;
    // Verificar si hay algún modelo de IA configurado
    const anyProviderConfigured = !!(LLAMACPP_HOST || OLLAMA_HOST || ZAI_API_KEY);
    if (!anyProviderConfigured) {
        return res.status(500).json({
            error: "Ningún modelo de IA está configurado",
            help: "Configura LLAMACPP_HOST (llama.cpp), OLLAMA_HOST (Ollama) o ZAI_API_KEY (zAI).",
        });
    }
    try {
        // Guardar mensaje del usuario
        await run(db, "INSERT INTO chat_messages (session_id, role, content) VALUES (?, ?, ?)", [sessionId, "user", message]);
        // Obtener historial de la conversación
        const history = await all(db, "SELECT role, content FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC", [sessionId]);
        // Obtener palabras aleatorias del vocabulario para contexto
        const randomWords = await all(db, "SELECT kanji, romaji, translation FROM words ORDER BY RAND() LIMIT 10");
        const vocabContext = randomWords
            .map((w) => `${w.kanji} (${w.romaji}): ${w.translation}`)
            .join("\n");
        // Preparar el prompt del sistema según el idioma
        const systemPrompt = language === "ja"
            ? `Eres un tutor de japonés amigable y servicial. Tu objetivo es ayudar al estudiante a practicar japonés de forma natural y educativa.
         Responde principalmente en japonés, pero puedes incluir explicaciones breves en español entre paréntesis cuando sea útil para el aprendizaje.
         Usa un nivel de japonés apropiado para estudiantes intermedios. Incluye furigana ocasionalmente para kanji difíciles.
         Aquí hay algunas palabras del vocabulario del estudiante que podrías usar en la conversación si es relevante:\n${vocabContext}
         Mantén las respuestas concisas pero educativas.`
            : `Eres un tutor de japonés amigable y servicial. Responde en español pero puedes incluir palabras o frases en japonés cuando sea educativo.
         El estudiante está aprendiendo japonés y quiere practicar.
         Aquí hay algunas palabras del vocabulario del estudiante:\n${vocabContext}
         Puedes hacer referencias a estas palabras si es relevante para la conversación.`;
        // Crear el array de mensajes para el modelo de IA
        const messages = [
            { role: "system", content: systemPrompt },
            ...history.slice(-10).map((m) => ({
                // Limitar a últimos 10 mensajes para no exceder límites
                role: m.role,
                content: m.content,
            })),
            { role: "user", content: message },
        ];
        // Llamar al modelo de IA configurado (llama.cpp > Ollama > zAI)
        const assistantMessage = await callLLM(messages);
        // Guardar respuesta del asistente
        const info = await run(db, "INSERT INTO chat_messages (session_id, role, content) VALUES (?, ?, ?)", [sessionId, "assistant", assistantMessage]);
        // Actualizar timestamp de la sesión
        await run(db, "UPDATE chat_sessions SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", [sessionId]);
        // Devolver la respuesta
        const savedMessage = await get(db, "SELECT * FROM chat_messages WHERE id = ?", [
            info.lastInsertRowid,
        ]);
        res.json(savedMessage);
    }
    catch (error) {
        console.error("Error en chat:", error);
        res.status(500).json({
            error: "Error processing chat message",
            details: error?.message,
        });
    }
}));
// DELETE /api/chat/sessions/:id - Eliminar una sesión y sus mensajes
app.delete("/api/chat/sessions/:id", asyncH(async (req, res) => {
    const sessionId = Number(req.params.id);
    // Mensajes y sesión se borran de forma atómica: si falla el borrado de la
    // sesión no quedan sus mensajes huérfanos a medias.
    const info = await withTransaction(db, async (tx) => {
        await tx.run("DELETE FROM chat_messages WHERE session_id = ?", [sessionId]);
        return tx.run("DELETE FROM chat_sessions WHERE id = ?", [sessionId]);
    });
    if (info.changes === 0) {
        return res.status(404).json({ error: "Session not found" });
    }
    res.json({ ok: true });
}));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0"; // 0.0.0.0 = todas las interfaces
// Traduce errores habituales de MySQL a códigos HTTP razonables.
//  -> 409 duplicados/clave ajena, 400 datos inválidos, 503 BD no disponible.
function httpStatusForDbError(err) {
    const code = err?.code ?? "";
    if (code === "ER_DUP_ENTRY" ||
        code === "ER_DUP_UNIQUE" ||
        code === "ER_NO_REFERENCED_ROW" ||
        code === "ER_NO_REFERENCED_ROW_2" ||
        code === "ER_ROW_IS_REFERENCED" ||
        code === "ER_ROW_IS_REFERENCED_2") {
        return 409;
    }
    if (code === "ER_BAD_NULL_ERROR" ||
        code === "ER_DATA_TOO_LONG" ||
        code === "ER_TRUNCATED_DATA" ||
        code === "WARN_DATA_TRUNCATED" ||
        code === "ER_BAD_DATA") {
        return 400;
    }
    if ([
        "ECONNREFUSED",
        "ECONNRESET",
        "ETIMEDOUT",
        "ENOTFOUND",
        "EPIPE",
        "EHOSTUNREACH",
        "ENETUNREACH",
        "PROTOCOL_CONNECTION_LOST",
        "ER_ACCESS_DENIED_ERROR",
        "ER_BAD_DB_ERROR",
    ].includes(code)) {
        return 503;
    }
    return null;
}
// Middleware global de errores: captura los rechazos de los handlers async
// (envueltos con asyncH) y cualquier error lanzado en las rutas.
app.use((err, req, res, _next) => {
    const status = httpStatusForDbError(err) ?? 500;
    console.error(`[ERROR] ${req.method} ${req.originalUrl}: ${err?.code ? `[${err.code}] ` : ""}${err?.message || err}`);
    if (!res.headersSent) {
        const message = status === 503
            ? "Base de datos no disponible; inténtalo en unos segundos"
            : status === 409
                ? "Registro duplicado"
                : "Error interno del servidor";
        res.status(status).json({ error: message });
    }
});
const server = app.listen(PORT, HOST, () => {
    console.log(`Backend listening on http://${HOST}:${PORT}`);
});
// La generación de lecciones puede tardar varios minutos (OCR + LLM).
// El timeout por defecto de Node (5 min) corta la petición antes de terminar.
server.requestTimeout = 15 * 60 * 1000;
// Cierre ordenado (SIGTERM de Docker en stop/redeploy, Ctrl+C en local):
// deja de aceptar peticiones, espera a las activas y cierra el pool de MySQL.
let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown)
        return;
    shuttingDown = true;
    console.log(`[INFO] ${signal} recibido: cerrando servidor y pool MySQL...`);
    server.close(() => {
        db.end()
            .then(() => process.exit(0))
            .catch(() => process.exit(0));
    });
    // Si alguna petición activa no termina, salimos igualmente tras 10 s.
    setTimeout(() => {
        console.warn("[INFO] Cierre forzado tras timeout de gracia (10 s)");
        process.exit(0);
    }, 10000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
// Handler global de errores no tratados
process.on('unhandledRejection', (reason, promise) => {
    console.error('[FATAL] Unhandled Promise Rejection detected!');
    if (reason instanceof Error) {
        console.error(`[ERROR] ${reason.message}`);
    }
    process.exit(1);
});
process.on('uncaughtException', (error) => {
    console.error('[FATAL] Uncaught Exception detected!');
    console.error(`[ERROR] ${error?.message || error?.toString() || 'Unknown'}`);
    process.exit(1);
});
// Manejar errores del servidor
server.on('error', (error) => {
    console.error('[ERROR] Server error:', error);
    if (error.code === 'EADDRINUSE') {
        console.error(`[ERROR] Port ${PORT} is already in use`);
    }
    process.exit(1);
});
