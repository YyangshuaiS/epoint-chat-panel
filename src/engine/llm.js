/**
 * LLM 调用封装：走 DSH 自身的模型能力，不另配 key。
 *
 * Host 侧通过 ctx.llm.stream() 直接消费模型流；provider/model 取自
 * ctx.agentDefaultModel 的当前选择（与聊天页一致）。
 *
 * 注意：默认模型可能带着很高的 reasoning effort，若直接沿用会把 token
 * 预算全用在推理上、正文为空，因此这里默认降到低推理档，并在模型不
 * 接受该档位时自动回退。
 */

function pickText(chunks) {
  let text = '';
  let reasoning = '';
  for (const chunk of chunks) {
    if (!chunk) continue;
    if (chunk.type === 'text-delta' && chunk.text) text += chunk.text;
    else if (chunk.type === 'reasoning-delta' && chunk.text) reasoning += chunk.text;
    else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && chunk.block.text && !text) {
      text = chunk.block.text;
    }
  }
  return { text: text.trim(), reasoning };
}

export class LlmHelper {
  constructor(ctx, logger, options = {}) {
    this.ctx = ctx;
    this.logger = logger;
    /**
     * 直接持有配置引用：面板改了模型配置，下一次调用立即生效。
     * 兼容旧调用（传 provider/model/reasoningEffort 而不是 config）。
     */
    this.config = options.config || {
      llmProvider: options.provider,
      llmModel: options.model,
      llmReasoningEffort: options.reasoningEffort
    };
  }

  /** 当前固定路由（可能为空，空则跟随 DSH 默认模型）。 */
  route() {
    const config = this.config || {};
    return {
      provider: String(config.llmProvider || '').trim(),
      model: String(config.llmModel || '').trim(),
      effort: config.llmReasoningEffort || 'low'
    };
  }

  /** 解析当前模型；配置了 provider/model 时优先使用固定路由。 */
  selection() {
    const route = this.route();
    if (route.provider && route.model) {
      return {
        provider: route.provider,
        model: route.model,
        reasoningEffort: route.effort,
        pinned: true
      };
    }
    const service = this.ctx.get ? this.ctx.get('agentDefaultModel') : undefined;
    if (!service || typeof service.currentSelection !== 'function') {
      return null;
    }
    try {
      const selection = service.currentSelection();
      if (!selection) return null;
      const provider = selection.provider || selection.providerId || (selection.route && selection.route.provider);
      const model = selection.model || selection.modelId || (selection.route && selection.route.model);
      if (!provider || !model) return null;
      return { provider, model, reasoningEffort: selection.reasoningEffort, pinned: false };
    } catch (error) {
      this.logger.warn(`读取默认模型失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  available() {
    return Boolean(this.ctx.get && this.ctx.get('llm') && this.selection());
  }

  /**
   * 单轮补全。
   * @param {{system?: string, prompt: string, maxTokens?: number, temperature?: number, reasoningEffort?: string, signal?: AbortSignal}} request
   * @returns {Promise<string>}
   */
  async complete(request) {
    const llm = this.ctx.get ? this.ctx.get('llm') : undefined;
    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('当前 profile 没有可用的 llm 服务');
    }
    const selection = this.selection();
    if (!selection) throw new Error('没有可用的默认模型，请先在 DSH 里选择模型');

    const base = {
      provider: selection.provider,
      model: selection.model,
      system: request.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: request.prompt }] }],
      maxTokens: request.maxTokens || 4000,
      timeoutMs: request.timeoutMs || 120000
    };
    if (typeof request.temperature === 'number') base.temperature = request.temperature;
    if (request.signal) base.signal = request.signal;

    // 推理档位：优先用户指定，其次低档，最后不加
    const efforts = [];
    const preferredEffort = this.route().effort;
    if (request.reasoningEffort !== undefined) efforts.push(request.reasoningEffort);
    else if (preferredEffort) efforts.push(preferredEffort);
    efforts.push(undefined);

    let lastError = null;
    for (const effort of efforts) {
      const options = effort ? { ...base, reasoningEffort: effort } : { ...base };
      try {
        return await this.streamOnce(llm, options);
      } catch (error) {
        lastError = error;
        // 只有「档位不被接受」才换下一档；其它错误直接抛出
        const message = error instanceof Error ? error.message : String(error);
        if (!/reasoning|effort|不支持|unsupported|invalid/i.test(message)) throw error;
      }
    }
    throw lastError || new Error('模型调用失败');
  }

  async streamOnce(llm, options) {
    // 模型或网络挂起时必须能自己结束，否则调用方的 running 锁会永久卡住
    const timeoutMs = Number(options.timeoutMs) || 120000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const chunks = [];
    try {
      const stream = llm.stream({ ...options, signal: controller.signal });
      for await (const chunk of stream) {
        chunks.push(chunk);
        if (chunk && chunk.type === 'finish') break;
      }
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`模型调用超时（${Math.round(timeoutMs / 1000)} 秒未完成）`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const { text, reasoning } = pickText(chunks);
    const finish = chunks.find((chunk) => chunk && chunk.type === 'finish');
    const reason = finish && finish.reason ? finish.reason : null;
    if (!text) {
      const detail = reason && reason.failure && reason.failure.message ? reason.failure.message : JSON.stringify(reason || {}).slice(0, 160);
      throw new Error(`模型返回了空内容（${detail}，推理 ${reasoning.length} 字）`);
    }
    return text;
  }

  /**
   * 要求模型只输出 JSON，并解析结果。
   * 容忍 ```json 包裹与前后说明文字。
   */
  async completeJson(request) {
    const raw = await this.complete({
      ...request,
      system: `${request.system || ''}\n只输出 JSON，不要输出解释、不要使用 Markdown 代码块。`.trim()
    });
    return parseJsonLoosely(raw);
  }
}

/** 从模型输出里尽力提取 JSON。 */
export function parseJsonLoosely(raw) {
  const text = String(raw || '').trim();
  const candidates = [];
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  candidates.push(text);
  const firstBrace = text.indexOf('[');
  const firstCurly = text.indexOf('{');
  const start = firstBrace !== -1 && (firstCurly === -1 || firstBrace < firstCurly) ? firstBrace : firstCurly;
  if (start !== -1) candidates.push(text.slice(start));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* 尝试下一个候选 */
    }
    const lastBracket = Math.max(candidate.lastIndexOf(']'), candidate.lastIndexOf('}'));
    if (lastBracket > 0) {
      try {
        return JSON.parse(candidate.slice(0, lastBracket + 1));
      } catch {
        /* 继续 */
      }
    }
  }
  throw new Error(`模型输出不是合法 JSON：${text.slice(0, 300)}`);
}
