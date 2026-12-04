# Sincronización del vocabulario de lecciones

Fecha: 2026-12-04

## Resultado aplicado en producción

| Concepto | Antes | Después |
| --- | ---: | ---: |
| Palabras en `words` | 2.321 | **2.566** |
| Filas nuevas | — | **245** |
| Entradas de lección | 1.983 | 1.983 |
| Entradas enlazadas a una palabra | 1.395 (70,3 %) | **1.689 (85,2 %)** |
| Entradas sin palabra | 588 | **294** |
| Lecturas corregidas | — | **12** |

Se añadieron las columnas `reading`, `romaji_latin`, `source` y `lesson_id`, y la
tabla `lesson_vocabulary` para dejar trazabilidad lección → palabra.

## Criterios

- Se añadieron solo entradas claras: palabra, nombre/préstamo y número/fecha.
- Se normalizaron adjetivos con paréntesis/corchetes:
  `ハンサム(な)` → `ハンサム`.
- Se excluyeron del SRS:
  - 131 formas verbales/predicados pendientes de deinflexión,
  - 60 frases/expresiones,
  - 50 listas agrupadas con `・`,
  - 39 partículas/sufijos,
  - 13 patrones gramaticales,
  - 1 expresión con partícula.
- Las exclusiones siguen en `lesson_vocabulary` y en el CSV de revisión local;
  no se han borrado del material de lecciones.

## Por qué quedan 294 entradas sin palabra

No son palabras sueltas: son frases, partículas, patrones gramaticales o formas
verbales que requieren una segunda pasada (mapear `使います` → `使う`, separar
listas como `これ・それ・あれ`, etc.). Meterlas como palabras sueltas en el SRS
habría empeorado la calidad de la práctica.

## Copias de seguridad

Antes de sustituir la base se guardó:

```text
/home/ubuntu/backups/jp-data-pre-curated-YYYY-MM-DD-HHMM.tar.gz
/home/ubuntu/backups/words-pre-curated-YYYY-MM-DD-HHMM.sqlite
```

## Verificación

- `/api/words` devuelve 2.566 palabras.
- `/api/levels/1` pasa de 45 a 59 palabras practicables.
- L1-1 tiene 28 de 29 entradas enlazadas.
- `/api/practice/next` devuelve las palabras nuevas con lectura kana.
- El usuario administrador y sus 154 registros de progreso se conservaron.
- El usuario de prueba usado para verificar se eliminó después.

## Segunda pasada pendiente

1. Deinflectar las 131 formas verbales y mapearlas a su forma de diccionario.
2. Separar las 50 listas agrupadas en palabras individuales.
3. Revisar las lecturas ambiguas que no se tocaron automáticamente.
4. Revisar las 60 frases/expresiones para decidir si alguna merece una ficha
   propia de vocabulario.
