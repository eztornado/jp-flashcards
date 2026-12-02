# Extensión de JP Flashcards para Vocabulario Japonés

Este documento describe los cambios de backend que consume la app Flutter
**Vocabulario Japonés** (`vocabulariojapones.com`).

El frontend web actual no se toca: todos los cambios son aditivos. Las únicas
modificaciones de comportamiento son:

- `JWT_EXPIRATION` pasa de 24 h a 7 días.
- Se añade registro público (`POST /api/auth/register`).
- Las respuestas de palabras y kanji incluyen `reading` y `romajiLatin`.

## 1. Cuentas

### `POST /api/auth/register`

Público. Crea una cuenta `USER` y devuelve token para entrar directamente.

```json
{ "username": "estudiante1", "password": "contraseña123" }
```

```json
{
  "token": "eyJ...",
  "user": { "id": 2, "username": "estudiante1", "role": "USER" }
}
```

Validación: usuario 3-24 caracteres alfanuméricos, contraseña 8-72. Si el
usuario existe devuelve `409`.

### `GET /api/auth/me`

Requiere token. Devuelve `{ user: { id, username, role, created_at } }`.

## 2. Esquema de base de datos

Se crea al arrancar en `ensureProgressSchema()`; no hay migraciones manuales ni
borrado de datos.

```sql
user_progress (
  user_id, item_type CHECK('word'|'kanji'), item_id,
  ease, interval_days, repetitions, lapses,
  correct, wrong, last_grade, last_response_ms,
  last_reviewed_at, due_at, difficulty,
  PRIMARY KEY (user_id, item_type, item_id)
)

user_lesson_progress (
  user_id, lesson_id, completed, best_score, attempts, last_at,
  PRIMARY KEY (user_id, lesson_id)
)

user_daily_stats (
  user_id, day, xp, reviews, correct, lessons,
  PRIMARY KEY (user_id, day)
)
```

`item_id` referencia a `words.id` o `kanji.id` según `item_type`. Al borrar una
palabra/kanji del panel admin, su progreso queda huérfano pero no rompe nada
(las consultas hacen JOIN y lo ignoran).

## 3. Repaso espaciado (SRS)

Implementado en `src/progress.ts` con un SM-2 simplificado de cuatro respuestas:

| grade | significado | efecto |
| --- | --- | --- |
| 0 | otra vez | repeticiones a 0, lapso +1, ease −0.2, repaso en 10 min |
| 1 | difícil | intervalo ×1.1, ease −0.05 |
| 2 | bien | 1 día → 3 días → intervalo ×ease |
| 3 | fácil | intervalo ×ease ×1.35, ease +0.08 |

- `ease` se limita a `[1.3, 3.2]`.
- `difficulty` combina ease y lapsos para ordenar «lo más difícil».
- `due_at` se guarda en ISO UTC.
- El XP diario se acumula en `user_daily_stats`.
- La racha se calcula con días consecutivos con repasos o lecciones.

### `POST /api/progress/answer`

```json
{
  "itemType": "word",
  "itemId": 29,
  "grade": 2,
  "mode": "flashcards-due",
  "responseMs": 1800
}
```

También acepta `correct: true|false` en lugar de `grade` (por compatibilidad con
clientes sencillos).

Respuesta:

```json
{
  "ok": true,
  "grade": 2,
  "xpGained": 10,
  "streak": 3,
  "progress": {
    "seen": true, "ease": 2.52, "intervalDays": 1, "repetitions": 1,
    "lapses": 0, "correct": 1, "wrong": 0, "lastGrade": 2,
    "lastReviewedAt": "2026-12-02T10:00:00.000Z",
    "dueAt": "2026-12-03T10:00:00.000Z", "difficulty": 0.347, "accuracy": 1
  },
  "item": { "id": 29, "type": "word", "japanese": "私", "reading": "わたし", "romaji": "watashi", "translation": "Yo" }
}
```

### `GET /api/practice/next`

Parámetros: `type=word|kanji`, `mode=due|new|weak|mixed`, `limit=1..50`.

- `due`: primero los vencidos, luego los nuevos, luego el resto.
- `new`: solo ítems nunca vistos.
- `weak`: solo vistos, ordenados por tasa de fallo y ease.
- `mixed`: mezcla priorizando vencidos y nuevos.

Respuesta: `{ items, mode, type, due, unseen }`. Cada item incluye `progress`
(o `null` si es nuevo).

### `GET /api/progress/overview`

Devuelve totales, vistos, vencidos, aprendidos (`repetitions >= 2`), dominados
(`interval_days >= 21`), XP, nivel, racha, actividad de hoy y los 5 ítems más
difíciles de cada tipo.

### `GET /api/progress/items?type=word&sort=hardest|easiest|recent|due&limit=50`

Lista de ítems vistos con su progreso, para la pantalla de puntos flojos.

### `GET /api/progress/history?days=30`

Serie diaria `{ days: [{ day, xp, reviews, correct, lessons }] }`.

### `POST /api/progress/lesson`

```json
{ "lessonId": "L1-1", "score": 9, "total": 12 }
```

Marca la lección completada si `score/total >= 0.7`, guarda la mejor puntuación,
suma XP y devuelve `{ percent, completed, xpGained, streak }`.

## 4. Niveles y gramática

`src/lesson-content.ts` parsea los HTML de `LESSONS_PATH` sin dependencias de
DOM:

- título y descripción,
- temas (`<h2>`),
- tabla de «Vocabulario de la lección»,
- ejemplos `<div class="ej">` con japonés, rōmaji y traducción,
- generación determinista de ejercicios.

### `GET /api/levels`

Agrupa las lecciones por capítulo (`L1-…` → capítulo 1). Para cada capítulo
devuelve título, subtítulo con los primeros temas, número de lecciones,
vocabulario, palabras practicables (las que existen en `words`) y progreso del
usuario.

### `GET /api/levels/:chapter`

Lecciones del capítulo con sus temas, vocabulario (cruzado con `words`) y
mejor puntuación.

### `GET /api/lessons/:id/exercises`

Devuelve `{ id, title, description, topics, vocab, examples, exercises, html }`.
La app usa `html` para la explicación y `exercises` para la práctica.

Tipos de ejercicio generados:

- `translate_choice`: elegir la traducción de una frase real.
- `build_sentence`: ordenar los tokens de la frase (Duolingo).
- `particle_choice`: completar una partícula (`は`, `が`, `を`, `に`…).

Los ejercicios son deterministas (misma lección → mismos IDs), lo que permite
reanudar y cachear.

### `GET /api/levels/:chapter/practice`

Igual que `/practice/next` pero limitado a las palabras del capítulo. Útil para
«practicar este capítulo» sin salir del menú de niveles.

## 5. Emparejamiento vocabulario ↔ lecciones

Las lecciones usan kana y la tabla `words` mezcla kanji, kana y katakana. El
cruce normaliza:

1. katakana → hiragana, sin espacios ni puntuación;
2. comparación exacta con `kanji` y con el campo `romaji` (que en muchos registros
   contiene la lectura en kana);
3. fallback por traducción normalizada (sin artículos, tildes ni paréntesis).

En producción el cruce cubre ~72 % del vocabulario de las lecciones. El
vocabulario no emparejado se sigue mostrando en la lección; simplemente no
entra en el SRS hasta que exista una fila en `words`.

## 6. Compatibilidad y despliegue

- El middleware de autenticación sigue protegiendo todo salvo `/health`,
  `/api/auth/login` y `/api/auth/register`.
- Los endpoints web existentes (`/api/words`, `/api/kanji`, `/api/quiz/*`,
  `/api/lessons`, chat, exportaciones) no cambian de contrato.
- `npm run build` compila TypeScript y copia las fuentes.
- El `Dockerfile` actual reconstruye desde `backend/src`; no hay variables de
  entorno nuevas.
- Las tablas nuevas se crean de forma idempotente al iniciar. Haz copia del
  volumen `jp-data` antes de desplegar en producción, como con cualquier
  migración.

### Tests

```bash
cd backend
npm test          # parser, romanización, SRS
npx tsc --noEmit  # tipos
```

### Smoke test del contrato

Desde el proyecto Flutter:

```bash
dart run tool/api_smoke.dart http://127.0.0.1:3100/api
```

Registra un usuario temporal y recorre registro, niveles, lecciones, práctica,
respuesta SRS, estadísticas y finalización de lección.
