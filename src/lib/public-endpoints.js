// Public model API only. Admin, Agent, health and the camouflage page have
// different authentication/response contracts and are deliberately not entries.
import { GATEWAY_JSON_LIMIT_BYTES } from './http.js';

const PUBLIC_MODEL_DETAIL = '/v1/models/';
const publicEndpointPaths = new Map();
function registerPublicEndpoint(id, protocol, method, paths, task, upstreamPath = null, bodyLimitBytes = GATEWAY_JSON_LIMIT_BYTES) {
  const entry = Object.freeze({
    id, protocol, method, task, upstreamPath,
    bodyLimitBytes: method === 'POST' ? bodyLimitBytes : null,
  });
  for (const path of paths) publicEndpointPaths.set(path, entry);
  return entry;
}
registerPublicEndpoint('models', 'openai', 'GET', ['/v1/models', '/models'], 'local');
const publicModelDetail = registerPublicEndpoint('model', 'openai', 'GET', [], 'local');
registerPublicEndpoint('chat', 'openai', 'POST', ['/v1/chat/completions', '/chat/completions'], 'chat', 'chat/completions');
registerPublicEndpoint('responses', 'openai', 'POST', ['/v1/responses', '/responses'], 'chat', 'responses');
registerPublicEndpoint('completions', 'openai', 'POST', ['/v1/completions', '/completions'], 'chat', 'completions');
registerPublicEndpoint('embeddings', 'openai', 'POST', ['/v1/embeddings', '/embeddings'], 'embedding', 'embeddings');
registerPublicEndpoint('image_generation', 'openai', 'POST', ['/v1/images/generations', '/images/generations'], 'image', 'images/generations', 64 * 1024);
registerPublicEndpoint('image_edits', 'openai', 'POST', ['/v1/images/edits', '/images/edits'], 'image', 'images/edits');
registerPublicEndpoint('transcription', 'openai', 'POST', ['/v1/audio/transcriptions', '/audio/transcriptions'], 'transcription', 'audio/transcriptions');
registerPublicEndpoint('messages', 'anthropic', 'POST', ['/v1/messages'], 'chat', 'chat/completions');
registerPublicEndpoint('count_tokens', 'anthropic', 'POST', ['/v1/messages/count_tokens'], 'local');
export function matchPublicEndpoint(path) {
  return publicEndpointPaths.get(path) || (path.startsWith(PUBLIC_MODEL_DETAIL) ? publicModelDetail : null);
}
