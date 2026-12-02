import test from "node:test";
import assert from "node:assert/strict";
import { computeNextReview, MIN_EASE, MAX_EASE } from "./progress.js";

test("un fallo reinicia las repeticiones y programa el repaso en 10 minutos", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const result = computeNextReview(
    { ease: 2.5, intervalDays: 10, repetitions: 4, lapses: 0 },
    0,
    now,
  );
  assert.equal(result.repetitions, 0);
  assert.equal(result.lapses, 1);
  assert.ok(result.ease < 2.5);
  assert.ok(result.intervalDays < 1);
  assert.equal(
    Math.round((Date.parse(result.dueAt) - now) / 60000),
    10,
  );
});

test("los aciertos espacian los repasos y respetan el máximo de facilidad", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const first = computeNextReview(null, 2, now);
  assert.equal(first.intervalDays, 1);
  assert.equal(first.repetitions, 1);

  const second = computeNextReview(first, 2, now);
  assert.equal(second.intervalDays, 3);
  assert.equal(second.repetitions, 2);

  const easy = computeNextReview({ ...second, ease: MAX_EASE }, 3, now);
  assert.ok(easy.intervalDays > 3);
  assert.ok(easy.ease <= MAX_EASE);
});

test("la facilidad nunca baja del mínimo", () => {
  let state = null as ReturnType<typeof computeNextReview> | null;
  for (let i = 0; i < 20; i++) state = computeNextReview(state, 0);
  assert.ok(state);
  assert.ok(state.ease >= MIN_EASE);
});

test("el índice de dificultad crece con los fallos", () => {
  const good = computeNextReview(
    { ease: 2.8, intervalDays: 10, repetitions: 5, lapses: 0 },
    2,
  );
  const bad = computeNextReview(
    { ease: 1.4, intervalDays: 1, repetitions: 0, lapses: 4 },
    0,
  );
  assert.ok(bad.difficulty > good.difficulty);
  assert.ok(bad.difficulty <= 1);
});
