// Model context windows are metadata, not a billing or hard-limit guarantee.
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const MAX_CONTEXT_WINDOW = 10_000_000;
const CONTEXT_WINDOW_KEYS = ['context_length', 'context_window', 'contextLength', 'contextWindow', 'max_context_length', 'max_context_window', 'context_size'];
const CATALOG_CONTEXT_KEYS = new Set(CONTEXT_WINDOW_KEYS.map(contextKey));

function contextKey(value) {
  return String(value ?? '').toLowerCase().replace(/[\s_-]/g, '');
}

export function validContextWindow(value) {
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isSafeInteger(number) && number > 0 && number <= MAX_CONTEXT_WINDOW ? number : null;
}

export function contextWindowFromMetadata(model) {
  if (!model || typeof model !== 'object') return null;
  const candidates = [
    ...CONTEXT_WINDOW_KEYS.map((key) => model[key]),
    model.top_provider?.context_length, model.top_provider?.context_window, model.limits?.context,
    ...['limits', 'architecture', 'model_config', 'config', 'meta', 'properties']
      .flatMap((field) => CONTEXT_WINDOW_KEYS.map((key) => model[field]?.[key])),
  ];
  for (const candidate of candidates) {
    const value = validContextWindow(candidate);
    if (value !== null) return value;
  }
  if (Array.isArray(model.properties)) {
    for (const property of model.properties) {
      if (!CATALOG_CONTEXT_KEYS.has(contextKey(property?.property_id)) && !CATALOG_CONTEXT_KEYS.has(contextKey(property?.name))) continue;
      const value = validContextWindow(property.value);
      if (value !== null) return value;
    }
  }
  return null;
}

export function normalizeModelContext(model) {
  const contextWindow = validContextWindow(model?.contextWindow);
  const source = model?.contextWindowSource;
  // Update the previous default without overriding explicit manual/upstream values.
  if (contextWindow === null || (source === 'default' && contextWindow === 272_000)) {
    return { contextWindow: DEFAULT_CONTEXT_WINDOW, contextWindowSource: 'default' };
  }
  return { contextWindow, contextWindowSource: source === 'upstream' || source === 'models.dev' || (source === 'default' && contextWindow === DEFAULT_CONTEXT_WINDOW) ? source : 'manual' };
}

export function modelContextFromCatalog(model) {
  return normalizeModelContext({ contextWindow: contextWindowFromMetadata(model), contextWindowSource: 'upstream' });
}

// Only the embedded Agent opts in. Approximate the input conservatively by
// serialized character count; this is not a provider-specific tokenizer.
export function fitAgentContext(body, contextWindow) {
  const messages = body.messages;
  if (!Array.isArray(messages)) return body;
  const requestedOutput = Number(body.max_completion_tokens ?? body.max_tokens);
  const reserve = Math.max(Math.ceil(contextWindow / 5), Number.isSafeInteger(requestedOutput) ? requestedOutput : 0);
  const inputBudget = contextWindow - reserve;
  const isInstruction = (m) => m?.role === 'system' || m?.role === 'developer';
  let size = JSON.stringify(body.tools ?? []).length + 2;
  let removable = 0, cut = 0;
  const boundaries = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'user') boundaries.push([i, removable]);
    const cost = JSON.stringify(messages[i]).length + 1;
    size += cost;
    if (boundaries.length && !isInstruction(messages[i])) removable += cost;
  }
  if (size <= inputBudget) return body;
  // Remove whole older user turns, never the newest user turn or instructions.
  for (let i = 1; i < boundaries.length; i++) {
    const [index, removed] = boundaries[i];
    if (size - removed <= inputBudget) { cut = index; break; }
  }
  if (!cut) return null;
  const firstUser = boundaries[0][0];
  return { ...body, messages: messages.filter((m, i) => i < firstUser || i >= cut || isInstruction(m)) };
}
