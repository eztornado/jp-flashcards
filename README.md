# JP Flashcards

App de tarjetas para estudiar japonés (Kanji, Romaji y traducción en español).
Incluye **frontend** (React + Mantine) y **backend** (Express + SQLite), con cuentas de usuario y progreso de estudio.

Proyecto ejemplo producción: https://jpflags.tornadocore.es/

## 🌟 Características

- 📚 **Vocabulario y Kanji**: Dos listas separadas para estudiar
- 🔊 **Text-to-Speech**: Pronunciación en japonés nativo
- 🗣️ **Textos de diálogo**: Conversaciones con hasta 5 interlocutores, cada línea con kanji, hiragana y traducción al español, y una voz TTS japonesa distinta por personaje
- 🧠 **Quiz**: Múltiples modos de estudio (emparejar, traducción, completar)
- 💬 **Chat AI**: Práctica de conversación con IA
- 🗄️ **Base de datos SQLite**: Ligera y sin dependencias
- 🐳 **Docker**: Despliegue fácil con Docker Compose
- 🔄 **Coolify**: Optimizado para despliegue en Coolify
- 📱 **App móvil Vocabulario Japonés**: niveles, gramática tipo Duolingo, repaso espaciado y escritura de kanji con reconocimiento local ([documentación](docs/VOCABULARIO-JAPONES.md)).

## Contenido
- **backend** → API REST (Express + TypeScript + MySQL con mysql2).
- **frontend** → React + Vite + Mantine.
- **docker-compose.yml** → Configuración Docker para producción.

## Requisitos

### Desarrollo Local
- Node 18+
- npm

### Producción (Docker)
- Docker
- Docker Compose

## 🚀 Cómo arrancar

### Desarrollo Local

1. Configura las variables de entorno del backend:

```bash
cp backend/.env.example backend/.env
# Edita backend/.env: JWT_SECRET, OCR_API_KEY y el proveedor de IA
```

2. Crea el usuario administrador (solo la primera vez):

```bash
cd backend
npm i
npm run create-admin
```

3. En dos terminales:

```bash
# 1) Backend
cd backend
npm run dev
# → corre en http://localhost:3000

# 2) Frontend
cd ../frontend
npm i
npm run dev
# → abre http://localhost:2000 (el proxy /api apunta al backend)
```

> El frontend usa rutas relativas `/api/...`; en desarrollo Vite las proxya a
> `http://127.0.0.1:3000` (ver `frontend/vite.config.ts`), igual que nginx en producción.

### Producción con Docker

#### Opción 1: Docker Compose (Recomendado para Coolify)

```bash
# Construir y iniciar
docker-compose up -d

# Ver logs
docker-compose logs -f

# Detener
docker-compose down
```

#### Opción 2: Script de Build

```bash
./docker-build.sh
```

### Despliegue en Coolify

Ver [DOCKER_DEPLOYMENT.md](DOCKER_DEPLOYMENT.md) para instrucciones detalladas.

## 📡 Endpoints API principales

### Vocabulario
- `GET /api/random` → devuelve una palabra aleatoria
- `GET /api/words?search=&page=&pageSize=` → lista paginada
- `POST /api/words` → crea palabra. Body: `{ kanji, romaji?, translation }`
- `PUT /api/words/:id` → edita palabra
- `DELETE /api/words/:id` → elimina palabra

### Kanji
- `GET /api/kanji/random` → devuelve un kanji aleatorio
- `GET /api/kanji?search=&page=&pageSize=` → lista paginada
- `POST /api/kanji` → crea kanji. Body: `{ kanji, onyomi?, kunyomi?, translation }`
- `PUT /api/kanji/:id` → edita kanji
- `DELETE /api/kanji/:id` → elimina kanji

### Textos de diálogo
- `GET /api/texts?search=` → listado con resumen (nº de líneas e interlocutores)
- `GET /api/texts/:id` → texto completo con su contenido JSON
- `POST /api/texts` → crea texto (ADMIN). Body: `{ title, description?, content }`
- `PUT /api/texts/:id` → actualiza texto (ADMIN)
- `DELETE /api/texts/:id` → elimina texto (ADMIN)
- `POST /api/texts/generate-daily` → fuerza la generación del texto diario (ADMIN)

El `content` se serializa en JSON en la BD con esta forma (máximo 5 interlocutores):

```json
{
  "lines": [
    { "speaker": 1, "kanji": "こんにちは。", "hiragana": "こんにちは。", "spanish": "Hola." }
  ],
  "voices": { "1": "Kyoko", "2": "Otoya" },
  "names":  { "1": "Tanaka", "2": "Yamada" }
}
```

`voices` guarda el nombre de la voz TTS japonesa asignada a cada interlocutor
(se elige entre las voces japonesas del navegador al crear el texto); la
reproducción se hace en el cliente con la Web Speech API, con una voz distinta
por personaje, de forma individual por línea o del diálogo completo.

### Chat
- `GET /api/chat/sessions` → lista sesiones de chat
- `POST /api/chat/sessions` → crea nueva sesión
- `POST /api/chat/sessions/:id/messages` → envía mensaje

### Diagnóstico
- `GET /api/diagnostics` (ADMIN) → estado del LLM (host, modelos, `model_status`)
  y del OCR (health, versión, modelo). Útil cuando falla la generación de lecciones.

> ℹ️ El OCR puede responder `200` con `ocr_result: ""` si el modelo de visión
> (p. ej. `gemma4`) está cargando en el router de llama.cpp. El backend lo
> reintenta una vez y, si persiste, devuelve un error explicativo.

## 💾 Persistencia de Datos (MySQL)

### Local
- MySQL/MariaDB en `127.0.0.1:3306`, configurado con las variables `MYSQL_*` del `.env`.

### Docker / Coolify
- **Servicio**: `mysql:8.4` (utf8mb4) + **volumen**: `mysql-data:/var/lib/mysql`
- **Backup**: `docker exec jp-mysql mysqldump -u jp -p<contraseña> jp_flashcards > backup.sql`
- **Restaurar**: `docker exec -i jp-mysql mysql -u jp -p<contraseña> jp_flashcards < backup.sql`

> ⚠️ La base de datos vive en el volumen `mysql-data`: no uses
> `docker compose down -v` (elimina volúmenes) ni cambies el nombre del volumen
> entre despliegues.

### Migrar desde una instalación antigua (SQLite)

Si venías de la versión con SQLite y quieres conservar vocabulario, usuarios,
progreso y suscripciones, exporta la base con:

```bash
cd backend
MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... MYSQL_DATABASE=jp_flashcards \
SQLITE_PATH=/ruta/al/words.sqlite npm run migrate:sqlite
```

Ejecútala contra una base MySQL vacía (crea las tablas que falten, copia índices
y datos). `better-sqlite3` solo se necesita aquí, como devDependency.

## 🔧 Configuración

### Variables de Entorno

```bash
# Backend
# - Seguridad (obligatorio)
JWT_SECRET=un-secreto-largo-y-aleatorio

# - Base de datos MySQL (obligatorio)
MYSQL_HOST=127.0.0.1     # en Docker: mysql
MYSQL_PORT=3306
MYSQL_USER=jp
MYSQL_PASSWORD=una-contraseña
MYSQL_DATABASE=jp_flashcards

# - IA (opcional)
OLLAMA_HOST=http://ollama:11434  # Para IA local
OLLAMA_MODEL=llama3.1
ZAI_API_KEY=tu_key               # Para IA en la nube
ZAI_MODEL=glm-4-flash
ZAI_BASE_URL=https://open.bigmodel.cn/api/paas/v4  # o tu endpoint OpenAI-compatible
LLM_PROVIDER=                    # fuerza el proveedor: llama.cpp | ollama | zai

# - OCR (necesario para importar vocabulario y generar lecciones)
OCR_BASE_URL=https://ocr.reigreengroup.com
OCR_API_KEY=tu-clave-del-servicio-ocr
OCR_LESSON_DOC_TYPE=scan   # scan | table
OCR_VOCAB_DOC_TYPE=table   # table
OCR_TIMEOUT_MS=300000      # opcional: timeout del OCR (5 min)
LLM_TIMEOUT_MS=600000      # opcional: timeout del modelo (10 min)

# - Texto diario automático (sección Textos)
DAILY_TEXT_JLPT_LEVEL=N4   # nivel JLPT de los textos (N5..N1)
DAILY_TEXT_HOUR=8          # hora LOCAL del backend (TZ del contenedor; por
                           # defecto Europe/Madrid en los compose)
DAILY_TEXT_TARGET_CHARS=500 # objetivo de caracteres japoneses
DAILY_TEXT_SPEAKERS=3      # interlocutores del diálogo (2-5)
# DAILY_TEXT_MAX_STEPS=12  # tope de pasos del agente (consultar→validar→publicar)
# DAILY_TEXT_ENABLED=false # desactiva el planificador interno
```

> ⚠️ El OCR sólo acepta los `doc_type` documentados por el servicio
> (`general`, `contrato`, `table`, `handwriting`, `scan`, `auto_detect`, `company_*`).
> Valores inventados como `leccion_japones` hacen que el servicio aplique su
> prompt de facturas y devuelva datos sin relación con el documento.

## 📂 Estructura del Proyecto

```
jp-flashcards/
├── backend/
│   ├── src/
│   │   └── index.ts          # API principal
│   ├── data/                  # Base de datos SQLite (local)
│   ├── Dockerfile
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── pages/
│   │   │   ├── App.tsx       # Flashcards principales
│   │   │   ├── Admin.tsx     # Gestión de vocabulario/kanji
│   │   │   ├── Quiz.tsx      # Quizzes interactivos
│   │   │   ├── Chat.tsx      # Chat con IA
│   │   │   ├── Texts.tsx      # Listado de textos de diálogo
│   │   │   ├── TextDetail.tsx # Detalle y reproducción TTS de un texto
│   │   │   └── TextEdit.tsx   # Editor de textos (crear/editar, ADMIN)
│   │   └── main.tsx
│   ├── Dockerfile
│   ├── nginx.conf
│   └── package.json
├── docker-compose.yml
├── coolify-compose.yml        # Configuración optimizada para Coolify
└── DOCKER_DEPLOYMENT.md       # Guía de despliegue
```

## 🧪 Funcionalidades

### 📱 Vocabulario
- Tarjetas de estudio con kanji + romaji
- Pronunciación con TTS
- Importación desde Excel
- Búsqueda y filtrado

### 🈚 Kanji
- Lecturas Onyomi y Kunyomi
- Múltiples significados
- Gestión separada del vocabulario

### 🎮 Quiz
- **Emparejar**: Une palabras con traducciones
- **Traducción**: JP ↔ ES
- **Romaji**: Completa la pronunciación

### 💬 Chat con IA
- Práctica de conversación
- Soporte para IA local (llama.cpp > Ollama) o zAI (nube, solo si hay ZAI_API_KEY)
- Contexto del vocabulario

### 🗞️ Texto diario automático (agente con herramientas)
- Cada día un agente LLM (llama.cpp > Ollama > zAI) crea un diálogo nuevo para la sección Textos
- El agente usa function calling sobre el modelo de datos real: `consultar_noticias` (NHK News Web Easy), `buscar_vocabulario` (`words`), `buscar_kanji` (`kanji`) y `textos_recientes` (no repetir temas)
- Itera consultar → redactar → `validar_texto` → corregir hasta que el borrador es válido, y lo guarda con `publicar_texto` (tope de pasos configurable)
- Nivel JLPT configurable con `DAILY_TEXT_JLPT_LEVEL` (por defecto N4), ~500 caracteres recomendados (sin límite estricto)
- Deduplicación por día (prefijo de título `Diario`); también lanzable con `POST /api/texts/generate-daily` (ADMIN)

## 🛠️ Troubleshooting

### Ver Logs
```bash
# Backend
docker logs jp-flashcards-backend -f

# Frontend
docker logs jp-flashcards-frontend -f
```

### Acceder a la Base de Datos
```bash
docker exec -it jp-flashcards-backend sh
docker exec -it jp-mysql mysql -u jp -p jp_flashcards
```

### Recrear Contenedores
```bash
docker-compose down
docker-compose up -d --build
```

## 📄 Licencia

Proyecto personal para estudio de japonés.
