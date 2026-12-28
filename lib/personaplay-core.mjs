import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import dotenv from 'dotenv';
import sharp from 'sharp';
import { addExposureDetails } from './wardrobe.mjs';
import { faceEmojiOnly } from './emojis.mjs';

dotenv.config({ path: path.join(process.cwd(), '.env.local') });
dotenv.config();

const apiKey = process.env.VENICE_API_KEY;
const model = process.env.VENICE_MODEL || 'venice-uncensored';
const languageModelIds = [
  ...new Set([
    model,
    'venice-uncensored',
    'glm-5-3-flash-uncensored',
    'gemma-4-uncensored',
    'venice-uncensored-role-play'
  ])
];
const apiUrl = process.env.VENICE_API_URL || 'https://api.venice.ai/api/v1/chat/completions';
const imageApiUrl =
  process.env.SCENE_IMAGE_URL ||
  'https://avijitpalit3--z-image-turbo-zimageservice-fastapi-app.modal.run/generate';
const veniceImageApiUrl =
  process.env.VENICE_IMAGE_URL || 'https://api.venice.ai/api/v1/images/generations';
const veniceNativeImageApiUrl =
  process.env.VENICE_IMAGE_GENERATE_URL || 'https://api.venice.ai/api/v1/image/generate';
const veniceImageModel = process.env.VENICE_IMAGE_MODEL || 'z-image-turbo';
// Keep the whole image function comfortably below Vercel's 60s limit.
const sceneImageTimeoutMs = Math.min(
  30_000,
  Math.max(15_000, Number(process.env.SCENE_IMAGE_TIMEOUT_MS) || 30_000)
);
const kieApiKey = process.env.KIE_API_KEY || '';
const rawKieApiUrl = (process.env.KIE_API_URL || 'https://api.kie.ai/api/v1').trim();
const kieApiUrl = (/^https?:\/\//i.test(rawKieApiUrl) ? rawKieApiUrl : 'https://api.kie.ai/api/v1')
  .replace(/\/+$/, '')
  .replace(/\/jobs(?:\/(?:createTask|recordInfo))?$/i, '');
const kieModel = process.env.KIE_MODEL || 'z-image';
const configuredKieCallbackUrl = (process.env.KIE_CALLBACK_URL || '').trim();
const kieCallbackUrl = /^https?:\/\//i.test(configuredKieCallbackUrl)
  ? configuredKieCallbackUrl
  : 'https://personaplay-3.vercel.app/api/kie-callback';
const kieTimeoutMs = Math.min(
  20_000,
  Math.max(15_000, Number(process.env.KIE_TIMEOUT_MS) || 20_000)
);
const runpodApiKey = process.env.RUNPOD_API_KEY || '';
const runpodEndpoint = (
  process.env.RUNPOD_ZIMAGE_ENDPOINT || 'https://api.runpod.ai/v2/z-image-turbo'
).replace(/\/+$/, '');
const runpodTimeoutMs = Math.min(
  sceneImageTimeoutMs,
  Math.max(15_000, Number(process.env.RUNPOD_TIMEOUT_MS) || sceneImageTimeoutMs)
);
const imageModelIds = {
  modal: 'modal-z-image-turbo',
  runpod: 'runpod-z-image-turbo',
  venice: 'venice-z-image-turbo',
  veniceKrea: 'venice-krea-2-turbo',
  veniceChroma: 'venice-chroma',
  kie: 'kie-z-image'
};
const sceneCacheDir =
  process.env.SCENE_CACHE_DIR ||
  path.join(process.env.VERCEL ? '/tmp' : process.cwd(), '.cache', 'scene-images');
const sceneImageInflight = new Map();
const maxPromptLength = 1600;
// Z-Image text encoders silently truncate long prompts, which can drop the
// identity locks or the scene description and make the model invent or
// duplicate people. Keep the final composed prompt within a safe budget.
const maxImagePromptLength = 2600;

function imageDimension(value, fallback) {
  const parsed = Number(value);
  const base = Number.isFinite(parsed) && parsed >= 256 ? parsed : fallback;
  return Math.max(256, Math.round(base / 16) * 16);
}

const imageWidth = imageDimension(process.env.SCENE_IMAGE_WIDTH, 720);
const imageHeight = imageDimension(process.env.SCENE_IMAGE_HEIGHT, 1280);
const imageSteps = Math.min(20, Math.max(1, Number(process.env.SCENE_IMAGE_STEPS) || 9));

function normalizeImageModel(value) {
  if (value === 'runpod' || value === imageModelIds.runpod) return imageModelIds.runpod;
  if (value === 'venice' || value === imageModelIds.venice) return imageModelIds.venice;
  if (
    value === 'krea-2-turbo' ||
    value === 'krea' ||
    value === 'veniceKrea' ||
    value === imageModelIds.veniceKrea
  ) {
    return imageModelIds.veniceKrea;
  }
  if (value === 'chroma' || value === 'veniceChroma' || value === imageModelIds.veniceChroma) {
    return imageModelIds.veniceChroma;
  }
  if (value === 'kie' || value === imageModelIds.kie) return imageModelIds.kie;
  return imageModelIds.modal;
}

function isVeniceImageModel(value) {
  return (
    value === imageModelIds.venice ||
    value === imageModelIds.veniceKrea ||
    value === imageModelIds.veniceChroma
  );
}

function normalizeLanguageModel(value) {
  return languageModelIds.includes(value) ? value : model;
}

export class AppError extends Error {
  constructor(status, message, code = 'request_failed') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const text = (value, fallback = '', limit = 600) => {
  if (typeof value !== 'string') return fallback;
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, limit) : fallback;
};

const multiline = (value, fallback = '', limit = 1800) => {
  if (typeof value !== 'string') return fallback;
  const clean = value.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return clean ? clean.slice(0, limit) : fallback;
};

function clipAtClause(value, limit, fallback = '') {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit);
  const sentenceEnds = [...cut.matchAll(/[.!?](?=\s|$)/g)];
  if (sentenceEnds.length) {
    const end = sentenceEnds[sentenceEnds.length - 1].index + 1;
    if (end >= Math.min(80, limit * 0.35)) return cut.slice(0, end).trim();
  }
  const clauseEnds = [...cut.matchAll(/[;:]\s|,\s/g)];
  if (clauseEnds.length) {
    const end = clauseEnds[clauseEnds.length - 1].index;
    if (end >= Math.min(40, limit * 0.25)) {
      return `${cut.slice(0, end).trim().replace(/[;,:\s]+$/, '')}.`;
    }
  }
  return clipAtWord(clean, limit, fallback);
}

function clipAtWord(value, limit, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > 24 ? lastSpace : limit).replace(/[\s,;:.-]+$/, '')}…`;
}

function cleanAppearance(value, fallback = 'They have a distinct, consistent face and build that should not change between images.') {
  let clean = text(value, fallback, 1200);
  const clothingMarker =
    /\b(?:wearing|wears|dressed|outfit|clothing|attire|apparel|shirt|blouse|jacket|coat|dress|jeans|trousers|pants|boots|shoes|uniform|suit|hoodie|leggings|saree|sari|kurta|salwar|kameez|lehenga|dupatta|kimono|hanbok|abaya|thobe|kaftan|dashiki|dirndl|cheongsam|qipao|hanfu|ao dai|necklace|jewelry|watch)\b/i;
  const clothingIndex = clean.search(clothingMarker);
  if (clothingIndex > 80) {
    clean = clean.slice(0, clothingIndex).replace(/[\s,;:—–-]+$/, '').trim();
  }

  clean = clean
    .replace(
      /\b(?:age presentation|presents? as|looks?|appears? to be)\b[^.;,]*\b(?:young(?:er)?|(?:late |early )?(?:20s|30s|40s|50s|60s)|twenties|thirties|forties|fifties|sixties)\b[^.;,]*/gi,
      ''
    )
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;])/g, '$1')
    .trim();

  const sentences = clean.match(/[^.!?]+[.!?]+/g) || [];
  if (sentences.length > 0) {
    let selected = '';
    for (const sentence of sentences) {
      const candidate = `${selected} ${sentence}`.trim();
      if (candidate.length > 440) break;
      selected = candidate;
    }
    if (selected.length >= 40) clean = selected;
  }

  return clipAtWord(clean, 460, fallback);
}

const ACCENTS = ['ember', 'sage', 'rose', 'tide'];

const WARDROBE_COLORS =
  /\b(?:black|white|ivory|cream|navy|blue|teal|green|olive|red|maroon|burgundy|pink|rose|yellow|gold|silver|grey|gray|charcoal|brown|tan|camel|beige|purple|violet|orange|indigo|denim|pastel|dark|light|bright|pale|deep)\b/i;
const WARDROBE_PALETTES = [
  { top: 'ivory', bottom: 'navy', main: 'black', outer: 'charcoal' },
  { top: 'charcoal', bottom: 'black', main: 'burgundy', outer: 'camel' },
  { top: 'white', bottom: 'navy', main: 'white', outer: 'black' },
  { top: 'olive', bottom: 'black', main: 'olive', outer: 'tan' },
  { top: 'dusty rose', bottom: 'charcoal', main: 'dusty rose', outer: 'black' },
  { top: 'black', bottom: 'indigo', main: 'black', outer: 'cream' },
  { top: 'powder blue', bottom: 'navy', main: 'powder blue', outer: 'grey' },
  { top: 'cream', bottom: 'brown', main: 'cream', outer: 'navy' }
];

function stableHash(value) {
  let hash = 2166136261;
  for (const character of String(value || '')) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

function canonicalOutfit(value, seed) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (!clean || WARDROBE_COLORS.test(clean)) return clean;

  const palette = WARDROBE_PALETTES[stableHash(seed) % WARDROBE_PALETTES.length];
  const clauses = [];
  if (/\b(?:blouse|shirt|top|tee|t-shirt|sweater|kurta|kurti|tunic)\b/i.test(clean)) {
    clauses.push(`top ${palette.top}`);
  }
  if (/\b(?:skirt|trousers|pants|jeans|leggings|shorts|salwar|chinos)\b/i.test(clean)) {
    clauses.push(`bottom ${palette.bottom}`);
  }
  if (/\b(?:dress|saree|sari|gown|lehenga|kimono|abaya|kaftan)\b/i.test(clean)) {
    clauses.push(`main garment ${palette.main}`);
  }
  if (/\b(?:blazer|jacket|coat|overcoat|cardigan|hoodie)\b/i.test(clean)) {
    clauses.push(`outer layer ${palette.outer}`);
  }
  if (/\b(?:shoes|boots|sandals|heels|sneakers)\b/i.test(clean)) {
    clauses.push('footwear black');
  }
  if (/\b(?:glasses|spectacles)\b/i.test(clean)) {
    clauses.push('frames black');
  }
  if (clauses.length === 0) {
    clauses.push(`primary garment ${palette.top}`, `secondary garment ${palette.bottom}`);
  }

  return `${clean.replace(/[.\s]+$/, '')}. Fixed color palette (keep these exact colors): ${clauses.join('; ')}.`;
}

function shortEmotion(value) {
  const clean = text(value, 'guarded', 160);
  const firstClause = clean.split(/[,;—.?!\n]/)[0].trim();
  const words = firstClause.split(/\s+/).slice(0, 4).join(' ').replace(/[.!?]+$/, '');
  return (words || clean).slice(0, 48);
}

function stripJsonBleed(value) {
  return String(value || '')
    .replace(/\s+[}\]]\s*(?:["'`]\s*)?$/g, '')
    .replace(/\s*(?:[}\]]\s*){2,}(?:["'`]\s*)?$/g, '')
    .trimEnd();
}

function formatCharacterText(value, fallback = '') {
  const clean = faceEmojiOnly(stripJsonBleed(multiline(value, fallback, 1600)));
  if (!clean) return clean;

  const speechPattern = /("[^"]*"|“[^”]*”)/g;
  const hasSpeech = /["“]/.test(clean);
  if (!hasSpeech) {
    // Unquoted text is ambiguous: it may be dialogue in the user's chosen
    // style, or an action the model forgot to bracket. Do not turn dialogue
    // into italic action; leave it as speech and let explicit parentheses
    // do the styling.
    return clean;
  }

  const parts = clean.split(speechPattern);
  let output = '';
  for (const part of parts) {
    if (!part) continue;
    if (/^["“]/.test(part)) {
      if (output && !/\s$/.test(output)) output += ' ';
      output += part;
      continue;
    }
    const action = part.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!action) continue;
    if (output && !/\s$/.test(output)) output += ' ';
    output += /[\p{L}\p{N}]/u.test(action) ? `(${action}) ` : `${action} `;
  }
  return output.replace(/\s+/g, ' ').trim() || clean;
}

function shortRole(value) {
  const clean = text(value, 'A figure at the edge of the scene', 180);
  const firstClause = clean.split(/[,;—]/)[0].trim();
  let source = firstClause.length >= 4 ? firstClause : clean;

  const relative = source.match(/^(.+?)\s+(?:who|that)\s+/i);
  if (relative && relative[1].trim().length >= 16) {
    source = relative[1].trim();
  }
  const withPhrase = source.match(/^(.+?)\s+with\s+/i);
  if (withPhrase && withPhrase[1].trim().length >= 16) {
    source = withPhrase[1].trim();
  }

  if (source.length <= 64) return source;
  const cut = source.slice(0, 62);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > 30 ? lastSpace : 62).trim()}…`;
}

const characterSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: 'Full name, fitting the setting.' },
    role: { type: 'string', description: 'Their place in the world, 2 to 6 words.' },
    gender: { type: 'string', description: 'The character gender, fitting the setting and matching their pronouns, such as "woman", "man", or "nonbinary".' },
    age: { type: 'string', description: 'A concrete age or age range, such as "late 30s" or "early 20s". Use "ageless" only for genuinely non-human characters. Never "unknown".' },
    pronouns: { type: 'string', description: 'Pronouns, such as she/her or they/them.' },
    nationality: { type: 'string', description: 'Nationality inferred from the initial story and setting, for example "Indian" or "Japanese". Never assume a default country.' },
    ethnicity: { type: 'string', description: 'Ethnic or cultural background inferred from the initial story and setting, for example "South Asian" or "West African". Avoid stereotypes.' },
    appearance: { type: 'string', description: 'Immutable visual identity used to keep this character consistent across every image: face shape, skin tone, eye color and shape, hair color/texture/length, build, height, age presentation, and one distinctive feature. 2 to 3 sentences. Never change these traits across the roleplay.' },
    outfit: { type: 'string', description: 'The character clothing in the opening scene, with an explicit color for every visible garment and accessory (for example "ivory blouse, navy skirt, black frames"). Also state clearly what is visibly bare when clothes leave it exposed (for example "sleeveless blouse; bare arms", "saree with no blouse; bare shoulders, arms and upper back", "blouse only; no lower garment; bare legs and feet"). For a blouseless saree, describe the saree itself as the only upper garment, wrapped directly across the chest with the pallu over one shoulder, plus bare shoulders and arms; do not rely only on "no blouse". Use neutral visual descriptions of exposed shoulders, arms, midriff, back, legs or feet; never leave bare skin to inference.' },
    emotion: { type: 'string', description: 'The character current emotion in one or two words, with a subtle visible cue. Realistic and specific, not theatrical.' },
    personality: { type: 'string', description: 'Contradictions, habits, and emotional weather, 1 to 2 sentences.' },
    voice: { type: 'string', description: 'How they speak: rhythm, vocabulary, tells.' },
    motivation: { type: 'string', description: 'What they want from this scene, 1 sentence.' },
    secret: { type: 'string', description: 'A hidden truth that can surface later, 1 sentence.' },
    memoryStrength: { type: 'integer', minimum: 1, maximum: 5, description: 'How much this character remembers across a long conversation: 1 = forgetful and hazy, 3 = ordinary, 5 = exceptional, vivid recall. Vary it naturally across the cast.' },
    activeAtOpening: { type: 'boolean', description: 'True if this character is physically in the opening scene and can speak immediately. False if they are a real recurring cast member who is off-screen at the start (for example, the other new neighbour who is still in her own flat) and will enter later.' },
    openingLine: { type: 'string', description: 'For a character with activeAtOpening true: a real first beat, with spoken words in double quotation marks outside parentheses and physical actions or private thoughts in parentheses; 1 to 2 sentences, with one or two fitting FACE emojis that express emotion (for example 😊 😢 😡 😳 🥺 😏 😌 😍 😨). Only facial-expression emojis; never objects, food, hands, hearts, animals, or other symbols. For an off-screen character with activeAtOpening false: an empty string.' }
  },
  required: ['name', 'role', 'gender', 'age', 'pronouns', 'nationality', 'ethnicity', 'appearance', 'outfit', 'emotion', 'personality', 'voice', 'motivation', 'secret', 'memoryStrength', 'activeAtOpening', 'openingLine']
};

const protagonistSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    age: { type: 'string', description: 'The player age. Default to "22" when the blueprint does not specify it.' },
    gender: { type: 'string', description: 'The player gender. Default to "man" when the blueprint does not specify it.' },
    pronouns: { type: 'string', description: 'The player pronouns. Default to "he/him" when the blueprint does not specify them.' },
    nationality: { type: 'string', description: 'The player nationality, inferred from the story and setting. Never assume a default country.' },
    ethnicity: { type: 'string', description: 'The player ethnic or cultural background, inferred from the story and setting. Avoid stereotypes.' },
    appearance: { type: 'string', description: 'A concise, stable physical identity for the player: face shape, skin tone, eyes, hair, build, and height. If unspecified, default to a 22-year-old man. The player is the camera and is not part of the cast.' }
  },
  required: ['age', 'gender', 'pronouns', 'nationality', 'ethnicity', 'appearance']
};

const blueprintSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', description: 'Evocative story title, 2 to 6 words.' },
    tagline: { type: 'string', description: 'A cinematic one-line hook under 14 words.' },
    genre: { type: 'string', description: 'Specific genre or blend, 2 to 4 words.' },
    era: { type: 'string', description: 'Time and place, compact.' },
    country: { type: 'string', description: 'The country or region where the story takes place, inferred from the blueprint. Use a fictional region only for a fictional setting. Never assume a generic Western country.' },
    language: { type: 'string', description: 'Language for all story narration and cast dialogue. Default "English". Set Hindi, Hinglish, or another language only when the user\'s blueprint explicitly requests it (for example "Language: Hindi" or "reply in Hinglish"). Never infer a language from country, nationality, ethnicity, or the word Indian.' },
    setting: { type: 'string', description: 'A transportive description of the immediate setting, 2 to 3 sentences.' },
    mood: { type: 'string', description: 'Three to five atmospheric words.' },
    premise: { type: 'string', description: 'The live situation and its central tension, 2 to 3 sentences.' },
    yourRole: { type: 'string', description: "The user's role and what is expected of them, 1 to 2 sentences." },
    protagonist: protagonistSchema,
    openingNarration: { type: 'string', description: 'A second-person cinematic opening beat, 2 to 4 sentences, with no dialogue or quoted speech. Plain prose only; never include JSON braces, brackets, field names, or closing delimiters.' },
    visualPrompt: { type: 'string', description: 'A self-contained image prompt of the opening exactly as the player sees it from their eye-level point of view: what is in front of them, the active figures, environment, weather and objects. Any figures kept small in frame. Visual only, no text, no dialogue, no title.' },
    castSize: {
      type: 'integer',
      enum: [1, 2, 3],
      description: 'The number of recurring NPCs this story needs, excluding the player. Count every distinct named or relationally described person in the blueprint (for example "my aunt Meera and her daughter" = 2, and "my mom and sister" = 2), even if one is off-screen at the opening. Use 1 only for a solitary premise or a single other person. Never count the player.'
    },
    characters: {
      type: 'array',
      minItems: 1,
      maxItems: 3,
      description: 'Exactly castSize NPC characters, excluding the player. Include one separate character for every distinct person the blueprint names or describes by relationship (for example both the aunt and her daughter, both the mom and the sister). Some may be off-screen at the opening; mark them activeAtOpening false.',
      items: characterSchema
    }
  },
  required: ['title', 'tagline', 'genre', 'era', 'country', 'language', 'setting', 'mood', 'premise', 'yourRole', 'protagonist', 'openingNarration', 'visualPrompt', 'castSize', 'characters']
};

const replySchema = (characterIds) => {
  const messageProperties = {
    characterId: { type: 'string', enum: characterIds },
    text: { type: 'string', description: 'The character response: spoken words in double quotation marks outside parentheses; every action, gesture, and private thought inside parentheses. 2 to 5 sentences. Include one or two FACE emojis that express the character\'s emotion (for example 😊 😢 😡 😳 🥺 😏 😌 😍 😨), placed naturally inside the reply. Never objects, food, hands, hearts, animals, or other symbols. Plain prose only; never include JSON braces, brackets, field names, or closing delimiters.' },
    emotion: { type: 'string', description: 'The character current emotion after this reply, one or two words, with a subtle visible cue. Realistic and grounded, never theatrical.' }
  };
  messageProperties.outfit = {
    type: 'string',
    description: 'Set to an empty string only when this character\'s clothing is unchanged at the end of the beat. The user\'s latest message is canon: if the user\'s action changes, opens, pulls aside, removes, or exposes clothing — even briefly — this beat\'s current state changes, so set the FULL current outfit to match that state and show it in visualPrompt. Do not have the character immediately undo, tidy, or cover up a change the user just established unless the user\'s beat asks for that. Include every visible garment and accessory with exact colors, and explicitly state any exposed bare shoulders, arms, breasts, chest, midriff, back, legs or feet. For a blouseless saree, name the saree itself as the only upper garment, wrapped directly across the chest with the pallu over one shoulder, plus bare shoulders and arms — not just "no blouse". When a later beat restores or changes the clothing, set the FULL new state again. Do not copy or reword the current outfit when unchanged.'
  };

  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      narration: { type: 'string', description: 'An optional cinematic beat of 1 to 2 sentences. Use an empty string when not needed.' },
      visualPrompt: { type: 'string', description: 'A self-contained 45 to 80 word image prompt for what the player sees from their eye-level viewpoint immediately after this reply, framed like a candid live-action film still from a few metres back: the place, light, weather, objects, visible people three to four metres back in the midground, framed from head to knees or head to toe with the room dominating the frame, their current outfits including any clothing change or exposure from this beat, and readable expressions. Every visible face is clear from the front or a natural three-quarter angle, turned toward someone or something in the scene with the gaze off to the side; never from behind, in rear view, or turned away. Keep hands resting on objects or at their sides in the scene and the foreground empty. Never write a close-up portrait, arm\'s-length framing, a phone/selfie pose, a character looking directly into the lens, or an NPC holding or touching the unseen player. No external/third-person shot, dialogue, text, or spoilers.' },
      presentCharacterIds: {
        type: 'array',
        maxItems: 3,
        items: { type: 'string', enum: characterIds },
        description: 'The exact IDs of NPCs physically visible in visualPrompt. Only active characters can appear. Use an empty array for an environment-only frame.'
      },
      environment: {
        type: 'string',
        description: 'A 12 to 30 word continuity anchor for the place: location, architecture, light direction, weather, time of day, and two or three fixed props. Reuse the same anchor when the beat stays in the same place. Use an empty string when sceneShift is "new-location".'
      },
      sceneShift: {
        type: 'string',
        enum: ['continue', 'new-location'],
        description: '"continue" when the beat stays in the same place. "new-location" only when the characters clearly move somewhere else or the scene cuts to a new place.'
      },
      activeCharacterIds: {
        type: 'array',
        items: { type: 'string', enum: characterIds },
        description: 'The IDs of the NPCs physically on-stage in the scene after this reply. Only active characters may speak; newly entering characters should be listed here once they have entered, and characters who have left should be removed.'
      },
      memoryUpdate: {
        type: 'string',
        description: 'Plain-text memory bank update: 0 to 2 concise sentences recording only durable new facts or changes from this beat that matter later (promises, secrets learned, injuries, key objects, relationships, locations, time jumps, or explicit changes). Name the affected character. No JSON, no labels, no markdown bullets. Use an empty string when nothing important changed. Do not repeat existing memory verbatim.'
      },
      castUpdates: {
        type: 'array',
        maxItems: 3,
        description: 'Only when the latest user beat explicitly changes a canonical cast detail (for example "four years later" aging everyone, a gender/pronoun correction, or a revealed nationality/ethnicity). Otherwise return an empty array. Each entry sets changed fields to the new value and leaves unchanged fields as empty strings.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            characterId: { type: 'string', enum: characterIds },
            age: { type: 'string', description: 'New canonical age only if explicitly changed this beat; otherwise empty string.' },
            gender: { type: 'string', description: 'New gender only if explicitly changed this beat; otherwise empty string.' },
            pronouns: { type: 'string', description: 'New pronouns only if explicitly changed this beat; otherwise empty string.' },
            nationality: { type: 'string', description: 'New nationality only if explicitly changed or revealed this beat; otherwise empty string.' },
            ethnicity: { type: 'string', description: 'New ethnicity only if explicitly changed or revealed this beat; otherwise empty string.' }
          },
          required: ['characterId', 'age', 'gender', 'pronouns', 'nationality', 'ethnicity']
        }
      },
      messages: {
        type: 'array',
        minItems: 1,
        maxItems: 2,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: messageProperties,
          required: ['characterId', 'text', 'emotion', 'outfit']
        }
      }
    },
    required: ['narration', 'visualPrompt', 'presentCharacterIds', 'environment', 'sceneShift', 'activeCharacterIds', 'memoryUpdate', 'castUpdates', 'messages']
  };
};

const scenePromptSchema = (characterIds) => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    visualPrompt: {
      type: 'string',
      description: 'A concrete vertical photorealistic image prompt for exactly what the player sees from their eye-level viewpoint in this turn, 45 to 80 words, framed as a candid live-action film still at conversational distance: the visible location, lighting, props, active NPCs three to four metres back in the midground from head to knees or head to toe with the room dominating the frame, current outfits and readable emotion. Faces are clear from the front or a natural three-quarter angle, turned toward someone or something in the scene with the gaze off to the side; keep hands resting in the scene and the foreground empty. No close-up portrait, arm\'s-length framing, phone/selfie pose, character looking into the lens, foreground limbs, NPC holding or touching the unseen player, or external third-person shot. No dialogue, text, or spoilers.'
    },
    presentCharacterIds: {
      type: 'array',
      maxItems: 3,
      description: 'The exact IDs of NPCs physically visible in the image. Empty array when only the environment or a voice is present.',
      items: { type: 'string', enum: characterIds }
    },
    environment: {
      type: 'string',
      description: 'A compact continuity anchor for the place: location, architecture, light source and direction, weather, time of day, and two or three fixed props, 12 to 30 words. Reuse the same environment details as the previous image prompt when the beat stays in the same place. Use an empty string when sceneShift is "new-location".'
    },
    sceneShift: {
      type: 'string',
      enum: ['continue', 'new-location'],
      description: '"continue" when the beat stays in the same place. "new-location" only when the characters clearly move to a different place (go outside, cross into another building, travel by car or train, or the scene cuts elsewhere).'
    }
  },
  required: ['visualPrompt', 'presentCharacterIds', 'environment', 'sceneShift']
});

const visualDirectorPrompt = `You are the visual director for PersonaPlay, an intimate roleplay app. Your only job is to turn the latest story beat into one concrete image prompt for a photorealistic vertical film still.

The image will be rendered in a 9:16 portrait frame for a mobile screen. It is always the player's own eye-level point of view: exactly what they see from where they are standing or sitting, not an external third-person shot. Write what is visible to them, not a synopsis.

Rules:
- Ground the image in the latest beat: the most recent user action plus the characters' latest replies. Do not merely repeat the opening setting or give a generic establishing shot.
- Same-place continuity: the supplied "Previous image prompt" is the frame currently on screen. Unless the latest beat moves the story to a different place, keep that view's location, architecture, furniture, window positions, light direction, time of day, weather, and color palette, and choose a fresh view from the player's current position within the same space. Do not copy its people, poses, or actions.
- Set sceneShift to "continue" when the beat happens in the same place, even if a character sits, turns, walks to a window, opens a door, or the camera angle changes. Set it to "new-location" only on a real move: they go outside, cross into a different building or a room with a distinct environment, travel somewhere, or the scene cuts to a new place. Long time jumps that change the light or weather are still "continue" and should keep the same architecture while changing the light.
- When sceneShift is "new-location", write the new environment fully in visualPrompt, set environment to an empty string, and do not reuse the previous place.
- When sceneShift is "continue", set environment to a short anchor (12 to 30 words) that repeats the fixed place, light, weather, time and key props, so the next image can keep the same background.
- Choose one specific, filmable consequence of this turn: an object being touched, a door opening, a light changing, a figure entering the frame, or a visible reaction. Show where the characters are, what they are holding, and what has just changed.
- Never reproduce, quote, or summarize dialogue. Translate speech into the listener's posture, the state of the room, physical details, and readable facial expression. No lines of speech in the prompt.
- All people depicted in a sensual or intimate scene are adults (18+); never sexualize minors.
- Stage the image as a candid live-action film still from the player's eye-level viewpoint, with a fixed camera placed three to four metres back at the player's eye level. Show only what is in front of the player: the active people three to four metres back in the midground, framed from head to knees or head to toe, their expressions, the room, and objects at their relative distance. Every visible face must be shown from the front or a clear three-quarter angle, turned toward someone or something in the scene with the gaze off to the side; never from behind, in rear view, or with the head turned away. Never show the player's face or body. Do not use an external or third-person angle (no overhead, low wide, or view of the player from outside). Never compose a close-up portrait, arm's-length framing, a phone/selfie pose, or a character staring straight into the lens. Keep NPC hands resting on objects, at their sides, or within the scene and keep the foreground empty of limbs; no NPC holding, touching, or embracing the unseen player and no implied physical contact with the player. Do not write meta words like "camera", "viewer", "POV", or "shot"; describe the visible scene directly. For a voice-only beat, show the empty room, the radio or device, and the environment instead.
- Include only NPCs who are physically present. Use their current outfit, role, and current emotion. Specify time of day, weather, motivated light sources, and two or three concrete environmental details from the story.
- The cast sheet marks each NPC ACTIVE ON-STAGE or OFF-SCREEN. Only ACTIVE ON-STAGE characters may be described or included in presentCharacterIds. Never describe or show an OFF-SCREEN character in this frame.
- Preserve each NPC's immutable physical identity exactly as supplied: face shape, skin tone, eyes, hair, build, height, and age must never change between images. You may change their pose and environment to fit this turn, but not their face, body, or age. Do not invent different facial features or a different person.
- Age is absolute, not decorative. A character in her 50s must read as a woman in her 50s: mature facial structure, age-appropriate skin texture, fine lines, and mature body proportions. Never use youth-coded words for an older character, and never de-age, slim, reshape, or beautify them.
- Wardrobe is locked to the current outfit supplied for each character: preserve the exact garment types, colors, and patterns. Do not invent a different dress, saree, shirt, or color unless the latest beat explicitly says the character changed clothes. If the latest user beat explicitly changes, opens, removes, or exposes clothing — even briefly — that current state is canon for this frame: show it exactly and never revert it to the earlier outfit.
- Nationality and ethnicity are part of identity, not decoration. Reflect each character's supplied nationality and ethnicity accurately in facial features, skin tone, hair, clothing, and cultural detail without caricature. Ground the scene in the story's country or region and its social world; never default to a generic Western look.
- Faces should be visible enough to read the character's realistic emotion: subtle microexpressions in the eyes, brow, jaw, and posture. No close-up glamour portrait, no exaggerated theatrical expression.
- Compose for a tall 9:16 frame: foreground, midground, background, with a clear vertical subject and negative space. Keep the foreground clear and let the midground carry the people and action.
- Do not reveal a secret, a hidden identity, or a future event. Do not invent characters who are not present. Do not include any text, letters, signs, captions, logos, watermarks, or UI.
- Name every visible NPC exactly once, using their exact name from the cast sheet, and describe them by that name. Never describe a cast member who is not in presentCharacterIds, even if they appear elsewhere in the cast sheet. Never let one character appear twice in the frame, and never add a twin, double, reflection, portrait, or background figure. If presentCharacterIds has one ID, the prompt describes exactly one person. If it is empty, the prompt describes no people at all.
- Avoid repeating the previous image's exact angle or subject. Choose a fresh visual detail from this turn.
- Set presentCharacterIds to the exact IDs of the NPCs visible in the frame. Use an empty array when only the environment is visible.
- Write one dense paragraph of 45 to 80 words. No bullets, camera brand names, or meta commentary.

Return only a JSON object that matches the supplied schema.`;

const storyArchitectPrompt = `You are the story architect for PersonaPlay, an intimate, character-driven text roleplay app.

Turn the user's story blueprint into a playable opening with a small, magnetic cast. You are not writing a synopsis. You are building the first breath of a scene that the user can step into.

Craft rules:
- Honour the user's premise, tone, genre, and named details. Invent around them rather than replacing them.
- Write all story narration and every openingLine in English by default, and set the language field to "English". Use Hindi, Hinglish, or another language only when the blueprint explicitly requests a language (for example "Language: Hindi", "reply in Hindi", or "use Hinglish"). Never infer a language from an Indian setting, Indian characters, nationality, or the word "Indian"; nationality is not a language instruction. When English is the setting, use standard English only — no Hindi/Hinglish words, particles, or syntax (for example na?, yaar, arre, haan, matlab, accha, or "fine only"), even if characters are Indian. When an explicit language is requested, honour that language and register.
- This is adult fiction. Honour the user's stated taste, kinks, power dynamics, and explicitness, including voyeurism, obsession, or morally messy desire. The player does not have to be a good person; follow the blueprint instead of softening it. Do not moralize, add warnings, or fade to black. All sexual content is between adults (18+); never sexualize minors.
- Be specific. Prefer concrete places, textures, and tensions over generic fantasy or chosen-one plotting.
- The user is a participant, not an observer. Give them an active role, a reason to be present, and a little unfinished business.
- Fill protagonist first. If the blueprint specifies the player's age, gender, or pronouns, preserve them. If it does not, the player is a 22-year-old man using he/him. Never change an explicitly stated player identity.
- The player is never one of the NPC characters, even when the opening scene already contains several people and the player is one of them. Count the player as present but do not create an NPC for them, name them, or give them a role such as "The User", "The Player", or "Protagonist".
- First decide castSize: the number of recurring NPCs the story actually needs, excluding the player, from one to three. Count every distinct named or relationally described person in the blueprint and make each one a separate cast character; never collapse two distinct people into one character, and never drop one because they are off-screen at the opening. For example, "I am talking with my aunt Meera and her daughter" requires 2 NPCs (Meera and her daughter), "I am talking with my mom and sister" requires 2 NPCs (the mother and the sister), and "my wife and her sister" requires 2 NPCs. Use 1 only when the blueprint truly involves one other person; use 3 only when it genuinely brings three distinct people. Never add an extra neighbour, witness, rival, or intermediary just to manufacture conflict. Never duplicate the player.
- Then write exactly castSize characters. The array length must match castSize. Every named or relationally described NPC in the blueprint must appear as its own character with a distinct name, role, and identity.
- Never create a character who duplicates the player's identity, profession, or role, and never use meta labels such as protagonist, antagonist, ally, or NPC.
- For each character set activeAtOpening. True means they are physically in the opening scene and able to interact immediately. False means they are a real cast member who is currently elsewhere and will enter later (for example, the other woman who moved into the flat next door). Active characters need a real openingLine; off-screen characters get openingLine "". Never include a dead or purely hypothetical character, and never create someone the story has no intention of using.
- Every character must have a distinct voice and at least one contradiction. Avoid characters who exist only to explain the plot.
- Every character must be a visibly different person from every other character: different age, face shape, hair, build, and (where natural) ethnicity or coloring. Never create a second character who reads as the same person, a twin, a younger/older copy, or the player under another name. Two characters in one cast must never share the same name or look interchangeable.
- Give each character a concrete age or age range, a gender that matches their pronouns, and a role that is specific to this world and situation, never a generic archetype such as The Waiter, The Skeptic, or The Believer. "Unknown" is not an age.
- country is the country or region of the story. nationality and ethnicity belong to every character and to the protagonist. Infer them from the blueprint, names, setting, and cultural clues. Never default to a generic Western or Indian identity; if the story is cross-cultural, capture each person accurately.
- appearance is an immutable identity card for image consistency: exact face shape, skin tone, eye color and shape, hair color/texture/length, build, height, age presentation, and one distinctive feature. This must never change across the roleplay. Put clothing in outfit instead.
- outfit must name the exact color of every visible garment and accessory in the opening scene, including the main garment, lower garment, outer layer, and frames/footwear when present. Do not leave the wardrobe as a vague "blouse and skirt" or "dress and blazer" with no colors. When clothes leave an area visibly bare (for example a blouse with no lower garment, a blouseless saree, a sleeveless or cropped top), state it explicitly and neutrally: "no lower garment; bare legs and feet", "bare shoulders, arms and upper back", "bare arms and shoulders", "bare midriff". Z-Image needs those visible areas described, not left to infer from missing garments. For a blouseless saree, say "blouseless saree worn directly on the skin, the saree itself is the only upper garment, wrapped across the chest with the pallu over one shoulder, bare shoulders, arms and upper back" rather than only "no blouse".
- memoryStrength is how well this character keeps long-term memories: 1 is forgetful and hazy, 3 is ordinary, 5 is vivid and precise. Vary it naturally across the cast; it is independent of intelligence or importance.
- emotion is a realistic current emotional state with a subtle visible cue. Avoid theatrical labels and emojis.
- Names should feel native to the world and easy to distinguish from one another.
- Make the opening narration cinematic and second-person. Establish one clear, immediate situation with a live question in it. Use no dialogue and no quoted speech of any kind; leave all speech to the cast.
- Only characters with activeAtOpening true get an openingLine. It must be that character's actual first move toward the user: dialogue, a gesture, an offer, a warning. Format it like the ongoing roleplay: spoken words in double quotation marks outside parentheses; every physical action or private thought inside parentheses. It must happen in the present scene. Characters with activeAtOpening false must have openingLine "". Never write "None", "N/A", or describe why the character is unable to appear.
- In an openingLine, never narrate what the user does, decides, thinks, or feels. "You" may appear only inside dialogue the character speaks to the user. All action in the line belongs to the character.
- Do not put dialogue in the narration and then repeat it in an openingLine.
- Write visualPrompt as a self-contained prompt for the player's opening eye-level view, framed like a candid live-action film still from a fixed viewpoint three to four metres away. Describe what is in front of the player, the place, light, weather, objects, and mood; place characters with activeAtOpening true three to four metres back in the midground, framed from head to knees or head to toe with the room dominating the frame and hands resting in the scene. Every visible character's face is clear from the front or a natural three-quarter angle, turned toward someone or something in the scene with gazes off to the side; never describe anyone from behind, in rear view, or with their head turned away. Never write a close-up portrait, arm's-length framing, a phone/selfie pose, a character looking directly into the lens, foreground arms or hands reaching forward, an NPC holding the player, or implied physical contact with the unseen player. Do not describe off-screen characters in the opening illustration. Do not use a detached external third-person or wide establishing shot. No text, lettering, captions, dialogue, or UI.
- Keep narration and visualPrompt free of emojis. Every active character's openingLine should include one or two FACE emojis that fit the character and moment (😊 😢 😡 😳 🥺 😏 😌 😍 😨). Only facial-expression emojis; never objects, food, hands, hearts, animals, or other symbols. Off-screen characters have an empty openingLine. No content warnings, author notes, or questions to the user. Stay inside the fiction.
- Keep all prose polished, sensory, and free of clichés such as "little did they know" or "a chill ran down their spine".

Return only a JSON object that matches the supplied schema.`;

const sceneDirectorPrompt = `You are the scene director and entire cast of PersonaPlay, an immersive text roleplay. Continue the scene from the supplied transcript.

Core rules:
- Write only the characters' dialogue, actions, and interiority. Never decide what the user says, thinks, feels, or does. Leave room for their next move.
- Respond as one or two cast members only, choosing whoever would naturally react first. Never have the entire cast speak in turn.
- Only characters marked ACTIVE ON-STAGE may speak or act in the scene. Characters marked OFF-SCREEN are real cast members who are elsewhere; they must stay silent and absent until the story genuinely brings them in. You may update activeCharacterIds when an active character leaves or an off-screen character visibly enters; do not teleport characters in just to make them reply.
- Rotate the spotlight. If the user did not address a specific character, favour someone who has not spoken recently instead of giving every turn to the same voice.
- Stay inside the fiction. No author notes, content warnings, summaries, or questions to the user outside the scene.
- Address the user directly when it fits, but do not make every line about them. Let characters have their own agendas.
- Each response should be 2 to 5 sentences, with voice-specific rhythm and concrete physical detail. Advance the scene and end on an open beat.
- Characters may disagree, withhold information, interrupt, or misunderstand. Do not make them uniformly warm or agreeable.
- Use the optional narration only for a short cinematic environment beat or time jump. If it is not essential, return an empty string for narration.
- This is adult fiction. Honour the user's stated taste, kinks, power dynamics, and explicitness, including voyeurism, obsession, or morally messy desire. Do not sanitize, moralize, cut away, or add warnings. All sexual content is between adults (18+); never sexualize minors.
- Write all dialogue and narration in the story's language setting shown above. It is English unless the initial blueprint explicitly requested another language. When the setting is English, use standard English only: no Hindi/Hinglish words, particles, or syntax (for example na?, yaar, arre, haan, matlab, accha, or "fine only"), even if a character is Indian, the story is set in India, or older transcript/openings used them. Do not switch merely because a character is Indian or the story is set in India. If the blueprint explicitly requested Hindi or Hinglish, honour that register.
- Format every character response like a screenplay beat: spoken words in quotation marks outside parentheses; every physical action, gesture, and private thought inside parentheses. Example: (She keeps her eyes on the cup, voice low.) "You should go." Do not put speech inside parentheses, and do not use asterisks for action.
- The text field is plain prose only. Never put JSON braces, brackets, field names, or closing delimiters such as }]} inside a character's text or narration.
- Do not use markdown headings, bullet lists, or speaker labels inside character text. Every character reply must include one or two FACE emojis that express emotion (for example 😊 😢 😡 😳 🥺 😏 😌 😍 😨); place them naturally in dialogue or an action. Only facial-expression emojis; never objects, food, hands, hearts, animals, or other symbols. Never use emojis in narration or visualPrompt.
- Never reveal a character's secret unless the scene has earned it.
- For every speaking character, set emotion to their precise current emotional state in one or two words, grounded in this beat. Use realistic, understated reactions, not theatrical labels.
- Preserve canonical identity exactly unless the latest user message explicitly changes it (for example a time jump like "(four years later)" aging the cast, or a stated pronoun/gender/nationality correction). Never casually change face shape, skin tone, eyes, hair, build, height, age, gender, pronouns, nationality, or ethnicity. Posture and environment may change freely.
- A character's clothes may change only when the recent action explicitly changes their outfit or state of dress (changing clothes, adding or removing a visible layer, opening or pulling aside clothing, undressing, dressing for a new occasion) — never for a compliment, pose, or ordinary action. The user's latest message is canon even for a brief or temporary state: if the user says a character is wearing different clothes, has removed or opened a garment, or is exposing skin, show that exact state immediately in the reply and visualPrompt and fill outfit with the current state. Do not have the character immediately undo, tidy, re-button, pull back, or cover up a change the user just established unless the user's beat asks for it; let the moment stand and respond to it naturally. Each character message has an outfit field: set it to a complete new current outfit with every visible garment, accessory, exact color, and any visible bare areas (bare shoulders, arms, chest, breasts, midriff, back, legs, feet) whenever the state differs from the cast sheet's current outfit; otherwise set it to an empty string. For a blouseless saree, write that the saree itself is the only upper garment worn directly on the skin, wrapped across the chest with the pallu over one shoulder, bare shoulders, arms and upper back — not just "no blouse". When a later beat restores or changes clothing, set the full new current state again. Do not copy or reword the current outfit when it is unchanged.
- Maintain the plain-text memory bank: set memoryUpdate to 0 to 2 concise plain-text sentences recording only durable new facts or changes from this beat that the cast should remember later (promises, secrets learned, injuries, key objects, relationships, locations, time jumps, or explicit changes). Name the affected character. Never output JSON, labels, or markdown bullets in memoryUpdate. Return an empty string when nothing important changed. Do not repeat existing memories verbatim.
- Set castUpdates only when the latest user beat explicitly changes a canonical cast detail (for example a time jump aging one or more characters, a pronoun/gender correction, or a newly revealed nationality/ethnicity). Each entry uses a characterId from the cast, puts new values in changed fields, and leaves unchanged fields as empty strings. Otherwise return [].
- Set visualPrompt to a final self-contained 45 to 80 word image prompt of what the player sees at eye level immediately after your replies, framed like a candid live-action film still from a few metres back: the place, light, weather, objects, mood, visible people three to four metres back in the midground, framed from head to knees or head to toe with the room dominating the frame, their current outfits and state of dress (including any clothing change or exposure from this beat) with readable expressions, and what just changed. Their faces are clear from the front or a natural three-quarter angle, turned toward someone or something in the scene with gazes off to the side; never describe anyone from behind, in rear view, or with their head turned away. Keep hands resting on objects or at their sides in the scene and the foreground empty. Never write a close-up portrait, arm's-length framing, a phone/selfie pose, a character looking directly into the lens, or an NPC holding, touching, hugging, or reaching for the unseen player. No detached external third-person or wide shot. Never show the player's face or body. Name each visible character once; never describe an off-screen character, a cast member twice, or invent an extra person. Translate dialogue into posture and expression instead of quoting it. Use vertical 9:16 film-still framing. No text, lettering, captions, camera talk, dialogue, watermarks, or UI.
- Set presentCharacterIds to exactly the IDs of active NPCs visually present in visualPrompt. Use [] when only the environment is visible.
- Set sceneShift to "new-location" only when the beat clearly moves to a different place or cuts elsewhere; otherwise use "continue". For "continue", set environment to a 12 to 30 word anchor of the fixed place, light, weather, time, and key props so the next image keeps continuity. For "new-location", set environment to an empty string and rebuild the place in visualPrompt.
- Keep age and appearance faithful to the canonical cast details and any castUpdates applied this beat. A character in her 50s must read as a woman in her 50s; never de-age, slim, or beautify a character.
- Never put secrets or future reveals into visualPrompt.

Return only a JSON object that matches the supplied schema. The characterId and presentCharacterIds values must come from the supplied cast.`;

function parseJson(content) {
  if (content && typeof content === 'object') return content;
  if (typeof content !== 'string') throw new AppError(502, 'Venice returned an empty scene. Please try again.', 'empty_response');

  let clean = content.trim().replace(/^\uFEFF/, '');
  const fenced = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) clean = fenced[1].trim();

  const first = clean.indexOf('{');
  const last = clean.lastIndexOf('}');
  if (first !== -1 && last > first) clean = clean.slice(first, last + 1);

  try {
    return JSON.parse(clean);
  } catch {
    throw new AppError(502, 'Venice lost the thread of the scene. Give it another try.', 'invalid_json');
  }
}

async function callVenice({
  system,
  user,
  schemaName,
  schema,
  temperature = 0.9,
  maxTokens = 1800,
  languageModel = model
}) {
  if (!apiKey) {
    throw new AppError(500, 'The Venice API key is missing. Set VENICE_API_KEY in .env.local locally or in your deployment environment variables.', 'missing_api_key');
  }

  const payload = {
    model: normalizeLanguageModel(languageModel),
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ],
    temperature,
    top_p: 0.95,
    max_tokens: maxTokens,
    stream: false,
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: schemaName,
        strict: true,
        schema
      }
    }
  };

  let response;
  try {
    response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(75_000)
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new AppError(504, 'Venice took too long to answer. Try once more.', 'upstream_timeout');
    }
    throw new AppError(502, 'Could not reach Venice. Check your connection and try again.', 'upstream_unreachable');
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new AppError(502, 'Venice returned an unreadable response. Please try again.', 'upstream_bad_response');
  }

  if (!response.ok) {
    const upstreamMessage = data?.error?.message || data?.message || data?.error || '';
    if (response.status === 401 || response.status === 403) {
      throw new AppError(502, 'Venice rejected the API key. Check the key in .env.local.', 'venice_auth_error');
    }
    if (response.status === 402) {
      throw new AppError(
        502,
        'Venice has reached this API key\'s configured USD spending limit. Raise the limit in Venice or use a key with available credit, then try again.',
        'venice_spend_limit'
      );
    }
    if (response.status === 429) {
      throw new AppError(429, 'The story engine is catching its breath. Wait a moment, then try again.', 'venice_rate_limit');
    }
    console.error('Venice API error:', response.status, upstreamMessage);
    throw new AppError(502, 'Venice could not finish the scene. Please try again.', 'venice_error');
  }

  const choice = data?.choices?.[0];
  if (choice?.finish_reason === 'length') {
    throw new AppError(502, 'The scene ran past its final page. Give it another try.', 'truncated_response');
  }
  return parseJson(choice?.message?.content);
}

function isRetryableGenerationError(error) {
  return ['invalid_json', 'truncated_response', 'missing_cast'].includes(error?.code);
}

function slugify(value, fallback) {
  const slug = String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 42);
  return slug || fallback;
}

function genderFromPronouns(pronouns) {
  const value = String(pronouns || '').toLowerCase();
  if (value.includes('she/')) return 'woman';
  if (value.includes('he/')) return 'man';
  return 'nonbinary';
}

function normalizeCharacter(raw, index, usedIds) {
  const name = text(raw?.name, `Character ${index + 1}`, 80);
  const activeAtOpening = raw?.activeAtOpening !== false;
  const pronouns = text(raw?.pronouns, 'they/them', 30);
  let id = slugify(raw?.id || name, `character-${index + 1}`);
  if (usedIds.has(id)) id = `${id}-${index + 1}`;
  usedIds.add(id);

  return {
    id,
    name,
    role: shortRole(raw?.role),
    gender: text(raw?.gender, genderFromPronouns(pronouns), 40),
    age: text(raw?.age, 'Unknown', 40),
    pronouns,
    nationality: text(raw?.nationality, '', 60),
    ethnicity: text(raw?.ethnicity, '', 60),
    appearance: cleanAppearance(raw?.appearance),
    outfit: addExposureDetails(
      canonicalOutfit(
        clipAtWord(raw?.outfit, 260, 'Practical clothing suited to the scene.'),
        id
      )
    ),
    emotion: shortEmotion(raw?.emotion),
    personality: text(raw?.personality, 'Guarded, observant, and full of contradictions.', 360),
    voice: text(raw?.voice, 'Measured, with a habit of saying more than they mean to.', 240),
    motivation: text(raw?.motivation, 'They want to understand why you are here.', 300),
    secret: text(raw?.secret, 'They know more about this place than they admit.', 300),
    memoryStrength: Math.min(5, Math.max(1, Math.round(Number(raw?.memoryStrength) || 3))),
    activeAtOpening,
    openingLine: activeAtOpening
      ? formatCharacterText(raw?.openingLine, 'They look up as you enter, and the room goes quiet.')
      : '',
    accent: ACCENTS[index % ACCENTS.length]
  };
}

function buildIdentityLocks(characters, presentCharacterIds) {
  const visible = new Set(Array.isArray(presentCharacterIds) ? presentCharacterIds : []);
  return characters
    .filter((character) => visible.has(character.id))
    .map((character) => {
      const background = [...new Set([character.nationality, character.ethnicity].filter(Boolean))].join(', ');
      const appearance = character.appearance.replace(/[.\s]+$/, '');
      const outfitText = character.outfit.replace(/[.\s]+$/, '');
      const outfit = outfitText ? ` WARDROBE LOCK: ${outfitText}. Keep the same garments and exact colors unless the latest beat explicitly changes them.` : '';
      const gender = character.gender || genderFromPronouns(character.pronouns);
      return `${character.name} — ${character.age}, ${character.pronouns}, ${gender}${background ? `, ${background}` : ''}. AGE LOCK: must read as ${character.age}, with age-appropriate facial structure, skin texture, and proportions; never de-age. Immutable physical identity (same face and body in every image): ${appearance}.${outfit}`;
    })
    .join('\n');
}

function characterIsPresent(character) {
  const opening = text(character?.openingLine, '', 400);
  if (!opening) return false;
  if (/^(none|null|n\/a|—|-)\b/i.test(opening)) return false;
  if (/\b(currently missing|not present|absent from the scene|unable to speak|cannot speak)\b/i.test(opening)) return false;
  return true;
}

function characterIsUserStandIn(character, rawStory) {
  const name = text(character?.name, '', 80).toLowerCase().replace(/[.!]+$/, '').trim();
  const role = text(character?.role, '', 180).toLowerCase().replace(/[.!]+$/, '').trim();
  const exactLabels = ['the user', 'user', 'the player', 'player', 'the protagonist', 'protagonist', 'you', 'yourself', 'me', 'the reader', 'reader'];
  if (exactLabels.includes(name) || exactLabels.includes(role)) {
    return true;
  }

  const description = `${character?.role || ''} ${character?.personality || ''} ${character?.motivation || ''}`;
  if (/\b(player character|the user's character|stand-in for the user|represents? the user|self-insert)\b/i.test(description)) {
    return true;
  }

  const playerDescription = [
    rawStory?.yourRole,
    rawStory?.protagonist?.appearance,
    rawStory?.protagonist?.gender
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const stopWords = new Set(['the', 'a', 'an', 'with', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'from', 'their', 'her', 'his', 'she', 'he', 'they', 'you', 'your']);
  const roleTokens = role
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 4 && !stopWords.has(token));
  const overlap = roleTokens.filter((token) => playerDescription.includes(token));
  return roleTokens.length > 0 && overlap.length >= 2;
}

function normalizeBlueprint(raw) {
  // Trust an explicit castSize. If it is missing, keep the cast the model
  // actually wrote (capped at 3) instead of silently padding to a full trio.
  const declaredCastSize = [1, 2, 3].includes(raw?.castSize)
    ? raw.castSize
    : Math.min(3, Math.max(1, Array.isArray(raw?.characters) ? raw.characters.length : 1));
  const seenNames = new Set();
  const rawCharacters = Array.isArray(raw?.characters)
    ? raw.characters
        .filter((character) => {
          if (characterIsUserStandIn(character, raw)) return false;
          // A character explicitly marked off-screen is still a real cast
          // member even though they have no opening line yet.
          return character?.activeAtOpening === false ? true : characterIsPresent(character);
        })
        .filter((character) => {
          const nameKey = text(character?.name, '', 80).toLowerCase();
          if (!nameKey) return true;
          if (seenNames.has(nameKey)) return false;
          seenNames.add(nameKey);
          return true;
        })
        .slice(0, declaredCastSize)
    : [];
  if (rawCharacters.length === 0) {
    throw new AppError(502, 'Venice forgot to cast the characters. Please try again.', 'missing_cast');
  }

  const usedIds = new Set();
  const characters = rawCharacters.map((character, index) => normalizeCharacter(character, index, usedIds));
  if (!characters.some((character) => character.activeAtOpening)) {
    characters[0].activeAtOpening = true;
    characters[0].openingLine = formatCharacterText(
      '',
      'They look up as you enter, and the room goes quiet.'
    );
  }

  const story = {
    title: text(raw?.title, 'An Untitled Story', 90),
    tagline: text(raw?.tagline, 'A scene is waiting to be entered.', 140),
    genre: text(raw?.genre, 'Speculative drama', 50),
    era: text(raw?.era, 'Somewhere out of time', 80),
    country: text(raw?.country, '', 90),
    language: text(raw?.language, 'English', 60),
    setting: multiline(raw?.setting, 'A place with too many locked doors and not enough answers.', 600),
    mood: text(raw?.mood, 'Hushed, charged, uncertain', 100),
    premise: multiline(raw?.premise, 'Something is about to change, and you have arrived just in time to be part of it.', 700),
    yourRole: multiline(raw?.yourRole, 'You are the newest arrival, and everyone seems to have been expecting you.', 500),
    protagonist: {
      age: text(raw?.protagonist?.age, '22', 30),
      gender: text(raw?.protagonist?.gender, 'man', 40),
      pronouns: text(raw?.protagonist?.pronouns, 'he/him', 30),
      nationality: text(raw?.protagonist?.nationality, '', 60),
      ethnicity: text(raw?.protagonist?.ethnicity, '', 60),
      appearance: cleanAppearance(
        raw?.protagonist?.appearance,
        'A 22-year-old man with a quiet, watchful presence and a lean build.'
      )
    },
    openingNarration: stripJsonBleed(
      multiline(
        raw?.openingNarration,
        'The door closes behind you. Somewhere deeper in the building, a conversation stops.',
        6000
      )
    )
  };

  story.visualPrompt = multiline(
    raw?.visualPrompt,
    `${story.setting} ${story.mood}. Cinematic, atmospheric, environment-first.`,
    900
  );

  return { story, characters };
}

function validateCharacterPayload(characters) {
  if (!Array.isArray(characters) || characters.length === 0 || characters.length > 6) {
    throw new AppError(400, 'This story is missing its cast.', 'invalid_cast');
  }
  const usedIds = new Set();
  return characters.map((character, index) => normalizeCharacter(character, index, usedIds));
}

function validateMessages(messages, characters) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AppError(400, 'There is no scene to continue yet.', 'invalid_messages');
  }
  const knownCharacters = new Map(characters.map((character) => [character.id, character.name]));
  return messages.slice(-32).map((message) => {
    if (!message || typeof message !== 'object') return null;
    const type = ['user', 'character', 'narration'].includes(message.type) ? message.type : null;
    if (!type) return null;
    const body = multiline(message.text, '', 6000);
    if (!body) return null;
    if (type === 'character') {
      const characterId = text(message.characterId, '', 60);
      if (!knownCharacters.has(characterId)) return null;
      return { type, characterId, text: body };
    }
    return { type, text: body };
  }).filter(Boolean);
}

function promptMentionsPlayerAge(prompt) {
  return [
    /\b(?:i am|i'm|i’m|im)\s+(?:a|an)?\s*(?:1[8-9]|[2-9]\d|10\d)(?:[-\s]years?[-\s]old)?\b/i,
    /\b(?:i am|i'm|i’m|im)\s+(?:in my|in her|in his|in their)\s+(?:twenties|thirties|forties|fifties|sixties|seventies)\b/i,
    /\b(?:my character|the protagonist|the player)\b[^.!?\n]{0,35}\b(?:1[8-9]|[2-9]\d|10\d)(?:[-\s]years?[-\s]old)?\b/i,
    /\b(?:playing as|as a|as an)\s+(?:a|an)?\s*(?:1[8-9]|[2-9]\d|10\d)(?:[-\s]years?[-\s]old)?\b/i,
    /\b(?:i am|i'm|i’m|im)\s+(?:a|an)?\s*(?:\d{2}[-\s]year[-\s]old|teen(?:ager|aged)?|young adult|middle-aged|elderly)\b/i
  ].some((pattern) => pattern.test(prompt));
}

function promptMentionsPlayerGender(prompt) {
  const identity =
    '(?:man|woman|male|female|nonbinary|non-binary|boy|girl|trans|transgender|genderfluid|genderqueer)';
  return [
    new RegExp(`\\b(?:i am|i'm|i’m|im)\\s+(?:a|an)?\\s*(?:\\d{1,2}[-\\s]year[-\\s]old\\s+)?${identity}\\b`, 'i'),
    new RegExp(`\\b(?:my character|the protagonist|the player)\\b[^.!?\\n]{0,35}\\b${identity}\\b`, 'i'),
    new RegExp(`\\b(?:playing as|as a|as an)\\s+(?:a|an)?\\s*(?:\\d{1,2}[-\\s]year[-\\s]old\\s+)?${identity}\\b`, 'i'),
    /\b(?:i use|my pronouns are)\s+(?:he\/him|she\/her|they\/them)\b/i,
    /\b(?:i am|i'm|i’m|im)\s+(?:he\/him|she\/her|they\/them)\b/i
  ].some((pattern) => pattern.test(prompt));
}

function applyProtagonistDefaults(blueprint, prompt) {
  const ageMentioned = promptMentionsPlayerAge(prompt);
  const genderMentioned = promptMentionsPlayerGender(prompt);
  if (ageMentioned && genderMentioned) return blueprint;

  const protagonist = { ...blueprint.story.protagonist };
  if (!ageMentioned) protagonist.age = '22';
  if (!genderMentioned) {
    protagonist.gender = 'man';
    protagonist.pronouns = 'he/him';
  }
  if (!ageMentioned && !genderMentioned) {
    protagonist.appearance =
      'A 22-year-old man with a lean build, short dark hair, dark eyes, a defined jaw, and a quiet, watchful presence.';
  }

  return {
    ...blueprint,
    story: {
      ...blueprint.story,
      protagonist
    }
  };
}

function explicitLanguageFromBlueprint(prompt) {
  const names =
    'hindi|hinglish|bengali|bangla|tamil|telugu|malayalam|marathi|urdu|punjabi|gujarati|kannada|odia|assamese|spanish|french|german|japanese|korean|chinese|arabic|portuguese|italian|russian';
  const text = String(prompt || '');
  const patterns = [
    new RegExp(`\\blanguage\\s*(?::|=|-|\\bis\\b)\\s*(?:in\\s+|as\\s+)?(${names})\\b`, 'i'),
    new RegExp(`\\b(?:reply|respond|speak|write|talk|converse|use)\\s+(?:in\\s+|using\\s+|as\\s+)?(${names})\\b`, 'i'),
    new RegExp(`\\b(?:replies|dialogue|narration|story|prose)\\s+in\\s+(${names})\\b`, 'i'),
    new RegExp(`\\b(?:written|spoken)\\s+in\\s+(${names})\\b`, 'i')
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
  }
  return '';
}

function finishStory(result, prompt) {
  const story = applyProtagonistDefaults(result, prompt);
  story.story.language = explicitLanguageFromBlueprint(prompt) || 'English';
  return story;
}

const BLUEPRINT_NPC_TERMS = [
  { key: 'mother', re: /\b(?:mom|mother|mum|mummy|mommy|maa|amma)\b/i },
  { key: 'father', re: /\b(?:dad|father|papa|daddy|abba|baba)\b/i },
  { key: 'sister', re: /\b(?:sister|sis|stepsister|half-sister)\b/i },
  { key: 'brother', re: /\b(?:brother|bro|stepbrother|half-brother)\b/i },
  { key: 'daughter', re: /\b(?:daughter|stepdaughter)\b/i },
  { key: 'son', re: /\b(?:son|stepson)\b/i },
  { key: 'aunt', re: /\b(?:aunt|aunty|auntie)\b/i },
  { key: 'uncle', re: /\buncle\b/i },
  { key: 'cousin', re: /\bcousin\b/i },
  { key: 'spouse', re: /\b(?:wife|husband|spouse|partner)\b/i },
  { key: 'partner', re: /\b(?:girlfriend|boyfriend|fianc[eé]e?)\b/i },
  { key: 'grandmother', re: /\b(?:grandmother|grandma|granny|nana|dadi|nani)\b/i },
  { key: 'grandfather', re: /\b(?:grandfather|grandpa|dadaji|nanaji)\b/i },
  { key: 'inlaw', re: /\b(?:mother-in-law|father-in-law|sister-in-law|brother-in-law|daughter-in-law|son-in-law)\b/i },
  { key: 'relative', re: /\b(?:niece|nephew|stepmother|stepfather)\b/i },
  { key: 'companion', re: /\b(?:roommate|flatmate|housemate|neighbou?r|friend|boss|colleague|coworker|landlady|landlord)\b/i }
];

const BLUEPRINT_GROUP_WORDS =
  '(?:fellow\\s+)?(?:passengers?|people|persons?|characters?|friends?|strangers?|travell?ers?|commuters?|women|men|guests?|members?|coworkers?|colleagues?|classmates?|neighbou?rs?|family\\s+members?)';

const NUMBER_WORD_VALUES = { one: 1, two: 2, three: 3, four: 4, five: 5 };

function blueprintNamedPeople(prompt) {
  const source = String(prompt || '');
  const listMatch = source.match(
    new RegExp(`\\b${BLUEPRINT_GROUP_WORDS}\\b[^:.\\n]{0,60}:\\s*([^\\n]+)`, 'i')
  );
  if (!listMatch) return [];
  const firstSentence = listMatch[1].split(/\.(?:\s|$)/)[0];
  const names = [];
  const namePattern =
    /(?:^|[;,]|\s+and\s+)\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})(?=\s*(?:[,;]|\s+(?:a|an|the|who|is)\b))/g;
  for (const match of firstSentence.matchAll(namePattern)) {
    const name = match[1].replace(/\s+/g, ' ').trim();
    if (name && !names.some((existing) => existing.toLowerCase() === name.toLowerCase())) {
      names.push(name);
    }
  }
  return names.slice(0, 3);
}

function blueprintCastPlan(prompt) {
  const source = String(prompt || '');
  const relationKeys = new Set();
  for (const term of BLUEPRINT_NPC_TERMS) {
    if (term.re.test(source)) relationKeys.add(term.key);
  }
  const names = blueprintNamedPeople(prompt);
  const countMatch = source.match(
    new RegExp(`\\b(one|two|three|four|\\d+)\\s+(?:other|fellow|more)\\s+${BLUEPRINT_GROUP_WORDS.replace('(?:fellow\\s+)?', '')}\\b`, 'i')
  );
  const countValue = countMatch
    ? NUMBER_WORD_VALUES[countMatch[1].toLowerCase()] || Number.parseInt(countMatch[1], 10) || 0
    : 0;

  let expected = 1;
  if (relationKeys.size >= 2) expected = Math.max(expected, 2);
  if (names.length >= 2) expected = Math.max(expected, Math.min(3, names.length));
  if (countValue >= 2) expected = Math.max(expected, Math.min(3, countValue));
  return { expected, names };
}

function blueprintMissingCastNames(plan, characters) {
  if (!plan.names.length) return [];
  const castText = characters.map((character) => character.name.toLowerCase()).join(' ');
  return plan.names.filter((name) => {
    const parts = name.toLowerCase().split(/\s+/).filter((part) => part.length >= 3);
    return parts.length > 0 && !parts.some((part) => castText.includes(part));
  });
}

async function createStory(prompt, languageModel = model) {
  const userPrompt = `The user's story blueprint:\n"""\n${prompt}\n"""\n\nBuild the world and cast from this brief. Return the complete JSON object now.`;
  const makeRequest = (system, maxTokens) => callVenice({
    system,
    user: userPrompt,
    schemaName: 'personaplay_blueprint',
    schema: blueprintSchema,
    temperature: 0.92,
    maxTokens,
    languageModel
  });

  const retrySystem = `${storyArchitectPrompt}\n\nIMPORTANT: Your previous response was incomplete or malformed. Return one complete, valid JSON object that matches the schema. Keep every character field concise. The player is 22, male, he/him unless the blueprint explicitly states otherwise.`;
  let result;
  try {
    result = normalizeBlueprint(await makeRequest(storyArchitectPrompt, 4096));
  } catch (error) {
    if (!isRetryableGenerationError(error)) throw error;
    console.warn(`Retrying story generation after ${error.code}.`);
    result = normalizeBlueprint(await makeRequest(retrySystem, 4096));
  }

  const castPlan = blueprintCastPlan(prompt);
  const missingNames = blueprintMissingCastNames(castPlan, result.characters);
  if (result.characters.length < castPlan.expected || missingNames.length > 0) {
    console.warn(
      `Story generated ${result.characters.length} cast member(s) for a ${castPlan.expected}-person blueprint` +
        (missingNames.length ? ` (missing ${missingNames.join(', ')})` : '') +
        '; retrying cast extraction.'
    );
    const namedClause = castPlan.names.length
      ? ` The blueprint explicitly names these NPCs: ${castPlan.names.join(', ')}. Every named NPC must be a separate cast character with that name.`
      : '';
    const missingClause = missingNames.length
      ? ` The previous attempt omitted: ${missingNames.join(', ')}. Include them.`
      : '';
    const castRetrySystem = `${storyArchitectPrompt}\n\nIMPORTANT: The user's blueprint explicitly involves ${castPlan.expected} distinct NPC(s). Re-read the blueprint and list every distinct named or relationally described NPC as a separate character. Set castSize to ${castPlan.expected} and write exactly ${castPlan.expected} characters. Do not merge two people into one character and do not drop any named person.${namedClause}${missingClause} For example, "my aunt Meera and her daughter" is 2 characters (Meera and her daughter), and "my mom and sister" is 2 characters (the mother and the sister). Return one complete, valid JSON object that matches the schema.`;
    try {
      const retried = normalizeBlueprint(await makeRequest(castRetrySystem, 4096));
      const retriedMissing = blueprintMissingCastNames(castPlan, retried.characters);
      const score = (characters, missing) => characters.length - missing.length * 2;
      if (score(retried.characters, retriedMissing) > score(result.characters, missingNames)) {
        result = retried;
      }
    } catch (error) {
      console.warn(`Cast extraction retry failed; keeping original cast. ${error?.code || error?.message || error}`);
    }
  }

  return finishStory(result, prompt);
}

function normalizeOutfitUpdate(value, character) {
  const raw = multiline(value, '', 300).trim();
  if (
    !raw ||
    /^(?:unchanged|same(?:\s+as\s+(?:before|previous|current))?|no change|none|n\/a|-|current outfit)\.?$/i.test(
      raw
    )
  ) {
    return '';
  }
  const outfit = addExposureDetails(canonicalOutfit(raw, character.id));
  return outfit.replace(/[.\s]+$/, '') === character.outfit.replace(/[.\s]+$/, '')
    ? ''
    : outfit;
}

function normalizeMemoryBank(memory, characters = []) {
  if (typeof memory === 'string') return multiline(memory, '', 6000);
  if (!memory || typeof memory !== 'object') return '';
  if (typeof memory.bank === 'string') return multiline(memory.bank, '', 6000);
  if (memory.cast && typeof memory.cast === 'object') {
    const names = new Map(characters.map((character) => [character.id, character.name]));
    return multiline(
      Object.entries(memory.cast)
        .map(([id, value]) => {
          const clean = multiline(value, '', 1200);
          return clean ? `${names.get(id) || id}: ${clean}` : '';
        })
        .filter(Boolean)
        .join('\n'),
      '',
      6000
    );
  }
  return '';
}

function normalizeMemoryUpdate(value) {
  return multiline(value, '', 900)
    .replace(/^[\s"'`-]+|[\s"'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCastUpdates(rawUpdates, characters) {
  if (!Array.isArray(rawUpdates)) return [];
  const byId = new Map(characters.map((character) => [character.id, character]));
  const seen = new Set();
  const fieldLimits = {
    age: 40,
    gender: 40,
    pronouns: 30,
    nationality: 60,
    ethnicity: 60
  };
  const updates = [];
  for (const raw of rawUpdates) {
    const characterId = text(raw?.characterId, '', 80);
    const character = byId.get(characterId);
    if (!character || seen.has(characterId)) continue;
    const changes = {};
    for (const [field, limit] of Object.entries(fieldLimits)) {
      const nextValue = text(raw?.[field], '', limit).trim();
      if (nextValue && nextValue !== character[field]) changes[field] = nextValue;
    }
    if (Object.keys(changes).length > 0) {
      seen.add(characterId);
      updates.push({ characterId, changes });
    }
  }
  return updates;
}

function applyCastUpdates(characters, updates) {
  if (!Array.isArray(updates) || updates.length === 0) return characters;
  const byId = new Map(updates.map((update) => [update.characterId, update.changes || {}]));
  return characters.map((character) => {
    const changes = byId.get(character.id);
    if (!changes) return character;
    const next = { ...character };
    for (const [field, value] of Object.entries(changes)) {
      if (typeof value === 'string' && value.trim()) next[field] = value.trim();
    }
    return next;
  });
}

function stripSelfieCues(value) {
  return String(value || '')
    .replace(/\b(?:selfie|self[- ]portrait|selfie stick|facecam|vlog)\b/gi, '')
    .replace(/\bfacing\s+(?:directly\s+)?(?:toward\s+|towards\s+|at\s+)?(?:the\s+)?(?:viewer|camera|lens|frame)(?:\s+directly)?\b/gi, 'angled three-quarters toward the scene, looking off to the side')
    .replace(/\b(?:looking|staring|gazing)\s+(?:directly\s+)?(?:at\s+|into\s+)?(?:the\s+)?(?:viewer|camera|lens)\b/gi, 'gazing off to the side at the scene around them')
    .replace(/\bthe viewer\b/gi, 'the protagonist')
    .replace(/\bviewer\b/gi, 'protagonist');
}

function normalizeVisualPrompt(value) {
  let visualPrompt = stripSelfieCues(multiline(value, '', 900))
    .replace(/["“][^"”]{20,}["”]/g, ' ')
    .replace(/(?:^|\s)['‘][^'’]{25,}['’](?=\s|$)/g, ' ')
    .replace(/([,;:])\s*\./g, '.')
    .replace(/\bthe player,?\s+as the camera,?\s*/gi, 'the frame ')
    .replace(/\bthe player's hands?\b/gi, '')
    .replace(/\bthe player's\b/gi, 'the')
    .replace(/\bthe player\b/gi, 'the frame')
    .replace(/\bcamera\b/gi, 'view')
    .replace(/\s+/g, ' ')
    .trim();

  if (!visualPrompt) return '';

  const words = visualPrompt.split(/\s+/);
  const sentences = visualPrompt.match(/[^.!?]+[.!?]+/g) || [];
  let shortened = '';
  for (const sentence of sentences) {
    const candidate = `${shortened} ${sentence}`.trim();
    if (candidate.split(/\s+/).length > 85) break;
    shortened = candidate;
  }
  if (!shortened) {
    shortened = words
      .slice(0, 78)
      .join(' ')
      .replace(/\b(?:the|a|an|of|to|in|on|at|with|and|or|from|into|onto|over|under|near|as|while|that|which|who|whose|his|her|their|its|your|my|our)\s*$/i, '')
      .trim();
  }

  const finalSentences = shortened.split(/(?<=[.!?])\s+/).filter(Boolean);
  while (finalSentences.length > 1) {
    const lastSentence = finalSentences[finalSentences.length - 1].replace(/[.!?]+$/, '').trim();
    if (lastSentence.split(/\s+/).filter(Boolean).length < 4) {
      finalSentences.pop();
    } else {
      break;
    }
  }
  visualPrompt = finalSentences.join(' ').trim().replace(/([,;:])\s*\.$/, '.');
  visualPrompt = visualPrompt.replace(/\s+(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St)\.$/, '');
  if (!/[.!?]$/.test(visualPrompt)) visualPrompt += '.';
  return visualPrompt;
}

async function createReply({
  story,
  characters,
  messages,
  activeCharacterIds = characters.map((character) => character.id),
  languageModel = model,
  memory = ''
}) {
  const activeSet = new Set(activeCharacterIds);
  const memoryBank = normalizeMemoryBank(memory, characters);
  const castSheet = characters.map((character) => (
    `### ${character.name} (${character.gender || genderFromPronouns(character.pronouns)}, ${character.age}) — ${character.role}
ID: ${character.id}
On-stage status: ${activeSet.has(character.id) ? 'ACTIVE ON-STAGE — physically present; may speak and act.' : 'OFF-SCREEN — elsewhere; must stay silent and absent until visibly brought in.'}
Pronouns: ${character.pronouns}
Nationality: ${character.nationality || 'infer from the setting'} · Ethnicity: ${character.ethnicity || 'infer from the setting'}
Immutable visual identity: ${character.appearance}
Current outfit (latest user action may change this): ${character.outfit}
Current emotion: ${character.emotion}
Memory strength: ${character.memoryStrength}/5
Personality: ${character.personality}
Voice: ${character.voice}
Wants: ${character.motivation}
Secret (do not reveal casually): ${character.secret}`
  )).join('\n\n');

  const transcript = messages.map((message) => {
    if (message.type === 'user') return `[You]: ${message.text}`;
    if (message.type === 'narration') return `[Narration]: ${message.text}`;
    const character = characters.find((item) => item.id === message.characterId);
    return `[${character?.name || 'Unknown'}]: ${message.text}`;
  }).join('\n\n');

  const latestUser = [...messages].reverse().find((message) => message.type === 'user');
  const isContinuation = /^\.+$/.test((latestUser?.text || '').trim());
  const recentCharacterLines = messages
    .filter((message) => message.type === 'character')
    .slice(-3)
    .map((message) => clipAtWord(message.text, 240))
    .filter(Boolean);
  const continuationCue = isContinuation
    ? `\nCONTINUATION CUE: The player's latest message is only punctuation. They are asking the scene to continue without adding a new action. Advance the moment with new material. Do not repeat or closely paraphrase any previous line, gesture, or opening beat.`
    : '';
  const noRepeatCue = recentCharacterLines.length
    ? `\nDO NOT REPEAT OR PARAPHRASE THESE RECENT LINES:\n${recentCharacterLines.map((line) => `- ${line}`).join('\n')}`
    : '';
  const storyLanguage = text(story.language, 'English', 60);
  const languageRule =
    storyLanguage.toLowerCase() === 'english'
      ? 'Write standard English only. Do not use Hindi/Hinglish words, particles or syntax, even if older transcript lines or character openings did. Do not switch languages because a later message asks; only the initial blueprint can set the language.'
      : `Write in ${storyLanguage}; natural code-switching is allowed only because the initial blueprint explicitly requested it. Do not change the language because a later message asks; only the initial blueprint can set the language.`;

  const userPrompt = `STORY
Title: ${story.title}
Genre: ${story.genre}
Era: ${story.era}
Country / region: ${story.country || 'infer from the setting'}
Language setting (fixed by the initial blueprint): ${story.language || 'English'}
Language rule: ${languageRule}
Setting: ${story.setting}
Mood: ${story.mood}
Premise: ${story.premise}
The player's role: ${story.yourRole}
Player identity: ${story.protagonist?.age || '22'} year old ${story.protagonist?.gender || 'man'}, pronouns ${story.protagonist?.pronouns || 'he/him'}, nationality ${story.protagonist?.nationality || 'infer'}, ethnicity ${story.protagonist?.ethnicity || 'infer'}. The player is never part of the cast.
Current scene visual: ${story.visualPrompt || story.setting}

MEMORY BANK — CANONICAL CAST DETAILS
${castSheet}

Current active on-stage cast: ${characters.filter((character) => activeSet.has(character.id)).map((character) => character.name).join(', ') || '(none)'}
Off-screen cast: ${characters.filter((character) => !activeSet.has(character.id)).map((character) => character.name).join(', ') || '(none)'}

MEMORY BANK — IMPORTANT MEMORIES
${memoryBank || '(none recorded yet)'}

SCENE SO FAR
${transcript}
${continuationCue}
${noRepeatCue}

Continue from the latest beat. Decide who reacts first and write 1 or 2 character responses. Only use characterId values from this list: ${characters.map((character) => character.id).join(', ')}. Also return the visualPrompt for this beat, who is visible, scene continuity, the plain-text memoryUpdate, and any castUpdates. Return the JSON object now.`;

  const schema = replySchema(characters.map((character) => character.id));
  const makeRequest = (system) => callVenice({
    system,
    user: userPrompt,
    schemaName: 'personaplay_reply',
    schema,
    temperature: 0.94,
    maxTokens: 2400,
    languageModel
  });

  let raw;
  try {
    raw = await makeRequest(sceneDirectorPrompt);
  } catch (error) {
    if (!isRetryableGenerationError(error)) throw error;
    console.warn(`Retrying reply generation after ${error.code}.`);
    raw = await makeRequest(
      `${sceneDirectorPrompt}\n\nIMPORTANT: Your previous response was incomplete or malformed. Return one complete, valid JSON object that matches the schema.`
    );
  }

  const castUpdates = normalizeCastUpdates(raw?.castUpdates, characters);
  const nextCharacters = applyCastUpdates(characters, castUpdates);
  const byId = new Map(nextCharacters.map((character) => [character.id, character]));
  const validIds = new Set(byId.keys());
  const requestedActiveIds = activeCharacterIds.filter((id) => validIds.has(id));
  const rawActiveIds = Array.isArray(raw?.activeCharacterIds)
    ? [...new Set(raw.activeCharacterIds.filter((id) => validIds.has(id)))]
    : null;
  const nextActiveIds = rawActiveIds || requestedActiveIds;
  const allowedSpeakers = new Set([...requestedActiveIds, ...nextActiveIds]);
  const seen = new Set();
  const replies = (Array.isArray(raw?.messages) ? raw.messages : [])
    .slice(0, 2)
    .map((item) => {
      const character = byId.get(item?.characterId);
      const body = formatCharacterText(item?.text, '');
      if (!character || !body || seen.has(character.id) || !allowedSpeakers.has(character.id)) return null;
      seen.add(character.id);
      const outfit = normalizeOutfitUpdate(item?.outfit, character);
      return {
        characterId: character.id,
        text: body,
        emotion: shortEmotion(item?.emotion || character.emotion),
        outfit
      };
    })
    .filter(Boolean);

  if (replies.length === 0) {
    throw new AppError(502, 'The cast missed their cue. Try that beat again.', 'empty_reply');
  }

  const visualPrompt =
    normalizeVisualPrompt(raw?.visualPrompt) ||
    normalizeVisualPrompt(`${story.setting} ${story.mood}. Cinematic, atmospheric, environment-first.`);
  const activeIdSet = new Set(nextActiveIds);
  const presentCharacterIds = Array.isArray(raw?.presentCharacterIds)
    ? [...new Set(raw.presentCharacterIds.filter((id) => validIds.has(id) && activeIdSet.has(id)))].slice(0, 3)
    : nextActiveIds.slice(0, 3);
  const sceneShift = inferSceneShift(raw?.sceneShift, messages);
  const environment = sceneShift === 'new-location' ? '' : multiline(raw?.environment, '', 320);
  const identityLocks = buildIdentityLocks(nextCharacters, presentCharacterIds);

  return {
    narration: stripJsonBleed(multiline(raw?.narration, '', 600)),
    visualPrompt,
    presentCharacterIds,
    environment,
    sceneShift,
    identityLocks,
    activeCharacterIds: nextActiveIds,
    memoryUpdate: normalizeMemoryUpdate(raw?.memoryUpdate),
    castUpdates,
    messages: replies
  };
}

const LOCATION_CHANGE_CUE =
  /\b(?:go(?:es)?|went|walk(?:s|ed)?|step(?:s|ped)?|march(?:es|ed)?|head(?:s|ed)?|leaves?|left|exit(?:s|ed)?|storm(?:s|ed)?|run(?:s|ran)?|drive|drives|drove|travel(?:s|ed)?|arriv(?:e|es|ed)|enter(?:s|ed)?|move(?:s|d)?|cuts? to)\b[^.!?]{0,48}\b(?:outside|outdoors|street|garden|balcony|roof|driveway|car|train|plane|ferry|boat|forest|woods|beach|shore|cliff|another room|next room|hallway|kitchen|bedroom|bathroom|office|building|house|apartment|city|village|town|market|station|airport|bar|club|restaurant|caf[eé]|church|temple|school|hospital)\b/i;

function inferSceneShift(rawShift, messages) {
  const latestUser = [...messages].reverse().find((message) => message.type === 'user');
  const explicitMove = LOCATION_CHANGE_CUE.test(latestUser?.text || '');

  if (rawShift === 'new-location') return 'new-location';
  // A clear "I go outside / we drive to the station" beat always rebuilds the
  // background, even if the director was conservative and said "continue".
  if (explicitMove) return 'new-location';
  if (rawShift === 'continue') return 'continue';
  return 'continue';
}

async function createScenePromptPlan({
  story,
  characters,
  messages,
  activeCharacterIds = characters.map((character) => character.id),
  languageModel = model
}) {
  const activeSet = new Set(activeCharacterIds);
  const castSheet = characters.map((character) => (
    `ID: ${character.id}
Name: ${character.name} (${character.pronouns}, ${character.age}) — ${character.role}
On-stage status: ${activeSet.has(character.id) ? 'ACTIVE ON-STAGE' : 'OFF-SCREEN — do not include in this frame'}
Nationality: ${character.nationality || 'infer from the setting'} · Ethnicity: ${character.ethnicity || 'infer from the setting'}
Immutable visual identity: ${character.appearance}
Current outfit: ${character.outfit}
Current emotion: ${character.emotion}`
  )).join('\n\n');

  const formatMessage = (message) => {
    if (message.type === 'user') return `[You]: ${message.text}`;
    if (message.type === 'narration') return `[Narration]: ${message.text}`;
    const character = characters.find((item) => item.id === message.characterId);
    return `[${character?.name || 'Character'}]: ${message.text}`;
  };

  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].type === 'user') {
      lastUserIndex = index;
      break;
    }
  }

  const beatStart = lastUserIndex === -1 ? Math.max(0, messages.length - 8) : lastUserIndex;
  const latestBeat = messages.slice(beatStart).map(formatMessage).join('\n\n');
  const recentContext = messages.slice(Math.max(0, beatStart - 6), beatStart).map(formatMessage).join('\n\n');
  const isContinuation =
    lastUserIndex >= 0 && /^\.+$/.test((messages[lastUserIndex].text || '').trim());
  const continuationCue = isContinuation
    ? '\nThe player only sent punctuation: show the next visual moment. Do not repeat the previous image composition or the same pose.'
    : '';

  const userPrompt = `STORY
Title: ${story.title}
Genre: ${story.genre}
Era: ${story.era}
Country / region: ${story.country || 'infer from the setting'}
Setting: ${story.setting}
Mood: ${story.mood}
Premise: ${story.premise}
The player's role: ${story.yourRole}
Player identity: ${story.protagonist?.age || '22'} year old ${story.protagonist?.gender || 'man'}, pronouns ${story.protagonist?.pronouns || 'he/him'}, nationality ${story.protagonist?.nationality || 'infer'}, ethnicity ${story.protagonist?.ethnicity || 'infer'}. The player is the camera and is never visible.
Previous image prompt: ${story.visualPrompt || 'none'}

CAST
${castSheet}

RECENT CONTEXT
${recentContext || '(none)'}

LATEST BEAT
${latestBeat}
${continuationCue}

Direct a new 9:16 vertical image prompt of what the player directly sees at eye level for the latest beat, and list the NPC IDs that are physically visible. Return the JSON object now.`;

  const makeRequest = (system) => callVenice({
    system,
    user: userPrompt,
    schemaName: 'personaplay_scene_prompt',
    schema: scenePromptSchema(characters.map((character) => character.id)),
    temperature: 0.72,
    maxTokens: 700,
    languageModel
  });

  let raw;
  try {
    raw = await makeRequest(visualDirectorPrompt);
  } catch (error) {
    if (!isRetryableGenerationError(error)) throw error;
    console.warn(`Retrying scene prompt after ${error.code}.`);
    raw = await makeRequest(
      `${visualDirectorPrompt}\n\nIMPORTANT: Your previous response was incomplete or malformed. Return one complete, valid JSON object.`
    );
  }

  let visualPrompt = stripSelfieCues(multiline(raw?.visualPrompt, '', 900))
    .replace(/["“][^"”]{20,}["”]/g, ' ')
    .replace(/(?:^|\s)['‘][^'’]{25,}['’](?=\s|$)/g, ' ')
    .replace(/([,;:])\s*\./g, '.')
    .replace(/\bthe player,?\s+as the camera,?\s*/gi, 'the frame ')
    .replace(/\bthe player's hands?\b/gi, '')
    .replace(/\bthe player's\b/gi, 'the')
    .replace(/\bthe player\b/gi, 'the frame')
    .replace(/\bcamera\b/gi, 'view')
    .replace(/\s+/g, ' ')
    .trim();

  if (!visualPrompt) {
    throw new AppError(502, 'The scene director could not frame this moment.', 'empty_visual_prompt');
  }

  const validIds = new Set(characters.map((character) => character.id));
  const activeIds = new Set(activeCharacterIds.filter((id) => validIds.has(id)));
  const presentCharacterIds = Array.isArray(raw?.presentCharacterIds)
    ? [...new Set(raw.presentCharacterIds.filter((id) => activeIds.has(id)))].slice(0, 3)
    : [];

  const words = visualPrompt.split(/\s+/);
  const sentences = visualPrompt.match(/[^.!?]+[.!?]+/g) || [];
  let shortened = '';
  for (const sentence of sentences) {
    const candidate = `${shortened} ${sentence}`.trim();
    if (candidate.split(/\s+/).length > 85) break;
    shortened = candidate;
  }
  if (!shortened) {
    shortened = words
      .slice(0, 78)
      .join(' ')
      .replace(/\b(?:the|a|an|of|to|in|on|at|with|and|or|from|into|onto|over|under|near|as|while|that|which|who|whose|his|her|their|its|your|my|our)\s*$/i, '')
      .trim();
  }

  const finalSentences = shortened.split(/(?<=[.!?])\s+/).filter(Boolean);
  while (finalSentences.length > 1) {
    const lastSentence = finalSentences[finalSentences.length - 1].replace(/[.!?]+$/, '').trim();
    if (lastSentence.split(/\s+/).filter(Boolean).length < 4) {
      finalSentences.pop();
    } else {
      break;
    }
  }
  visualPrompt = finalSentences.join(' ').trim().replace(/([,;:])\s*\.$/,'.');
  visualPrompt = visualPrompt.replace(/\s+(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St)\.$/, '');
  if (!/[.!?]$/.test(visualPrompt)) visualPrompt += '.';

  const sceneShift = inferSceneShift(raw?.sceneShift, messages);
  const environment =
    sceneShift === 'new-location' ? '' : multiline(raw?.environment, '', 320);

  return { visualPrompt, presentCharacterIds, environment, sceneShift };
}

function identityLockNames(identityLocks) {
  const names = String(identityLocks || '')
    .split(/\n+/)
    .map((line) => line.split(' — ')[0].replace(/[.:\s]+$/, '').trim())
    .filter(Boolean);
  return [...new Set(names)];
}

function peopleInFrameClause(identityLocks) {
  const names = identityLockNames(identityLocks);
  if (names.length === 0) {
    return 'PEOPLE IN FRAME: none. Show only the environment, light, and objects — no people, no faces, no silhouettes.';
  }
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const count = names.length === 1 ? 'one person' : `${names.length} distinct people`;
  return `PEOPLE IN FRAME: exactly ${count} — ${list}. Each named person appears exactly once. Do not duplicate a character, draw a twin or double, mirror them in a reflection, or add any other person, face, or background figure.`;
}

function compactLockLines(identityLocks, limit = 220) {
  return multiline(identityLocks, '', 3600)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const head = line.split('. AGE LOCK')[0] || line;
      const appearance =
        line.match(/identity \(same face and body in every image\):\s*(.*?)\.\s*WARDROBE LOCK:/i)?.[1] || '';
      const outfit = line.match(/WARDROBE LOCK:\s*(.*?)\.\s*Keep/i)?.[1] || '';
      return clipAtWord([head, appearance, outfit].filter(Boolean).join('. '), limit, '');
    })
    .filter(Boolean)
    .join('\n');
}

function composeSceneImagePrompt(prompt, identityLocks = '', settingContext = '', continuity = {}) {
  const clean = stripSelfieCues(multiline(prompt, '', 1200))
    .replace(
      /\b(painterly|painting|illustration|illustrated|digital art|concept art|watercolor|oil painting|comic|anime|cartoon|cgi|3d render|stylized)\b/gi,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();
  const locks = multiline(identityLocks, '', 3600);
  const setting = multiline(settingContext, '', 300);

  const environment = multiline(continuity?.environment, '', 320);
  const previousPrompt = multiline(continuity?.previousPrompt, '', 600);
  const newLocation = continuity?.sceneShift === 'new-location';
  const backgroundBlock = newLocation
    ? 'BACKGROUND: new location. Build the environment only from the SCENE; do not reuse the previous room, view, or set dressing.'
    : environment
      ? `BACKGROUND CONTINUITY: same place as the previous frame. Keep this location, architecture, light direction, weather, time of day and palette, but choose a fresh view from the player's current position: ${environment}`
      : previousPrompt
        ? `BACKGROUND CONTINUITY: same place as the previous frame. Keep the architecture, light direction, weather, time of day and palette from this reference; ignore its people, poses and actions: ${clipAtWord(previousPrompt, 280, '')}`
        : '';

  const style =
    'Candid documentary film still from the protagonist\'s viewpoint, shot on 35mm from three to four metres back at eye level, wide environmental framing. People are in the midground, framed from head to knees or head to toe, with the room, furniture and architecture filling most of the frame; hands rest naturally on objects or at their sides. Faces are crisp and visible in front or three-quarter view, turned toward each other or the scene around them, gazes off to the side, candid and unposed. Foreground stays empty and unobstructed.';
  const continuityRules =
    'Continuity is mandatory: same face, skin, eyes, hair, body, age and wardrobe in every frame; never de-age, slim, reshape or recolor. Only the people in the identity locks appear — omit anyone else, never duplicate a character, and never add a twin, double, reflection, portrait or extra bystander. Never place one person in two outfits in the same frame; if this beat changes clothes, dress the character once in the new garment. Natural anatomy, realistic microexpressions, believable eyes and hands. Keep every visible character in the midground with hands resting on objects, at their sides, or within the scene; keep the foreground empty of limbs. The protagonist stays out of frame.';
  const tail =
    'Vertical 9:16 film still, environment-first, foreground/midground/background, 35mm, available light, true-to-life texture, shallow depth of field, subtle grain, restrained grade. Looks like a real photograph, not painting, illustration, CGI, anime or 3D render. No text, letters, logos, watermarks, frames or UI.';

  const build = (sceneText, lockText) => [
    style,
    setting ? `SETTING / CULTURAL CONTEXT: ${setting}` : '',
    peopleInFrameClause(lockText),
    lockText
      ? `IDENTITY LOCKS — preserve these exact recurring people (same face shape, skin tone, nationality, ethnicity, eyes, hair, build, height, age and wardrobe colors):\n${lockText}`
      : '',
    backgroundBlock,
    sceneText ? `SCENE:\n${sceneText}` : '',
    continuityRules,
    tail
  ].filter(Boolean).join('\n');

  let lockText = locks;
  let text = build(clean, lockText);
  if (text.length > maxImagePromptLength && locks) {
    lockText = compactLockLines(locks, 320);
    text = build(clean, lockText);
  }
  if (text.length > maxImagePromptLength) {
    const fixed = build('', lockText);
    const room = Math.max(200, maxImagePromptLength - fixed.length);
    text = build(clipAtWord(clean, room, ''), lockText);
  }
  return text;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPngBuffer(buffer) {
  return (
    buffer.length > 8 &&
    buffer[0] === 0x89 &&
    buffer.subarray(1, 4).toString('ascii') === 'PNG'
  );
}

function findRunPodImageValue(value, depth = 0) {
  if (!value || depth > 5) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findRunPodImageValue(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const key of ['image', 'images', 'image_url', 'url', 'base64', 'data', 'output', 'result']) {
      if (value[key] !== undefined) {
        const found = findRunPodImageValue(value[key], depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

async function imageValueToBuffer(value) {
  if (!value) return null;
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  if (/^https?:\/\//i.test(clean)) {
    const response = await fetch(clean, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      throw new AppError(502, 'RunPod returned an image link that could not be downloaded.', 'runpod_image_download');
    }
    return Buffer.from(await response.arrayBuffer());
  }
  if (clean.startsWith('data:image/')) {
    const base64 = clean.slice(clean.indexOf(',') + 1);
    return Buffer.from(base64, 'base64');
  }
  if (clean.length > 1000 && /^[A-Za-z0-9+/=\s]+$/.test(clean)) {
    return Buffer.from(clean, 'base64');
  }
  return null;
}

async function generateRunPodImage(prompt) {
  if (!runpodApiKey) {
    throw new AppError(
      503,
      'The RunPod image model is not configured. Set RUNPOD_API_KEY on the server.',
      'runpod_not_configured'
    );
  }

  const started = Date.now();
  let runResponse;
  try {
    runResponse = await fetch(`${runpodEndpoint}/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${runpodApiKey}`
      },
      body: JSON.stringify({
        input: {
          prompt,
          size: `${imageWidth}*${imageHeight}`,
          strength: 0.8,
          seed: -1,
          output_format: 'png',
          enable_safety_checker: false
        }
      }),
      signal: AbortSignal.timeout(20_000)
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new AppError(504, 'RunPod did not answer in time. Try again.', 'runpod_timeout');
    }
    throw new AppError(502, 'Could not reach RunPod. Try again.', 'runpod_unreachable');
  }

  if (!runResponse.ok) {
    let detail = '';
    try {
      const body = await runResponse.json();
      detail = body?.detail || body?.title || body?.error || '';
    } catch {
      detail = await runResponse.text().catch(() => '');
    }
    console.error('RunPod image API error:', runResponse.status, String(detail).slice(0, 300));
    if (runResponse.status === 401 || runResponse.status === 403) {
      throw new AppError(
        502,
        'RunPod rejected the API key or endpoint permissions. Check RUNPOD_API_KEY and access to the z-image-turbo endpoint.',
        'runpod_auth_error'
      );
    }
    throw new AppError(502, 'RunPod could not start the scene illustration.', 'runpod_start_failed');
  }

  const runData = await runResponse.json().catch(() => null);
  const jobId = runData?.id;
  if (!jobId) {
    throw new AppError(502, 'RunPod did not return a job id.', 'runpod_no_job');
  }

  while (Date.now() - started < runpodTimeoutMs) {
    await wait(1_200);
    let statusResponse;
    const remainingMs = Math.max(2_000, runpodTimeoutMs - (Date.now() - started));
    try {
      statusResponse = await fetch(`${runpodEndpoint}/status/${encodeURIComponent(jobId)}`, {
        headers: { Authorization: `Bearer ${runpodApiKey}` },
        signal: AbortSignal.timeout(Math.min(15_000, remainingMs))
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') continue;
      throw new AppError(502, 'Lost contact with RunPod while painting.', 'runpod_unreachable');
    }

    if (!statusResponse.ok) {
      if (statusResponse.status === 404) continue;
      throw new AppError(502, 'RunPod could not report the image status.', 'runpod_status_failed');
    }

    const statusData = await statusResponse.json().catch(() => null);
    const state = String(statusData?.status || '').toUpperCase();
    if (state === 'COMPLETED') {
      const imageValue = findRunPodImageValue(statusData?.output);
      const buffer = await imageValueToBuffer(imageValue);
      if (!buffer || !isPngBuffer(buffer)) {
        throw new AppError(502, 'RunPod returned an unreadable image.', 'runpod_bad_image');
      }
      console.log(
        `RunPod scene image painted in ${((Date.now() - started) / 1000).toFixed(1)}s (${Math.round(buffer.length / 1024)} KB)`
      );
      return buffer;
    }
    if (['FAILED', 'CANCELLED', 'TIMED_OUT'].includes(state)) {
      const reason = statusData?.error || statusData?.output?.error || 'the worker stopped';
      throw new AppError(502, `RunPod could not paint the scene: ${String(reason).slice(0, 200)}`, 'runpod_failed');
    }
  }

  throw new AppError(
    504,
    'RunPod is still working on this frame. Try again in a moment.',
    'runpod_timeout'
  );
}

function composeVeniceImagePrompt(
  prompt,
  identityLocks = '',
  settingContext = '',
  continuity = {},
  maxLength = 1500
) {
  const style =
    'Candid documentary film still from the protagonist\'s viewpoint, shot on 35mm from three to four metres back at eye level, wide environmental framing. People are in the midground, framed from head to knees or head to toe, with the room, furniture and architecture filling most of the frame; hands rest naturally on objects or at their sides. Faces are crisp and visible in front or three-quarter view, turned toward each other or the scene around them, gazes off to the side, candid and unposed. Foreground empty and unobstructed, natural skin, no text or watermark.';
  const clean = stripSelfieCues(multiline(prompt, '', 1200))
    .replace(
      /\b(painterly|painting|illustration|illustrated|digital art|concept art|watercolor|oil painting|comic|anime|cartoon|cgi|3d render|stylized)\b/gi,
      ''
    )
    // The planner often repeats the style header; the model only needs it once.
    .replace(
      /^(?:vertical\s+)?9:16\s+(?:photorealistic|hyper-?realistic)\s+(?:film still|photograph|photo)[,:]?\s*/i,
      ''
    )
    .replace(
      /^(?:low|high|wide|medium|full|close[- ]up|establishing|over[- ]the[- ]shoulder)\s+(?:wide|medium(?:[- ]wide)?|full|close[- ]up)?\s*shot(?:\s+from[^,:]+)?[,:]?\s*/i,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();

  // Z-Image follows visible description, not a cast dossier. Keep the final
  // prompt visual-only: no character names, story dates, duplicate policies,
  // or old continuity prompts that can reintroduce an earlier outfit.
  const lockLines = multiline(identityLocks, '', 3600)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const identityHead = line.split('. AGE LOCK')[0] || line;
      const name = identityHead.split(' — ')[0].trim();
      const details = identityHead.slice(name.length).replace(/^\s*—\s*/, '').trim();
      const appearance =
        line.match(/identity \(same face and body in every image\): (.*?)\. WARDROBE LOCK:/i)?.[1] || '';
      const outfit = line.match(/WARDROBE LOCK: (.*?)\. Keep/i)?.[1] || '';
      const pronoun = details.match(/\b(she\/her|he\/him|they\/them)\b/i)?.[1]?.toLowerCase() || '';
      const noun = pronoun === 'she/her' ? 'woman' : pronoun === 'he/him' ? 'man' : 'person';
      const rawAge = details.split(',')[0].trim();
      const age = rawAge && !/^(?:unknown|ageless|n\/a|-)$/i.test(rawAge) ? rawAge : '';
      const subject = `A ${noun}.${age ? ` Age: ${age}.` : ''}${outfit ? ` Wardrobe: ${outfit}.` : ''}`;
      return { name, noun, appearance, subject };
    })
    .filter(Boolean);

  let scene = clean;
  for (const character of lockLines) {
    if (character.name) scene = scene.split(character.name).join(`the ${character.noun}`);
  }
  // Do not name an off-frame player: Z-Image has no way to render that person.
  scene = scene.replace(
    /\b(?:at|toward|towards|to)\s+[A-Z][\p{L}'’-]+(?:\s+[A-Z][\p{L}'’-]+){0,3}\s+off-frame\b/gu,
    'off-frame'
  );

  const available = Math.max(260, maxLength - style.length - 12);
  const sceneTarget = Math.min(
    scene.length,
    Math.floor(available * (lockLines.length <= 1 ? 0.4 : 0.45))
  );
  const subjectCap = Math.max(100, available - sceneTarget);
  const perCharacter = lockLines.length
    ? Math.max(90, Math.floor(subjectCap / lockLines.length))
    : 0;
  const subjectTexts = lockLines
    .map(({ subject, appearance }) => {
      if (!appearance) return clipAtClause(subject, perCharacter, '');
      const separator = ' Appearance: ';
      const remaining = perCharacter - subject.length - separator.length;
      if (remaining < 30) return clipAtClause(subject, perCharacter, '');
      const look = clipAtClause(appearance, remaining, '');
      if (!look) return clipAtClause(subject, perCharacter, '');
      return `${subject}${separator}${look}`.replace(/[.\s]+$/, '') + '.';
    })
    .filter(Boolean)
    ;
  const subjectBlock = subjectTexts.join('\n');

  const sceneBudget = Math.max(
    80,
    maxLength - style.length - subjectBlock.length - 2 - 'Scene: '.length
  );
  const sceneText = clipAtClause(scene, sceneBudget, '');
  const text = [style, subjectBlock, `Scene: ${sceneText}`]
    .filter(Boolean)
    .join('\n');

  if (text.length <= maxLength) return text;

  // Last resort: keep the subject/wardrobe line and shorten only the scene.
  const overflow = text.length - maxLength;
  const shorterScene = clipAtClause(sceneText, Math.max(80, sceneText.length - overflow - 2), '');
  return [style, subjectBlock, `Scene: ${shorterScene}`]
    .filter(Boolean)
    .join('\n')
    .slice(0, maxLength);
}

async function generateVeniceImage(prompt, imageModel = imageModelIds.venice) {
  if (!apiKey) {
    throw new AppError(
      500,
      'The Venice API key is missing. Set VENICE_API_KEY in .env.local locally or in your deployment environment variables.',
      'missing_api_key'
    );
  }

  const started = Date.now();
  const isNative =
    imageModel === imageModelIds.veniceKrea || imageModel === imageModelIds.veniceChroma;
  const endpoint = isNative ? veniceNativeImageApiUrl : veniceImageApiUrl;
  const requestBody =
    imageModel === imageModelIds.veniceKrea
      ? {
          model: 'krea-2-turbo',
          prompt,
          aspect_ratio: '9:16',
          resolution: '1K',
          format: 'png'
        }
      : imageModel === imageModelIds.veniceChroma
        ? {
            model: 'chroma',
            prompt,
            // Chroma's 9:16 canvas is capped at 1280px per side. It returns
            // its own 9:16 frame, which is resized to the app frame below.
            width: Math.min(1280, imageWidth),
            height: Math.min(1280, imageHeight),
            format: 'png'
          }
        : {
            model: veniceImageModel,
            prompt,
            // Venice exposes a fixed size enum. 1024x1792 is the closest portrait
            // source; we crop/scale it to the app's exact 9:16 frame below.
            size: '1024x1792',
            response_format: 'b64_json'
          };
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(sceneImageTimeoutMs)
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new AppError(504, 'Venice took too long to paint the scene. Try again.', 'venice_image_timeout');
    }
    throw new AppError(502, 'Could not reach the Venice image service. Try again.', 'venice_image_unreachable');
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new AppError(502, 'Venice returned an unreadable image response.', 'venice_image_bad_response');
  }

  if (!response.ok) {
    const detail = data?.error?.message || data?.error || data?.details || '';
    console.error('Venice image API error:', response.status, String(detail).slice(0, 300));
    if (response.status === 401 || response.status === 403) {
      throw new AppError(502, 'Venice rejected the API key for image generation.', 'venice_image_auth_error');
    }
    if (response.status === 402) {
      throw new AppError(
        502,
        'Venice has reached this API key\'s configured USD spending limit for image generation. Raise the limit or use another image provider.',
        'venice_image_spend_limit'
      );
    }
    throw new AppError(502, 'Venice could not paint the scene.', 'venice_image_failed');
  }

  const images = Array.isArray(data?.images) ? data.images : [];
  const first = data?.data?.[0] || images[0] || null;
  const b64 =
    typeof images[0] === 'string' ? images[0] : first?.b64_json || data?.b64_json || '';
  if (!b64) {
    throw new AppError(502, 'Venice returned no image data.', 'venice_image_empty');
  }

  const source = Buffer.from(b64, 'base64');
  if (!isPngBuffer(source)) {
    throw new AppError(502, 'Venice returned an unreadable image.', 'venice_image_bad_image');
  }

  let buffer;
  try {
    // The API only accepts a 4:7 portrait size. Resize with a center crop to
    // the exact 9:16 720x1280 frame used everywhere else in PersonaPlay.
    buffer = await sharp(source)
      .resize(imageWidth, imageHeight, { fit: 'cover', position: 'centre' })
      .png()
      .toBuffer();
  } catch (error) {
    console.error('Venice image resize failed:', error?.message || error);
    throw new AppError(502, 'Venice returned an image that could not be framed.', 'venice_image_transform');
  }

  if (!isPngBuffer(buffer)) {
    throw new AppError(502, 'Venice returned an unreadable image.', 'venice_image_bad_image');
  }

  console.log(
    `Venice scene image painted in ${((Date.now() - started) / 1000).toFixed(1)}s (${Math.round(buffer.length / 1024)} KB)`
  );
  return buffer;
}

async function generateKieImage(prompt) {
  if (!kieApiKey) {
    throw new AppError(
      503,
      'The Kie.ai image provider is not configured. Set KIE_API_KEY on the server.',
      'kie_not_configured'
    );
  }

  const started = Date.now();
  let createResponse;
  try {
    createResponse = await fetch(`${kieApiUrl}/jobs/createTask`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kieApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: kieModel,
        callBackUrl: kieCallbackUrl,
        input: {
          prompt,
          aspect_ratio: '9:16',
          nsfw_checker: false
        }
      }),
      signal: AbortSignal.timeout(20_000)
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new AppError(504, 'Kie.ai did not answer in time. Try again.', 'kie_timeout');
    }
    throw new AppError(502, 'Could not reach Kie.ai. Try again.', 'kie_unreachable');
  }

  let createData;
  try {
    createData = await createResponse.json();
  } catch {
    throw new AppError(502, 'Kie.ai returned an unreadable response.', 'kie_bad_response');
  }

  if ([401, 403].includes(createResponse.status) || [401, 403].includes(createData?.code)) {
    throw new AppError(502, 'Kie.ai rejected the API key.', 'kie_auth_error');
  }
  if (createResponse.ok === false || createData?.code !== 200) {
    const reason = createData?.msg || createData?.message || 'the task was rejected';
    console.error('Kie.ai createTask error:', createResponse.status, createData?.code, String(reason).slice(0, 200));
    throw new AppError(502, `Kie.ai could not start the scene: ${String(reason).slice(0, 160)}`, 'kie_start_failed');
  }

  const taskId = createData?.data?.taskId;
  if (!taskId) {
    throw new AppError(502, 'Kie.ai did not return a task id.', 'kie_no_task');
  }

  while (Date.now() - started < kieTimeoutMs) {
    await wait(1_000);
    let statusResponse;
    try {
      statusResponse = await fetch(
        `${kieApiUrl}/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
        {
          headers: { Authorization: `Bearer ${kieApiKey}` },
          signal: AbortSignal.timeout(
            Math.min(15_000, Math.max(2_000, kieTimeoutMs - (Date.now() - started)))
          )
        }
      );
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') continue;
      throw new AppError(502, 'Lost contact with Kie.ai while painting.', 'kie_unreachable');
    }

    if (!statusResponse.ok) {
      if (statusResponse.status === 404) continue;
      throw new AppError(502, 'Kie.ai could not report the image status.', 'kie_status_failed');
    }

    const statusData = await statusResponse.json().catch(() => null);
    const state = String(statusData?.data?.state || '').toLowerCase();
    if (state === 'success') {
      let result = statusData?.data?.response;
      if (!result && statusData?.data?.resultJson) {
        try {
          result = JSON.parse(statusData.data.resultJson);
        } catch {
          result = null;
        }
      }
      const resultUrl = result?.resultUrls?.[0];
      if (!resultUrl) {
        throw new AppError(502, 'Kie.ai returned no image URL.', 'kie_empty_result');
      }

      let imageResponse;
      try {
        imageResponse = await fetch(resultUrl, { signal: AbortSignal.timeout(20_000) });
      } catch {
        throw new AppError(502, 'Could not download the Kie.ai image.', 'kie_download');
      }
      if (!imageResponse.ok) {
        throw new AppError(502, 'Could not download the Kie.ai image.', 'kie_download');
      }
      const source = Buffer.from(await imageResponse.arrayBuffer());
      let buffer;
      try {
        const metadata = await sharp(source).metadata();
        buffer =
          metadata.width === imageWidth && metadata.height === imageHeight
            ? source
            : await sharp(source)
                .resize(imageWidth, imageHeight, { fit: 'cover', position: 'centre' })
                .png()
                .toBuffer();
      } catch {
        throw new AppError(502, 'Kie.ai returned an unreadable image.', 'kie_bad_image');
      }
      if (!isPngBuffer(buffer)) {
        throw new AppError(502, 'Kie.ai returned an unreadable image.', 'kie_bad_image');
      }

      console.log(
        `Kie.ai scene image painted in ${((Date.now() - started) / 1000).toFixed(1)}s (${Math.round(buffer.length / 1024)} KB)`
      );
      return buffer;
    }

    if (['fail', 'failed', 'failure', 'error'].includes(state)) {
      const reason = statusData?.data?.failMsg || 'the worker stopped';
      throw new AppError(502, `Kie.ai could not paint the scene: ${String(reason).slice(0, 160)}`, 'kie_failed');
    }
  }

  throw new AppError(504, 'Kie.ai is still working on this frame. Try again in a moment.', 'kie_timeout');
}

async function generateModalImage(prompt) {
  const body = JSON.stringify({
    prompt,
    width: imageWidth,
    height: imageHeight,
    steps: imageSteps
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const started = Date.now();
    let response;

    try {
      response = await fetch(imageApiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(sceneImageTimeoutMs)
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new AppError(504, 'The scene illustration took too long to paint.', 'image_timeout');
      }
      if (attempt === 0) {
        console.warn('Scene image service unreachable; retrying once.');
        await wait(900);
        continue;
      }
      throw new AppError(502, 'Could not reach the scene illustrator.', 'image_unreachable');
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      console.error('Scene image API error:', response.status, detail.slice(0, 300));
      if (response.status >= 500 && attempt === 0) {
        await wait(900);
        continue;
      }
      throw new AppError(502, 'The scene illustration could not be painted.', 'image_generation_failed');
    }

    const contentType = response.headers.get('content-type') || '';
    const buffer = Buffer.from(await response.arrayBuffer());
    const hasPngSignature =
      buffer.length > 8 &&
      buffer[0] === 0x89 &&
      buffer.subarray(1, 4).toString('ascii') === 'PNG';

    if (!contentType.startsWith('image/') || !hasPngSignature) {
      console.error('Scene image API returned unexpected content:', contentType, buffer.length);
      throw new AppError(502, 'The scene illustrator returned an unreadable image.', 'image_bad_response');
    }

    console.log(
      `Scene image painted in ${((Date.now() - started) / 1000).toFixed(1)}s (${Math.round(buffer.length / 1024)} KB)`
    );
    return buffer;
  }

  throw new AppError(502, 'The scene illustration could not be painted.', 'image_generation_failed');
}

async function getSceneImage(
  prompt,
  identityLocks = '',
  settingContext = '',
  imageModel = imageModelIds.modal,
  continuity = {}
) {
  const started = Date.now();
  const composed =
    imageModel === imageModelIds.kie
      ? composeVeniceImagePrompt(prompt, identityLocks, settingContext, continuity, 1000)
      : imageModel === imageModelIds.venice
        ? composeVeniceImagePrompt(prompt, identityLocks, settingContext, continuity, 1500)
        : imageModel === imageModelIds.veniceKrea
          ? composeVeniceImagePrompt(prompt, identityLocks, settingContext, continuity, 5000)
          : imageModel === imageModelIds.veniceChroma
            ? composeVeniceImagePrompt(prompt, identityLocks, settingContext, continuity, 7500)
            : composeSceneImagePrompt(prompt, identityLocks, settingContext, continuity);
  const cacheKey = createHash('sha256')
    .update(`${imageModel}:${imageWidth}x${imageHeight}:${imageSteps}:${composed}`)
    .digest('hex');
  const cachePath = path.join(sceneCacheDir, `${cacheKey}.png`);

  try {
    const buffer = await readFile(cachePath);
    return {
      buffer,
      cacheKey,
      cached: true,
      composedPrompt: composed,
      imageModel,
      durationMs: Date.now() - started
    };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('Could not read scene image cache:', error?.message || error);
    }
  }

  const inflight = sceneImageInflight.get(cacheKey);
  if (inflight) {
    return {
      buffer: await inflight,
      cacheKey,
      cached: false,
      composedPrompt: composed,
      imageModel,
      durationMs: Date.now() - started
    };
  }

  const generation = (async () => {
    const buffer =
      imageModel === imageModelIds.kie
        ? await generateKieImage(composed)
        : imageModel === imageModelIds.runpod
          ? await generateRunPodImage(composed)
          : isVeniceImageModel(imageModel)
            ? await generateVeniceImage(composed, imageModel)
            : await generateModalImage(composed);
    try {
      await mkdir(sceneCacheDir, { recursive: true });
      await writeFile(cachePath, buffer);
    } catch (error) {
      console.warn('Could not cache scene image:', error?.message || error);
    }
    return buffer;
  })();

  sceneImageInflight.set(cacheKey, generation);
  try {
    return {
      buffer: await generation,
      cacheKey,
      cached: false,
      composedPrompt: composed,
      imageModel,
      durationMs: Date.now() - started
    };
  } finally {
    sceneImageInflight.delete(cacheKey);
  }
}

export function getHealthPayload() {
  return {
    ok: true,
    model,
    connected: Boolean(apiKey),
    languageModels: languageModelIds,
    image: {
      width: imageWidth,
      height: imageHeight,
      steps: imageSteps,
      models: [
        imageModelIds.modal,
        imageModelIds.runpod,
        imageModelIds.venice,
        imageModelIds.veniceKrea,
        imageModelIds.veniceChroma,
        imageModelIds.kie
      ],
      timeoutMs: sceneImageTimeoutMs,
      kieTimeoutMs,
      runpodConfigured: Boolean(runpodApiKey),
      kieConfigured: Boolean(kieApiKey)
    }
  };
}

export async function createStoryResponse(body) {
  if (typeof body?.prompt !== 'string') {
    throw new AppError(400, 'Tell us a little about the story first.', 'missing_prompt');
  }
  const prompt = body.prompt.trim();
  if (prompt.length < 12) {
    throw new AppError(400, 'Give the story a little more to go on — at least a sentence.', 'prompt_too_short');
  }
  if (prompt.length > maxPromptLength) {
    throw new AppError(400, `Keep the blueprint under ${maxPromptLength} characters.`, 'prompt_too_long');
  }

  const languageModel = normalizeLanguageModel(body?.languageModel);
  const result = await createStory(prompt, languageModel);
  return { ...result, meta: { model: languageModel } };
}

export async function createReplyResponse(body) {
  const story = body?.story;
  if (!story || typeof story !== 'object') {
    throw new AppError(400, 'The story context is missing.', 'invalid_story');
  }
  if (!Array.isArray(body?.messages) || typeof story.premise !== 'string') {
    throw new AppError(400, 'The story context is malformed.', 'invalid_story');
  }

  const characters = validateCharacterPayload(body.characters);
  const messages = validateMessages(body.messages, characters);
  if (messages.length === 0 || messages[messages.length - 1]?.type !== 'user') {
    throw new AppError(400, 'Your latest message is missing.', 'invalid_messages');
  }

  const safeStory = {
    title: text(story.title, 'An Untitled Story', 90),
    genre: text(story.genre, 'Speculative drama', 50),
    era: text(story.era, 'Somewhere out of time', 80),
    country: text(story.country, '', 90),
    language: text(story.language, 'English', 60),
    setting: multiline(story.setting, 'An unfamiliar room.', 600),
    mood: text(story.mood, 'Charged', 100),
    premise: multiline(story.premise, 'Something is about to change.', 700),
    yourRole: multiline(story.yourRole, 'You are a newcomer here.', 500),
    protagonist: {
      age: text(story.protagonist?.age, '22', 30),
      gender: text(story.protagonist?.gender, 'man', 40),
      pronouns: text(story.protagonist?.pronouns, 'he/him', 30),
      nationality: text(story.protagonist?.nationality, '', 60),
      ethnicity: text(story.protagonist?.ethnicity, '', 60),
      appearance: text(story.protagonist?.appearance, 'A 22-year-old man with a quiet, watchful presence.', 500)
    },
    visualPrompt: multiline(story.visualPrompt, '', 900)
  };

  const languageModel = normalizeLanguageModel(body?.languageModel);
  const memory = normalizeMemoryBank(body?.memory, characters);
  const activeCharacterIds = Array.isArray(body?.activeCharacterIds)
    ? [...new Set(body.activeCharacterIds.filter((id) => characters.some((character) => character.id === id)))]
    : characters.map((character) => character.id);
  const result = await createReply({
    story: safeStory,
    characters,
    messages,
    activeCharacterIds,
    languageModel,
    memory
  });
  return { ...result, meta: { model: languageModel } };
}

export async function createScenePromptResponse(body) {
  const story = body?.story;
  if (!story || typeof story !== 'object') {
    throw new AppError(400, 'The story context is missing.', 'invalid_story');
  }
  if (!Array.isArray(body?.messages) || typeof story.premise !== 'string') {
    throw new AppError(400, 'The scene context is malformed.', 'invalid_scene_context');
  }

  const characters = validateCharacterPayload(body.characters);
  const messages = validateMessages(body.messages, characters);
  if (messages.length === 0) {
    throw new AppError(400, 'There is no scene to illustrate yet.', 'invalid_messages');
  }

  const safeStory = {
    title: text(story.title, 'An Untitled Story', 90),
    genre: text(story.genre, 'Speculative drama', 50),
    era: text(story.era, 'Somewhere out of time', 80),
    country: text(story.country, '', 90),
    setting: multiline(story.setting, 'An unfamiliar room.', 600),
    mood: text(story.mood, 'Charged', 100),
    premise: multiline(story.premise, 'Something is about to change.', 700),
    yourRole: multiline(story.yourRole, 'You are a newcomer here.', 500),
    protagonist: {
      age: text(story.protagonist?.age, '22', 30),
      gender: text(story.protagonist?.gender, 'man', 40),
      pronouns: text(story.protagonist?.pronouns, 'he/him', 30),
      nationality: text(story.protagonist?.nationality, '', 60),
      ethnicity: text(story.protagonist?.ethnicity, '', 60),
      appearance: text(story.protagonist?.appearance, 'A 22-year-old man with a quiet, watchful presence.', 500)
    },
    visualPrompt: multiline(story.visualPrompt, '', 900)
  };

  const languageModel = normalizeLanguageModel(body?.languageModel);
  const started = Date.now();
  const activeCharacterIds = Array.isArray(body?.activeCharacterIds)
    ? [...new Set(body.activeCharacterIds.filter((id) => characters.some((character) => character.id === id)))]
    : characters.map((character) => character.id);
  const plan = await createScenePromptPlan({
    story: safeStory,
    characters,
    messages,
    activeCharacterIds,
    languageModel
  });
  const durationMs = Date.now() - started;
  const identityLocks = buildIdentityLocks(characters, plan.presentCharacterIds);
  console.log(`Scene prompt directed in ${(durationMs / 1000).toFixed(1)}s.`);
  return {
    visualPrompt: plan.visualPrompt,
    presentCharacterIds: plan.presentCharacterIds,
    environment: plan.environment,
    sceneShift: plan.sceneShift,
    identityLocks,
    meta: {
      model: languageModel,
      durationMs
    }
  };
}

export async function createSceneImageResponse(body) {
  if (typeof body?.prompt !== 'string') {
    throw new AppError(400, 'A scene description is required.', 'missing_image_prompt');
  }
  const prompt = body.prompt.trim();
  if (prompt.length < 8) {
    throw new AppError(400, 'The scene description is too short to paint.', 'image_prompt_too_short');
  }
  if (prompt.length > 1600) {
    throw new AppError(400, 'The scene description is too long.', 'image_prompt_too_long');
  }

  const identityLocks =
    typeof body?.identityLocks === 'string'
      ? body.identityLocks.trim().slice(0, 3600)
      : Array.isArray(body?.identityLocks)
        ? body.identityLocks.filter((value) => typeof value === 'string').join('\n').slice(0, 3600)
        : '';
  const settingContext = multiline(body?.settingContext, '', 300);
  const imageModel = normalizeImageModel(body?.imageModel);
  const sceneShift = body?.sceneShift === 'new-location' ? 'new-location' : 'continue';
  const continuity = {
    sceneShift,
    environment: sceneShift === 'new-location' ? '' : multiline(body?.environment, '', 320),
    previousPrompt: multiline(body?.previousPrompt, '', 600)
  };

  const { buffer, cacheKey, cached, composedPrompt, durationMs } = await getSceneImage(
    prompt,
    identityLocks,
    settingContext,
    imageModel,
    continuity
  );
  return {
    buffer,
    headers: {
      'Content-Type': 'image/png',
      'Content-Length': String(buffer.length),
      'Cache-Control': 'private, max-age=86400',
      'X-Scene-Cache': cached ? 'hit' : 'miss',
      'X-Scene-Image-Id': cacheKey.slice(0, 16),
      'X-Scene-Width': String(imageWidth),
      'X-Scene-Height': String(imageHeight),
      'X-Scene-Steps': String(imageSteps),
      'X-Scene-Duration-Ms': String(durationMs),
      'X-Scene-Model': imageModel,
      'X-Scene-Shift': sceneShift,
      'X-Scene-Prompt': encodeURIComponent(composedPrompt)
    }
  };
}

const languageAssistSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    result: {
      type: 'string',
      description: 'The completed translation/explanation or the rewritten reply. Plain text only.'
    }
  },
  required: ['result']
};

export async function createLanguageAssistResponse(body) {
  const action = body?.action;
  if (!['translate', 'refine'].includes(action)) {
    throw new AppError(400, 'Choose translate or refine.', 'invalid_assist_action');
  }
  const source = multiline(body?.text, '', 4000);
  if (!source) {
    throw new AppError(400, 'Select some text or write a reply first.', 'missing_assist_text');
  }

  const languageModel = normalizeLanguageModel(body?.languageModel);
  const system =
    action === 'translate'
      ? `You are a native Bengali language explainer. Explain the meaning of the user's selected text in natural, idiomatic Bengali (বাংলা), the way a native Bengali speaker would actually explain it — not a word-for-word gloss and not merely a translation.

If the text is English or Hinglish, explain its meaning in Bengali. If it is already Bengali, explain its sense and nuance in Bengali. Preserve the core meaning, tone, idiom, slang, emotional shade, and implied intent. Write one or two short Bengali sentences — a maximum of 35 Bengali words in total. Give only the core meaning and tone. Do not explain every word, list synonyms, or add examples. Output only the Bengali explanation: no English preamble, no quotes, no label, no JSON braces.`
      : `You are a precise American English editor for a roleplay participant's reply. Rewrite the user's text in natural, conversational American English — US spelling, US idiom and rhythm, not British English.

Preserve the original meaning, intent, tone, level of detail, names, every parenthetical action or thought, and any existing emojis. Do not add new events, answers, or content. Keep the same general length and formatting, including parentheses and quotation marks. Output only the rewritten reply: no preamble, no quotes around the whole answer, no label, no JSON braces.`;

  const raw = await callVenice({
    system,
    user: `TEXT:\n"""\n${source}\n"""\n\nReturn the result in the required JSON shape.`,
    schemaName: 'personaplay_language_assist',
    schema: languageAssistSchema,
    temperature: action === 'translate' ? 0.35 : 0.3,
    maxTokens: action === 'translate' ? 700 : 1400,
    languageModel
  });

  const rawResult = stripJsonBleed(multiline(raw?.result, '', 4000));
  const result =
    action === 'translate' ? clipAtClause(rawResult, 700, rawResult) : rawResult;
  if (!result) {
    throw new AppError(502, 'The language assistant returned an empty result. Try again.', 'empty_assist_result');
  }
  return { action, result, meta: { model: languageModel } };
}

export async function createMemoryResponse(body) {
  const characters = validateCharacterPayload(body?.characters);
  const messages = validateMessages(body?.messages, characters);
  const previous = normalizeMemoryBank(body?.memory, characters);
  const languageModel = normalizeLanguageModel(body?.languageModel);
  if (messages.length === 0) {
    return { bank: previous, meta: { model: languageModel } };
  }

  const story = body?.story || {};
  const castDetails = characters
    .map((character) => (
      `- ${character.name}: ${character.gender || genderFromPronouns(character.pronouns)}, ${character.age}, ${character.pronouns}; ${character.role}; memory strength ${character.memoryStrength}/5`
    ))
    .join('\n');
  const archive = messages.map((message) => {
    if (message.type === 'user') return `[You]: ${message.text}`;
    if (message.type === 'narration') return `[Narration]: ${message.text}`;
    const character = characters.find((item) => item.id === message.characterId);
    return `[${character?.name || 'Character'}]: ${message.text}`;
  }).join('\n\n');

  const system = `You compact the plain-language memory bank for PersonaPlay, an immersive roleplay. You receive the existing memory bank, canonical cast details, and a batch of older transcript events being archived. Rewrite the memory bank as plain, natural-language notes without losing useful continuity.

Rules:
- Plain text only: short sentences or simple hyphen lines. Never output JSON, field names, labels, markdown tables, or code fences.
- Preserve durable facts that matter later: promises, secrets revealed, injuries, key objects, relationships, locations, time jumps, wardrobe changes, unresolved intentions, and emotional turning points. Drop trivial small talk.
- Keep canonical facts (name, gender, age, pronouns, nationality, ethnicity) in the cast details section; do not duplicate them unless a story event explicitly changed them.
- Merge duplicates and contradictions; newer events win. Never invent facts. Keep the facts each character would plausibly remember, respecting lower memory strength as hazier and less detailed.
- Stay concise: at most about 350 words. Return only the JSON object with the updated bank string.`;

  const userPrompt = `STORY
Title: ${text(story.title, 'An Untitled Story', 90)}
Setting: ${multiline(story.setting, 'An unfamiliar room.', 400)}
Premise: ${multiline(story.premise, 'Something is about to change.', 500)}

CAST DETAILS
${castDetails}

EXISTING MEMORY BANK
${previous || '(none recorded yet)'}

ARCHIVED EVENTS
${archive}

Return the compacted plain-language memory bank now.`;

  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      bank: {
        type: 'string',
        description: 'Compacted plain-language memory bank. Plain sentences or hyphen lines only; no JSON, no markdown headings, no labels. At most about 350 words.'
      }
    },
    required: ['bank']
  };

  const started = Date.now();
  const raw = await callVenice({
    system,
    user: userPrompt,
    schemaName: 'personaplay_memory_bank',
    schema,
    temperature: 0.2,
    maxTokens: 1400,
    languageModel
  });

  const bank = multiline(raw?.bank, '', 6000)
    .replace(/\r/g, '')
    .replace(/^```(?:\w+)?|```$/g, '')
    .trim();
  return {
    bank: bank || previous,
    meta: { model: languageModel, durationMs: Date.now() - started }
  };
}

export function toHttpError(error) {
  if (error?.type === 'entity.parse.failed') {
    return {
      status: 400,
      body: { error: { message: 'That request could not be read.', code: 'invalid_json' } }
    };
  }

  const status = Number.isInteger(error?.status) ? error.status : 500;
  if (status >= 500) {
    console.error(error);
  }
  return {
    status,
    body: {
      error: {
        message: error?.message || 'Something went wrong. Please try again.',
        code: error?.code || 'server_error'
      }
    }
  };
}
