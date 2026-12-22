// Z-Image is literal: it cannot reliably infer exposed skin from the absence
// of a garment. Make those visible areas explicit in the outfit descriptor.
const TOP_WORDS =
  /\b(?:blouse|choli|kameez|shirt|t-shirt|tee|top|tank top|tube top|camisole|bustier|corset|bra|bralette|sweater|hoodie|cardigan|jacket|coat|kurta|kurti|tunic)\b/i;
const LOWER_WORDS =
  /\b(?:skirt|trousers|pants|jeans|leggings|shorts|salwar|sharara|ghagra|chinos|petticoat|pantyhose|tights|stockings|underwear|panties|briefs)\b/i;
const DRESS_WORDS =
  /\b(?:dress|saree|sari|gown|lehenga|kimono|abaya|kaftan|nightgown|nightdress|robe|bathrobe|swimsuit|bikini|bodysuit)\b/i;
const SAREE_WORDS = /\b(?:saree|sari|lehenga)\b/i;
const FOOTWEAR_WORDS =
  /\b(?:shoes|boots|sandals|heels|sneakers|slippers|flip[- ]flops|loafers|moccasins|socks|stockings)\b/i;
const SLEEVELESS_WORDS =
  /\b(?:sleeveless|strapless|halter|off[- ]shoulder|tube top|bustier|spaghetti strap|camisole|tank top)\b/i;
const CROPPED_WORDS =
  /\b(?:cropped|short blouse|midriff|navel|bare waist)\b/i;
const BACKLESS_WORDS = /\b(?:backless|open back)\b/i;

function withoutNegatedTops(value) {
  return value.replace(
    /\b(?:no|without|missing)\s+(?:a\s+|an\s+|any\s+)?(?:blouse|shirt|t-shirt|tee|top|tank top|bra|bralette|sweater|hoodie|cardigan|jacket|coat|kurta|kurti|tunic)\b/gi,
    ''
  );
}

function withoutNegatedLower(value) {
  return value.replace(
    /\b(?:no|without|missing)\s+(?:a\s+|an\s+|any\s+)?(?:underwear|panties|briefs|pants|trousers|skirt|jeans|shorts|leggings|salwar|chinos|petticoat|pantyhose|tights|stockings)\b/gi,
    ''
  );
}

function withoutNegatedFootwear(value) {
  return value.replace(
    /\b(?:no|without|missing)\s+(?:a\s+|an\s+|any\s+)?(?:shoes|boots|sandals|heels|sneakers|slippers|flip[- ]flops|loafers|moccasins|socks|stockings)\b/gi,
    ''
  );
}

export function addExposureDetails(value) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (!clean) return clean;
  if (/\b(?:nude|naked|unclothed|undressed|no clothing)\b/i.test(clean)) return clean;

  const topDetection = withoutNegatedTops(clean);
  const hasTop = TOP_WORDS.test(topDetection);
  const hasLower = LOWER_WORDS.test(withoutNegatedLower(clean));
  const hasDress = DRESS_WORDS.test(clean);
  const hasFootwear = FOOTWEAR_WORDS.test(withoutNegatedFootwear(clean));
  const additions = [];

  if (SAREE_WORDS.test(clean) && !hasTop) {
    if (!/blouseless saree|saree worn directly|pallu over one shoulder/i.test(clean)) {
      additions.push(
        'blouseless saree worn directly on the skin; the saree itself is the only upper garment, wrapped across the chest with the pallu over one shoulder'
      );
    }
    if (!/bare (?:shoulders|arms|upper back)/i.test(clean)) {
      additions.push('bare shoulders, bare arms, bare upper back');
    }
  } else if (!hasDress && hasTop && !hasLower) {
    if (!/no lower garment|bare legs/i.test(clean)) additions.push('no lower garment, bare legs');
  } else if (!hasDress && !hasTop && hasLower) {
    if (!/bare (?:shoulders|arms|upper back|upper body)/i.test(clean)) {
      additions.push('bare shoulders, bare arms, bare upper back');
    }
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
  if (!hasFootwear && !/bare ?feet|bare foot|barefoot/i.test(clean)) {
    additions.push('bare feet');
  }

  if (additions.length === 0) return clean;
  const extra = additions.join('; ');
  return `${clean.replace(/[.\s]+$/, '')}. ${extra.charAt(0).toUpperCase()}${extra.slice(1)}.`;
}
