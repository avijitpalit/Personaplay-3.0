// Image models are literal: when the outfit explicitly describes exposed
// skin, keep those visible details clear. Never infer exposure from a garment
// type or from a layer the outfit simply does not mention.
const SLEEVELESS_WORDS =
  /\b(?:sleeveless|strapless|halter|off[- ]shoulder|tube top|bustier|spaghetti strap|camisole|tank top)\b/i;
const CROPPED_WORDS =
  /\b(?:cropped|short blouse|midriff|navel|bare waist)\b/i;
const BACKLESS_WORDS = /\b(?:backless|open back)\b/i;
const BLOUSELESS_SAREE_WORDS =
  /\b(?:blouseless|blouse[- ]less)\s+(?:saree|sari)\b|\b(?:saree|sari)\b[^.]*\b(?:no|without)\s+(?:a\s+|an\s+|any\s+)?blouse\b/i;
const NO_LOWER_WORDS = /\b(?:no lower garment|bottomless)\b/i;

export function addExposureDetails(value) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (!clean) return clean;
  if (/\b(?:nude|naked|unclothed|undressed|no clothing)\b/i.test(clean)) return clean;

  const additions = [];

  if (BLOUSELESS_SAREE_WORDS.test(clean)) {
    if (!/blouseless saree|saree worn directly|pallu over one shoulder/i.test(clean)) {
      additions.push(
        'blouseless saree worn directly on the skin; the saree itself is the only upper garment, wrapped across the chest with the pallu over one shoulder'
      );
    }
    if (!/bare (?:shoulders|arms|upper back)/i.test(clean)) {
      additions.push('bare shoulders, bare arms, bare upper back');
    }
  }
  if (NO_LOWER_WORDS.test(clean) && !/bare legs/i.test(clean)) {
    additions.push('bare legs');
  }
  if (SLEEVELESS_WORDS.test(clean) && !/bare (?:arms|shoulders)/i.test(clean)) {
    additions.push('bare arms and shoulders');
  }
  if (CROPPED_WORDS.test(clean) && !/bare (?:midriff|stomach|waist)/i.test(clean)) {
    additions.push('bare midriff');
  }
  if (BACKLESS_WORDS.test(clean) && !/bare (?:back|upper back)/i.test(clean)) {
    additions.push('bare back');
  }

  if (additions.length === 0) return clean;
  const extra = additions.join('; ');
  return `${clean.replace(/[.\s]+$/, '')}. ${extra.charAt(0).toUpperCase()}${extra.slice(1)}.`;
}
