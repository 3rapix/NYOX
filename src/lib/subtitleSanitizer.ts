function countMatches(str: string, re: RegExp): number {
  const m = str.match(re);
  return m ? m.length : 0;
}

function tryRepairDoubleUtf8(text: string): string {
  // Common double-UTF-8 Arabic pattern: UTF-8 bytes decoded as Latin-1/Windows-1252 and re-encoded as UTF-8
  const mojibakePairs = countMatches(text, /(?:Ø|Ù)[\u0080-\u00FF\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178]/g);
  const latinAccentPairs = countMatches(text, /Ã[\u0080-\u00BF]/g);
  const realArabic = countMatches(text, /[\u0600-\u06FF]/g);

  if (mojibakePairs + latinAccentPairs < 6 || realArabic > mojibakePairs) {
    return text;
  }

  // Windows-1252 0x80..0x9F inverse table back to original single byte
  const win1252ToByte: Record<number, number> = {
    0x20ac: 0x80,
    0x201a: 0x82,
    0x0192: 0x83,
    0x201e: 0x84,
    0x2026: 0x85,
    0x2020: 0x86,
    0x2021: 0x87,
    0x02c6: 0x88,
    0x2030: 0x89,
    0x0160: 0x8a,
    0x2039: 0x8b,
    0x0152: 0x8c,
    0x017d: 0x8e,
    0x2018: 0x91,
    0x2019: 0x92,
    0x201c: 0x93,
    0x201d: 0x94,
    0x2022: 0x95,
    0x2013: 0x96,
    0x2014: 0x97,
    0x02dc: 0x98,
    0x2122: 0x99,
    0x0161: 0x9a,
    0x203a: 0x9b,
    0x0153: 0x9c,
    0x017e: 0x9e,
    0x0178: 0x9f,
  };

  try {
    const outBytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code <= 0xff) {
        outBytes[i] = code;
      } else if (win1252ToByte[code] !== undefined) {
        outBytes[i] = win1252ToByte[code];
      } else {
        // Non-Latin-1 codepoint: bail out safely rather than corrupting text
        return text;
      }
    }
    const candidate = new TextDecoder('utf-8', { fatal: true }).decode(outBytes);
    const candidateArabic = countMatches(candidate, /[\u0600-\u06FF]/g);
    const candidateReplacements = countMatches(candidate, /\uFFFD/g);
    if (candidateArabic > realArabic && candidateReplacements === 0) {
      return candidate;
    }
  } catch {
    // keep original
  }
  return text;
}

function tryRepairWin1256SavedAsUtf8(text: string): string {
  // Windows-1256 bytes (0xC7..0xED etc.) mistakenly read as ISO-8859-1 and saved as UTF-8
  // produces high concentrations of Latin-1 characters (À-ÿ) such as ÇáÓáÇã / ãä / í / æ
  const realArabic = countMatches(text, /[\u0600-\u06FF]/g);
  if (realArabic > 20) return text;
  const latinHigh = countMatches(text, /[À-ÖØ-öø-ÿ]/g);
  if (latinHigh < 25) return text;

  try {
    const outBytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code <= 0xff) {
        outBytes[i] = code;
      } else {
        outBytes[i] = 0x20;
      }
    }
    const candidate = new TextDecoder('windows-1256').decode(outBytes);
    const candidateArabic = countMatches(candidate, /[\u0600-\u06FF]/g);
    if (candidateArabic > latinHigh * 0.5 && candidateArabic > 20) {
      return candidate;
    }
  } catch {
    // keep original
  }
  return text;
}

export function decodeSubtitleBuffer(bytes: Uint8Array): string {
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1256').decode(bytes);
  }
  const repairedDouble = tryRepairDoubleUtf8(text);
  if (repairedDouble !== text) return repairedDouble;
  return tryRepairWin1256SavedAsUtf8(text);
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
  hellip: '...',
  ndash: '-',
  mdash: '—',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  laquo: '«',
  raquo: '»',
  lrm: '',
  rlm: '',
  zwnj: '\u200C',
  zwj: '\u200D',
};

export function decodeSubtitleHtmlEntities(input: string): string {
  let out = input;
  for (let pass = 0; pass < 2; pass++) {
    const next = out
      .replace(/&([a-zA-Z]+);/g, (full, name) => {
        const lower = String(name).toLowerCase();
        return lower in NAMED_HTML_ENTITIES ? NAMED_HTML_ENTITIES[lower] : full;
      })
      .replace(/&#(\d+);/g, (full, dec) => {
        const cp = parseInt(dec, 10);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return full;
        return String.fromCodePoint(cp);
      })
      .replace(/&#x([0-9a-fA-F]+);/g, (full, hex) => {
        const cp = parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return full;
        return String.fromCodePoint(cp);
      });
    if (next === out) break;
    out = next;
  }
  return out;
}

export function cleanSubtitleCueText(raw: string): string {
  if (!raw) return '';
  let text = decodeSubtitleHtmlEntities(raw);

  // Strip SSA/ASS override tags like {\an8}, {\i1}, {\pos(x,y)}, {\c&HFFFFFF&}
  text = text.replace(/\{\\[^}]*\}/g, '');
  // Strip any leftover raw ASS style curly braces like {\\...} or {\...}
  text = text.replace(/\{(?:an\d|pos\([^)]*\)|fad\([^)]*\)|move\([^)]*\)|[bicu][01]|c&H[0-9a-fA-F]+&)\}/gi, '');

  // Convert ASS/SSA explicit line-break and non-breaking space tokens
  text = text.replace(/\\N/g, '\n').replace(/\\n/g, '\n').replace(/\\h/g, ' ');

  // Strip valid HTML / WebVTT tags (<i...>, </i>, <font ...>, <c.color>, <00:01:02.000>)
  // Avoid greedy matching across lines or mathematical '<'
  text = text
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9.:_-]{0,40}(?:\s+[^>\n]{0,160})?>/g, '')
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?>/g, '');

  // Strip OpenSubtitles placeholder tokens & replacement/control noise
  text = text
    .replace(/%url%|url%/gi, '')
    .replace(/\uFFFD/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '');

  // Normalize per-line whitespace while preserving multi-line dialogue
  const cleanedLines = text
    .split('\n')
    .map((line) => line.replace(/[ \t\u00A0]{2,}/g, ' ').trim())
    .filter((line) => line.length > 0 && !/^(?:@+|\|\|@.*@\|\|)$/.test(line));

  return cleanedLines.join('\n').trim();
}

const PROMO_DOMAIN_RE =
  /getray\.app|flickystream|tbcpl\.lol|watch free movies|watch online movies|osdb\.link|opensubtitles|subscene|dvd4arab|maktoob\.com|yifysubtitles|addic7ed|podnapisi|allsubs\.org|subf2m|sub-titles\.net|advertise your product|support us and become vip|do you want subtitles for any video/i;

const ARABIC_PROMO_NAG_RE =
  /(?:اشترك|تابعنا|(?:أدعمنا|ادعمنا|رجاء\s*قم\s*بتقييم|ساعد\s*ال[أا]خرين|ل[إا]زالة\s*جميع\s*ال[إا]علانات|عضو\s*مميز).{0,100}(?:الترجمة|الترجمه|إعلانات|اعلانات|أفضل|الافضل|موقع|%url%|url%))/i;

const ARABIC_CREDIT_SPAM_RE =
  /(?:ترجمة\s*مستخرجة\s*من|تم[\u0651]?\s*ت\s*الترجمة\s*بواسطة|ت[ـ\s]*ع[ـ\s]*د[ـ\s]*ي[ـ\s]*ل\s*ال[ـ\s]*ت[ـ\s]*و[ـ\s]*ق[ـ\s]*ي[ـ\s]*ت|\|\|@|@\s*[A-Za-z0-9_.\s-]{2,}\s*@)/i;

const BARE_URL_RE =
  /(?:https?:\/\/|www\.)\S+|(?:^|\s)(?:[a-z0-9-]+\.)+(?:app|com|net|org|io|tv|me|cc|xyz|co|info|biz|site|online|vip|lol)(?:\/\S*)?(?:\s|$)/i;

export function isSubtitlePromoOrAdBlock(blockOrText: string): boolean {
  if (!blockOrText) return false;
  if (PROMO_DOMAIN_RE.test(blockOrText)) return true;
  if (ARABIC_PROMO_NAG_RE.test(blockOrText)) return true;
  if (/%url%|url%/i.test(blockOrText)) return true;
  if (BARE_URL_RE.test(blockOrText)) return true;

  const plain = cleanSubtitleCueText(blockOrText)
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .trim();
  if (!plain) return true;

  // Spaced-out vanity translator credit like "ت ر ج م ة ..."
  if (/(?:^|\s)(?:ت\s+ر\s+ج\s+م\s+ة|ت\s+ع\s+د\s+ي\s+ل)(?:\s|$)/.test(plain)) {
    return true;
  }

  if (ARABIC_CREDIT_SPAM_RE.test(plain) && plain.length < 180) {
    return true;
  }

  // Pure URL / domain credit block
  if (/^(?:https?:\/\/|www\.)\S+$/i.test(plain)) {
    return true;
  }

  return false;
}

/**
 * Drops known advert/promo cues (plus any immediately following empty cue),
 * leaving all non-advert cue blocks byte-identical.
 */
export function filterAdvertCuesPreservingOthers(rawVttOrSrt: string): string {
  if (!rawVttOrSrt) return rawVttOrSrt;
  const sepRe = /\r?\n\r?\n+/;
  const lineBreak = rawVttOrSrt.includes('\r\n') ? '\r\n' : '\n';
  const blocks = rawVttOrSrt.split(sepRe);
  const kept: string[] = [];
  let droppedAdPrev = false;

  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) {
      // Preserve WEBVTT header / STYLE / NOTE blocks verbatim
      kept.push(block);
      droppedAdPrev = false;
      continue;
    }

    const payloadRaw = lines.slice(timingIdx + 1).join('\n');
    const isPayloadEmpty = payloadRaw.replace(/<[^>]+>/g, '').trim().length === 0;
    if (droppedAdPrev && isPayloadEmpty) {
      droppedAdPrev = false;
      continue;
    }
    if (isPayloadEmpty) {
      droppedAdPrev = false;
      continue;
    }
    if (isSubtitlePromoOrAdBlock(payloadRaw)) {
      droppedAdPrev = true;
      continue;
    }

    droppedAdPrev = false;
    kept.push(block);
  }

  return kept.join(`${lineBreak}${lineBreak}`);
}

