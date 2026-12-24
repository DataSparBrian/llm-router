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

// The same set as a regular expression, so the common case (nothing to fold) is one native search.
// Built from code points: a literal combining character in a class would be misread by readers.
const range = (from: number, to: number) =>
  `${String.fromCharCode(from)}-${String.fromCharCode(to)}`;
const FOLDABLE = new RegExp(
  `[${[
    range(FULL_WIDTH_FIRST, FULL_WIDTH_LAST),
    String.fromCharCode(0x00ad),
    String.fromCharCode(0x034f),
    range(0x200b, 0x200f),
    range(0x202a, 0x202e),
    range(0x2060, 0x2064),
    range(0x2066, 0x2069),
    String.fromCharCode(0xfeff),
  ].join("")}]`,
  "u",
);

// Full-width ASCII becomes ASCII; invisible and direction characters are removed. Case is kept:
// keywords lower-case their own words, and patterns see the original case unless they use i.
export function fold(text: string): string {
  const first = text.search(FOLDABLE);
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
