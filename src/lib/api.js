export class ApiError extends Error {
  constructor(message, code = 'request_failed', status = 0) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

async function request(path, body, { signal } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ApiError('Could not reach the story engine. Check your connection and try again.', 'network_error');
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    // The error below covers an empty or non-JSON response.
  }

  if (!response.ok) {
    throw new ApiError(
      data?.error?.message || 'The story engine hit a snag. Please try again.',
      data?.error?.code || 'request_failed',
      response.status
    );
  }

  return data;
}

export function createStory(prompt, { signal, languageModel } = {}) {
  return request('/api/story', { prompt, languageModel }, { signal });
}

export function continueStory({ story, characters, messages, activeCharacterIds, memory, languageModel }, { signal } = {}) {
  return request('/api/story/reply', { story, characters, messages, activeCharacterIds, memory, languageModel }, { signal });
}

export function compactCastMemory({ story, characters, messages, memory, languageModel }, { signal } = {}) {
  return request('/api/cast-memory', { story, characters, messages, memory, languageModel }, { signal });
}

// Kept for API compatibility; the normal chat flow now receives its visual prompt with the reply.
export function createScenePrompt({ story, characters, messages, activeCharacterIds, languageModel }, { signal } = {}) {
  return request('/api/scene-prompt', { story, characters, messages, activeCharacterIds, languageModel }, { signal });
}

export function languageAssist({ action, text, languageModel }, { signal } = {}) {
  return request('/api/language-assist', { action, text, languageModel }, { signal });
}
