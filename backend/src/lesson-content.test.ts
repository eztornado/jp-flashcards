import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeKana,
  normalizeTranslation,
  parseLessonHtml,
  toRomaji,
} from "./lesson-content.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoHtml = path.resolve(here, "../../html");

test("romaniza kana con sokuon, yōon y vocal larga", () => {
  assert.equal(toRomaji("がくせい"), "gakusei");
  assert.equal(toRomaji("しゅくだい"), "shukudai");
  assert.equal(toRomaji("きって"), "kitte");
  assert.equal(toRomaji("しんぶん"), "shinbun");
  assert.equal(toRomaji("コーヒー"), "koohii");
  assert.equal(toRomaji("chūgokujin"), "chugokujin");
});

test("normaliza katakana y traducciones para el emparejamiento", () => {
  assert.equal(normalizeKana("アメリカじん"), normalizeKana("あめりかじん"));
  assert.equal(normalizeTranslation("El estudiante universitario"), "estudiante universitario");
  assert.equal(normalizeTranslation("¿Quién?"), "quien");
});

test("parsea una lección con vocabulario, ejemplos y ejercicios", () => {
  const file = path.join(repoHtml, "L1-1.html");
  if (!fs.existsSync(file)) return; // test unitario también válido sin el repo html
  const html = fs.readFileSync(file, "utf8");
  const lesson = parseLessonHtml("L1-1", html);
  assert.match(lesson.title, /L1-1/);
  assert.ok(lesson.vocab.length >= 20);
  assert.ok(lesson.examples.length >= 10);
  assert.ok(lesson.exercises.length >= 20);
  assert.ok(lesson.exercises.some((e) => e.type === "translate_choice"));
  assert.ok(lesson.exercises.some((e) => e.type === "build_sentence"));
  assert.ok(lesson.exercises.some((e) => e.type === "particle_choice"));

  for (const exercise of lesson.exercises) {
    assert.ok(exercise.prompt.length > 0);
    assert.ok(exercise.answer.length > 0);
    if (exercise.type !== "build_sentence") {
      assert.ok(exercise.options.includes(exercise.answer));
    } else {
      assert.ok(exercise.tokens.length >= 3);
    }
  }
});

test("tolera HTML incompleto sin lanzar", () => {
  const lesson = parseLessonHtml("L0-0", "<h1>Solo título</h1>");
  assert.equal(lesson.title, "Solo título");
  assert.deepEqual(lesson.vocab, []);
  assert.deepEqual(lesson.exercises, []);
});
