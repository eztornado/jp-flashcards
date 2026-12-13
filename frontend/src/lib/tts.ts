/**
 * TTS japonés con voces múltiples (Web Speech API).
 *
 * La sección «Textos» reproduce diálogos con hasta 5 interlocutores; cada
 * interlocutor tiene asignada una voz japonesa distinta del navegador. Las
 * voces disponibles dependen del sistema: se resuelven por nombre (el que se
 * guarda en el JSON del texto) y, si no existe, se cae a la voz japonesa por
 * defecto del motor del navegador.
 */

export const JA_LANG = "ja-JP";

/** Texto de muestra para previsualizar una voz en el editor. */
export const VOICE_SAMPLE_TEXT = "こんにちは、はじめまして。よろしくおねがいします。";

export function isSpeechSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

/** Voces japonesas disponibles en el navegador. */
export function getJapaneseVoices(): SpeechSynthesisVoice[] {
  if (!isSpeechSupported()) return [];
  return window.speechSynthesis
    .getVoices()
    .filter((v) => (v.lang || "").toLowerCase().startsWith("ja"));
}

/**
 * Las voces del navegador se cargan de forma asíncrona (y a veces solo tras
 * el primer getVoices). Este helper entrega la lista cuando esté disponible
 * y devuelve una función para cancelar la suscripción.
 */
export function onJapaneseVoicesReady(
  cb: (voices: SpeechSynthesisVoice[]) => void,
): () => void {
  if (!isSpeechSupported()) {
    cb([]);
    return () => {};
  }
  const synth = window.speechSynthesis;
  const deliver = () => cb(getJapaneseVoices());
  deliver();
  synth.addEventListener("voiceschanged", deliver);
  return () => synth.removeEventListener("voiceschanged", deliver);
}

/**
 * Resuelve la voz por nombre (o voiceURI). Si no está disponible devuelve
 * null para que el motor use su voz japonesa por defecto.
 */
export function resolveVoice(
  name: string | undefined,
  voices: SpeechSynthesisVoice[],
): SpeechSynthesisVoice | null {
  if (!name) return null;
  return (
    voices.find((v) => v.name === name || v.voiceURI === name) ?? null
  );
}

/** Habla un fragmento con una voz concreta. Cancela lo que estuviera sonando. */
export function speakWith(
  text: string,
  voice: SpeechSynthesisVoice | null,
  opts: { rate?: number; onEnd?: () => void } = {},
): void {
  if (!isSpeechSupported() || !text) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = JA_LANG;
  if (voice) u.voice = voice;
  if (opts.rate) u.rate = opts.rate;
  if (opts.onEnd) {
    u.onend = () => opts.onEnd!();
    u.onerror = () => opts.onEnd!();
  }
  window.speechSynthesis.speak(u);
}

/** Detiene cualquier reproducción en curso. */
export function stopSpeaking(): void {
  if (isSpeechSupported()) window.speechSynthesis.cancel();
}

export interface PlayableLine {
  text: string;
  voice: SpeechSynthesisVoice | null;
}

/**
 * Reproduce una lista de líneas en orden, cada una con su voz. Devuelve una
 * función para cancelar la reproducción.
 */
export function playLines(
  lines: PlayableLine[],
  opts: {
    /** Se emite cuando empieza cada línea (para resaltarla). */
    onLineStart?: (index: number) => void;
    onDone?: () => void;
    rate?: number;
    /** Pausa entre líneas, en ms. */
    gapMs?: number;
  } = {},
): () => void {
  if (!isSpeechSupported() || lines.length === 0) {
    // Diferimos onDone (revisión de Kody): los llamadores fijan su estado
    // (setPlayingAll/setCurrentLine y cancelRef) DESPUÉS de invocar playLines.
    // Un onDone síncrono se ejecutaría antes de esas asignaciones y dejaría
    // estado obsoleto en la UI (botón de parar activo, línea resaltada).
    queueMicrotask(() => opts.onDone?.());
    return () => {};
  }
  const synth = window.speechSynthesis;
  synth.cancel();
  let index = 0;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = () => {
    if (cancelled) return;
    cancelled = true;
    synth.cancel();
    opts.onDone?.();
  };

  const next = () => {
    if (cancelled) return;
    if (index >= lines.length) {
      cancelled = true;
      opts.onDone?.();
      return;
    }
    const line = lines[index];
    opts.onLineStart?.(index);
    const u = new SpeechSynthesisUtterance(line.text);
    u.lang = JA_LANG;
    if (line.voice) u.voice = line.voice;
    if (opts.rate) u.rate = opts.rate;
    const advance = () => {
      if (cancelled) return;
      index += 1;
      timer = setTimeout(next, opts.gapMs ?? 300);
    };
    u.onend = advance;
    u.onerror = advance;
    synth.speak(u);
  };

  next();
  return () => {
    if (timer) clearTimeout(timer);
    finish();
  };
}

/** Colores Mantine por interlocutor (1..5):Badge, avatar y fondo de línea. */
export const SPEAKER_COLORS = ["blue", "grape", "teal", "orange", "violet"];

/** Número máximo de interlocutores por texto (debe coincidir con el backend). */
export const MAX_SPEAKERS = 5;

export function speakerColor(speaker: number): string {
  return SPEAKER_COLORS[(speaker - 1) % SPEAKER_COLORS.length];
}

/** Etiqueta por defecto de un interlocutor sin nombre: "Interlocutor N". */
export function speakerLabel(speaker: number, names?: Record<string, string>): string {
  const name = names?.[String(speaker)];
  return name && name.trim() ? name.trim() : `Interlocutor ${speaker}`;
}
