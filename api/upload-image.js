import { uploadImageResponse } from '../lib/personaplay-core.mjs';
import { readRawBody, sendError, sendJson } from '../lib/serverless.mjs';

function decodeFileName(value) {
  const raw = String(value || '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { error: { message: 'Method not allowed.', code: 'method_not_allowed' } });
    return;
  }

  try {
    const buffer = await readRawBody(req);
    const result = await uploadImageResponse({
      buffer,
      fileName: decodeFileName(req.headers?.['x-file-name'])
    });
    sendJson(res, 200, result);
  } catch (error) {
    sendError(res, error);
  }
}
