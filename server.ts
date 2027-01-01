import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number.parseInt(process.env.PORT ?? '3000', 10) || 3000;
const HOST = '0.0.0.0';
const MAX_IMAGE_BASE64_LENGTH = 18_000_000; // ~13.5 MB binary image cap per page
const MAX_BATCH_TOTAL_BASE64_LENGTH = 36_000_000; // ~27 MB binary image cap per batch
const MAX_PAGES_PER_BATCH = 5;
function getGeminiModel(): string {
  return process.env.GEMINI_MODEL?.trim() || 'gemini-helium';
}

interface VisionPagePayload {
  imageBase64: string;
  mimeType: 'image/jpeg' | 'image/png';
  pageNumber: number;
}

export const VISION_SYSTEM_INSTRUCTION = `Eres un transcriptor literal de páginas de libros de ajedrez a PGN plano en notación algebraica inglesa SAN. Prohibido inventar, corregir o deducir jugadas.`;

export const VISION_TRANSCRIPTION_PROMPT = `Transcribe las páginas a PGN plano en SAN inglés (K, Q, R, B, N; enroques O-O / O-O-O).

Equivalencia de figurines (aplicar EXCLUSIVAMENTE a la notación de jugadas, NUNCA a comentarios ni texto explicativo):
- ♔ / ♚ → K
- ♕ / ♛ → Q
- ♖ / ♜ → R
- ♗ / ♝ → B
- ♘ / ♞ → N

Reglas:
- Lee columna izquierda de arriba abajo y luego columna derecha.
- Ignora diagramas, coordenadas y números de página en márgenes.
- Conserva etiquetas (A1, A12, B...) y comentarios literales entre {...} (sustituye llaves internas por paréntesis).
- Variantes RAV (...): colócalas SIEMPRE después de la jugada principal del mismo turno y color. Si se mencionan solo en prosa, déjalas dentro de {...}. Nunca uses paréntesis vacíos (). Ejemplo: 12. d4 exd4 (12... Nbd7 13. Be2) 13. cxd4
- Partidas ilustrativas o fragmentos desde otra posición: enciérralos completos dentro de {...}.
- Si una nueva sección (A2, A3, B, C...) reinicia desde 1. c4, cierra la anterior con "*" y abre nueva partida con [Event "..."] y [Result "*"] en líneas separadas.
- Símbolos !, ?, !?, ?!, !!, ?? pegados a la jugada; +=, ±, =+, ∓, +-, -+, =, ∞ y N como glifos o dentro de {...}.
- Si una jugada es ilegible, escribe exactamente [?].
- Fidelidad literal al libro: no corrijas, completes ni deduzcas jugadas que no se puedan leer.
- Salida OBLIGATORIA: solo PGN plano limpio, sin backticks (\`\`\`), sin Markdown, sin JSON y sin texto fuera de {...}.`;

const VISION_HEADER_LINE_REGEX = /^\[\s*[A-Za-z0-9_]+\s+"(?:\\.|[^"\\])*"\s*\]\s*$/;
const VISION_EVENT_HEADER_START_REGEX = /^\[\s*Event\s+"/i;
const VISION_CHATTER_PREFIX_REGEX =
  /^(?:here(?:'s| is)|sure[,!:]?|sorry[,!:]?|wait\b[,!.:]?|note:|actually[,!:]?|correction:|oops[,!:]?|i(?:'ve| have| made| noticed)|let me|my bad|apologies[,!:]?|my apologies|of course[,!:]?|okay[,!:]?|ok[,!:]?|alright[,!:]?|got it[,!:]?|thanks[,!:]?|thank you|please note|important:|warning:|reminder:|aqu[íi] tienes|nota:|correcci[óo]n:|perd[óo]n[,!:]?|espera\b[,!.:]?|observaci[óo]n:|listo[,!:]?|disculpa[,!:]?|he corregido|lo siento[,!:]?|ups[,!:]?)/i;

function findFirstResultOutsideComments(line: string): { endIndex: number; remainder: string } | null {
  let inBrace = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inBrace) {
      if (ch === '}') inBrace = false;
      continue;
    }
    if (ch === ';') break;
    if (ch === '{') {
      inBrace = true;
      continue;
    }
    const prevOk = i === 0 || /\s/.test(line[i - 1]);
    if (!prevOk) continue;
    const slice = line.slice(i);
    const m = slice.match(/^(?:1\/2-1\/2|1-0|0-1|\*)(?=\s|$)/);
    if (m) {
      const endIndex = i + m[0].length;
      return { endIndex, remainder: line.slice(endIndex).trim() };
    }
  }
  return null;
}

const VISION_PGN_CONTINUATION_REGEX =
  /^(?:\{|;|\(|\d+\.+(?:\s|$|[A-Za-z♔♕♖♗♘♚♛♜♝♞O0]))/;

export function stripMarkdownFences(raw: string): string {
  const rawLines = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  const hasEventHeader = rawLines.some((l) => VISION_EVENT_HEADER_START_REGEX.test(l.trim()));
  const queue = [...rawLines];
  const cleaned: string[] = [];
  let inBraceComment = false;
  let seenHeader = false;
  let awaitingNextEventAfterResult = false;

  const updateBraceState = (line: string) => {
    if (!inBraceComment && line.startsWith('%')) return;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (inBraceComment) {
        if (ch === '}') inBraceComment = false;
      } else {
        if (ch === ';') break;
        if (ch === '{') inBraceComment = true;
      }
    }
  };

  while (queue.length > 0) {
    const line = queue.shift()!;
    const trimmed = line.trim();

    if (inBraceComment) {
      cleaned.push(line);
      updateBraceState(line);
      continue;
    }

    // Always strip markdown code fence lines outside comments
    if (trimmed.includes('```')) {
      continue;
    }

    if (!trimmed) {
      if (cleaned.length > 0 && cleaned[cleaned.length - 1].trim() !== '') {
        cleaned.push('');
      }
      continue;
    }

    // Recover inline [Event "..."] preceded by conversational text
    const inlineEventIdx = trimmed.search(/\[\s*Event\s+"/i);
    if (inlineEventIdx > 0 && VISION_CHATTER_PREFIX_REGEX.test(trimmed)) {
      queue.unshift(trimmed.slice(inlineEventIdx));
      continue;
    }

    const isHeader = VISION_HEADER_LINE_REGEX.test(trimmed);
    const isCommentStart =
      trimmed.startsWith('{') || trimmed.startsWith(';') || trimmed.startsWith('%');

    if (isHeader) {
      if (VISION_EVENT_HEADER_START_REGEX.test(trimmed) || !awaitingNextEventAfterResult) {
        seenHeader = true;
        awaitingNextEventAfterResult = false;
        cleaned.push(line);
      }
      continue;
    }

    // Drop stray intro text before the first [Event ...] header if present
    if (hasEventHeader && !seenHeader && !isCommentStart) {
      continue;
    }

    // After a result token, drop trailing chatter but preserve genuine PGN continuations
    // (comments, RAV variations, or numbered moves from an unbraced illustrative game)
    if (awaitingNextEventAfterResult) {
      if (!VISION_CHATTER_PREFIX_REGEX.test(trimmed) && VISION_PGN_CONTINUATION_REGEX.test(trimmed)) {
        awaitingNextEventAfterResult = false;
      } else {
        continue;
      }
    }

    // Drop conversational leaks outside {...} comments (even if they cite move numbers)
    if (!isCommentStart && VISION_CHATTER_PREFIX_REGEX.test(trimmed)) {
      continue;
    }

    // Cut invalid trailing chatter after *, 1-0, 0-1, or 1/2-1/2 while re-queueing valid PGN remainders
    const resultHit = findFirstResultOutsideComments(line);
    if (resultHit) {
      const beforeAndResult = line.slice(0, resultHit.endIndex).trimEnd();
      cleaned.push(beforeAndResult);
      updateBraceState(beforeAndResult);
      awaitingNextEventAfterResult = true;
      if (
        resultHit.remainder &&
        !VISION_CHATTER_PREFIX_REGEX.test(resultHit.remainder) &&
        (VISION_EVENT_HEADER_START_REGEX.test(resultHit.remainder) ||
          VISION_PGN_CONTINUATION_REGEX.test(resultHit.remainder))
      ) {
        queue.unshift(resultHit.remainder);
      }
      continue;
    }

    cleaned.push(line);
    updateBraceState(line);
  }

  return cleaned.join('\n').trim();
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function extractErrorInfo(err: unknown): { status: number; message: string } {
  const rawMsg = err instanceof Error ? err.message : String(err);
  const statusMatch = rawMsg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  const statusObj =
    typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : statusMatch
        ? Number.parseInt(statusMatch[1], 10)
        : 500;

  if (statusObj === 403 || /PERMISSION_DENIED/i.test(rawMsg)) {
    return {
      status: 403,
      message:
        'Permiso denegado al consultar Gemini. Revisa la clave de API configurada en Settings > Secrets.',
    };
  }
  if (statusObj === 400 && /API_KEY_INVALID/i.test(rawMsg)) {
    return {
      status: 400,
      message:
        'La clave de API de Gemini no es válida. Revísala en Settings > Secrets.',
    };
  }
  if (statusObj === 429 || /RESOURCE_EXHAUSTED/i.test(rawMsg)) {
    return {
      status: 429,
      message:
        'Límite de solicitudes alcanzado (429). Espera unos segundos o revisa tu cuota en Settings > Secrets.',
    };
  }
  if (statusObj === 404 || /NOT_FOUND/i.test(rawMsg)) {
    return {
      status: 404,
      message: `Modelo no disponible (${rawMsg})`,
    };
  }

  return {
    status: statusObj >= 400 && statusObj < 600 ? statusObj : 500,
    message: rawMsg || 'Error inesperado al transcribir la página con Visión.',
  };
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 503;
}

const RETRY_DELAYS_MS = [1_500, 3_500];
const MAX_RETRY_AFTER_MS = 10_000;

function isDailyQuotaExhausted(err: unknown): boolean {
  const rawMsg = err instanceof Error ? err.message : String(err);
  return /per day|daily quota|requests per day/i.test(rawMsg);
}

function parseRetryAfterMs(err: unknown, maxWaitMs = MAX_RETRY_AFTER_MS): number | null {
  if (!err || typeof err !== 'object') return null;
  const candidate = err as {
    headers?: unknown;
    response?: { headers?: unknown };
    message?: unknown;
  };

  const readHeader = (headersObj: unknown): string | null => {
    if (!headersObj || typeof headersObj !== 'object') return null;
    if ('get' in headersObj && typeof (headersObj as { get?: unknown }).get === 'function') {
      const val = (headersObj as { get: (name: string) => string | null }).get('retry-after');
      if (val) return val;
    }
    const record = headersObj as Record<string, unknown>;
    const raw = record['retry-after'] ?? record['Retry-After'];
    return typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : null;
  };

  const headerValue = readHeader(candidate.headers) ?? readHeader(candidate.response?.headers);
  if (headerValue) {
    const trimmed = headerValue.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const ms = Math.ceil(Number.parseFloat(trimmed) * 1000);
      return Math.max(1_000, Math.min(maxWaitMs, ms));
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      const deltaMs = parsedDate - Date.now();
      if (deltaMs > 0) {
        return Math.max(1_000, Math.min(maxWaitMs, deltaMs));
      }
    }
  }

  // Fallback for Gemini error messages that embed retryDelay inline
  if (typeof candidate.message === 'string') {
    const matchMs = candidate.message.match(/(?:try again in|retry in)\s+(\d+(?:\.\d+)?)\s*ms/i);
    if (matchMs) {
      return Math.max(500, Math.min(maxWaitMs, Math.ceil(Number.parseFloat(matchMs[1]))));
    }
    const match = candidate.message.match(
      /(?:retry[- ]?after|retryDelay|retry in|try again in)\s*[:="']?\s*(\d+(?:\.\d+)?)\s*s/i
    );
    if (match) {
      const ms = Math.ceil(Number.parseFloat(match[1]) * 1000);
      return Math.max(1_000, Math.min(maxWaitMs, ms));
    }
  }

  return null;
}

function validateVisionPageItem(
  raw: unknown
): { ok: true; page: VisionPagePayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Elemento de página inválido.' };
  }
  const item = raw as Record<string, unknown>;
  const imageBase64 = typeof item.imageBase64 === 'string' ? item.imageBase64.trim() : '';
  const mimeType = item.mimeType;
  const pageNumber = item.pageNumber;

  if (mimeType !== 'image/jpeg' && mimeType !== 'image/png') {
    return { ok: false, error: 'Formato de imagen no válido. Usa image/jpeg o image/png.' };
  }

  if (
    typeof pageNumber !== 'number' ||
    !Number.isInteger(pageNumber) ||
    pageNumber < 1 ||
    pageNumber > 5000
  ) {
    return { ok: false, error: 'Número de página inválido.' };
  }

  if (!imageBase64 || imageBase64.length > MAX_IMAGE_BASE64_LENGTH) {
    return {
      ok: false,
      error: `La imagen de la página ${pageNumber} está vacía o supera el tamaño máximo permitido.`,
    };
  }

  if (!/^[A-Za-z0-9+/=]+$/.test(imageBase64)) {
    return {
      ok: false,
      error: `La imagen de la página ${pageNumber} no está codificada en base64 válido.`,
    };
  }

  return {
    ok: true,
    page: {
      imageBase64,
      mimeType,
      pageNumber,
    },
  };
}

async function callGeminiVisionWithRetry(
  ai: GoogleGenAI,
  pages: VisionPagePayload[],
  bookTitle?: string,
  chapterTitle?: string
): Promise<string> {
  const pageNumbers = pages.map((p) => p.pageNumber);
  const pageDesc =
    pages.length === 1
      ? `Página PDF: ${pageNumbers[0]}.`
      : `Páginas PDF consecutivas: ${pageNumbers.join(', ')}.`;
  const contextParts: string[] = [pageDesc];
  if (bookTitle) contextParts.push(`Libro: ${bookTitle}.`);
  if (chapterTitle) contextParts.push(`Capítulo: ${chapterTitle}.`);

  const batchContinuityRule =
    pages.length > 1
      ? `\nPáginas consecutivas (${pageNumbers.join(', ')}): mantén continuidad legal entre ellas y marca origen con {[%page PDF p. X]} dentro de {...} (nunca junto a [Event "..."]). No uses JSON ni texto fuera de {...}.`
      : '';

  const promptText = `${VISION_TRANSCRIPTION_PROMPT}${batchContinuityRule}\nContexto: ${contextParts.join(' ')}`;

  const inputParts: Array<
    | { type: 'image'; mime_type: 'image/jpeg' | 'image/png'; data: string }
    | { type: 'text'; text: string }
  > = [];

  for (const p of pages) {
    if (pages.length > 1) {
      inputParts.push({
        type: 'text',
        text: `[PDF p. ${p.pageNumber}]`,
      });
    }
    inputParts.push({
      type: 'image',
      mime_type: p.mimeType,
      data: p.imageBase64,
    });
  }
  inputParts.push({
    type: 'text',
    text: promptText,
  });

  const maxRetries = RETRY_DELAYS_MS.length;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const tApiStart = Date.now();
      const interaction = await ai.interactions.create({
        model: getGeminiModel(),
        system_instruction: VISION_SYSTEM_INSTRUCTION,
        input: inputParts,
        generation_config: {
          thinking_level: 'minimal',
        },
        store: false,
      });
      const apiMs = Date.now() - tApiStart;
      console.info(
        `[Vision] Llamada API (lote ${pageNumbers.join(',')}): ${apiMs} ms`
      );

      const tCleanStart = Date.now();
      const output = stripMarkdownFences(interaction.output_text ?? '');
      console.info(
        `[Vision] Limpieza local (lote ${pageNumbers.join(',')}): ${Date.now() - tCleanStart} ms`
      );
      return output;
    } catch (err) {
      lastError = err;
      const { status } = extractErrorInfo(err);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const shortReason = rawMsg.replace(/\s+/g, ' ').slice(0, 140);

      if (status === 429 && isDailyQuotaExhausted(err)) {
        console.warn(
          `[Vision] Sin reintento en lote [${pageNumbers.join(', ')}]: cuota diaria agotada (HTTP 429). Detalle: ${shortReason}`
        );
        throw err;
      }

      if (attempt < maxRetries && isRetryableStatus(status)) {
        const retryAfterMs = parseRetryAfterMs(err);
        const delayMs = retryAfterMs ?? RETRY_DELAYS_MS[attempt];
        console.warn(
          `[Vision] Reintento ${attempt + 1}/${maxRetries} en lote [${pageNumbers.join(', ')}] con espera de ${delayMs} ms (motivo: HTTP ${status}${retryAfterMs !== null ? `, Retry-After=${retryAfterMs} ms` : ''} — ${shortReason})`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '50mb' }));

  app.post('/api/vision/transcribe-page', async (req, res) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'Cuerpo de solicitud inválido.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(500).json({
        error: 'No se encontró GEMINI_API_KEY en el servidor. Configúrala en el panel de Secrets.',
      });
      return;
    }

    const bookTitle =
      typeof body.bookTitle === 'string' ? body.bookTitle.trim().slice(0, 160) : undefined;
    const chapterTitle =
      typeof body.chapterTitle === 'string' ? body.chapterTitle.trim().slice(0, 160) : undefined;

    const rawItems = Array.isArray(body.pages) ? body.pages : [body];
    if (rawItems.length === 0 || rawItems.length > MAX_PAGES_PER_BATCH) {
      res.status(400).json({
        error: `Cada lote debe incluir entre 1 y ${MAX_PAGES_PER_BATCH} páginas.`,
      });
      return;
    }

    const validatedPages: VisionPagePayload[] = [];
    let totalBase64Length = 0;

    for (const rawItem of rawItems) {
      const result = validateVisionPageItem(rawItem);
      if (!result.ok) {
        res.status(400).json({ error: result.error });
        return;
      }
      totalBase64Length += result.page.imageBase64.length;
      if (totalBase64Length > MAX_BATCH_TOTAL_BASE64_LENGTH) {
        res.status(400).json({
          error: 'El lote de imágenes supera el tamaño total permitido. Prueba con menos páginas por lote.',
        });
        return;
      }
      validatedPages.push(result.page);
    }

    const pageNumbers = validatedPages.map((p) => p.pageNumber);
    const pageLabel =
      pageNumbers.length === 1
        ? `p. ${pageNumbers[0]}`
        : `pp. ${pageNumbers[0]}–${pageNumbers[pageNumbers.length - 1]}`;
    const model = getGeminiModel();
    const tStart = Date.now();

    try {
      const pgnText = await callGeminiVisionWithRetry(ai, validatedPages, bookTitle, chapterTitle);
      const durationMs = Date.now() - tStart;
      console.info(`[Vision] Lote (${pageLabel}) procesado con Gemini (${model}) en ${durationMs} ms`);
      res.json({
        pageNumber: validatedPages[0].pageNumber,
        pageNumbers,
        pgnText,
        model,
        durationMs,
      });
    } catch (err) {
      const info = extractErrorInfo(err);
      const rawMsg = err instanceof Error ? err.message : info.message;
      console.warn(`[Vision] Lote (${pageLabel}) falló con Gemini (HTTP ${info.status}): ${rawMsg.replace(/\s+/g, ' ').slice(0, 260)}`);
      res.status(info.status).json({
        error: info.message || 'Error inesperado al transcribir la página con Gemini Vision.',
      });
    }
  });

  app.post('/api/practice/explain-mistakes', async (req, res) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'Cuerpo de solicitud inválido.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(500).json({
        error: 'No se encontró GEMINI_API_KEY en el servidor. Configúrala en el panel de Secrets.',
      });
      return;
    }

    const rawMistakes = body.mistakes;
    if (!Array.isArray(rawMistakes) || rawMistakes.length === 0) {
      res.status(400).json({ error: 'No hay errores válidos para explicar.' });
      return;
    }

    const userColor = body.userColor === 'b' ? 'negras' : 'blancas';
    const cappedMistakes = rawMistakes.slice(0, 25);
    const formattedLines: string[] = [];

    for (let i = 0; i < cappedMistakes.length; i++) {
      const raw = cappedMistakes[i];
      if (!raw || typeof raw !== 'object') {
        res.status(400).json({ error: `Elemento de error inválido en la posición ${i + 1}.` });
        return;
      }
      const item = raw as Record<string, unknown>;
      const fenBefore = typeof item.fenBefore === 'string' ? item.fenBefore.trim().slice(0, 120) : '';
      const playedSan = typeof item.playedSan === 'string' ? item.playedSan.trim().slice(0, 20) : '';
      const bestSan = typeof item.bestSan === 'string' ? item.bestSan.trim().slice(0, 20) : '';
      const evalBeforeLabel =
        typeof item.evalBeforeLabel === 'string' ? item.evalBeforeLabel.trim().slice(0, 20) : '';
      const evalAfterLabel =
        typeof item.evalAfterLabel === 'string' ? item.evalAfterLabel.trim().slice(0, 20) : '';
      const rawClass = typeof item.classification === 'string' ? item.classification : 'mistake';
      const classLabel =
        rawClass === 'blunder'
          ? 'Error grave'
          : rawClass === 'inaccuracy'
            ? 'Imprecisión'
            : 'Error';
      const moveNumber =
        typeof item.moveNumber === 'number' && Number.isInteger(item.moveNumber) && item.moveNumber >= 1 && item.moveNumber <= 500
          ? item.moveNumber
          : 1;
      const turnDot = item.turn === 'b' ? '...' : '.';
      const cpLoss =
        typeof item.cpLoss === 'number' && Number.isFinite(item.cpLoss)
          ? Math.max(0, Math.min(25000, Math.round(item.cpLoss)))
          : 0;

      if (!fenBefore || !playedSan || !bestSan) {
        res.status(400).json({ error: `Faltan datos en el error ${i + 1}.` });
        return;
      }

      formattedLines.push(
        `${i + 1}. [${classLabel}] Jugada ${moveNumber}${turnDot} ${playedSan} (mejor: ${bestSan}, pérdida: ${cpLoss} cp, eval: ${evalBeforeLabel} → ${evalAfterLabel})\n   FEN: ${fenBefore}`
      );
    }

    const systemInstruction =
      'Eres un entrenador de ajedrez conciso y pedagógico. Explicas en español los errores de una partida analizada previamente por Stockfish, sin inventar líneas imposibles ni mencionar herramientas internas.';
    const prompt = `El usuario jugó con ${userColor}. Explica de forma breve, clara y práctica (2–3 frases por error como máximo) por qué falló cada jugada y qué idea mejora la jugada sugerida por Stockfish. Termina con un consejo general de 1–2 frases.\n\nErrores detectados:\n${formattedLines.join('\n')}`;

    try {
      const model = getGeminiModel();
      const interaction = await ai.interactions.create({
        model,
        system_instruction: systemInstruction,
        input: prompt,
        generation_config: {
          thinking_level: 'minimal',
        },
        store: false,
      });

      const explanation = (interaction.output_text ?? '').trim();
      if (!explanation) {
        res.status(502).json({ error: 'Gemini devolvió una respuesta vacía.' });
        return;
      }

      res.json({ explanation, model });
    } catch (err) {
      const info = extractErrorInfo(err);
      res.status(info.status).json({
        error: info.message || 'No se pudo obtener la explicación de Gemini.',
      });
    }
  });

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(__dirname, 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Server listening on http://${HOST}:${PORT}`);
    const keyState = process.env.GEMINI_API_KEY?.trim() ? 'clave detectada' : 'sin clave';
    console.info(`[Vision] Gemini: ${keyState} | modelo: ${getGeminiModel()}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
