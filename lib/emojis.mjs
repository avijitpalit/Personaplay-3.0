// Cast replies use only facial-expression emojis. Object, food, hand, heart
// and symbol emojis are not part of an emotion vocabulary for the cast.
const FACE_EMOJIS = [
  '😀', '😃', '😄', '😁', '😆', '😅', '😂', '🤣', '😊', '😇', '🙂', '🙃', '😉', '😌', '😍',
  '🥰', '😘', '😗', '😙', '😚', '😋', '😛', '😝', '😜', '🤪', '🤨', '🧐', '🤓', '😎', '🥳',
  '🥺', '😏', '😒', '😞', '😔', '😟', '😕', '🙁', '☹️', '😣', '😖', '😫', '😩', '😢', '😭',
  '😤', '😠', '😡', '🤬', '🤯', '😳', '🥵', '🥶', '😱', '😨', '😰', '😥', '😓', '🤗', '🤔',
  '😐', '😑', '😶', '🙄', '😬', '🤥', '😴', '😪', '😷', '🤒', '🤕', '🤢', '🤮', '🤧', '🥴',
  '😵', '🤠', '🤡', '🥹', '🥲', '🫠', '🫢', '🫣', '🫡', '🤩', '🤭', '🤫', '😮', '😯', '😲',
  '😦', '😧', '😈', '👿'
];

const normalizeKey = (emoji) => emoji.replace(/\uFE0F/g, '');
const FACE_KEYS = new Set(FACE_EMOJIS.map(normalizeKey));
const EMOJI_SEQUENCE =
  /\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*/gu;

export function faceEmojiOnly(value) {
  return String(value || '')
    .replace(EMOJI_SEQUENCE, (emoji) => (FACE_KEYS.has(normalizeKey(emoji)) ? emoji : ''))
    .replace(/\u200D/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trimEnd();
}
