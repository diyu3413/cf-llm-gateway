// Agent 工具循环。
//
// 每一轮：把完整对话历史发给网关 → 文本增量边收边推给前端 → 若模型要调工具，
// 逐个执行并把结果喂回去 → 直到模型给出不含工具调用的最终回答，或触及单轮
// 实际工具次数上限（所有外部请求另由共享 budget 计数，模型调用是这里的
// 子请求大头，上限就是防打爆的）。
//
// 本模块不碰 R2/D1/DO —— 执行工具靠注入的 execTool，发消息靠注入的 fetchChat，
// 推送靠注入的 emit。这样整个循环可以在 Node 里用假网关完整测试。

import { toolsSchema, toolResultText } from './workspace.js';
import { buildSystemPrompt, fileOverviewText } from './prompts.js';

export { toolsSchema };

/** 组装一次性模型调用参数里用到的 tools（收尾强制总结时不带工具）。 */
export function chatTools() {
  return toolsSchema();
}

/**
 * 历史裁剪：按「用户消息开启的一段对话」成组丢弃最旧段，保住 assistant/tool
 * 消息的配对完整（OpenAI 协议不允许 tool 消息脱离它的 tool_calls 前驱单独存在）。
 * system 提示不在 history 里（每轮由 prompts.js 现拼），不用管。
 */
export function contextCharBudget(contextWindow, maxHistoryChars = 96_000) {
  const hardCap = Math.max(1, Math.floor(Number(maxHistoryChars) || 96_000));
  const window = Number(contextWindow);
  if (!Number.isSafeInteger(window) || window <= 0) return hardCap;
  // Character-based safety proxy, not a tokenizer. Reserve 20% for prompt/tools/output,
  // and keep the existing operator-configured character ceiling as a second cap.
  return Math.max(1, Math.min(hardCap, Math.floor(window * 0.8)));
}

export function trimHistory(history, budget) {
  const size = (m) => String(m.content || '').length + JSON.stringify(m.tool_calls || '').length;
  let total = 0;
  for (const m of history) total += size(m);

  // 找到每段的开头（user 消息下标）
  const starts = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i].role === 'user') starts.push(i);
  }
  if (!starts.length) return history;

  // 至少保留最后一段；前面的段从旧到新逐段丢，直到达标
  let cut = 0; // 可以安全丢弃的前缀长度
  for (let s = 0; s < starts.length - 1 && total > budget; s++) {
    const end = starts[s + 1];
    for (let i = cut; i < end; i++) total -= size(history[i]);
    cut = end;
  }
  return cut ? history.slice(cut) : history;
}

// 工具结果的 UI 摘要：一两句话，给前端工具卡片用。
export function toolBrief(name, args, result) {
  if (!result) return '';
  if (result.ok === false) return truncate(result.error || '执行失败');
  if (result.degraded) return truncate(result.warning || '正文操作完成，索引待修复');
  switch (name) {
    case 'workspace_list':
      return (result.count || 0) + ' 个文件' + (result.truncated ? '（还有更多）' : '');
    case 'workspace_read':
      return result.path + '（' + (result.total_chars || 0) + ' 字符' + (result.truncated ? '，未读完' : '') + '）';
    case 'workspace_write':
      return result.path + '（写入 ' + (result.size || 0) + ' 字符）';
    case 'workspace_edit':
      return result.path + '（' + (result.change || '已修改') + '）';
    case 'workspace_delete':
      return (result.deleted || []).join('、');
    case 'workspace_search':
      return '命中 ' + (result.count || 0) + ' 个文件';
    case 'web_search':
      return '搜索到 ' + (result.count || 0) + ' 条结果';
    case 'web_fetch':
      return truncate((result.url || '') + '（' + (result.chars || 0) + ' 字符）');
    case 'schedule_task':
      return '已安排：' + truncate(args && args.instruction);
    default:
      return truncate(JSON.stringify(result));
  }
}

function truncate(s, n = 80) {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/**
 * 跑一轮完整的 agent 回复。
 * @param opts.history   OpenAI messages 数组（不含 system），会被原地追加
 * @param opts.userText  用户这条消息的文本
 * @param opts.emit      事件回调：{type:'delta'|'tool_start'|'tool_end'|'notice'}
 * @param opts.execTool  async (name, args) => result 对象
 * @param opts.fetchChat async ({messages, tools, onDelta}) => sse.js 的解析结果
 * @param opts.onAppend  每追加一条消息时的持久化回调（DO 存 SQLite 用）
 * @returns {{ok, usage, iterations, filesTouched, error?}}
 */
export function createSubrequestBudget(limit = 32) {
  return {
    remaining: Math.max(0, Math.min(32, Math.floor(Number(limit) || 0))),
    consume() {
      if (this.remaining <= 0) {
        const err = new Error('本轮外部子请求预算已用完，已停止继续调用。');
        err.code = 'subrequest_budget_exhausted';
        throw err;
      }
      this.remaining--;
    },
  };
}

const SIDE_EFFECT_TOOLS = new Set(['workspace_write', 'workspace_edit', 'workspace_delete', 'schedule_task', 'web_search', 'web_fetch']);

export async function runAgentTurn(opts) {
  const { history, userText, emit, execTool, fetchChat, onAppend, maxToolCalls = 12, maxHistoryChars = 96_000, contextWindow = 0, systemPrompt = '', fileOverview = '', web = null, tools = null } = opts;
  const contextBudget = contextCharBudget(contextWindow, maxHistoryChars);

  const push = (msg) => {
    history.push(msg);
    if (onAppend) onAppend(msg);
  };

  if (!opts.resume) push({ role: 'user', content: userText });
  const trimmed = trimHistory(history, contextBudget);
  if (trimmed !== history) {
    history.length = 0;
    history.push(...trimmed);
    if (emit) emit({ type: 'notice', text: '上下文超过当前模型预算，已丢弃最早的几段对话。' });
  }

  const messages = () => [{ role: 'system', content: buildSystemPrompt({ systemPrompt, fileOverview, web }) }].concat(history);
  // 工具集由调用方注入（DO 会按设置拼上联网工具）；不传就是纯工作区工具
  const toolset = tools && tools.length ? tools : chatTools();
  const filesTouched = new Set();
  const budget = opts.budget || createSubrequestBudget(opts.resume?.remainingBudget ?? 32);
  const signal = opts.signal;
  let sideEffectsStarted = opts.resume?.sideEffectsStarted || false, toolFailed = false;
  let toolsDisabled = opts.resume?.toolsDisabled || false;
  for (const path of opts.resume?.filesTouched || []) filesTouched.add(path);
  const failure = (message, retryable = false, reason = 'turn_failed') => {
    if (emit) emit({ type: 'error', message });
    return { ok: false, error: message, reason, retryable: retryable && !sideEffectsStarted, sideEffectsStarted, iterations, toolCallsUsed, filesTouched: [...filesTouched], usage, usageTotal };
  };
  let toolCallsUsed = opts.resume?.toolCallsUsed || 0;
  const toolLimit = Math.max(0, Math.floor(Number(opts.resume?.maxToolCalls ?? maxToolCalls) || 0));
  let iterations = opts.resume?.iterations || 0;
  let usage = null; // 最后一次模型调用的 usage（保留给旧行为）
  const usageTotal = { prompt: 0, completion: 0, cached: 0 }; // 本次执行段的模型用量；确认续跑时由会话层增量累计

  // Pause before writing a tool result. The persisted assistant call batch and this
  // compact checkpoint are resumed without replaying the user message or any tool.
  async function executeCalls(calls) {
    for (let index = 0; index < calls.length; index++) {
      const call = calls[index], name = call.function.name;
      let args;
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = null; }
      if (emit) emit({ type: 'tool_start', name, args: safePreview(args) });
      const startedAt = Date.now(), previousSideEffects = sideEffectsStarted, remaining = budget.remaining;
      let result, attempted = false;
      try {
        if (toolFailed) result = { ok: false, skipped: true, error: '前序工具失败，后续操作未执行。' };
        else if (toolsDisabled) result = { ok: false, skipped: true, cancelled: true, error: '用户已拒绝操作，本批后续工具未执行。' };
        else if (toolCallsUsed >= toolLimit) result = { ok: false, skipped: true, error: '已达本轮实际工具调用上限，未执行。' };
        else if (!args) result = { ok: false, error: '工具参数不是合法 JSON。' };
        else if (signal?.aborted) result = { ok: false, error: '已停止，未执行工具。' };
        else {
          toolCallsUsed++; attempted = true;
          if (name === 'web_search' || name === 'web_fetch') budget.consume();
          if (SIDE_EFFECT_TOOLS.has(name)) sideEffectsStarted = true;
          result = await execTool(name, args, { callId: call.id });
        }
      } catch (err) {
        result = { ok: false, error: '工具执行失败（可能已部分提交，不自动重试）：' + String(err?.message || err) };
      }
      if (result?.requires_confirmation) {
        if (attempted) toolCallsUsed--;
        budget.remaining = remaining;
        sideEffectsStarted = previousSideEffects;
        if (emit) emit({ type: 'tool_end', name, ok: true, pending: true, brief: '等待用户确认后继续', ms: Date.now() - startedAt });
        return { ok: true, waitingForApproval: true, reason: 'awaiting_confirmation', retryable: false,
          usage, usageTotal, iterations, toolCallsUsed, sideEffectsStarted, filesTouched: [...filesTouched],
          continuation: { pendingCalls: calls.slice(index), toolCallsUsed, remainingBudget: budget.remaining,
            maxToolCalls: toolLimit, iterations, sideEffectsStarted, filesTouched: [...filesTouched], toolsDisabled } };
      }
      if (result?.cancelled) {
        if (attempted) { toolCallsUsed--; budget.remaining = remaining; }
        sideEffectsStarted = previousSideEffects;
        toolsDisabled = true; // A refusal cannot be rephrased into fresh side effects in this round.
      } else if (!result || result.ok === false || result.degraded) toolFailed = true;
      const touched = result && (result.path || result.deleted);
      if (touched) for (const path of [].concat(touched)) filesTouched.add(path);
      if (emit) emit({ type: 'tool_end', name, ok: Boolean(result?.ok || result?.cancelled), brief: toolBrief(name, args, result), ms: Date.now() - startedAt });
      push({ role: 'tool', tool_call_id: call.id, content: toolResultText(result || { ok: false, error: '工具没有返回结果。' }) });
    }
    return null;
  }

  if (opts.resume?.pendingCalls?.length) {
    const paused = await executeCalls(opts.resume.pendingCalls);
    if (paused) return paused;
    if (toolFailed) return failure('工具失败或存储降级，已停止本轮，避免模型盲目重试副作用操作。', false, 'tool_failed');
  }

  for (;;) {
    iterations += 1;
    const allowTools = !toolsDisabled && toolCallsUsed < toolLimit;
    if (!allowTools && !toolsDisabled && emit) emit({ type: 'notice', text: '已达单轮工具调用上限（' + maxToolCalls + ' 次），不再执行工具，直接总结。' });

    if (signal && signal.aborted) return failure('已停止。', false, 'stopped');
    let res, streamedContent = '', streamedReasoning = '';
    try {
      res = await fetchChat({
        signal,
        budget,
        messages: messages(),
        tools: allowTools ? toolset : undefined,
        onDelta: (t) => { streamedContent += t; if (emit) emit({ type: 'delta', text: t }); },
        onReasoning: (t) => { streamedReasoning += t; if (emit) emit({ type: 'reasoning', text: t }); },
      });
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (streamedContent || streamedReasoning) push({ role: 'assistant', content: streamedContent, reasoning: streamedReasoning });
      const stopped = signal && signal.aborted;
      return failure(msg, !stopped && err.retryable === true, stopped ? 'stopped' : err.code || 'model_error');
    }

    if (res.usage) {
      usage = res.usage;
      usageTotal.prompt += res.usage.prompt || 0;
      usageTotal.completion += res.usage.completion || 0;
      usageTotal.cached += res.usage.cached || 0;
    }

    const calls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
    const invalidCalls = calls.some((call) => {
      try {
        const args = JSON.parse(call.function.arguments);
        return !call.id || !call.function.name || !args || typeof args !== 'object' || Array.isArray(args);
      } catch { return true; }
    });
    if (res.error || res.interrupted || res.complete === false || invalidCalls || (signal && signal.aborted)) {
      if (res.content || res.reasoning) push({ role: 'assistant', content: res.content || '', reasoning: res.reasoning || '' });
      return failure('模型输出未完整结束，未执行本次工具调用：' + (res.error || '已中断或参数不完整'), res.retryable === true, 'incomplete_model_output');
    }

    if (calls.length && allowTools) {
      // reasoning 随 assistant 消息持久化：刷新/切页回来还能展开回看
      if (res.content) push({ role: 'assistant', content: res.content, tool_calls: res.toolCalls, reasoning: res.reasoning || '' });
      else push({ role: 'assistant', content: '', tool_calls: res.toolCalls, reasoning: res.reasoning || '' });

      const paused = await executeCalls(res.toolCalls);
      if (paused) return paused;
      if (toolFailed) return failure('工具失败或存储降级，已停止本轮，避免模型盲目重试副作用操作。', false, 'tool_failed');
      continue; // 带着工具结果再问一轮
    }

    // 没有工具调用：这就是最终回答
    push({ role: 'assistant', content: res.content || '', reasoning: res.reasoning || '' });
    if (toolFailed) return failure('本轮存在工具失败或存储降级，请查看工具结果；未自动重试。', false, 'tool_failed');
    return { ok: true, usage, usageTotal, iterations, toolCallsUsed, filesTouched: [...filesTouched], sideEffectsStarted, retryable: false };
  }
}

function safePreview(args) {
  if (!args || typeof args !== 'object') return '';
  try {
    const s = JSON.stringify(args);
    return s.length > 200 ? s.slice(0, 200) + '…' : s;
  } catch {
    return '';
  }
}
