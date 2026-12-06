const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*#*$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;
const UNORDERED_LIST_RE = /^\s*[-*+]\s+(.+)$/;
const ORDERED_LIST_RE = /^\s*\d+\.\s+(.+)$/;
const MAX_INLINE_DEPTH = 4;

function isWordChar(ch) {
  return Boolean(ch && WORD_CHAR_RE.test(ch));
}

export function sanitizeMarkdownUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function mergeAdjacentTextTokens(tokens) {
  const merged = [];
  for (const token of tokens) {
    if (token.type === 'text' && merged.length > 0 && merged[merged.length - 1].type === 'text') {
      merged[merged.length - 1] = {
        type: 'text',
        text: merged[merged.length - 1].text + token.text,
      };
    } else {
      merged.push(token);
    }
  }
  return merged;
}

function findClosingDoubleMarker(text, marker, startIndex) {
  let pos = startIndex;
  while (pos < text.length) {
    const idx = text.indexOf(marker, pos);
    if (idx === -1) return -1;
    if (marker === '__' && isWordChar(text[idx + 2])) {
      pos = idx + 2;
      continue;
    }
    if (idx > startIndex) {
      return idx;
    }
    pos = idx + 2;
  }
  return -1;
}

function findClosingSingleMarker(text, marker, startIndex) {
  let pos = startIndex;
  while (pos < text.length) {
    const idx = text.indexOf(marker, pos);
    if (idx === -1) return -1;
    if (text[idx + 1] === marker || text[idx - 1] === marker) {
      pos = idx + 1;
      continue;
    }
    if (marker === '_' && isWordChar(text[idx + 1])) {
      pos = idx + 1;
      continue;
    }
    if (idx > startIndex) {
      return idx;
    }
    pos = idx + 1;
  }
  return -1;
}

function findClosingParen(text, startIndex) {
  let depth = 1;
  for (let idx = startIndex; idx < text.length; idx += 1) {
    if (text[idx] === '(') {
      depth += 1;
    } else if (text[idx] === ')') {
      depth -= 1;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

export function parseInlineMarkdown(text, depth = 0) {
  if (typeof text !== 'string' || text.length === 0) return [];
  if (depth >= MAX_INLINE_DEPTH) {
    return [{ type: 'text', text }];
  }

  const tokens = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (ch === '`') {
      const closeIdx = text.indexOf('`', i + 1);
      if (closeIdx > i + 1) {
        tokens.push({ type: 'code', text: text.slice(i + 1, closeIdx) });
        i = closeIdx + 1;
        continue;
      }
      tokens.push({ type: 'text', text: ch });
      i += 1;
      continue;
    }

    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = findClosingParen(text, closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen);
          const safeHref = sanitizeMarkdownUrl(rawUrl);
          if (safeHref) {
            tokens.push({ type: 'link', label, href: safeHref });
          } else {
            tokens.push({ type: 'text', text: label });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    if (text.startsWith('**', i) || (text.startsWith('__', i) && !isWordChar(text[i - 1]))) {
      const marker = text.slice(i, i + 2);
      const closeIdx = findClosingDoubleMarker(text, marker, i + 2);
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        tokens.push({
          type: 'strong',
          children: parseInlineMarkdown(inner, depth + 1),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    if (
      (ch === '*' && text[i + 1] !== '*') ||
      (ch === '_' && text[i + 1] !== '_' && !isWordChar(text[i - 1]))
    ) {
      const closeIdx = findClosingSingleMarker(text, ch, i + 1);
      if (closeIdx > i + 1) {
        const inner = text.slice(i + 1, closeIdx);
        tokens.push({
          type: 'em',
          children: parseInlineMarkdown(inner, depth + 1),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    tokens.push({ type: 'text', text: ch });
    i += 1;
  }

  return mergeAdjacentTextTokens(tokens);
}

function isBlockStart(line) {
  return (
    line.trimStart().startsWith('```') ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    UNORDERED_LIST_RE.test(line) ||
    ORDERED_LIST_RE.test(line)
  );
}

export function parseReleaseNotesMarkdown(rawText) {
  if (typeof rawText !== 'string') return [];
  const normalized = rawText.replace(/\r\n?/g, '\n');
  if (normalized.trim().length === 0) return [];

  const lines = normalized.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    if (line.trimStart().startsWith('```')) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trimStart().startsWith('```')) {
        i += 1;
      }
      blocks.push({ type: 'codeBlock', code: codeLines.join('\n') });
      continue;
    }

    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        tokens: parseInlineMarkdown(headingMatch[2]),
      });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines = [];
      while (i < lines.length) {
        const match = BLOCKQUOTE_RE.exec(lines[i]);
        if (!match) break;
        quoteLines.push(parseInlineMarkdown(match[1]));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    if (UNORDERED_LIST_RE.test(line)) {
      const items = [];
      while (i < lines.length) {
        const match = UNORDERED_LIST_RE.exec(lines[i]);
        if (!match) break;
        items.push(parseInlineMarkdown(match[1]));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    if (ORDERED_LIST_RE.test(line)) {
      const items = [];
      while (i < lines.length) {
        const match = ORDERED_LIST_RE.exec(lines[i]);
        if (!match) break;
        items.push(parseInlineMarkdown(match[1]));
        i += 1;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    const paragraphLines = [];
    while (i < lines.length && lines[i].trim().length > 0 && !isBlockStart(lines[i])) {
      paragraphLines.push(parseInlineMarkdown(lines[i]));
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paragraphLines });
  }

  return blocks;
}
