export const IMAGE_MODELS = [
  {
    id: 'modal-z-image-turbo',
    label: 'Z-Image-Turbo · Modal',
    provider: 'Modal',
    description: 'The current fast endpoint. 9-step photoreal render at 720×1280.'
  },
  {
    id: 'runpod-z-image-turbo',
    label: 'Z-Image-Turbo · RunPod',
    provider: 'RunPod',
    description: 'Alternate serverless endpoint with the same Z-Image-Turbo model. Queued jobs can take longer.'
  },
  {
    id: 'venice-z-image-turbo',
    label: 'Z-Image-Turbo · Venice AI',
    provider: 'Venice',
    description: 'Venice-hosted Z-Image-Turbo. Venice returns a portrait frame that is cropped to the app’s exact 9:16 720×1280 output.'
  },
  {
    id: 'venice-krea-2-turbo',
    label: 'Venice - Krea 2 Turbo',
    provider: 'Venice',
    description: 'Venice-hosted Krea 2 Turbo. Generates at 9:16 with 1K resolution; the frame is resized to the app’s 720×1280 output.'
  },
  {
    id: 'venice-chroma',
    label: 'Venice - Chroma',
    provider: 'Venice',
    description: 'Venice-hosted Chroma. Generates a 9:16 frame, then resized to the app’s 720×1280 output.'
  },
  {
    id: 'kie-z-image',
    label: 'Z-Image · Kie.ai',
    provider: 'Kie.ai',
    description: 'Kie.ai Z-Image jobs. Uses 9:16 output with the NSFW checker disabled; queued jobs can take longer.'
  },
  {
    id: 'kie-minimax-h3-image',
    label: 'Minimax H3 Image - Kie',
    provider: 'Kie.ai',
    description: 'Kie.ai MiniMax H3 Image jobs at 9:16 in 1K, with prompt expansion off. Slower than Z-Image; resized to 720×1280.'
  },
  {
    id: 'kie-minimax-h3-image-2k',
    label: 'Minimax H3 Image 2K - Kie',
    provider: 'Kie.ai',
    description: 'The same Kie.ai MiniMax H3 Image endpoint at 2K, with prompt expansion off. Higher detail before resizing to 720×1280.'
  },
  {
    id: 'kie-minimax-h3-image-edit',
    label: 'Minimax H3 Image Edit - Kie',
    provider: 'Kie.ai',
    description: 'Kie.ai MiniMax H3 Image Edit at 9:16 in 1K. Upload a reference image; the scene prompt edits it as <Picture 1>. Prompt expansion is off.',
    requiresReferenceImage: true
  }
];

export const DEFAULT_IMAGE_MODEL = IMAGE_MODELS[0].id;
const STORAGE_KEY = 'personaplay.image-model.v1';
const REFERENCE_STORAGE_KEY = 'personaplay.image-reference.v1';

export function imageModelNeedsReference(id) {
  return Boolean(getImageModel(id).requiresReferenceImage);
}

export function loadReferenceImage() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(REFERENCE_STORAGE_KEY) || 'null');
    if (stored && typeof stored.url === 'string' && /^https?:\/\//i.test(stored.url)) {
      return {
        url: stored.url,
        name: typeof stored.name === 'string' ? stored.name : ''
      };
    }
  } catch {
    // Ignore unreadable stored state.
  }
  return { url: '', name: '' };
}

export function saveReferenceImage(reference) {
  try {
    if (reference?.url) {
      window.localStorage.setItem(
        REFERENCE_STORAGE_KEY,
        JSON.stringify({ url: reference.url, name: reference.name || '' })
      );
    } else {
      window.localStorage.removeItem(REFERENCE_STORAGE_KEY);
    }
  } catch {
    // Preference persistence is best-effort.
  }
}

export function getImageModel(id) {
  return IMAGE_MODELS.find((model) => model.id === id) || IMAGE_MODELS[0];
}

export function loadImageModel() {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return IMAGE_MODELS.some((model) => model.id === stored) ? stored : DEFAULT_IMAGE_MODEL;
  } catch {
    return DEFAULT_IMAGE_MODEL;
  }
}

export function saveImageModel(id) {
  try {
    window.localStorage.setItem(STORAGE_KEY, getImageModel(id).id);
  } catch {
    // Preference persistence is best-effort.
  }
}
