import assert from 'node:assert/strict';
import gateway from '../src/index.js';
import pages from '../dist/_worker.js';
import { hashApiKey } from '../src/lib/auth.js';
import { DEFAULT_SETTINGS, loadConfig, saveConfig, saveKeys } from '../src/lib/config.js';
import { geminiChatStream } from '../src/lib/gemini.js';
import { geminiToolCodec } from '../src/lib/gemini-tools.js';
import { runAgentTurn } from '../src/agent/lib/agentloop.js';
import { buildFetchChat } from '../src/agent/lib/fetchchat.js';

const firstKey = 'sk-gw-gemini-tool-a', secondKey = 'sk-gw-gemini-tool-b';
const user = { role: 'user', content: 'Find the weather' };
const schema = { type: 'object', properties: { city: { type: 'string' }, units: { type: 'string' } }, required: ['city'], additionalProperties: false };
const tools = ['weather', 'clock'].map(name => ({ type: 'function', function: { name, description: 'Get ' + name, parameters: schema } }));
const responsesTools = tools.map(tool => ({ type: 'function', ...tool.function, strict: false }));
const anthropicTools = tools.map(({ function: fn }) => ({ name: fn.name, description: fn.description, input_schema: fn.parameters }));
const opaque = 'private-provider-signature-with-padding+/=';
const hidden = 'private upstream thought';
const nativeParallel = [
  { thought: true, text: hidden, thoughtSignature: 'opaque-thought' },
  { text: 'Let me ', thoughtSignature: 'opaque-text' },
  { functionCall: { name: 'weather', args: { city: 'Paris', units: 'metric' }, id: 'native-weather-id' }, thoughtSignature: opaque },
  { functionCall: { name: 'clock', args: { city: 'Paris' } } },
  { text: 'check.' },
];
const nativeClock = [{ functionCall: { name: 'clock', args: { city: 'Paris' }, id: 'native-clock-id' }, thoughtSignature: 'second-round-opaque' }];
const parallelResult = [
  { functionResponse: { name: 'weather', id: 'native-weather-id', response: { degrees: 20 } } },
  { functionResponse: { name: 'clock', response: { output: '12:30' } } },
];
const records = body => body.split(/\r?\n\r?\n/).flatMap(raw => raw.split(/\r?\n/).filter(line => line.startsWith('data: ')).map(line => line.slice(6)))
  .filter(line => line !== '[DONE]').map(JSON.parse);
const frame = (parts, finishReason, usageMetadata) => ({ candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }], ...(usageMetadata ? { usageMetadata } : {}) });
const usage = { promptTokenCount: 12, candidatesTokenCount: 6, totalTokenCount: 18 };
const sse = (...values) => new Response(values.map(value => 'data: ' + JSON.stringify(value) + '\r\n\r\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
const cleanText = [{ text: 'All done' }];
class ToolKV {
  items = new Map();
  async get(key, opts) { const value = this.items.get(key); return value == null ? null : opts?.type === 'json' ? JSON.parse(value) : value; }
  async put(key, value) { this.items.set(key, String(value)); }
}
const fixture = () => ({ providers: [
  { id: 'native-provider', type: 'gemini-native', apiKey: 'mock-google-key', name: 'Google' },
  { id: 'compat-provider', type: 'custom', baseUrl: 'https://compat.invalid/v1', apiKey: 'mock-other-key', name: 'Compatibility' },
], models: [
  { id: 'native-a', providerId: 'native-provider', model: 'models/gemini-tool-a', alias: 'native', kind: 'chat' },
  { id: 'native-b', providerId: 'native-provider', model: 'gemini-tool-b', alias: 'native-other', kind: 'chat' },
  { id: 'compat', providerId: 'compat-provider', model: 'compat-tool', alias: 'compat', kind: 'chat' },
], defaultModel: 'compat', settings: { ...DEFAULT_SETTINGS, trackUsage: false, strictModelRouting: false, cooldownSeconds: 0 } });
const toolReply = (call, content) => ({ role: 'tool', tool_call_id: call.id, content });
const checkNativeHistory = (request, parts, result) => {
  assert.deepEqual(request.contents.slice(-2), [{ role: 'model', parts }, { role: 'user', parts: result }]);
};
const declareTool = async response => { assert.equal(response.status, 200, await response.clone().text()); return (await response.json()).choices[0]; };
const noCleartext = value => assert.doesNotMatch(JSON.stringify(value), /private-provider-signature|private upstream thought|opaque-(?:thought|text)|native-weather-id/);
const checkCounts = (r, http) => {
  assert.equal(r.headers.get('X-Gateway-Upstream-HTTP-Calls'), String(http));
  assert.equal(r.headers.get('X-Gateway-Workers-AI-Runs'), '0');
};
let tests = 0;
const check = async (label, fn) => { await fn(); tests++; console.log('  ✓ ' + label); };
const originalFetch = globalThis.fetch;
try {
  for (const [name, worker] of [['source', gateway], ['Pages', pages]]) {
    const env = { KV: new ToolKV(), admin_password: 'test', url: 'off', SILENCE_ERRORS: '1' };
    const original = fixture();
    await saveConfig(env, original);
    await saveKeys(env, [{ id: 'a', name: 'key a', enabled: true, hash: await hashApiKey(firstKey) }, { id: 'b', name: 'key b', enabled: true, hash: await hashApiKey(secondKey) }]);
    const updateConfig = (cfg) => {
      // The bundled worker has an independent config cache; a new binding exposes the update immediately.
      const previous = env.KV;
      env.KV = new ToolKV();
      env.KV.items = new Map(previous.items);
      return saveConfig(env, cfg);
    };
    let generate;
    const visits = [];
    globalThis.fetch = async (raw, init) => {
      const url = new URL(raw), body = JSON.parse(init.body);
      visits.push({ url, body });
      if (url.host === 'compat.invalid') return Response.json({ choices: [{ message: { role: 'assistant', content: 'wrong route' }, finish_reason: 'stop' }] });
      assert.equal(url.host, 'generativelanguage.googleapis.com');
      assert.equal(new Headers(init.headers).get('x-goog-api-key'), 'mock-google-key');
      return generate(body, url.pathname.endsWith(':streamGenerateContent'));
    };
    const post = (path, body, key = firstKey) => worker.fetch(new Request('https://gateway.invalid' + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify(body) }), env, { waitUntil(p) { void p; } });
    const chat = (params = {}, key) => post('/v1/chat/completions', { model: 'native', messages: [user], tools, ...params }, key);
    const responses = params => post('/v1/responses', { model: 'native', input: user.content, tools: responsesTools, store: false, ...params });
    const anthropic = params => post('/v1/messages', { model: 'native', messages: [user], tools: anthropicTools, max_tokens: 256, ...params });
    let assistant, completeHistory;
    await check(name + ': Chat tool modes, encrypted original parts and two complete tool rounds', async () => {
      generate = () => Response.json(frame(nativeParallel, 'STOP', usage));
      const first = await chat({ tool_choice: 'required' });
      checkCounts(first, 1);
      const choice = await declareTool(first);
      assistant = choice.message;
      assert.equal(choice.finish_reason, 'tool_calls');
      assert.equal(assistant.content, 'Let me check.');
      assert.deepEqual(assistant.tool_calls.map(call => [call.function.name, JSON.parse(call.function.arguments)]), nativeParallel.filter(part => part.functionCall).map(({ functionCall: fn }) => [fn.name, fn.args]));
      assert.match(assistant.tool_calls[0].id, /^call_gemini1_[0-9a-f]{24}_[A-Za-z0-9_-]+$/);
      assert.notEqual(assistant.tool_calls[0].id, assistant.tool_calls[1].id);
      noCleartext(choice);
      assert.deepEqual(visits.at(-1).body.tools, [{ functionDeclarations: tools.map(({ function: fn }) => ({ name: fn.name, description: fn.description, parametersJsonSchema: schema })) }]);
      assert.deepEqual(visits.at(-1).body.toolConfig, { functionCallingConfig: { mode: 'ANY' } });
      const reorderedArgs = structuredClone(assistant);
      reorderedArgs.tool_calls[0].function.arguments = '{"units":"metric", "city":"Paris"}';
      completeHistory = [user, reorderedArgs, toolReply(assistant.tool_calls[1], [{ type: 'text', text: '12:' }, { type: 'text', text: '30' }]), toolReply(assistant.tool_calls[0], '{"degrees":20}')];
      generate = () => Response.json(frame(nativeClock, 'STOP'));
      const second = await chat({ model: 'auto', messages: completeHistory, tool_choice: { type: 'function', function: { name: 'clock' } } });
      checkCounts(second, 1);
      assert.match(visits.at(-1).url.pathname, /gemini-tool-a:/); // default is a different provider
      checkNativeHistory(visits.at(-1).body, nativeParallel, parallelResult);
      assert.deepEqual(visits.at(-1).body.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['clock'] } });
      const last = (await declareTool(second)).message;
      generate = () => Response.json(frame(cleanText, 'STOP'));
      const third = await chat({ messages: [...completeHistory, last, toolReply(last.tool_calls[0], '{"error":"offline"}')], tool_choice: 'none' });
      assert.equal((await declareTool(third)).message.content, 'All done');
      assert.deepEqual(visits.at(-1).body.contents.slice(1, 3), [{ role: 'model', parts: nativeParallel }, { role: 'user', parts: parallelResult }]);
      checkNativeHistory(visits.at(-1).body, nativeClock, [{ functionResponse: { name: 'clock', id: 'native-clock-id', response: { error: 'offline' } } }]);
      assert.deepEqual(visits.at(-1).body.toolConfig, { functionCallingConfig: { mode: 'NONE' } });
    });
    await check(name + ': missing, edited, foreign-scope and malformed histories make zero upstream calls', async () => {
      const tampered = structuredClone(completeHistory);
      const id = tampered[1].tool_calls[0].id;
      tampered[1].tool_calls[0].id = (id.endsWith('A') ? id.slice(0, -1) + 'B' : id.slice(0, -1) + 'A');
      const changedArgs = structuredClone(completeHistory);
      changedArgs[1].tool_calls[0].function.arguments = '{"city":"Rome"}';
      const duplicate = structuredClone(completeHistory);
      duplicate[3].tool_call_id = duplicate[2].tool_call_id;
      const changedOrder = structuredClone(completeHistory);
      changedOrder[1].tool_calls.reverse();
      const malformed = [{ ...user }, { role: 'tool', content: 'result', tool_call_id: 'call_gemini1_bad' }];
      const changedText = structuredClone(completeHistory);
      changedText[1].content = 'Not the original reply';
      const before = visits.length;
      for (const [messages, key] of [[tampered], [changedArgs], [duplicate], [changedOrder], [malformed], [changedText], [completeHistory.slice(0, -1)], [completeHistory, secondKey]]) {
        const r = await chat({ model: 'auto', messages }, key);
        checkCounts(r, 0);
        assert.equal(r.status, 400);
        assert.equal((await r.json()).error.code, 'gemini_tool_history_invalid');
      }
      assert.equal(visits.length, before);
    });
    await check(name + ': both Responses modes retain call_id and replay the original Gemini parts', async () => {
      for (const stream of [false, true]) {
        generate = (_, isSse) => isSse
          ? sse(frame(nativeParallel.slice(0, 3)), frame(nativeParallel.slice(3)), frame([], 'STOP'), { usageMetadata: usage })
          : Response.json(frame(nativeParallel, 'STOP', usage));
        const first = await responses({ stream });
        checkCounts(first, 1);
        assert.equal(first.headers.get('X-Gateway-Responses-Mode'), 'gemini');
        const r = stream ? records(await first.text()).find(event => event.type === 'response.completed').response : await first.json();
        assert.equal(r.status, 'completed');
        assert.equal(r.usage.total_tokens, 18);
        noCleartext(r);
        const calls = r.output.filter(item => item.type === 'function_call');
        assert.deepEqual(calls.map(call => call.name), ['weather', 'clock']);
        generate = (_, isSse) => isSse ? sse(frame(cleanText, 'STOP', usage)) : Response.json(frame(cleanText, 'STOP', usage));
        const followup = await responses({ model: 'auto', stream, input: [{ role: 'user', content: user.content }, ...r.output,
          { type: 'function_call_output', call_id: calls[1].call_id, output: '12:30' },
          { type: 'function_call_output', call_id: calls[0].call_id, output: '{"degrees":20}' }] });
        checkCounts(followup, 1);
        checkNativeHistory(visits.at(-1).body, nativeParallel, parallelResult);
        assert.match(await followup.text(), /All done/);
      }
    });
    await check(name + ': Anthropic tool_use and tool_result use the same raw native history', async () => {
      generate = () => Response.json(frame(nativeParallel, 'STOP', usage));
      const first = await anthropic({ tool_choice: { type: 'any' } });
      checkCounts(first, 1);
      const r = await first.json();
      assert.equal(r.stop_reason, 'tool_use');
      noCleartext(r);
      const calls = r.content.filter(item => item.type === 'tool_use');
      assert.deepEqual(calls.map(item => item.name), ['weather', 'clock']);
      generate = () => Response.json(frame(cleanText, 'STOP'));
      const followup = await anthropic({ model: 'auto', messages: [user, { role: 'assistant', content: r.content }, { role: 'user', content: [
        { type: 'tool_result', tool_use_id: calls[1].id, content: '12:30' },
        { type: 'tool_result', tool_use_id: calls[0].id, content: 'timeout', is_error: true },
      ] }] });
      assert.equal(followup.status, 200);
      assert.equal((await followup.json()).content[0].text, 'All done');
      checkNativeHistory(visits.at(-1).body, nativeParallel, [
        { functionResponse: { name: 'weather', id: 'native-weather-id', response: { error: 'timeout' } } }, parallelResult[1],
      ]);
    });
    await check(name + ': streamed function Parts are not executable on length limit or truncation', async () => {
      generate = () => sse(frame(nativeParallel), frame([], 'MAX_TOKENS', usage));
      const truncated = records(await (await chat({ stream: true })).text());
      assert.equal(truncated.find(chunk => chunk.choices?.[0]?.finish_reason)?.choices[0].finish_reason, 'length');
      assert.ok(truncated.every(chunk => !chunk.choices?.[0]?.delta?.tool_calls));
      generate = () => sse(frame(nativeParallel));
      const disconnected = records(await (await chat({ stream: true })).text());
      assert.ok(disconnected.some(chunk => chunk.error));
      assert.ok(disconnected.every(chunk => !chunk.choices?.[0]?.delta?.tool_calls));
      generate = () => sse(frame(nativeParallel), frame([{ functionCall: { name: 'weather', partialArgs: [], willContinue: true } }], 'STOP'));
      const partial = records(await (await responses({ stream: true })).text());
      assert.ok(partial.some(event => event.type === 'response.failed'));
      assert.ok(partial.every(event => event.item?.type !== 'function_call'));
      generate = () => Response.json(frame([{ functionCall: { name: 'clock', args: {} }, thoughtSignature: opaque.repeat(1600) }], 'STOP'));
      const strictSizeCheck = fixture(); strictSizeCheck.settings.strictModelRouting = true;
      await updateConfig(strictSizeCheck);
      const oversized = await chat();
      checkCounts(oversized, 1);
      assert.ok(!oversized.ok);
      const error = await oversized.json();
      assert.equal(error.error.details[0].code, 'gemini_invalid_response');
      noCleartext(error);
      await updateConfig(original);
    });
    await check(name + ': unsupported modes reject locally; unavailable or failing origin never falls back', async () => {
      const strict = fixture(); strict.settings.strictModelRouting = true;
      await updateConfig(strict);
      const rejectCases = [
        () => chat({ parallel_tool_calls: false }),
        () => chat({ tools: [{ ...tools[0], function: { ...tools[0].function, strict: true } }] }),
        () => chat({ tool_choice: { type: 'function', function: { name: 'unknown' } } }),
        () => responses({ tools: [{ type: 'custom', name: 'raw' }] }),
        () => anthropic({ tool_choice: { type: 'auto', disable_parallel_tool_use: true } }),
      ];
      const before = visits.length;
      for (const make of rejectCases) {
        const r = await make();
        checkCounts(r, 0);
        assert.equal(r.status, 400);
        assert.equal((await r.json()).error.code, 'gemini_request_unsupported');
      }
      const wrong = await chat({ model: 'native-other', messages: completeHistory });
      assert.equal(wrong.status, 400);
      assert.equal((await wrong.json()).error.code, 'gemini_tool_history_invalid');
      await updateConfig(original);
      const disabled = await loadConfig(env);
      disabled.models[0].enabled = false;
      await updateConfig(disabled);
      const unavailable = await chat({ model: 'auto', messages: completeHistory });
      checkCounts(unavailable, 0);
      assert.equal((await unavailable.json()).error.code, 'gemini_tool_history_invalid');
      const rotated = fixture(); rotated.providers[0].apiKey = 'rotated';
      await updateConfig(rotated);
      assert.equal((await (await chat({ model: 'auto', messages: completeHistory })).json()).error.code, 'gemini_tool_history_invalid');
      assert.equal(visits.length, before);
      await updateConfig(original);
      generate = () => Response.json({ error: { message: hidden } }, { status: 429 });
      const limit = await chat({ model: 'auto', messages: completeHistory });
      checkCounts(limit, 1);
      assert.equal(visits.length, before + 1);
      assert.match(visits.at(-1).url.pathname, /gemini-tool-a:/);
      noCleartext(await limit.json());
    });
    if (name === 'source') await check('embedded Agent: real runAgentTurn executes two sequential tool rounds and recalls exact Parts', async () => {
      let round = 0;
      generate = (body, stream) => {
        assert.equal(stream, true);
        round++;
        if (round === 1) return sse(frame(nativeParallel, 'STOP', usage));
        if (round === 2) {
          checkNativeHistory(body, nativeParallel, [
            { functionResponse: { name: 'weather', id: 'native-weather-id', response: { ok: true, degrees: 20 } } },
            { functionResponse: { name: 'clock', response: { ok: true, now: '12:30' } } },
          ]);
          return sse(frame(nativeClock, 'STOP', usage));
        }
        assert.deepEqual(body.contents.at(-2).parts, nativeClock);
        assert.equal(body.tools, undefined); // exact tool budget reached; final summary still replays tool history
        return sse(frame(cleanText, 'STOP', usage));
      };
      const history = [], executed = [];
      const result = await runAgentTurn({ history, userText: user.content, tools, maxToolCalls: 3,
        fetchChat: buildFetchChat(env, { model: 'native' }), execTool: async (name, args) => {
          executed.push([name, args.city]);
          return name === 'weather' ? { ok: true, degrees: 20 } : { ok: true, now: '12:30' };
        } });
      assert.equal(result.ok, true, result.error);
      assert.equal(round, 3);
      assert.deepEqual(executed, [['weather', 'Paris'], ['clock', 'Paris'], ['clock', 'Paris']]);
      assert.equal(history.at(-1).content, 'All done');
      noCleartext(history);
      const external = await chat({ messages: history.map(({ reasoning, ...m }) => m) });
      assert.equal((await external.json()).error.code, 'gemini_tool_history_invalid');
      checkCounts(external, 0);

      const workspaceParts = [{ functionCall: { name: 'workspace_list', args: {} }, thoughtSignature: 'workspace-opaque' }];
      const workspaceHistory = [];
      let workspaceExec = 0;
      generate = (body) => {
        assert.ok(body.tools[0].functionDeclarations.some(fn => fn.name === 'workspace_list'));
        const hasResult = body.contents.at(-1).parts[0].functionResponse;
        if (!hasResult) return sse(frame(workspaceParts, 'STOP', usage));
        checkNativeHistory(body, workspaceParts, [{ functionResponse: { name: 'workspace_list', response: { ok: true, files: [] } } }]);
        return sse(frame(cleanText, 'STOP', usage));
      };
      const workspace = await runAgentTurn({ history: workspaceHistory, userText: 'List the workspace',
        fetchChat: buildFetchChat(env, { model: 'native' }), execTool: async (name, args) => {
          assert.equal(name, 'workspace_list'); assert.deepEqual(args, {}); workspaceExec++;
          return { ok: true, files: [] };
        } });
      assert.equal(workspace.ok, true, workspace.error);
      assert.equal(workspaceExec, 1);
    });
  }
  await check('SSE without trailing usage still issues completed tools and cancels the open upstream', async () => {
    let cancelled = 0, released = 0;
    const bytes = new TextEncoder().encode('data: ' + JSON.stringify(frame(nativeClock, 'STOP')) + '\n\n');
    const native = new ReadableStream({ start(c) { c.enqueue(bytes); }, cancel() { cancelled++; } });
    const codec = geminiToolCodec({ id: 'sample', apiKey: 'fake-google-key' }, { id: 'model' }, 'gemini-model', 'key:a');
    const ended = records(await new Response(geminiChatStream(native, { id: 'chatcmpl-test' }, {
      idleMs: 20, codec, allowed: new Set(['clock']), release() { released++; },
    })).text());
    assert.equal(ended.at(-1).choices[0].finish_reason, 'tool_calls');
    assert.deepEqual((await codec.open(ended[0].choices[0].delta.tool_calls[0].id)).parts, nativeClock);
    assert.deepEqual([cancelled, released], [1, 1]);
  });
} finally { globalThis.fetch = originalFetch; }
console.log('Gemini native tools: ' + tests + ' groups passed');
