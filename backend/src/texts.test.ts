import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_TEXT_SPEAKERS,
  TextContentSchema,
  TextCreateSchema,
  parseContent,
  serializeContent,
  summarizeContent,
  type TextContent,
} from "./texts.js";

const VALID_CONTENT: TextContent = {
  lines: [
    { speaker: 1, kanji: "こんにちは", hiragana: "こんにちは", spanish: "Hola" },
    { speaker: 2, kanji: "はじめまして", hiragana: "はじめまして", spanish: "Encantado de conocerte" },
  ],
  voices: { "1": "Kyoko", "2": "Otoya" },
  names: { "1": "Yuki", "2": "Ken" },
};

test("el contenido válido pasa la validación", () => {
  const parsed = TextContentSchema.parse(VALID_CONTENT);
  assert.equal(parsed.lines.length, 2);
  assert.equal(parsed.voices["1"], "Kyoko");
  // names es opcional: con default queda como objeto
  assert.deepEqual(TextContentSchema.parse({ lines: VALID_CONTENT.lines }).names, {});
});

test("rechaza más interlocutores de los permitidos", () => {
  const result = TextContentSchema.safeParse({
    lines: [{ speaker: MAX_TEXT_SPEAKERS + 1, kanji: "あ", hiragana: "あ", spanish: "a" }],
  });
  assert.equal(result.success, false);
});

test("rechaza líneas vacías o sin traducción", () => {
  const cases = [
    { lines: [] },
    { lines: [{ speaker: 1, kanji: "", hiragana: "あ", spanish: "a" }] },
    { lines: [{ speaker: 1, kanji: "あ", hiragana: "", spanish: "a" }] },
    { lines: [{ speaker: 1, kanji: "あ", hiragana: "あ", spanish: "" }] },
  ];
  for (const c of cases) {
    assert.equal(TextContentSchema.safeParse(c).success, false, JSON.stringify(c));
  }
});

test("rechaza claves de voz/interlocutor fuera del rango 1-5", () => {
  const result = TextContentSchema.safeParse({
    lines: VALID_CONTENT.lines,
    voices: { "6": "Kyoko" },
  });
  assert.equal(result.success, false);
});

test("crear un texto exige título", () => {
  const ok = TextCreateSchema.safeParse({ title: "Saludos", content: VALID_CONTENT });
  assert.equal(ok.success, true);
  assert.equal(ok.success && ok.data.description, "");

  const bad = TextCreateSchema.safeParse({ content: VALID_CONTENT });
  assert.equal(bad.success, false);
});

test("serializar y parsear es un round-trip estable (JSON en BD)", () => {
  const json = serializeContent(VALID_CONTENT);
  assert.equal(typeof json, "string");
  assert.deepEqual(parseContent(json), VALID_CONTENT);
  // mysql2 también podría devolver la columna JSON ya parseada
  assert.deepEqual(parseContent(JSON.parse(json)), VALID_CONTENT);
});

test("summarizeContent cuenta líneas e interlocutores distintos", () => {
  const summary = summarizeContent(VALID_CONTENT);
  assert.equal(summary.lineCount, 2);
  assert.equal(summary.speakerCount, 2);
  assert.deepEqual(summary.speakers, [1, 2]);

  const single = summarizeContent({
    lines: [
      { speaker: 3, kanji: "あ", hiragana: "あ", spanish: "a" },
      { speaker: 3, kanji: "い", hiragana: "い", spanish: "i" },
    ],
    voices: {},
    names: {},
  });
  assert.equal(single.speakerCount, 1);
  assert.deepEqual(single.speakers, [3]);
});
