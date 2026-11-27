// /v1/* : OpenAI-compatible API (chat/completions, responses, models). See lib/v1.js.
import { handleV1 } from '../../lib/v1.js';

export function onRequest(context) {
  const p = context.params.path;
  return handleV1(context, Array.isArray(p) ? p.join('/') : String(p || ''));
}
