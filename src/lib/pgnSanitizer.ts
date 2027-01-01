export interface PgnNormalizeChange {
  original: string;
  normalized: string;
  reason: 'novelty' | 'trailing_punctuation' | 'spacing';
}

export interface PgnNormalizeStats {
  novelties: number;
  trailingPunctuation: number;
  spacing: number;
  totalChanges: number;
}

export interface PgnNormalizeResult {
  pgn: string;
  stats: PgnNormalizeStats;
  summary: string;
  changes: PgnNormalizeChange[];
}

export interface PgnSyntaxIssue {
  kind:
    | 'unclosed_paren'
    | 'extra_close_paren'
    | 'unclosed_brace'
    | 'extra_close_brace'
    | 'empty_paren'
    | 'duplicate_turn';
  severity: 'error' | 'warning';
  message: string;
  line: number;
  snippet: string;
}

export interface PgnSyntaxCheckResult {
  isBalanced: boolean;
  ok: boolean;
  issues: PgnSyntaxIssue[];
  summary: string;
}

const MAX_NORMALIZE_CHANGES = 200;
const HEADER_LINE_REGEX = /^\s*\[\s*[A-Za-z0-9_]+\s+"(?:\\.|[^"\\])*"\s*\]\s*$/;

// Matches a chess SAN move stem with optional leading move number (e.g. "12." or "12..."),
// optional !/? annotations, optional evaluation glyphs (+=, =+, +-, -+, ±, ∓, ∞, =),
// an optional glued novelty "N", and optional trailing dots/commas.
// Note: promotion to knight ("e8=N") is NOT matched as a glued novelty because "=" is not allowed
// before the trailing "N". Castling ("O-O", "O-O-O", "0-0", "0-0-0") and normal knight moves
// ("Nf3", "Nxd5") are preserved untouched unless they actually end with a glued novelty "N"
// or trailing "."/",".
const MOVE_TOKEN_REGEX =
  /^(?<num>\d+\.{1,3})?(?<move>(?:O-O-O|O-O|0-0-0|0-0|[KQRBN][a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|[a-h](?:x[a-h])?[1-8](?:=[QRBN])?)[+#]?)(?<ann>[!?]{0,2})(?<eval>(?:\+=|=\+|\+-|-\+|±|∓|∞|=)?)(?<novelty>N)?(?<trail>[.,]+)?$/;

function recordChange(
  changes: PgnNormalizeChange[],
  original: string,
  normalized: string,
  reason: PgnNormalizeChange['reason']
): void {
  if (changes.length < MAX_NORMALIZE_CHANGES) {
    changes.push({ original, normalized, reason });
  }
}

function cleanMovetextSegment(
  segment: string,
  stats: PgnNormalizeStats,
  changes: PgnNormalizeChange[]
): string {
  // Process only non-whitespace tokens while keeping original whitespace/newlines/parens intact
  return segment.replace(/[^\s()]+/g, (token) => {
    // Fast skip for standalone move numbers, results, NAGs, [?] placeholder, etc.
    if (
      token === '*' ||
      token === '1-0' ||
      token === '0-1' ||
      token === '1/2-1/2' ||
      token.startsWith('$') ||
      token.startsWith('[') ||
      /^\d+\.+$/.test(token)
    ) {
      return token;
    }

    const match = token.match(MOVE_TOKEN_REGEX);
    if (!match || !match.groups) return token;

    const num = match.groups.num ?? '';
    const move = match.groups.move;
    const ann = match.groups.ann ?? '';
    const evalGlyph = match.groups.eval ?? '';
    const hasNovelty = Boolean(match.groups.novelty);
    const hasTrail = Boolean(match.groups.trail);

    if (!hasNovelty && !hasTrail) return token;

    if (hasNovelty) {
      stats.novelties += 1;
    }
    if (hasTrail) {
      stats.trailingPunctuation += 1;
    }

    const normalized = hasNovelty
      ? `${num}${move}${ann}${evalGlyph} {N}`
      : `${num}${move}${ann}${evalGlyph}`;
    recordChange(
      changes,
      token,
      normalized,
      hasNovelty ? 'novelty' : 'trailing_punctuation'
    );
    return normalized;
  });
}

export function formatPgnNormalizeSummary(stats: PgnNormalizeStats): string {
  if (stats.totalChanges === 0) {
    return 'El PGN ya estaba limpio; no se detectaron cambios necesarios.';
  }

  const parts: string[] = [];
  if (stats.novelties > 0) {
    parts.push(`${stats.novelties} ${stats.novelties === 1 ? 'novedad' : 'novedades'}`);
  }
  if (stats.trailingPunctuation > 0) {
    parts.push(
      `${stats.trailingPunctuation} ${
        stats.trailingPunctuation === 1 ? 'punto/coma final' : 'puntos/comas finales'
      }`
    );
  }
  if (stats.spacing > 0) {
    parts.push(`${stats.spacing} ${stats.spacing === 1 ? 'espacio' : 'espacios'}`);
  }

  if (parts.length === 1) {
    return `Se corrigió ${parts[0]}.`.replace(
      'Se corrigió',
      stats.totalChanges === 1 ? 'Se corrigió' : 'Se corrigieron'
    );
  }
  const last = parts.pop()!;
  return `Se corrigieron ${parts.join(', ')} y ${last}.`;
}

/**
 * Normalizes common OCR / Vision PGN glitches outside {...} comments, ; line comments,
 * and [Tag "..."] headers:
 *  - Glued novelty markers: e3!!N -> e3!! {N}, Nf3N -> Nf3 {N} (never touches Nf3, Nxd5, O-O, e8=N)
 *  - Trailing punctuation on moves/annotations: Rxf6!. -> Rxf6!, e5, -> e5 (preserves 12., 12...)
 *  - Missing space after closing "}" or ")" when immediately followed by another move/token
 */
export function normalizePgnOcrDraft(rawPgn: string): PgnNormalizeResult {
  const stats: PgnNormalizeStats = {
    novelties: 0,
    trailingPunctuation: 0,
    spacing: 0,
    totalChanges: 0,
  };
  const changes: PgnNormalizeChange[] = [];

  if (!rawPgn) {
    return { pgn: rawPgn, stats, summary: formatPgnNormalizeSummary(stats), changes };
  }

  let result = '';
  let i = 0;
  const len = rawPgn.length;
  let inBraceComment = false;
  let atLineStart = true;

  while (i < len) {
    const ch = rawPgn[i];

    // Inside {...} comment: copy verbatim without altering prose
    if (inBraceComment) {
      result += ch;
      if (ch === '}') {
        inBraceComment = false;
        const next = i + 1 < len ? rawPgn[i + 1] : '';
        if (next && !/[\s)});]/.test(next)) {
          result += ' ';
          stats.spacing += 1;
          recordChange(changes, `}${next}`, `} ${next}`, 'spacing');
        }
      }
      atLineStart = ch === '\n' || ch === '\r';
      i += 1;
      continue;
    }

    // Preserve PGN header lines [Tag "Value"] verbatim
    if (atLineStart) {
      const lineEndIdx = rawPgn.indexOf('\n', i);
      const line = lineEndIdx === -1 ? rawPgn.slice(i) : rawPgn.slice(i, lineEndIdx);
      const trimmed = line.trim();
      if (HEADER_LINE_REGEX.test(trimmed)) {
        result += line;
        if (lineEndIdx !== -1) {
          result += '\n';
          i = lineEndIdx + 1;
        } else {
          i = len;
        }
        atLineStart = true;
        continue;
      }
      // Preserve "%" escape lines at line start
      if (trimmed.startsWith('%')) {
        result += line;
        if (lineEndIdx !== -1) {
          result += '\n';
          i = lineEndIdx + 1;
        } else {
          i = len;
        }
        atLineStart = true;
        continue;
      }
    }

    // Line comment starting with ";"
    if (ch === ';') {
      const lineEndIdx = rawPgn.indexOf('\n', i);
      if (lineEndIdx === -1) {
        result += rawPgn.slice(i);
        i = len;
      } else {
        result += rawPgn.slice(i, lineEndIdx + 1);
        i = lineEndIdx + 1;
      }
      atLineStart = true;
      continue;
    }

    // Start of {...} comment
    if (ch === '{') {
      inBraceComment = true;
      result += ch;
      atLineStart = false;
      i += 1;
      continue;
    }

    // Closing parenthesis glued to next token: ")2.Nf3" or ")e5" -> ") 2.Nf3" / ") e5"
    if (ch === ')') {
      result += ch;
      const next = i + 1 < len ? rawPgn[i + 1] : '';
      if (next && !/[\s)});]/.test(next)) {
        result += ' ';
        stats.spacing += 1;
        recordChange(changes, `)${next}`, `) ${next}`, 'spacing');
      }
      atLineStart = false;
      i += 1;
      continue;
    }

    // Gather a movetext chunk until the next "{", ";", ")", newline, or EOF
    const chunkStart = i;
    while (i < len) {
      const c = rawPgn[i];
      if (c === '{' || c === ';' || c === ')' || c === '\n') {
        break;
      }
      i += 1;
    }

    const chunk = rawPgn.slice(chunkStart, i);
    result += cleanMovetextSegment(chunk, stats, changes);

    if (i < len && rawPgn[i] === '\n') {
      result += '\n';
      i += 1;
      atLineStart = true;
    } else {
      atLineStart = false;
    }
  }

  stats.totalChanges = stats.novelties + stats.trailingPunctuation + stats.spacing;
  return {
    pgn: result,
    stats,
    summary: formatPgnNormalizeSummary(stats),
    changes,
  };
}

function buildSnippet(text: string, index: number, radius = 18): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + radius);
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim();
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${raw}${suffix}`;
}

interface BranchFrame {
  lastExplicit: { number: number; turn: 'w' | 'b'; line: number } | null;
}

/**
 * Fast real-time PGN syntax balance & anomaly checker:
 *  - Balances () and {} outside comments/headers
 *  - Flags empty parentheses ()
 *  - Flags repeated explicit same-color move numbers in the same branch (e.g. 18.Ne1 ... 18.Nd2!)
 */
export function checkPgnSyntax(rawPgn: string): PgnSyntaxCheckResult {
  const issues: PgnSyntaxIssue[] = [];
  if (!rawPgn.trim()) {
    return {
      isBalanced: true,
      ok: true,
      issues: [],
      summary: 'Sintaxis: () y {} correctos',
    };
  }

  const parenStack: Array<{ line: number; index: number; hasContent: boolean }> = [];
  const branchStack: BranchFrame[] = [{ lastExplicit: null }];
  let braceOpen: { line: number; index: number } | null = null;

  let line = 1;
  let i = 0;
  const len = rawPgn.length;
  let atLineStart = true;

  let tokenBuf = '';
  let tokenStart = 0;
  let tokenLine = 1;

  const flushToken = () => {
    const tok = tokenBuf;
    const tokIdx = tokenStart;
    const tokLine = tokenLine;
    tokenBuf = '';
    if (!tok) return;

    // Result token ends the current game -> reset top branch state
    if (tok === '*' || tok === '1-0' || tok === '0-1' || tok === '1/2-1/2') {
      branchStack[branchStack.length - 1].lastExplicit = null;
      return;
    }

    const currentFrame = branchStack[branchStack.length - 1];

    // Spaced black move indicator like "18. ... e5" -> mark previous move number as black turn
    if (tok.startsWith('...')) {
      if (currentFrame.lastExplicit) {
        currentFrame.lastExplicit.turn = 'b';
      }
      return;
    }

    // Check explicit move numbers like "18.", "18.Ne1", "18...", "18...e5"
    const numMatch = tok.match(/^(\d+)(\.{1,3})/);
    if (!numMatch) return;

    const moveNum = Number.parseInt(numMatch[1], 10);
    const dots = numMatch[2];
    const turn: 'w' | 'b' = dots.length >= 2 ? 'b' : 'w';

    // If this token is standalone "18." and immediately followed by "..." skip?
    // That's handled cleanly because "18." + "..." would be separate tokens; if next token starts with "...", ignore.
    if (currentFrame.lastExplicit) {
      const prev = currentFrame.lastExplicit;
      if (prev.number === moveNum && prev.turn === turn) {
        issues.push({
          kind: 'duplicate_turn',
          severity: 'warning',
          message: `Posibles jugadas seguidas del mismo color (${moveNum}${turn === 'w' ? '.' : '...'}) en la misma rama`,
          line: tokLine,
          snippet: buildSnippet(rawPgn, tokIdx),
        });
      }
    }

    currentFrame.lastExplicit = { number: moveNum, turn, line: tokLine };
  };

  while (i < len) {
    const ch = rawPgn[i];

    // Inside {...} comment
    if (braceOpen !== null) {
      if (ch === '}') {
        braceOpen = null;
      } else if (ch === '\n') {
        line += 1;
      }
      i += 1;
      continue;
    }

    // Skip PGN header lines and "%" lines cleanly
    if (atLineStart) {
      const lineEndIdx = rawPgn.indexOf('\n', i);
      const rawLine = lineEndIdx === -1 ? rawPgn.slice(i) : rawPgn.slice(i, lineEndIdx);
      const trimmed = rawLine.trim();
      if (HEADER_LINE_REGEX.test(trimmed) || trimmed.startsWith('%')) {
        if (/^\[\s*Event\s+"/i.test(trimmed)) {
          branchStack.length = 0;
          branchStack.push({ lastExplicit: null });
        }
        if (lineEndIdx !== -1) {
          i = lineEndIdx + 1;
          line += 1;
        } else {
          i = len;
        }
        atLineStart = true;
        continue;
      }
    }

    if (ch === ';') {
      flushToken();
      const lineEndIdx = rawPgn.indexOf('\n', i);
      if (lineEndIdx === -1) {
        i = len;
      } else {
        i = lineEndIdx + 1;
        line += 1;
      }
      atLineStart = true;
      continue;
    }

    if (ch === '{') {
      flushToken();
      if (parenStack.length > 0) {
        parenStack[parenStack.length - 1].hasContent = true;
      }
      braceOpen = { line, index: i };
      atLineStart = false;
      i += 1;
      continue;
    }

    if (ch === '}') {
      flushToken();
      issues.push({
        kind: 'extra_close_brace',
        severity: 'error',
        message: '1 "}" sin abrir',
        line,
        snippet: buildSnippet(rawPgn, i),
      });
      atLineStart = false;
      i += 1;
      continue;
    }

    if (ch === '(') {
      flushToken();
      if (parenStack.length > 0) {
        parenStack[parenStack.length - 1].hasContent = true;
      }
      parenStack.push({ line, index: i, hasContent: false });
      branchStack.push({ lastExplicit: null });
      atLineStart = false;
      i += 1;
      continue;
    }

    if (ch === ')') {
      flushToken();
      if (parenStack.length === 0) {
        issues.push({
          kind: 'extra_close_paren',
          severity: 'error',
          message: '1 ")" sin abrir',
          line,
          snippet: buildSnippet(rawPgn, i),
        });
      } else {
        const opened = parenStack.pop()!;
        if (!opened.hasContent) {
          issues.push({
            kind: 'empty_paren',
            severity: 'warning',
            message: 'Paréntesis vacío "()"',
            line: opened.line,
            snippet: buildSnippet(rawPgn, opened.index),
          });
        }
        if (branchStack.length > 1) {
          branchStack.pop();
        }
      }
      atLineStart = false;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      if (ch === '\n') {
        line += 1;
        atLineStart = true;
      } else {
        atLineStart = false;
      }
      i += 1;
      continue;
    }

    // Regular movetext character
    if (!tokenBuf) {
      tokenStart = i;
      tokenLine = line;
    }
    tokenBuf += ch;
    if (parenStack.length > 0) {
      parenStack[parenStack.length - 1].hasContent = true;
    }
    atLineStart = false;
    i += 1;
  }

  flushToken();

  if (braceOpen !== null) {
    issues.push({
      kind: 'unclosed_brace',
      severity: 'error',
      message: 'Falta 1 "}"',
      line: braceOpen.line,
      snippet: buildSnippet(rawPgn, braceOpen.index),
    });
  }

  if (parenStack.length > 0) {
    const first = parenStack[0];
    issues.push({
      kind: 'unclosed_paren',
      severity: 'error',
      message:
        parenStack.length === 1
          ? 'Falta 1 ")"'
          : `Faltan ${parenStack.length} ")"`,
      line: first.line,
      snippet: buildSnippet(rawPgn, first.index),
    });
  }

  const hasErrors = issues.some((it) => it.severity === 'error');
  const hasWarnings = issues.some((it) => it.severity === 'warning');

  const summary = !hasErrors && !hasWarnings
    ? 'Sintaxis: () y {} correctos'
    : hasErrors
      ? issues.find((it) => it.severity === 'error')!.message
      : `Sintaxis: () y {} correctos (${issues.length} ${issues.length === 1 ? 'aviso' : 'avisos'})`;

  return {
    isBalanced: !hasErrors,
    ok: !hasErrors && !hasWarnings,
    issues,
    summary,
  };
}
