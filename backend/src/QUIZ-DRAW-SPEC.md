# Quiz: minijuego de dibujar kanji con validación por visión IA

## Propósito

Pestaña «Dibuja» del quiz (`frontend/src/pages/Quiz.tsx`): el jugador ve la lectura en hiragana y la traducción de una palabra y debe escribir su kanji a mano alzada en un canvas (ratón o táctil). La corrección la hace un modelo de visión.

## Contrato

- `GET /api/quiz/draw` → palabra aleatoria con `LENGTH(kanji) <= 4`; responde `{id, romaji, translation}`. **Nunca incluye el kanji**: el cliente no debe ver la respuesta antes de dibujar.
- `GET /api/quiz/draw/status` → `{available, model}`. `available = !!ZAI_API_KEY`. Si es false, el frontend oculta la pestaña por completo (decisión de producto: nadie juega a algo que no se puede puntuar).
- `POST /api/quiz/draw-check` body `{wordId, image}` (data URL PNG/JPEG base64) → valida con GLM-4V (zAI, `ZAI_VISION_MODEL`, por defecto `glm-4v-flash`) y responde `{isCorrect, feedback, kanji, romaji}`. El kanji solo viaja tras responder, para el feedback. 503 sin `ZAI_API_KEY`; 502 si el modelo falla o el JSON no es parseable (`extractJson`).

## Decisiones

- **Validación en backend, no en el navegador**: el kanji objetivo y el veredicto se calculan en el servidor; reutiliza auth JWT y `extractJson`.
- **zAI GLM-4V en vez del servicio OCR**: el OCR (facturas/escaneos) no es fiable con kanji manuscrito a mano alzada; GLM-4V sí compara formas de caracteres.
- **Canvas con fondo transparente en pantalla, compuesto sobre blanco al enviar** (`document.createElement('canvas')` en `submitDrawing`): el PNG transparente puede verse con fondo negro para el modelo.
- **Puntuación reutiliza score/streak/totalAnswered** del resto de pestañas del quiz.
- Deferred: plantillas de trazos, puntuación tipo profesor (0-10), guardar intentos en BD.
