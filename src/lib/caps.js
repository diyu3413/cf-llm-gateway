// 能力标注。
// 现实问题：OpenAI 的 /v1/models 只返回 id，几乎没有厂商在里面给出模态信息。
// 所以这里按模型名做启发式猜测，猜完之后面板里可以逐项手工改 —— 手工值优先。

export const CAP_KEYS = ['text', 'vision', 'audio', 'video', 'tools', 'json', 'reasoning'];

const has = (s, ...words) => words.some((w) => s.includes(w));

export function guessModelMeta(rawId, providerType = '') {
  const id = String(rawId || '').toLowerCase();

  const isEmbedding = has(id, 'embed', 'bge-', 'gte-', 'text-embedding', 'nv-embed', 'm3e');
  const isRerank = has(id, 'rerank', 'reranker');
  const isImageGen = has(id, 'gpt-image', 'chatgpt-image', 'dall-e', 'image-generation', 'flux', 'stable-diffusion', 'sdxl', 'kolors', 'wanx', 'seedream', 'imagen');
  const isTTS = has(id, 'tts', 'speech', 'voice', 'cosyvoice', 'sambert');
  const isASR = has(id, 'whisper', 'transcrib', 'transcription', 'paraformer', 'sensevoice') || /(?:^|[-_./])asr(?:$|[-_./])/.test(id);
  const isVideoGen = has(id, 'veo', 'sora', 'kling', 'wanx-video', 'seedance');

  let kind = 'chat';
  if (isEmbedding) kind = 'embedding';
  else if (isRerank) kind = 'rerank';
  else if (isImageGen) kind = 'image';
  else if (isVideoGen) kind = 'video';
  else if (isASR) kind = 'transcription';
  else if (isTTS) kind = 'audio';

  const vision =
    has(id, 'vl', 'vision', 'omni', 'multimodal', 'llava', 'pixtral', 'internvl', 'minicpm-v', 'glm-4v', 'gemini', 'claude-3', 'claude-4', 'claude-opus', 'claude-sonnet', 'gpt-4o', 'gpt-4.1', 'gpt-5', 'gpt-6', 'nemotron-vl', 'qvq', 'step-1v', 'mimo-v2.5') &&
    kind === 'chat';

  const audio = (has(id, 'omni', 'audio', 'realtime') || isTTS || isASR) && kind !== 'embedding';
  const video = has(id, 'video', 'veo', 'sora', 'omni-video') || isVideoGen;

  const reasoning = has(id, '-r1', 'r1-', 'reasoner', 'thinking', 'think', 'qwq', 'qvq', 'o1', 'o3', 'o4-mini', 'reason', 'deep-think');

  // 绝大多数 instruct/chat 模型都支持 function calling；base、embedding、语音类不支持。
  const tools = kind === 'chat' && !has(id, '-base', 'base-', 'instruct-base');

  return {
    kind,
    caps: {
      text: kind === 'chat',
      vision,
      audio,
      video,
      tools,
      json: kind === 'chat',
      reasoning,
    },
  };
}

export function normalizeCaps(caps) {
  const out = {};
  for (const k of CAP_KEYS) out[k] = Boolean(caps && caps[k]);
  return out;
}

// Legacy caps are compatibility hints, not evidence for rejecting requests.
// New policy entries are sparse; absence means unconfirmed, not unsupported.
export function validCapabilityPolicy(policy) {
  return policy === undefined || (policy !== null && typeof policy === 'object' && !Array.isArray(policy) &&
    Object.entries(policy).every(([key, value]) => CAP_KEYS.includes(key) && ['supported', 'unsupported', 'catalog'].includes(value)));
}

export function modelCapability(model, key) {
  const state = model?.capabilityPolicy?.[key];
  if (state === 'unsupported') return false;
  if (state === 'supported' || state === 'catalog') return true;
  return model?.caps?.[key] === true;
}

export function modelCapabilityFlags(model) {
  const flags = { ...model.caps };
  for (const key of CAP_KEYS) {
    if (model.capabilityPolicy?.[key]) flags[key] = modelCapability(model, key);
  }
  return flags;
}

const responsesToolItems = new Set(['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output']);
const capabilityItems = (value) => Array.isArray(value) ? value : [];

export function requestCapabilities(path, body) {
  if (path !== 'chat/completions' && path !== 'responses') return [];
  const responses = path === 'responses';
  const items = capabilityItems(responses ? body.input : body.messages);
  const imageType = responses ? 'input_image' : 'image_url';
  const hasImage = (parts) => capabilityItems(parts).some((part) => part?.type === imageType);
  const required = [];
  if (items.some((item) => item?.type === imageType || hasImage(item?.content) || (responses && hasImage(item?.output)))) required.push('vision');
  const selectedTool = body.tool_choice ?? (responses ? undefined : body.function_call);
  if (capabilityItems(body.tools).length || (!responses && capabilityItems(body.functions).length) ||
      (selectedTool && selectedTool !== 'auto' && selectedTool !== 'none') ||
      items.some((item) => responses ? responsesToolItems.has(item?.type) :
        ['tool', 'function'].includes(item?.role) || capabilityItems(item?.tool_calls).length || item?.function_call)) required.push('tools');
  const format = responses ? body.text?.format?.type : body.response_format?.type;
  if (format === 'json_schema' || format === 'json_object') required.push('json');
  return required;
}
