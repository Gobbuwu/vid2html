/** The limit of the specification for index.html. */
export const MAX_TOKENS_PER_MINUTE = 8000;

/**
 * About how many tokens a language model needs for a text. Every model counts differently, so this is an estimate,
 * made to be rather too high than too low: a word costs one token for each four letters, and every digit
 * and other character costs one, except spaces between words. For the page of a 24-minute screencast it gives
 * 40,400; the tokenizers of Whisper and Florence-2 count 40,900 and 36,200.
 */
export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const [part] of text.matchAll(/[A-Za-z]+|\d+|\n\s*| {2,}|[^\sA-Za-z\d]/gu)) {
    if (/^[A-Za-z]/.test(part)) tokens += Math.ceil(part.length / 4);
    else tokens += /^\d/.test(part) ? part.length : 1;
  }
  return tokens;
}
