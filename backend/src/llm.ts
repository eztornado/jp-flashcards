import axios from "axios";

/**
 * Capa de acceso al modelo de IA (única para todo el backend).
 *
 * Resuelve el proveedor según las variables de entorno, con la prioridad ya
 * establecida en el proyecto: llama.cpp > Ollama > zAI (solo si hay API key).
 *
 * Expone dos funciones:
 *
 *   - callLLM: chat clásico texto → texto (chat, lecciones, quiz...).
 *   - callLLMWithTools: chat con function calling (tool calls) para agentes,
 *     p. ej. el generador diario de textos (src/daily-text.ts), que necesita
 *     consultar el modelo de datos (vocabulario, kanji, noticias) e iterar
 *     hasta producir un texto válido.
 *
 * Ambas comparten configuración, reintentos y mapeo de errores.
 */

// Configuración de zAI GLM (retrocompatibilidad, solo si hay ZAI_API_KEY).
// ZAI_BASE_URL permite apuntar a un endpoint OpenAI-compatible propio
// (p. ej. el coding plan de z.ai: https://api.z.ai/api/coding/paas/v4);
// el código llama a {ZAI_BASE_URL}/chat/completions con Bearer ZAI_API_KEY.
export const ZAI_API_KEY = process.env.ZAI_API_KEY || "";
export const ZAI_MODEL = process.env.ZAI_MODEL || "glm-4-flash";
// Modelo con visión (GLM-4V) para validar dibujos a mano alzada del quiz.
export const ZAI_VISION_MODEL = process.env.ZAI_VISION_MODEL || "glm-4v-flash";
export const ZAI_BASE_URL = (process.env.ZAI_BASE_URL || "https://open.bigmodel.cn/api/paas/v4").replace(/\/$/, "");

// Configuración de Ollama local
export const OLLAMA_HOST = process.env.OLLAMA_HOST || "";
export const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "llama3.1";

// Configuración de llama.cpp (servidor OpenAI-compatible).
// Tiene prioridad sobre Ollama si está configurado.
export const LLAMACPP_HOST = (process.env.LLAMACPP_HOST || "").replace(/\/$/, "");
export const LLAMACPP_MODEL = process.env.LLAMACPP_MODEL || "gemma4:12b";

// Timeouts (ms). El LLM normal tarda 60-120 s por respuesta agéntica.
const LLM_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 600_000);

const OLLAMA_CHAT_URL = OLLAMA_HOST
  ? `${OLLAMA_HOST.replace(/\/$/, "")}/api/chat`
  : "";

export type LlmProvider = "llama.cpp" | "Ollama" | "zAI";

/**
 * Resuelve el proveedor activo.
 *
 * Por defecto manda la prioridad histórica del proyecto: llama.cpp > Ollama >
 * zAI (el primero que esté configurado). LLM_PROVIDER ("llama.cpp", "ollama",
 * "zai") permite FORZAR el proveedor cuando hay varios configurados, p. ej.
 * para usar el coding plan de z.ai sin vaciar LLAMACPP_HOST. El override se
 * ignora (con aviso) si al proveedor elegido le falta su configuración.
 */
export function resolveActiveProvider(
  env: NodeJS.ProcessEnv = process.env,
): LlmProvider | null {
  const override = String(env.LLM_PROVIDER || "").trim().toLowerCase();
  const hasLlamacpp = Boolean((env.LLAMACPP_HOST || "").trim());
  const hasOllama = Boolean((env.OLLAMA_HOST || "").trim());
  const hasZai = Boolean((env.ZAI_API_KEY || "").trim());
  if (override) {
    if ((override === "llama.cpp" || override === "llamacpp") && hasLlamacpp) {
      return "llama.cpp";
    }
    if (override === "ollama" && hasOllama) return "Ollama";
    if (override === "zai" && hasZai) return "zAI";
    console.warn(
      `[llm] LLM_PROVIDER="${override}" ignorado: falta la configuración del proveedor (LLAMACPP_HOST/OLLAMA_HOST/ZAI_API_KEY). Se usa la prioridad por defecto.`,
    );
  }
  return hasLlamacpp ? "llama.cpp" : hasOllama ? "Ollama" : hasZai ? "zAI" : null;
}

export const activeProvider: LlmProvider | null = resolveActiveProvider();

// Resuelve el identificador real del modelo en el servidor llama.cpp.
// El modelo puede estar cargado con un id tipo ruta ("/root/llama-models/gemma-4-...gguf"),
// así que consultamos /v1/models y buscamos el que coincida con LLAMACPP_MODEL
// por substring (ej: "gemma4:12b" -> gemma-4-12b...). Cacheamos el resultado.
let llamacppModelIdCache: string | null = null;
export async function resolveLlamacppModel(): Promise<string> {
  if (llamacppModelIdCache) return llamacppModelIdCache;
  try {
    const r = await axios.get(`${LLAMACPP_HOST}/v1/models`, { timeout: 10_000 });
    const ids: string[] = (r.data?.data ?? r.data?.models ?? [])
      .map((m: any) => m.id || m.model || m.name)
      .filter((id: any) => typeof id === "string" && id.length > 0);
    const wanted = LLAMACPP_MODEL.toLowerCase().replace(/[^a-z0-9]/g, "");
    const found =
      ids.find((id) => {
        const norm = id.toLowerCase().replace(/[^a-z0-9]/g, "");
        return norm.includes(wanted) || wanted.includes(norm);
      }) || ids[0];
    if (found) {
      console.log(`[llama.cpp] Modelo resuelto: ${found} (buscado: ${LLAMACPP_MODEL})`);
      llamacppModelIdCache = found;
      return found;
    }
  } catch (e: any) {
    console.warn("[llama.cpp] No se pudo listar modelos:", e?.message);
  }
  return LLAMACPP_MODEL;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isTimeoutError(err: any): boolean {
  return (
    err?.code === "ECONNABORTED" ||
    err?.code === "ETIMEDOUT" ||
    /timeout of \d+ms exceeded/i.test(err?.message ?? "")
  );
}

// Texto legible de un error HTTP: "HTTP 500 (sin cuerpo)", "HTTP 503: no available server"...
export function describeHttpError(err: any): string {
  if (err?.response) {
    const data = err.response.data;
    const body = typeof data === "string" ? data : JSON.stringify(data ?? {});
    const trimmed = (body || "").trim();
    const suffix =
      trimmed && trimmed !== "{}" ? `: ${trimmed.slice(0, 300)}` : " (sin cuerpo)";
    return `HTTP ${err.response.status}${suffix}`;
  }
  const detail = [err?.code, err?.message].filter(Boolean).join(": ");
  return detail || String(err);
}

// Solo reintentamos fallos transitorios. Un timeout NO se reintenta: ya hemos
// esperado varios minutos y duplicarlo empeora la experiencia.
function isRetryableError(err: any): boolean {
  if (err?.response) {
    const status = err.response.status;
    return status >= 500 || status === 429;
  }
  if (isTimeoutError(err)) return false;
  return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH/i.test(
    String(err?.code ?? ""),
  );
}

// Reintenta una llamada externa (el router de llama.cpp devuelve 500 sin cuerpo
// mientras recarga el modelo, y el OCR a veces responde 503 puntualmente).
export async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = 2,
  delayMs = 4_000,
): Promise<T> {
  let lastError: any;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      if (i === attempts || !isRetryableError(err)) throw err;
      console.warn(
        `[${label}] Intento ${i}/${attempts} falló (${describeHttpError(err)}). Reintentando en ${delayMs * i} ms...`,
      );
      await sleep(delayMs * i);
    }
  }
  throw lastError;
}

// Convierte un error de proveedor en un Error con mensaje accionable.
function throwLlmProviderError(error: any, provider: LlmProvider | null): never {
  // Errores propios (respuesta vacía, límite de tokens...): se propagan tal cual.
  if (!error?.response && !error?.code) throw error;

  const apiMessage = error.response?.data?.error?.message;
  const status = error.response?.status;
  const detail = describeHttpError(error);
  const targetHost =
    provider === "llama.cpp"
      ? LLAMACPP_HOST
      : provider === "Ollama"
        ? OLLAMA_HOST
        : ZAI_BASE_URL;

  let hint = "";
  if (!error.response) {
    hint = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH/i.test(
      detail,
    )
      ? ` (¿es alcanzable ${targetHost} desde este servidor? ¿VPN/Netbird conectada?)`
      : "";
  } else if (status && status >= 500) {
    hint = " (el servidor del modelo puede estar cargando o reiniciándose; reintenta en unos segundos)";
  }

  console.error(`[LLM Error] ${provider}: ${detail}${hint}`);

  throw new Error(
    apiMessage
      ? `${apiMessage} (${provider}, HTTP ${status})`
      : `Error al comunicarse con el modelo de IA (${provider}): ${detail}${hint}`,
  );
}

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** tool_calls del assistant (formato OpenAI), para el historial agéntico. */
  tool_calls?: unknown[];
  /** En respuestas role:"tool", id de la tool call que responde. */
  tool_call_id?: string;
  /** En respuestas role:"tool", nombre de la herramienta. */
  name?: string;
}

export interface LlmToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    /** JSON Schema de los argumentos (formato OpenAI). */
    parameters: Record<string, unknown>;
  };
}

/** Una tool call devuelta por el modelo, con argumentos ya parseados. */
export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LlmChatResponse {
  /** Texto de respuesta (puede venir vacío si solo hay tool calls). */
  content: string;
  /** Tool calls solicitadas por el modelo (vacías en respuestas normales). */
  toolCalls: LlmToolCall[];
}

export interface LlmExtraOptions {
  temperature?: number;
  num_ctx?: number;
  max_tokens?: number;
}

/** Firma mínima de callLLM (chat clásico) para no acoplar los llamadores. */
export type LlmFn = (
  messages: { role: string; content: string }[],
  extraOptions?: LlmExtraOptions,
) => Promise<string>;

/** Firma de callLLMWithTools, inyectable en los agentes para testearlos. */
export type LlmChatFn = (
  messages: LlmMessage[],
  tools: LlmToolDef[],
  extraOptions?: LlmExtraOptions,
) => Promise<LlmChatResponse>;

// Función auxiliar para llamar al modelo de IA.
// El proveedor se resuelve AQUÍ (no en los puntos de llamada) según los env:
// prioridad llama.cpp > Ollama > zAI. zAI solo se usa si hay ZAI_API_KEY.
export async function callLLM(
  messages: any[],
  extraOptions?: LlmExtraOptions,
): Promise<string> {
  if (!activeProvider) {
    throw new Error(
      "Ningún modelo de IA está configurado: define LLAMACPP_HOST (llama.cpp), OLLAMA_HOST (Ollama) o ZAI_API_KEY (zAI) en el .env"
    );
  }
  try {
    const isLlamacpp = activeProvider === "llama.cpp";
    const isOllama = activeProvider === "Ollama";

    if (isLlamacpp) {
      // Llamada a llama.cpp usando la API OpenAI-compatible /v1/chat/completions
      const llamacppModel = await resolveLlamacppModel();
      console.log("[llama.cpp Request] URL:", `${LLAMACPP_HOST}/v1/chat/completions`);
      console.log("[llama.cpp Request] Model:", llamacppModel);

      const response = await withRetry(
        "llama.cpp",
        () =>
          axios.post(
            `${LLAMACPP_HOST}/v1/chat/completions`,
            {
              model: llamacppModel,
              messages: messages.map((m) => ({ role: m.role, content: m.content })),
              stream: false,
              temperature: extraOptions?.temperature ?? 0.7,
              max_tokens: extraOptions?.max_tokens ?? 2048,
            },
            {
              headers: { "Content-Type": "application/json" },
              timeout: LLM_TIMEOUT_MS,
              maxBodyLength: Infinity,
            }
          ),
        // El router recarga el modelo cuando otro cliente pide uno distinto:
        // 3 intentos cubren los reinicios típicos de ~20 s.
        3,
        5_000,
      );

      console.log("[llama.cpp Response] Status:", response.status);

      const choice = response.data.choices?.[0];
      console.log(
        "[llama.cpp Response] finish_reason:",
        choice?.finish_reason,
        "| reasoning chars:",
        choice?.message?.reasoning_content?.length ?? 0,
      );

      // Los modelos "thinking" (como gemma4) pueden devolver el texto en
      // reasoning_content si agotan los tokens antes de emitir content.
      const reply = choice?.message?.content || "";
      if (!reply) {
        if (choice?.finish_reason === "length") {
          throw new Error(
            "El modelo agotó el límite de tokens antes de escribir la respuesta. " +
            "Prueba con menos capturas o con un modelo sin razonamiento."
          );
        }
        if (choice?.message?.reasoning_content) {
          throw new Error(
            "El modelo solo devolvió razonamiento interno (reasoning_content) sin respuesta final. " +
            "Prueba de nuevo o usa otro modelo."
          );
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

      const response = await axios.post(
        OLLAMA_CHAT_URL,
        {
          model: OLLAMA_MODEL,
          messages: ollamaMessages,
          stream: false,
          options: {
            temperature: extraOptions?.temperature ?? 0.7,
            top_p: 0.9,
            ...(extraOptions?.num_ctx ? { num_ctx: extraOptions.num_ctx } : {}),
          },
        },
        {
          headers: {
            "Content-Type": "application/json",
          },
        }
      );

      console.log("[Ollama Response] Status:", response.status);
      console.log("[Ollama Response] Data:", JSON.stringify(response.data, null, 2));

      const reply = response.data.message?.content || response.data.response || "";
      if (!reply) {
        console.error("[Ollama Error] Empty response, full data:", response.data);
        return "Lo siento, no pude generar una respuesta.";
      }
      return reply;
    } else {
      // zAI GLM (retrocompatibilidad, solo si ZAI_API_KEY está seteada)
      const response = await axios.post(
        `${ZAI_BASE_URL}/chat/completions`,
        {
          model: ZAI_MODEL,
          messages: messages,
          temperature: extraOptions?.temperature ?? 0.7,
          max_tokens: extraOptions?.max_tokens ?? 500,
          stream: false,
        },
        {
          headers: {
            Authorization: `Bearer ${ZAI_API_KEY}`,
            "Content-Type": "application/json",
          },
        }
      );

      return (
        response.data.choices[0]?.message?.content ||
        "Lo siento, no pude generar una respuesta."
      );
    }
  } catch (error: any) {
    throwLlmProviderError(error, activeProvider);
  }
}

// ===== Chat con herramientas (function calling) =====

/** Los argumentos llegan como string JSON (OpenAI) o como objeto (Ollama). */
function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function parseToolCalls(raw: any): LlmToolCall[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((tc: any, i: number): LlmToolCall => ({
      id: String(tc?.id || tc?.function?.name || `call_${i}`),
      name: String(tc?.function?.name ?? ""),
      arguments: parseToolArgs(tc?.function?.arguments),
    }))
    .filter((tc) => tc.name);
}

/**
 * Normaliza el historial al formato común: los tres proveedores aceptan
 * role/content; llama.cpp y zAI (OpenAI) exigen tool_calls y tool_call_id
 * explícitos para correlacionar las respuestas role:"tool".
 */
function normalizeMessages(messages: LlmMessage[]): unknown[] {
  return messages.map((m) => {
    const out: Record<string, unknown> = { role: m.role, content: m.content ?? "" };
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.name) out.name = m.name;
    return out;
  });
}

/**
 * Chat con function calling (tool calls). Devuelve el contenido y las tool
 * calls solicitadas por el modelo; el bucle del agente (daily-text.ts) las
 * ejecuta y añade los resultados al historial como mensajes role:"tool".
 *
 * Soportado por: llama.cpp (/v1/chat/completions con tools), Ollama
 * (/api/chat con tools) y zAI GLM-4 (formato OpenAI). Si el modelo no sabe
 * usar herramientas, simplemente devolverá content sin toolCalls.
 */
export async function callLLMWithTools(
  messages: LlmMessage[],
  tools: LlmToolDef[],
  extraOptions?: LlmExtraOptions,
): Promise<LlmChatResponse> {
  if (!activeProvider) {
    throw new Error(
      "Ningún modelo de IA está configurado: define LLAMACPP_HOST (llama.cpp), OLLAMA_HOST (Ollama) o ZAI_API_KEY (zAI) en el .env"
    );
  }
  try {
    if (activeProvider === "llama.cpp") {
      const llamacppModel = await resolveLlamacppModel();
      console.log(
        "[llama.cpp Request] URL:",
        `${LLAMACPP_HOST}/v1/chat/completions (tools: ${tools.length})`,
      );

      const response = await withRetry(
        "llama.cpp",
        () =>
          axios.post(
            `${LLAMACPP_HOST}/v1/chat/completions`,
            {
              model: llamacppModel,
              messages: normalizeMessages(messages),
              tools,
              tool_choice: "auto",
              stream: false,
              temperature: extraOptions?.temperature ?? 0.7,
              max_tokens: extraOptions?.max_tokens ?? 2048,
            },
            {
              headers: { "Content-Type": "application/json" },
              timeout: LLM_TIMEOUT_MS,
              maxBodyLength: Infinity,
            },
          ),
        3,
        5_000,
      );

      const message = response.data.choices?.[0]?.message ?? {};
      return {
        content: message.content || "",
        toolCalls: parseToolCalls(message.tool_calls),
      };
    }

    if (activeProvider === "Ollama") {
      console.log("[Ollama Request] URL:", OLLAMA_CHAT_URL, `(tools: ${tools.length})`);

      const response = await axios.post(
        OLLAMA_CHAT_URL,
        {
          model: OLLAMA_MODEL,
          messages: normalizeMessages(messages),
          tools,
          stream: false,
          options: {
            temperature: extraOptions?.temperature ?? 0.7,
            top_p: 0.9,
            ...(extraOptions?.num_ctx ? { num_ctx: extraOptions.num_ctx } : {}),
          },
        },
        {
          headers: { "Content-Type": "application/json" },
          timeout: LLM_TIMEOUT_MS,
        },
      );

      const message = response.data.message ?? {};
      return {
        content: message.content || response.data.response || "",
        toolCalls: parseToolCalls(message.tool_calls),
      };
    }

    // zAI GLM-4 (formato OpenAI)
    const response = await axios.post(
      `${ZAI_BASE_URL}/chat/completions`,
      {
        model: ZAI_MODEL,
        messages: normalizeMessages(messages),
        tools,
        tool_choice: "auto",
        temperature: extraOptions?.temperature ?? 0.7,
        max_tokens: extraOptions?.max_tokens ?? 2048,
        stream: false,
      },
      {
        headers: {
          Authorization: `Bearer ${ZAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        timeout: LLM_TIMEOUT_MS,
      },
    );

    const message = response.data.choices?.[0]?.message ?? {};
    return {
      content: message.content || "",
      toolCalls: parseToolCalls(message.tool_calls),
    };
  } catch (error: any) {
    throwLlmProviderError(error, activeProvider);
  }
}
