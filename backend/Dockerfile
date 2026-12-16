# Stage de construcción
FROM node:20-alpine AS builder

WORKDIR /app

# Instalar dependencias de compilación para módulos nativos
# (better-sqlite3 en devDependencies solo se usa para el script de migración)
RUN apk add --no-cache python3 make g++

# Copiar package files primero para mejor cache
COPY package*.json ./

# Instalar TODAS las dependencias (incluyendo devDependencies para compilar)
RUN npm ci

# Copiar código fuente
COPY . .

# Construir TypeScript
RUN npm run build

# Stage final
FROM node:20-alpine

WORKDIR /app

# Instalar curl para healthcheck
# Chromium + fuente CJK para la exportación de lecciones a PDF (puppeteer-core
# usa el Chromium del sistema; font-noto-cjk renderiza el japonés en el PDF)
# tzdata para que TZ (Europe/Madrid en los compose) tenga efecto: musl no
# incluye la base de zonas horarias y sin ella el proceso cae a UTC.
RUN apk add --no-cache curl chromium font-noto-cjk tzdata

# Instalar SOLO dependencias de producción (mysql2 es JavaScript puro:
# ya no hacen falta toolchains para compilar módulos nativos en producción).
COPY package*.json ./
RUN npm ci --omit=dev

# Copiar archivos construidos
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/create-admin.js ./create-admin.js

# Exponer puerto
EXPOSE 3000

# Configuración de la base de datos MySQL (sobrescribir en runtime con
# las variables MYSQL_* del compose o del entorno)
ENV PORT=3000
ENV HOST=0.0.0.0
# Hora local por defecto (la usa el scheduler del texto diario para
# DAILY_TEXT_HOUR); el compose la sobrescribe en runtime con TZ.
ENV TZ=Europe/Madrid

# CMD normal de la aplicación
CMD node dist/index.js
