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
- Variantes RAV (...): colócalas SIEMPRE inmediatamente después de la jugada de la línea principal que sustituyen (una variante de negras tras la jugada de negras correspondiente, y una de blancas tras la de blancas correspondiente), sin desplazarlas al movimiento anterior o posterior. Respeta esta regla también en variantes anidadas y comprueba que números de jugada y colores correspondan a la posición real. Si se mencionan solo en prosa, déjalas dentro de {...}. Nunca uses paréntesis vacíos (). Ejemplo: 12. d4 exd4 (12... Nbd7 13. Be2) 13. cxd4
- Conservación de la línea principal: tras cerrar cada variante RAV, retoma EXACTAMENTE donde se interrumpió la línea principal. No omitas jugadas principales posteriores a una variante ni mezcles movimientos de la variante en la línea principal o viceversa. Comprueba visualmente la secuencia completa antes de devolver el PGN y no inventes movimientos para completar secuencias ilegibles.
- Desambiguación SAN: cuando dos o más piezas del mismo tipo puedan llegar legalmente a la misma casilla, usa SIEMPRE la desambiguación necesaria por columna, fila o ambas (ej. R1b3, R4b3, N3e4, Nde4). Nunca la omitas si hace falta ni añadas desambiguaciones innecesarias.
- Partidas ilustrativas o fragmentos desde otra posición: enciérralos completos dentro de {...}.
- Continuidad entre páginas y secciones: el cambio de página NUNCA significa por sí mismo que empiece una nueva partida o sección. Si la página continúa con una jugada superior a 1 (ej. 25. g4!), sigue la misma partida sin insertar "*" ni abrir un nuevo [Event "..."]. Conserva variantes que comiencen en una página y continúen en la siguiente. Solo cierra con "*" y abre nueva partida con [Event "..."] y [Result "*"] en líneas separadas cuando el contenido del libro indique explícitamente un nuevo comienzo (una línea que empieza en 1. o un nuevo apartado como A), B), A1), B2), etc.).
- Símbolos y puntuación SAN: !, ?, !?, ?!, !!, ?? pegados a la jugada; +=, ±, =+, ∓, +-, -+, =, ∞ y N como glifos o dentro de {...}. Conserva los signos originales de anotación cuando sean legibles, pero NUNCA incorpores puntos finales de frase a los tokens SAN ni a los símbolos de evaluación (correcto: 19. Qb2±; incorrecto: 19. Qb2±.).
- Si una jugada es ilegible, escribe exactamente [?].
- Fidelidad literal al libro: no corrijas, completes ni deduzcas jugadas que no se puedan leer.
- Salida OBLIGATORIA: solo PGN plano limpio, sin backticks (\`\`\`), sin Markdown, sin JSON y sin texto fuera de {...}.`;

const VISION_HEADER_LINE_REGEX = /^\[\s*[A-Za-z0-9_]+\s+"(?:\\.|[^"\\])*"\s*\]\s*$/;
const VISION_EVENT_HEADER_START_REGEX = /^\[\s*Event\s+"/i;
const VISION_CHATTER_PREFIX_REGEX =
  /^(?:here(?:'s| is)|sure[,!:]?|sorry[,!:]?|wait\b[,!.:]?|note:|actually[,!:]?|correction:|oops[,!:]?|i(?:'ve| have| made| noticed)|let me|my bad|apologies[,!:]?|my apologies|of course[,!:]?|okay[,!:]?|ok[,!:]?|alright[,!:]?|got it[,!:]?|thanks[,!:]?|thank you|please note|important:|warning:|reminder:|aqu[íi] tienes|nota:|correcci[óo]n:|perd[óo]n[,!:]?|espera\b[,!.:]?|observaci[óo]n:|listo[,!:]?|disculpa[,!:]?|he corregido|lo siento[,!:]?|ups[,!:]?)/i;

export interface RemovedLineRecord {
  lineNumber: number;
  text: string;
  reason:
    | 'markdown_fence'
    | 'chatter_prefix'
    | 'pre_event_intro'
    | 'trailing_after_result'
    | 'dropped_header_after_result';
}

export interface SanitizationAudit {
  modified: boolean;
  removedLinesCount: number;
  removedLines: RemovedLineRecord[];
  truncated: boolean;
}

const MAX_AUDIT_REMOVED_LINES = 200;

function updateScanState(
  text: string,
  state: { inBraceComment: boolean; parenDepth: number }
): void {
  if (!state.inBraceComment && text.startsWith('%')) return;
  for (let c = 0; c < text.length; c++) {
    const ch = text[c];
    if (state.inBraceComment) {
      if (ch === '}') state.inBraceComment = false;
      continue;
    }
    if (ch === ';') break;
    if (ch === '{') {
      state.inBraceComment = true;
    } else if (ch === '(') {
      state.parenDepth++;
    } else if (ch === ')') {
      if (state.parenDepth > 0) state.parenDepth--;
    }
  }
}

function findFirstResultOutsideComments(
  line: string,
  initialParenDepth = 0
): { endIndex: number; remainder: string } | null {
  let inBrace = false;
  let parenDepth = initialParenDepth;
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
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (parenDepth > 0) continue;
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
  /^(?:\{|;|\(|\)|\.\.\.|\d+\.+(?:\s|$|[A-Za-z♔♕♖♗♘♚♛♜♝♞O0]))/;

export function stripMarkdownFencesWithAudit(raw: string): {
  cleaned: string;
  audit: SanitizationAudit;
} {
  const rawLines = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  const hasEventHeader = rawLines.some((l) => VISION_EVENT_HEADER_START_REGEX.test(l.trim()));
  const queue: Array<{ text: string; lineNumber: number }> = rawLines.map((text, idx) => ({
    text,
    lineNumber: idx + 1,
  }));
  const cleaned: string[] = [];
  const removedLines: RemovedLineRecord[] = [];
  let removedLinesCount = 0;
  let truncated = false;

  const recordRemoval = (
    lineNumber: number,
    text: string,
    reason: RemovedLineRecord['reason']
  ) => {
    removedLinesCount++;
    if (removedLines.length < MAX_AUDIT_REMOVED_LINES) {
      removedLines.push({ lineNumber, text, reason });
    } else {
      truncated = true;
    }
  };

  const scanState = { inBraceComment: false, parenDepth: 0 };
  let seenHeader = false;
  let awaitingNextEventAfterResult = false;
  let sawCommentSinceResultHeader = false;

  while (queue.length > 0) {
    const entry = queue.shift()!;
    const line = entry.text;
    const trimmed = line.trim();

    if (scanState.inBraceComment) {
      cleaned.push(line);
      updateScanState(line, scanState);
      continue;
    }

    // Always strip markdown code fence lines outside comments (and outside nested RAVs)
    if (trimmed.includes('```') && scanState.parenDepth === 0) {
      recordRemoval(entry.lineNumber, line, 'markdown_fence');
      continue;
    }

    if (!trimmed) {
      if (cleaned.length > 0 && cleaned[cleaned.length - 1].trim() !== '') {
        cleaned.push('');
      }
      continue;
    }

    // Recover inline [Event "..."] preceded by conversational text while recording removed prefix
    const inlineEventIdx = trimmed.search(/\[\s*Event\s+"/i);
    if (inlineEventIdx > 0 && VISION_CHATTER_PREFIX_REGEX.test(trimmed)) {
      recordRemoval(entry.lineNumber, trimmed.slice(0, inlineEventIdx).trim(), 'chatter_prefix');
      queue.unshift({ text: trimmed.slice(inlineEventIdx), lineNumber: entry.lineNumber });
      continue;
    }

    const isHeader = scanState.parenDepth === 0 && VISION_HEADER_LINE_REGEX.test(trimmed);
    const isCommentStart =
      trimmed.startsWith('{') || trimmed.startsWith(';') || trimmed.startsWith('%');

    if (isHeader) {
      if (
        VISION_EVENT_HEADER_START_REGEX.test(trimmed) ||
        !awaitingNextEventAfterResult ||
        sawCommentSinceResultHeader
      ) {
        seenHeader = true;
        awaitingNextEventAfterResult = false;
        sawCommentSinceResultHeader = false;
        cleaned.push(line);
      } else {
        // Record split/orphan header after a closing result rather than silently discarding
        recordRemoval(entry.lineNumber, line, 'dropped_header_after_result');
      }
      continue;
    }

    // Drop stray intro text before the first [Event ...] header if present (logged in audit)
    if (hasEventHeader && !seenHeader && !isCommentStart) {
      recordRemoval(entry.lineNumber, line, 'pre_event_intro');
      continue;
    }

    // After a result token, drop trailing chatter but preserve genuine PGN continuations
    // (comments, RAV variations, or numbered moves from an unbraced illustrative game)
    if (awaitingNextEventAfterResult) {
      if (!VISION_CHATTER_PREFIX_REGEX.test(trimmed) && VISION_PGN_CONTINUATION_REGEX.test(trimmed)) {
        if (isCommentStart) {
          sawCommentSinceResultHeader = true;
        }
        awaitingNextEventAfterResult = false;
      } else {
        recordRemoval(entry.lineNumber, line, 'trailing_after_result');
        continue;
      }
    }

    // Drop conversational leaks outside {...} comments and outside (...) variations
    if (!isCommentStart && scanState.parenDepth === 0 && VISION_CHATTER_PREFIX_REGEX.test(trimmed)) {
      recordRemoval(entry.lineNumber, line, 'chatter_prefix');
      continue;
    }

    // Cut invalid trailing chatter after *, 1-0, 0-1, or 1/2-1/2 (strictly outside comments & RAVs)
    // while re-queueing valid PGN remainders and recording any dropped chatter.
    const resultHit = findFirstResultOutsideComments(line, scanState.parenDepth);
    if (resultHit) {
      const beforeAndResult = line.slice(0, resultHit.endIndex).trimEnd();
      cleaned.push(beforeAndResult);
      updateScanState(beforeAndResult, scanState);
      awaitingNextEventAfterResult = true;
      sawCommentSinceResultHeader = false;
      if (resultHit.remainder) {
        if (
          !VISION_CHATTER_PREFIX_REGEX.test(resultHit.remainder) &&
          (VISION_EVENT_HEADER_START_REGEX.test(resultHit.remainder) ||
            VISION_PGN_CONTINUATION_REGEX.test(resultHit.remainder))
        ) {
          queue.unshift({ text: resultHit.remainder, lineNumber: entry.lineNumber });
        } else {
          recordRemoval(entry.lineNumber, resultHit.remainder, 'trailing_after_result');
        }
      }
      continue;
    }

    cleaned.push(line);
    updateScanState(line, scanState);
  }

  const finalCleaned = cleaned.join('\n').trim();
  return {
    cleaned: finalCleaned,
    audit: {
      modified: removedLinesCount > 0 || finalCleaned !== raw.trim(),
      removedLinesCount,
      removedLines,
      truncated,
    },
  };
}

export function stripMarkdownFences(raw: string): string {
  return stripMarkdownFencesWithAudit(raw).cleaned;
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

interface VisionAttemptRecord {
  attempt: number;
  status: 'ok' | 'retry' | 'failed';
  httpStatus?: number;
  delayMs?: number;
  reason?: string;
}

interface VisionCallResult {
  pgnText: string;
  rawPgnText: string;
  sanitizationAudit: SanitizationAudit;
  attempts: VisionAttemptRecord[];
}

async function callGeminiVisionWithRetry(
  ai: GoogleGenAI,
  pages: VisionPagePayload[],
  bookTitle?: string,
  chapterTitle?: string
): Promise<VisionCallResult> {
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
  const attempts: VisionAttemptRecord[] = [];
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

      const rawPgnText = interaction.output_text ?? '';
      const tCleanStart = Date.now();
      const { cleaned, audit } = stripMarkdownFencesWithAudit(rawPgnText);
      console.info(
        `[Vision] Limpieza local (lote ${pageNumbers.join(',')}): ${Date.now() - tCleanStart} ms (líneas eliminadas: ${audit.removedLinesCount})`
      );
      attempts.push({ attempt: attempt + 1, status: 'ok' });
      return {
        pgnText: cleaned,
        rawPgnText,
        sanitizationAudit: audit,
        attempts,
      };
    } catch (err) {
      lastError = err;
      const { status } = extractErrorInfo(err);
      const rawMsg = err instanceof Error ? err.message : String(err);
      const shortReason = rawMsg.replace(/\s+/g, ' ').slice(0, 140);

      if (status === 429 && isDailyQuotaExhausted(err)) {
        attempts.push({
          attempt: attempt + 1,
          status: 'failed',
          httpStatus: status,
          reason: shortReason,
        });
        console.warn(
          `[Vision] Sin reintento en lote [${pageNumbers.join(', ')}]: cuota diaria agotada (HTTP 429). Detalle: ${shortReason}`
        );
        throw err;
      }

      if (attempt < maxRetries && isRetryableStatus(status)) {
        const retryAfterMs = parseRetryAfterMs(err);
        const delayMs = retryAfterMs ?? RETRY_DELAYS_MS[attempt];
        attempts.push({
          attempt: attempt + 1,
          status: 'retry',
          httpStatus: status,
          delayMs,
          reason: shortReason,
        });
        console.warn(
          `[Vision] Reintento ${attempt + 1}/${maxRetries} en lote [${pageNumbers.join(', ')}] con espera de ${delayMs} ms (motivo: HTTP ${status}${retryAfterMs !== null ? `, Retry-After=${retryAfterMs} ms` : ''} — ${shortReason})`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      attempts.push({
        attempt: attempt + 1,
        status: 'failed',
        httpStatus: status,
        reason: shortReason,
      });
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
      const visionResult = await callGeminiVisionWithRetry(ai, validatedPages, bookTitle, chapterTitle);
      const durationMs = Date.now() - tStart;
      console.info(
        `[Vision] Lote (${pageLabel}) procesado con Gemini (${model}) en ${durationMs} ms (intentos: ${visionResult.attempts.length}, líneas limpiadas: ${visionResult.sanitizationAudit.removedLinesCount})`
      );
      res.json({
        pageNumber: validatedPages[0].pageNumber,
        pageNumbers,
        pgnText: visionResult.pgnText,
        rawPgnText: visionResult.rawPgnText,
        sanitizationAudit: visionResult.sanitizationAudit,
        attempts: visionResult.attempts,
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
