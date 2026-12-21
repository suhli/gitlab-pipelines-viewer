/**
 * Safe, zero-dependency ANSI SGR parser for untrusted GitLab CI job traces.
 * Produces structured text spans instead of raw HTML so callers render via DOM `textContent`,
 * making HTML/script injection structurally impossible.
 */

export interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface AnsiSegment {
  text: string;
  style: AnsiStyle;
}

export interface AnsiLine {
  segments: AnsiSegment[];
}

const ANSI_16_COLORS: readonly string[] = [
  '#1e1e1e', // 0 black
  '#cd3131', // 1 red
  '#0dbc79', // 2 green
  '#e5e510', // 3 yellow
  '#2472c8', // 4 blue
  '#bc3fbc', // 5 magenta
  '#11a8cd', // 6 cyan
  '#e5e5e5', // 7 white
  '#666666', // 8 bright black
  '#f14c4c', // 9 bright red
  '#23d18b', // 10 bright green
  '#f5f543', // 11 bright yellow
  '#3b8eea', // 12 bright blue
  '#d670d6', // 13 bright magenta
  '#29b8db', // 14 bright cyan
  '#ffffff' // 15 bright white
];

function ansi256ToHex(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) {return undefined;}
  if (index < 16) {return ANSI_16_COLORS[index];}
  if (index < 232) {
    const n = index - 16;
    const r = Math.floor(n / 36);
    const g = Math.floor((n % 36) / 6);
    const b = n % 6;
    const steps = [0, 95, 135, 175, 215, 255];
    return rgbToHex(steps[r], steps[g], steps[b]);
  }
  const gray = 8 + (index - 232) * 10;
  return rgbToHex(gray, gray, gray);
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.floor(v)));
  const hex = (v: number) => clamp(v).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

// Matches CSI sequences (SGR + other control sequences like GitLab section markers `\x1b[0K`)
// and OSC sequences (`\x1b]...\x07` or `\x1b]...\x1b\\`).
const ANSI_TOKEN_RE = /\x1b\[([0-9;?]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\r/g;
const GITLAB_SECTION_RE = /^section_(?:start|end):\d+:[^\r\n]*/;

function cloneStyle(style: AnsiStyle): AnsiStyle {
  const copy: AnsiStyle = {};
  if (style.fg) {copy.fg = style.fg;}
  if (style.bg) {copy.bg = style.bg;}
  if (style.bold) {copy.bold = true;}
  if (style.dim) {copy.dim = true;}
  if (style.italic) {copy.italic = true;}
  if (style.underline) {copy.underline = true;}
  return copy;
}

function applySgrParams(style: AnsiStyle, rawParams: string): AnsiStyle {
  const next = cloneStyle(style);
  const codes = rawParams === '' ? [0] : rawParams.split(';').map((s) => Number.parseInt(s || '0', 10));

  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (!Number.isFinite(code)) {continue;}

    if (code === 0) {
      delete next.fg;
      delete next.bg;
      delete next.bold;
      delete next.dim;
      delete next.italic;
      delete next.underline;
    } else if (code === 1) {
      next.bold = true;
    } else if (code === 2) {
      next.dim = true;
    } else if (code === 3) {
      next.italic = true;
    } else if (code === 4) {
      next.underline = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code >= 30 && code <= 37) {
      next.fg = ANSI_16_COLORS[code - 30];
    } else if (code === 39) {
      delete next.fg;
    } else if (code >= 40 && code <= 47) {
      next.bg = ANSI_16_COLORS[code - 40];
    } else if (code === 49) {
      delete next.bg;
    } else if (code >= 90 && code <= 97) {
      next.fg = ANSI_16_COLORS[code - 90 + 8];
    } else if (code >= 100 && code <= 107) {
      next.bg = ANSI_16_COLORS[code - 100 + 8];
    } else if (code === 38 || code === 48) {
      const target = code === 38 ? 'fg' : 'bg';
      const mode = codes[i + 1];
      if (mode === 5 && i + 2 < codes.length) {
        const color = ansi256ToHex(codes[i + 2]);
        if (color) {next[target] = color;}
        i += 2;
      } else if (mode === 2 && i + 4 < codes.length) {
        next[target] = rgbToHex(codes[i + 2], codes[i + 3], codes[i + 4]);
        i += 4;
      }
    }
  }

  return next;
}

/**
 * Parses raw ANSI text into lines of styled segments.
 * Preserves style across line breaks, strips non-SGR control codes and GitLab section markers,
 * and handles carriage returns (`\r`) cleanly.
 */
export function parseAnsiText(rawText: string, initialStyle: AnsiStyle = {}): {
  lines: AnsiLine[];
  endStyle: AnsiStyle;
} {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  const lines: AnsiLine[] = [];
  let currentStyle: AnsiStyle = cloneStyle(initialStyle);

  for (const rawLine of rawLines) {
    let segments: AnsiSegment[] = [];
    let lastIndex = 0;
    ANSI_TOKEN_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = ANSI_TOKEN_RE.exec(rawLine)) !== null) {
      if (match.index > lastIndex) {
        const text = rawLine.slice(lastIndex, match.index);
        pushTextSegment(segments, text, currentStyle);
      }

      const token = match[0];
      if (token === '\r') {
        // Carriage return resets current line (progress bar overwrite), unless at end of line
        if (ANSI_TOKEN_RE.lastIndex < rawLine.length) {
          segments = [];
        }
      } else if (match[2] === 'm') {
        currentStyle = applySgrParams(currentStyle, match[1] ?? '');
      }
      // Other CSI/OSC sequences (e.g. `\x1b[0K`) are intentionally stripped

      lastIndex = ANSI_TOKEN_RE.lastIndex;
    }

    if (lastIndex < rawLine.length) {
      pushTextSegment(segments, rawLine.slice(lastIndex), currentStyle);
    }

    // Strip raw GitLab section marker prefix if present
    if (segments.length > 0 && GITLAB_SECTION_RE.test(segments[0].text)) {
      const stripped = segments[0].text.replace(GITLAB_SECTION_RE, '');
      if (stripped) {
        segments[0] = { text: stripped, style: segments[0].style };
      } else {
        segments.shift();
      }
    }

    lines.push({ segments });
  }

  return { lines, endStyle: currentStyle };
}

function pushTextSegment(segments: AnsiSegment[], text: string, style: AnsiStyle): void {
  if (!text) {return;}
  segments.push({ text, style: cloneStyle(style) });
}

export function stripAnsi(rawText: string): string {
  const { lines } = parseAnsiText(rawText);
  return lines.map((line) => line.segments.map((seg) => seg.text).join('')).join('\n');
}
