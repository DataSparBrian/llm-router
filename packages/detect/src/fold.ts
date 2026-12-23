// Folding applied to all scanned text before any detector runs (M5 plan D9). The router's runtime
// has no String.prototype.normalize, so this is a fixed fold, not Unicode normalisation.

const FULL_WIDTH_FIRST = 0xff01;
const FULL_WIDTH_LAST = 0xff5e;
const FULL_WIDTH_OFFSET = 0xfee0;

// The invisible and direction characters of D9, which are removed.
function isInvisible(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

const isFullWidth = (code: number) => code >= FULL_WIDTH_FIRST && code <= FULL_WIDTH_LAST;

// Full-width ASCII becomes ASCII; invisible and direction characters are removed. Case is kept:
// keywords lower-case their own words, and patterns see the original case unless they use i.
export function fold(text: string): string {
  let first = -1;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isFullWidth(code) || isInvisible(code)) {
      first = index;
      break;
    }
  }
  if (first === -1) return text;
  const parts: string[] = [text.slice(0, first)];
  for (let index = first; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isInvisible(code)) continue;
    parts.push(
      isFullWidth(code) ? String.fromCharCode(code - FULL_WIDTH_OFFSET) : (text[index] ?? ""),
    );
  }
  return parts.join("");
}
