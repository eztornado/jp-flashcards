import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_NEWS_URL,
  DEFAULT_TEXT_VOICES,
  DAILY_TEXT_TOOLS,
  DailyTextBusyError,
  buildAgentMessages,
  buildGeneratedText,
  buildKanjiQuery,
  buildVocabQuery,
  cleanNewsTitle,
  decodeXmlEntities,
  clampInt,
  countJapaneseChars,
  createDailyTextTools,
  dateLabel,
  extractJson,
  generateDailyText,
  isDailyTextRunning,
  parseJlptLevel,
  parseNewsResponse,
  parseNewsTitles,
  parseRssTitles,
  randomOffsetFor,
  readDailyTextConfig,
  runDailyTextAgent,
  validateDailyDraft,
  type DailyTextConfig,
  type DailyToolFn,
} from "./daily-text.js";
import type {
  LlmChatFn,
  LlmMessage,
  LlmToolDef,
  LlmToolCall,
} from "./llm.js";
import { TextContentSchema } from "./texts.js";

const BASE_CFG: DailyTextConfig = {
  level: "N4",
  enabled: true,
  hour: 8,
  targetChars: 500,
  speakers: 3,
  maxSteps: 6,
  newsUrl: DEFAULT_NEWS_URL,
  titlePrefix: "Diario",
  maxNewsItems: 5,
};

// Borrador válido para la configuración base (3 interlocutores, ~500 chars se
// advierte pero no bloquea: la validez solo depende del esquema).
const VALID_DRAFT = {
  title: "El tiempo y los planes",
  description: "Tres amigos hablan del fin de semana",
  content: {
    lines: [
      { speaker: 1, kanji: "週末は何をしますか。", hiragana: "しゅうまつはなにをしますか。", spanish: "¿Qué harás el fin de semana?" },
      { speaker: 2, kanji: "雪がふったら、スキーに行きます。", hiragana: "ゆきがふったら、スキーにいきます。", spanish: "Si nieva, iré a esquiar." },
      { speaker: 3, kanji: "いいですね。天気も大丈夫そうです。", hiragana: "いいですね。てんきもだいじょうぶそうです。", spanish: "Qué bien. El tiempo también parece bien." },
    ],
    voices: { "1": "Kyoko" },
    names: { "1": "Yuki", "2": "Ken", "3": "Aoi" },
  },
};

// ===== parseJlptLevel =====

test("parseJlptLevel acepta los cinco niveles con cualquier mayúscula", () => {
  for (const level of ["N5", "N4", "N3", "N2", "N1"]) {
    assert.equal(parseJlptLevel(level), level);
    assert.equal(parseJlptLevel(level.toLowerCase()), level);
    assert.equal(parseJlptLevel(` ${level} `), level);
  }
});

test("parseJlptLevel rechaza valores inválidos", () => {
  for (const raw of [undefined, "", "N6", "N0", "n4x", "JLPT4", "4"]) {
    assert.equal(parseJlptLevel(raw), null, String(raw));
  }
});

// ===== readDailyTextConfig =====

test("readDailyTextConfig usa N4 y los valores por defecto", () => {
  const cfg = readDailyTextConfig({});
  assert.equal(cfg.level, "N4");
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.hour, 8);
  assert.equal(cfg.targetChars, 500);
  assert.equal(cfg.speakers, 3);
  assert.equal(cfg.maxSteps, 12);
  assert.equal(cfg.titlePrefix, "Diario");
  assert.equal(cfg.newsUrl, DEFAULT_NEWS_URL);
});

test("readDailyTextConfig respeta las variables de entorno", () => {
  const cfg = readDailyTextConfig({
    DAILY_TEXT_JLPT_LEVEL: "n3",
    DAILY_TEXT_ENABLED: "false",
    DAILY_TEXT_HOUR: "22",
    DAILY_TEXT_TARGET_CHARS: "700",
    DAILY_TEXT_SPEAKERS: "2",
    DAILY_TEXT_MAX_STEPS: "5",
    DAILY_TEXT_TITLE_PREFIX: "Kyō no Texto",
  });
  assert.equal(cfg.level, "N3");
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.hour, 22);
  assert.equal(cfg.targetChars, 700);
  assert.equal(cfg.speakers, 2);
  assert.equal(cfg.maxSteps, 5);
  assert.equal(cfg.titlePrefix, "Kyō no Texto");
});

test("readDailyTextConfig acota valores fuera de rango", () => {
  assert.equal(readDailyTextConfig({ DAILY_TEXT_SPEAKERS: "9" }).speakers, 5);
  assert.equal(readDailyTextConfig({ DAILY_TEXT_SPEAKERS: "1" }).speakers, 2);
  assert.equal(readDailyTextConfig({ DAILY_TEXT_HOUR: "99" }).hour, 23);
  assert.equal(readDailyTextConfig({ DAILY_TEXT_JLPT_LEVEL: "N8" }).level, "N4");
  assert.equal(readDailyTextConfig({ DAILY_TEXT_MAX_STEPS: "1" }).maxSteps, 4);
});

// ===== clampInt / consultas SQL de las herramientas =====

test("clampInt acota y usa el fallback con valores no numéricos", () => {
  assert.equal(clampInt("7", 1, 30, 10), 7);
  assert.equal(clampInt(99, 1, 30, 10), 30);
  assert.equal(clampInt(0, 1, 30, 10), 1);
  assert.equal(clampInt("abc", 1, 30, 10), 10);
  assert.equal(clampInt(undefined, 1, 30, 10), 10);
});

test("buildVocabQuery construye la consulta según los args del modelo", () => {
  const { sql, params } = buildVocabQuery({ busqueda: "天気", con_kanji: true, limite: 5 });
  assert.match(sql, /WHERE \(kanji LIKE \? OR reading LIKE \? OR translation LIKE \?\) AND kanji RLIKE/);
  assert.match(sql, /ORDER BY id LIMIT 5/);
  assert.deepEqual(params, ["%天気%", "%天気%", "%天気%"]);

  const plain = buildVocabQuery({});
  assert.doesNotMatch(plain.sql, /WHERE/);
  assert.match(plain.sql, /ORDER BY id LIMIT 10/);

  // el límite se acota y con_kanji solo filtra si es true
  const clamped = buildVocabQuery({ limite: 999, con_kanji: false });
  assert.match(clamped.sql, /LIMIT 30/);
  assert.doesNotMatch(clamped.sql, /RLIKE/);

  // muestreo aleatorio: OFFSET determinista que pasa el executor (sin RAND())
  const sampled = buildVocabQuery({}, 25);
  assert.match(sampled.sql, /ORDER BY id LIMIT 10 OFFSET 25/);
  assert.doesNotMatch(sampled.sql, /RAND/);
});

test("randomOffsetFor devuelve offsets válidos y seguros", () => {
  assert.equal(randomOffsetFor(0, 10), 0);
  assert.equal(randomOffsetFor(5, 10), 0);
  assert.equal(randomOffsetFor(10, 10), 0);
  assert.equal(randomOffsetFor(Number.NaN, 10), 0);
  assert.equal(randomOffsetFor(-3, 10), 0);
  const off = randomOffsetFor(100, 10);
  assert.ok(Number.isInteger(off) && off >= 0 && off <= 89, `offset ${off} fuera de rango`);
});

test("buildKanjiQuery busca en carácter, lecturas y significado", () => {
  const { sql, params } = buildKanjiQuery({ busqueda: "nieve", limite: 3 });
  assert.match(sql, /kanji LIKE \? OR onyomi LIKE \? OR kunyomi LIKE \? OR translation LIKE \?/);
  assert.match(sql, /ORDER BY id LIMIT 3/);
  assert.deepEqual(params, ["%nieve%", "%nieve%", "%nieve%", "%nieve%"]);
});

// ===== Definición de herramientas =====

test("las herramientas incluyen consulta de datos, validar y publicar", () => {
  const names = DAILY_TEXT_TOOLS.map((t: LlmToolDef) => t.function.name);
  assert.deepEqual(names, [
    "consultar_noticias",
    "buscar_vocabulario",
    "buscar_kanji",
    "textos_recientes",
    "validar_texto",
    "publicar_texto",
  ]);
  for (const tool of DAILY_TEXT_TOOLS) {
    assert.equal(tool.type, "function");
    assert.ok(tool.function.description.length > 10, tool.function.name);
    assert.equal(tool.function.parameters.type, "object");
  }
  // validar y publicar exigen el borrador completo
  for (const name of ["validar_texto", "publicar_texto"]) {
    const tool = DAILY_TEXT_TOOLS.find((t) => t.function.name === name)!;
    assert.deepEqual(tool.function.parameters.required, ["title", "description", "content"]);
  }
});

// ===== extractJson =====

test("extractJson extrae JSON limpio", () => {
  assert.deepEqual(extractJson('{"a": 1}'), { a: 1 });
});

test("extractJson tolera bloques markdown y texto alrededor", () => {
  const raw = 'Claro, aquí tienes:\n```json\n{"title": "日常", "n": [1, 2]}\n```\nEspero que guste.';
  assert.deepEqual(extractJson(raw), { title: "日常", n: [1, 2] });
});

test("extractJson toma el objeto mayor aunque haya llaves internas", () => {
  const raw = '{"content": {"lines": [{"kanji": "{}"}]}} texto final';
  assert.deepEqual(extractJson(raw), { content: { lines: [{ kanji: "{}" }] } });
});

test("extractJson lanza si no hay objeto", () => {
  assert.throws(() => extractJson("lo siento, no puedo"));
});

// ===== cleanNewsTitle / parseNewsTitles =====

test("cleanNewsTitle quita etiquetas ruby conservando el texto base", () => {
  assert.equal(
    cleanNewsTitle("<ruby>地震<rt>じしん</rt></ruby>があるう"),
    "地震があるう",
  );
  assert.equal(cleanNewsTitle("  タイトル  "), "タイトル");
  assert.equal(cleanNewsTitle(undefined as any), "");
});

test("parseNewsTitles soporta el formato objeto-por-fecha de NHK", () => {
  const data = {
    "2025-12-15": [
      { news_id: "abc123", title: "<ruby>台風<rt>たいふう</rt></ruby>9号" },
      { news_id: "def456", title: "冬の雪" },
    ],
    "2025-12-14": [{ news_id: "old1", title: "Noticia vieja" }],
  };
  const titles = parseNewsTitles(data, 5);
  assert.equal(titles.length, 3);
  assert.equal(titles[0].title, "台風9号");
  assert.equal(titles[0].url, "https://www3.nhk.or.jp/news/easy/abc123/abc123.html");
  assert.equal(titles[2].title, "Noticia vieja");
});

test("parseNewsTitles soporta el formato array de {key, value}", () => {
  const data = [
    { key: "2025-12-15", value: [{ news_id: "x", title: "新年の挨拶" }] },
  ];
  const titles = parseNewsTitles(data, 5);
  assert.equal(titles.length, 1);
  assert.equal(titles[0].title, "新年の挨拶");
});

test("parseNewsTitles respeta el máximo y devuelve [] con datos vacíos", () => {
  assert.deepEqual(parseNewsTitles({}, 5), []);
  assert.deepEqual(parseNewsTitles(null, 5), []);
  const many = Array.from({ length: 10 }, (_, i) => ({ title: `t${i}` }));
  assert.equal(parseNewsTitles(many, 3).length, 3);
});

// ===== parseRssTitles / parseNewsResponse =====

const RSS_SAMPLE = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
<channel>
<title>NHKニュース</title>
<item>
  <title><![CDATA[台風9号、九州に接近]]></title>
  <link>https://www3.nhk.or.jp/news/html/20261216/k1001.html</link>
  <pubDate>Tue, 15 Dec 2026 23:00:00 +0900</pubDate>
</item>
<item>
  <title>冬の雪、東日本で降雪</title>
  <link>https://www3.nhk.or.jp/news/html/20261216/k1002.html</link>
</item>
<item><title></title><link>https://x.example</link></item>
</channel>
</rss>`;

test("parseRssTitles extrae titulares y enlaces del RSS de NHK", () => {
  const titles = parseRssTitles(RSS_SAMPLE, 5);
  assert.equal(titles.length, 2); // el item sin titular se descarta
  assert.equal(titles[0].title, "台風9号、九州に接近");
  assert.equal(titles[0].url, "https://www3.nhk.or.jp/news/html/20261216/k1001.html");
  assert.equal(titles[1].title, "冬の雪、東日本で降雪");
});

test("parseRssTitles respeta el máximo y devuelve [] sin items", () => {
  assert.equal(parseRssTitles(RSS_SAMPLE, 1).length, 1);
  assert.deepEqual(parseRssTitles("<rss><channel/></rss>", 5), []);
  assert.deepEqual(parseRssTitles("", 5), []);
});

test("parseRssTitles tolera comentario/DOCTYPE inicial, items autocerrados y feeds truncados", () => {
  const messy = `<!-- generado por el servidor -->
<!DOCTYPE rss>
<?xml version="1.0"?>
<rss version="2.0"><channel>
<item><title>primera</title></item>
<item/>
<item><title>segunda</title></item>
<item><title>tercera truncada</tit`;
  const titles = parseRssTitles(messy, 5);
  // el truncado no tiene <title> completo y se descarta, pero no rompe antes
  assert.deepEqual(titles.map((t) => t.title), ["primera", "segunda"]);

  // el autocerrado sin contenido no aporta titulares pero tampoco rompe
  const selfClosed = parseRssTitles('<rss><item/></rss>', 5);
  assert.deepEqual(selfClosed, []);
});

test("parseRssTitles ignora <item> dentro de CDATA de la descripción", () => {
  const withCdata = `<rss><channel>
<item><title>real</title><description><![CDATA[HTML: <item><title>falsa</title></item> y más texto]]></description></item>
<item><title>segunda real</title></item>
</channel></rss>`;
  const titles = parseRssTitles(withCdata, 5);
  assert.deepEqual(
    titles.map((t) => t.title),
    ["real", "segunda real"],
  );
});

test("parseRssTitles decodifica entidades y respeta CDATA en titulares", () => {
  const xml = `<rss>
<item><title><![CDATA[会見「A & B」の話]]></title></item>
<item><title>Relación &amp; resultado &lt;esperado&gt;</title></item>
</rss>`;
  const titles = parseRssTitles(xml, 5);
  assert.equal(titles[0].title, "会見「A & B」の話");
  assert.equal(titles[1].title, "Relación & resultado <esperado>");
});

test("cleanNewsTitle decodifica entidades numéricas y nominales", () => {
  assert.equal(cleanNewsTitle("Precio &#8364;5 &amp; envío"), "Precio €5 & envío");
  assert.equal(cleanNewsTitle("comillas &quot;x&quot;"), 'comillas "x"');
});

test("decodeXmlEntities descarta entidades numéricas inválidas sin lanzar", () => {
  // fuera de rango Unicode, surrogates sueltos y NUL: "" en vez de RangeError
  assert.equal(decodeXmlEntities("&#99999999;"), "");
  assert.equal(decodeXmlEntities("&#xD800;"), "");
  assert.equal(decodeXmlEntities("&#0;"), "");
  assert.equal(decodeXmlEntities("&#99999999999999999999;"), "");
  // los válidos siguen funcionando, incluidos puntos fuera del BMP
  assert.equal(decodeXmlEntities("&#8364;&#x41;"), "€A");
  assert.equal(decodeXmlEntities("&#x1F600;"), "😀");
  // a través de cleanNewsTitle: el titular se limpia sin abortar el parseo
  // (la decodificación es el último paso, por eso quedan los dos espacios)
  assert.equal(cleanNewsTitle("a &#xD800; b"), "a  b");
});

test("parseNewsResponse detecta XML aunque no empiece por <?xml/<rss", () => {
  const withComments = "<!-- banner -->\n<!DOCTYPE rss>\n" + RSS_SAMPLE;
  const titles = parseNewsResponse(withComments, 5);
  assert.equal(titles[0].title, "台風9号、九州に接近");

  // feed que abre directamente por <channel>
  const channelFirst = '<channel><item><title>directo</title></item></channel>';
  assert.equal(parseNewsResponse(channelFirst, 5)[0].title, "directo");
});

test("parseNewsResponse parsea JSON que llega como string", () => {
  const asString = JSON.stringify({ "2026-12-16": [{ news_id: "a", title: "新年" }] });
  const titles = parseNewsResponse(asString, 5);
  assert.equal(titles[0].title, "新年");

  // string sin XML ni JSON válido → []
  assert.deepEqual(parseNewsResponse("texto cualquiera", 5), []);
});

test("parseNewsResponse elige parser XML o JSON según el contenido", () => {
  const rss = parseNewsResponse(RSS_SAMPLE, 5);
  assert.equal(rss[0].title, "台風9号、九州に接近");

  const json = parseNewsResponse({ "2026-12-16": [{ news_id: "a", title: "新年" }] }, 5);
  assert.equal(json[0].title, "新年");

  // con BOM/prolog antes del <rss también detecta XML
  const withProlog = parseNewsResponse("\ufeff<?xml version=\"1.0\"?>" + RSS_SAMPLE, 1);
  assert.equal(withProlog.length, 1);
});

// ===== countJapaneseChars / dateLabel =====

test("countJapaneseChars cuenta kana y kanji, no la traducción", () => {
  const content = TextContentSchema.parse({
    lines: [
      { speaker: 1, kanji: "今日は良い天気ですね。", hiragana: "きょうはてんきですね。", spanish: "Hoy hace buen tiempo, ¿verdad?" },
    ],
  });
  // kanji line: 今日は良い天気ですね = 10 (el 。 no es kana/kanji)
  // hiragana: きょうはてんきですね = 10
  assert.equal(countJapaneseChars(content), 20);
});

test("dateLabel formatea la fecha local con ceros", () => {
  assert.equal(dateLabel(new Date(2025, 11, 5)), "2025-12-05");
  assert.equal(dateLabel(new Date(2026, 0, 15)), "2026-01-15");
});

// ===== validateDailyDraft =====

test("un borrador con esquema válido pasa la validación", () => {
  const result = validateDailyDraft(VALID_DRAFT, BASE_CFG);
  assert.equal(result.valid, true);
  assert.deepEqual(result.issues, []);
  assert.equal(result.stats.lines, 3);
  assert.equal(result.stats.speakers, 3);
  assert.ok(result.stats.chars > 0);
});

test("la longitud fuera del objetivo y el nº de interlocutores son avisos, no errores", () => {
  const short = validateDailyDraft(
    { ...VALID_DRAFT, content: { ...VALID_DRAFT.content, lines: [VALID_DRAFT.content.lines[0]] } },
    BASE_CFG,
  );
  assert.equal(short.valid, true); // esquema válido
  assert.ok(short.warnings.some((w) => /Corto/.test(w)));
  assert.ok(short.warnings.some((w) => /3 interlocutores y hay 1/.test(w)));

  const long = validateDailyDraft(
    {
      ...VALID_DRAFT,
      content: {
        lines: Array.from({ length: 30 }, (_, i) => ({
          speaker: ((i % 3) + 1),
          kanji: "これはとても長い文章でして、実際にはもっと長いのですがテスト用に少しだけ伸ばしていますね。".repeat(4),
          hiragana: "これはとてもながいぶんしょうでして、じっさいにはもっとながいのですがてすとようにすこしだけのばしていますね。".repeat(4),
          spanish: "Es una frase muy larga para el test de longitud.",
        })),
      },
    },
    BASE_CFG,
  );
  assert.equal(long.valid, true);
  assert.ok(long.warnings.some((w) => /Largo/.test(w)));
});

test("un borrador con esquema inválido da issues y no es válido", () => {
  const badTranslation = {
    ...VALID_DRAFT,
    content: {
      ...VALID_DRAFT.content,
      lines: [{ speaker: 1, kanji: "あ", hiragana: "あ", spanish: "" }],
    },
  };
  const result = validateDailyDraft(badTranslation, BASE_CFG);
  assert.equal(result.valid, false);
  // zod agrupa los errores anidados bajo el campo raíz "content"
  assert.ok(result.issues.some((i) => /content.*traducci|traducci/i.test(i)));

  const badSpeaker = {
    ...VALID_DRAFT,
    content: {
      ...VALID_DRAFT.content,
      lines: [{ speaker: 9, kanji: "あ", hiragana: "あ", spanish: "a" }],
    },
  };
  const result2 = validateDailyDraft(badSpeaker, BASE_CFG);
  assert.equal(result2.valid, false);
  assert.ok(result2.issues.length > 0);
});

// ===== buildGeneratedText =====

test("buildGeneratedText completa las voces que faltan y aplica el marcador diario", () => {
  const draft = buildGeneratedText(VALID_DRAFT, {
    level: "N4",
    titlePrefix: "Diario",
    dateLabel: "2025-12-15",
  });
  assert.equal(draft.title, "Diario 2025-12-15 · El tiempo y los planes");
  assert.match(draft.description, /JLPT N4/);
  assert.match(draft.description, /Tres amigos hablan del fin de semana/);
  assert.equal(draft.content.voices["1"], "Kyoko");
  assert.equal(draft.content.voices["2"], DEFAULT_TEXT_VOICES["2"]);
  assert.equal(draft.content.voices["3"], DEFAULT_TEXT_VOICES["3"]);
  assert.equal(draft.content.names["2"], "Ken");
  assert.equal(draft.content.lines.length, 3);
});

test("buildGeneratedText pone título de reserva si el modelo no lo trae", () => {
  const draft = buildGeneratedText(
    { content: VALID_DRAFT.content },
    { level: "N4", titlePrefix: "Diario", dateLabel: "2025-12-15" },
  );
  assert.equal(draft.title, "Diario 2025-12-15 · Texto del día");
});

test("buildGeneratedText trunca título y descripción a los límites del esquema", () => {
  const draft = buildGeneratedText(
    { ...VALID_DRAFT, title: "あ".repeat(500), description: "x".repeat(2000) },
    { level: "N4", titlePrefix: "Diario", dateLabel: "2025-12-15" },
  );
  assert.ok(draft.title.length <= 200);
  assert.ok(draft.description.length <= 1000);
});

// ===== buildAgentMessages =====

test("el prompt del agente fija nivel, longitud, interlocutores y flujo con herramientas", () => {
  const messages = buildAgentMessages(BASE_CFG, "2025-12-15");
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, "system");
  assert.equal(messages[1].role, "user");
  const system = messages[0].content;
  const user = messages[1].content;
  assert.match(system, /Nivel JLPT N4/);
  assert.match(system, /~500 caracteres/);
  assert.match(system, /3 interlocutores/);
  assert.match(system, /buscar_vocabulario/);
  assert.match(system, /buscar_kanji/);
  assert.match(system, /validar_texto/);
  assert.match(system, /publicar_texto/);
  assert.match(system, /no inventes vocabulario/);
  assert.match(user, /2025-12-15/);
});

// ===== Bucle agéntico =====

/** Fábrica de un chat falso con un guion de respuestas. */
function fakeChat(script: { content?: string; toolCalls?: LlmToolCall[] }[]): {
  chat: LlmChatFn;
  calls: LlmMessage[][];
} {
  const calls: LlmMessage[][] = [];
  const chat: LlmChatFn = async (messages) => {
    calls.push(messages.map((m) => ({ ...m }) as LlmMessage));
    const next = script.shift();
    if (!next) throw new Error("el chat finto se quedó sin respuestas");
    return { content: next.content ?? "", toolCalls: next.toolCalls ?? [] };
  };
  return { chat, calls };
}

function toolCall(name: string, args: unknown, id = "call-1"): LlmToolCall {
  return { id, name, arguments: args as Record<string, unknown> };
}

/** BD finta: SELECT devuelve las filas dadas; INSERT simula un insertId. */
function fakeDb(selectRows: unknown[] = []) {
  return {
    query: async (sql: string) => {
      if (/^SELECT/i.test(sql.trim())) return [selectRows, []];
      return [{ insertId: 42, affectedRows: 1 }, []];
    },
  } as any;
}

test("el agente consulta datos y publica cuando el borrador es válido", async () => {
  const toolResults: { name: string; args: Record<string, unknown> }[] = [];
  const tools: Record<string, DailyToolFn> = {
    consultar_noticias: async (args) => {
      toolResults.push({ name: "consultar_noticias", args });
      return { noticias: [{ title: "新年の初売り" }] };
    },
    publicar_texto: async (args) => {
      toolResults.push({ name: "publicar_texto", args });
      return { publicado: true, id: 42, titulo: "Diario 2025-12-15 · El tiempo" };
    },
  };
  const { chat, calls } = fakeChat([
    { toolCalls: [toolCall("consultar_noticias", { limite: 3 }, "c1")] },
    { toolCalls: [toolCall("publicar_texto", VALID_DRAFT, "c2")] },
  ]);

  const result = await runDailyTextAgent({
    db: fakeDb(),
    chat,
    cfg: BASE_CFG,
    now: new Date(2025, 11, 15),
    tools,
  });

  assert.equal(result.status, "published");
  assert.equal(result.id, 42);
  assert.equal(result.steps, 2);
  assert.deepEqual(toolResults.map((t) => t.name), ["consultar_noticias", "publicar_texto"]);
  assert.deepEqual(toolResults[0].args, { limite: 3 });

  // 2ª llamada: el historial contiene el eco del assistant con tool_calls y
  // el resultado role:"tool" de consultar_noticias
  const second = calls[1];
  const assistantEcho = second.find((m) => m.role === "assistant");
  assert.ok(Array.isArray(assistantEcho?.tool_calls));
  const toolMsg = second.find((m) => m.role === "tool");
  assert.equal(toolMsg?.tool_call_id, "c1");
  assert.match(String(toolMsg?.content), /新年の初売り/);
});

test("si publicar_texto devuelve issues el agente reintenta y publica después", async () => {
  const tools: Record<string, DailyToolFn> = {
    publicar_texto: async (args) =>
      (args as any).title === "borrado-1"
        ? { publicado: false, issues: ["content: la traducción es obligatoria"] }
        : { publicado: true, id: 7, titulo: "Diario 2025-12-15 · ok" },
  };
  const { chat } = fakeChat([
    { toolCalls: [toolCall("publicar_texto", { ...VALID_DRAFT, title: "borrado-1" }, "c1")] },
    { toolCalls: [toolCall("publicar_texto", VALID_DRAFT, "c2")] },
  ]);

  const result = await runDailyTextAgent({
    db: fakeDb(),
    chat,
    cfg: BASE_CFG,
    now: new Date(2025, 11, 15),
    tools,
  });
  assert.equal(result.status, "published");
  assert.equal(result.id, 7);
  assert.equal(result.steps, 2);
});

test("herramienta desconocida y errores de herramientas normales se devuelven al modelo", async () => {
  const tools: Record<string, DailyToolFn> = {
    buscar_vocabulario: async () => {
      throw new Error("BD caída");
    },
  };
  // Paso 1: herramienta desconocida → error controlado. Paso 2: herramienta
  // normal que falla → error controlado. Paso 3: JSON directo → publicado.
  const calls: LlmMessage[][] = [];
  const chat: LlmChatFn = async (messages) => {
    calls.push(messages.map((m) => ({ ...m }) as LlmMessage));
    if (calls.length === 1) return { content: "", toolCalls: [toolCall("herramienta_inventada", {}, "c1")] };
    if (calls.length === 2) return { content: "", toolCalls: [toolCall("buscar_vocabulario", {}, "c2")] };
    return { content: JSON.stringify(VALID_DRAFT), toolCalls: [] };
  };

  const result = await runDailyTextAgent({
    db: fakeDb(),
    chat,
    cfg: BASE_CFG,
    now: new Date(2025, 11, 15),
    tools,
  });
  assert.equal(result.status, "published");
  assert.equal(result.steps, 3);

  const unknownMsg = calls[1].find((m) => m.role === "tool" && m.tool_call_id === "c1");
  assert.match(String(unknownMsg?.content), /Herramienta desconocida/);
  const errorMsg = calls[2].find((m) => m.role === "tool" && m.tool_call_id === "c2");
  assert.match(String(errorMsg?.content), /BD caída/);
});

test("un fallo de infraestructura en publicar_texto aborta la ejecución", async () => {
  const tools: Record<string, DailyToolFn> = {
    publicar_texto: async () => {
      throw new Error("BD caída");
    },
  };
  const chat: LlmChatFn = async () => ({
    content: "",
    toolCalls: [toolCall("publicar_texto", VALID_DRAFT, "c1")],
  });
  // No se reintenta ni se alimenta al modelo: el error se propaga.
  await assert.rejects(
    runDailyTextAgent({
      db: fakeDb(),
      chat,
      cfg: BASE_CFG,
      now: new Date(2025, 11, 15),
      tools,
    }),
    /BD caída/,
  );
});

test("buscar_vocabulario reintenta con OFFSET 0 si el muestreo devuelve vacío", async () => {
  const queries: string[] = [];
  const db = {
    query: async (sql: string) => {
      queries.push(sql);
      if (/COUNT/i.test(sql)) return [[{ n: 100 }], []];
      if (/OFFSET/.test(sql)) return [[], []]; // filas borradas entre COUNT y SELECT
      return [[{ kanji: "天気", reading: "てんき", translation: "tiempo" }], []];
    },
  } as any;
  const tools = createDailyTextTools({ db, cfg: BASE_CFG, now: new Date(2025, 11, 15) });
  const result = (await tools.buscar_vocabulario({ aleatorio: true, limite: 5 })) as any;
  assert.equal(result.palabras.length, 1);
  // dos SELECT de vocabulario: el muestreo con OFFSET y el reintento sin él
  const selects = queries.filter((q) => /^SELECT kanji/i.test(q));
  assert.equal(selects.length, 2);
  assert.match(selects[0], /OFFSET/);
  assert.doesNotMatch(selects[1], /OFFSET/);
});

test("sin tool calls el agente avisa y acepta el JSON directo como fallback", async () => {
  const { chat, calls } = fakeChat([
    { content: "Voy a pensar..." },
    { content: `\`\`\`json\n${JSON.stringify(VALID_DRAFT)}\n\`\`\`` },
  ]);
  const db = fakeDb();
  const result = await runDailyTextAgent({
    db,
    chat,
    cfg: BASE_CFG,
    now: new Date(2025, 11, 15),
    tools: createDailyTextTools({ db, cfg: BASE_CFG, now: new Date(2025, 11, 15) }),
  });
  assert.equal(result.status, "published");
  assert.equal(result.id, 42);
  assert.equal(result.steps, 2);
  const nudge = calls[1].filter((m) => m.role === "user");
  assert.ok(nudge.some((m) => /No has usado ninguna herramienta/.test(m.content)));
});

test("el bucle lanza si se agotan los pasos sin publicar", async () => {
  const chat: LlmChatFn = async () => ({ content: "pensando...", toolCalls: [] });
  await assert.rejects(
    runDailyTextAgent({
      db: fakeDb(),
      chat,
      cfg: { ...BASE_CFG, maxSteps: 3 },
      now: new Date(2025, 11, 15),
      tools: {},
    }),
    /no publicó el texto tras 3 pasos/,
  );
});

test("buscar_vocabulario muestrea con COUNT + OFFSET, sin RAND()", async () => {
  const queries: string[] = [];
  const db = {
    query: async (sql: string) => {
      queries.push(sql);
      if (/COUNT/i.test(sql)) return [[{ n: 100 }], []];
      return [[{ kanji: "天気", reading: "てんき", translation: "tiempo" }], []];
    },
  } as any;
  const tools = createDailyTextTools({ db, cfg: BASE_CFG, now: new Date(2025, 11, 15) });
  const result = (await tools.buscar_vocabulario({
    aleatorio: true,
    con_kanji: true,
    limite: 5,
  })) as any;
  assert.equal(result.palabras.length, 1);
  const count = queries.find((q) => /COUNT/i.test(q));
  assert.match(count!, /SELECT COUNT\(\*\) AS n FROM words WHERE kanji RLIKE/);
  const select = queries.find((q) => /^SELECT kanji/i.test(q));
  assert.match(select!, /ORDER BY id LIMIT 5/);
  assert.doesNotMatch(select!, /RAND/);
});

// ===== generateDailyText (deduplicación con BD finta) =====

test("generateDailyText salta si el texto de hoy ya existe", async () => {
  const db = {
    query: async () => [[{ id: 1 }], []], // ya hay texto diario hoy
  } as any;
  const chat: LlmChatFn = async () => {
    throw new Error("no debería llamar al LLM");
  };
  const result = await generateDailyText(db, chat, BASE_CFG, { now: new Date(2025, 11, 15) });
  assert.deepEqual(result, { status: "skipped", reason: "already-generated" });
});

test("generateDailyText lanza el agente cuando no hay texto de hoy", async () => {
  const db = {
    query: async (sql: string) => (/^SELECT/i.test(sql.trim()) ? [[], []] : [{ insertId: 9, affectedRows: 1 }]),
  } as any;
  const tools: Record<string, DailyToolFn> = {
    publicar_texto: async () => ({ publicado: true, id: 9, titulo: "Diario 2025-12-15 · t" }),
  };
  const { chat } = fakeChat([
    { toolCalls: [toolCall("publicar_texto", VALID_DRAFT, "c1")] },
  ]);
  const result = await generateDailyText(db, chat, BASE_CFG, {
    now: new Date(2025, 11, 15),
    tools,
  });
  assert.equal(result.status, "created");
  assert.equal(result.status === "created" && result.id, 9);
  assert.equal(isDailyTextRunning(), false); // el cerrojo se libera al terminar
});

test("generateDailyText serializa generaciones concurrentes (cerrojo)", async () => {
  const db = { query: async () => [[], []] } as any;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chat: LlmChatFn = async () => {
    await gate; // primera generación "colgada" hasta que el test la libere
    return { content: "", toolCalls: [toolCall("publicar_texto", VALID_DRAFT, "c1")] };
  };
  const tools: Record<string, DailyToolFn> = {
    publicar_texto: async () => ({ publicado: true, id: 1, titulo: "Diario 2025-12-15 · t" }),
  };
  const opts = { now: new Date(2025, 11, 15), tools };

  const first = generateDailyText(db, chat, BASE_CFG, opts);
  assert.equal(isDailyTextRunning(), true);
  await assert.rejects(
    generateDailyText(db, chat, BASE_CFG, opts),
    DailyTextBusyError,
  );
  release();
  const result = await first;
  assert.equal(result.status, "created");
  assert.equal(isDailyTextRunning(), false);
});
