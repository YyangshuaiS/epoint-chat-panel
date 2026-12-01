/**
 * Client → Host 的操作分发。
 *
 * 面板（浏览器）通过同源 POST /epoint-chat-panel/api 调用这里的 op，
 * 请求体形如 { op: 'listTodos', args: {...} }。
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { detectClientDir, dataDir, dbPath as resolveDbPath, detectSettingPath } from '../paths.js';
import { CONFIG_FIELDS, configSnapshot, applyConfigPatch } from '../config.js';

export function createApi(deps) {
  const {
    ctx,
    config,
    store,
    syncer,
    digest,
    todo,
    items,
    report,
    caseRunner,
    sender,
    llm,
    patchStatus,
    logger
  } = deps;

  let catalogCache = null;
  let catalogAt = 0;

  const handlers = {
    async status() {
      const bridge = await deps.bridge.ping();
      const selection = llm.selection();
      return {
        bridge,
        patch: await patchStatus(),
        sync: syncer.status(),
        msgCount: syncer.messageCount(),
        lastSyncAt: syncer.lastSyncAt,
        myUserId: syncer.myUserId(),
        llm: {
          available: llm.available(),
          provider: selection ? selection.provider : '',
          model: selection ? selection.model : '',
          pinned: Boolean(selection && selection.pinned)
        },
        queue: items ? items.queueStats() : { queued: 0, ready: 0, failed: 0 },
        counts: todo.counts(),
        scheduling: { running: Boolean(todo.running) },
        paths: { dataDir: dataDir(), db: store.path }
      };
    },

    async sync(args) {
      const result = await syncer.run({
        force: Boolean(args && args.force),
        incremental: Boolean(args && args.incremental)
      });
      return result;
    },

    async listConversations(args) {
      return digest.listConversations(args || {});
    },

    async listMessages(args) {
      return digest.listMessages(args || {});
    },

    async exportMessages(args) {
      return digest.export(args || {}, (args && args.format) || 'markdown', dataDir());
    },

    async summarizeConversations(args) {
      return digest.summarize(args && args.cards, { maxConversations: Number((args && args.limit) || 20) });
    },

    async generateReport(args) {
      return report.generate(args || {});
    },

    async regenerateReportDay(args) {
      return report.regenerateDay(String(args.reportId || ''), String(args.day || ''));
    },

    async latestReport() {
      return report.latest();
    },

    async updateReportItem(args) {
      return report.updateItem(String(args.itemId || ''), args.patch || {});
    },

    async exportReport(args) {
      return report.export(String(args.reportId || ''), String(args.format || 'excel'), dataDir());
    },

    /** 扫描 = 消费未分析队列（不再重扫全部历史）。 */
    async scanTodos(args) {
      return todo.scan({
        force: Boolean(args && args.force),
        immediate: Boolean(args && args.immediate)
      });
    },

    async listTodos(args) {
      return todo.list(args || {});
    },

    async todoCounts() {
      return todo.counts();
    },

    /** 事项详情：按时间排序的关键消息、事件与当前草稿。 */
    async openTodo(args) {
      const detail = todo.open(String(args.todoId || ''));
      if (!detail) throw new Error('事项不存在');
      return detail;
    },

    /** 在原事项上生成回复/追问，不需要前端切到 Case 页。 */
    async analyzeTodo(args) {
      return caseRunner.analyzeTodo(String(args.todoId || ''), {
        mode: args && args.mode === 'followup' ? 'followup' : 'answer'
      });
    },

    async snoozeTodo(args) {
      return todo.snooze(String(args.todoId || ''), { minutes: Number((args && args.minutes) || 60) });
    },

    async completeTodo(args) {
      return todo.complete(String(args.todoId || ''));
    },

    async restoreTodo(args) {
      return todo.restore(String(args.todoId || ''));
    },

    async splitTodo(args) {
      return todo.split(String(args.todoId || ''), {
        messageUid: String((args && args.messageUid) || ''),
        title: args && args.title ? String(args.title) : undefined
      });
    },

    async dismissTodo(args) {
      return todo.dismiss(String(args.todoId || ''), args || {});
    },

    /** 关注摘要：免打扰群/普通群的弱信号，不进主队列但不丢消息。 */
    async attention(args) {
      return todo.attention(args || {});
    },

    async listSuppressions() {
      return todo.listSuppressions();
    },

    async deleteSuppression(args) {
      return todo.deleteSuppression(String(args.id || ''));
    },

    async createCase(args) {
      if (args && args.todoId) return caseRunner.createFromTodo(String(args.todoId));
      return caseRunner.createFromConversation({
        conversationId: String(args.conversationId || ''),
        messageUid: args.messageUid ? String(args.messageUid) : undefined
      });
    },

    async analyzeCase(args) {
      return caseRunner.analyze(String(args.caseId || ''));
    },

    async getCase(args) {
      return caseRunner.get(String(args.caseId || ''));
    },

    async listCases() {
      return caseRunner.list();
    },

    async updateDraft(args) {
      const text = args && (args.replyText !== undefined ? args.replyText : args.content);
      return caseRunner.updateDraft(String(args.draftId || ''), String(text === undefined ? '' : text));
    },

    /** 人工起草：不经过 AI，也能直接在右侧写回复。 */
    async manualDraft(args) {
      const item = args && args.todoId
        ? caseRunner.createFromTodo(String(args.todoId))
        : caseRunner.get(String(args.caseId || ''));
      if (!item) throw new Error('事项不存在');
      return caseRunner.manualDraft(item.id, String((args && args.replyText) || ''));
    },

    async sendDraft(args) {
      return sender.sendDraft(String(args.draftId || ''), {
        confirm: Boolean(args.confirm),
        basedOnVersion: args && args.basedOnVersion !== undefined ? Number(args.basedOnVersion) : undefined,
        acceptStale: Boolean(args && args.acceptStale),
        forceLong: Boolean(args && args.forceLong)
      });
    },

    async autoFollowup(args) {
      return sender.autoFollowup(args || {});
    },

    async listAudit(args) {
      return sender.listAudit(args || {});
    },

    /** 设置页：可编辑配置项（白名单）+ 只读诊断。 */
    async getSettings() {
      const client = detectClientDir(config.clientDir);
      return {
        fields: CONFIG_FIELDS.map((field) => ({
          key: field.key,
          group: field.group,
          label: field.label,
          type: field.type,
          options: field.options || null,
          min: field.min === undefined ? null : field.min,
          max: field.max === undefined ? null : field.max,
          placeholder: field.placeholder || '',
          help: field.help || '',
          restart: Boolean(field.restart)
        })),
        values: configSnapshot(config),
        paths: {
          dataDir: dataDir(config.dataDir),
          dbPath: resolveDbPath(config.dbPath, config.dataDir),
          clientDir: client ? client.dir : '',
          settingPath: detectSettingPath(config.settingPath, client ? client.dir : null) || ''
        },
        // 兼容旧字段：其它页面仍读 config.templates / projects
        config: publicConfig(config),
        thresholds: {
          historyWeakHours: Number(config.historyWeakHours) || 24,
          historyDirectHours: Number(config.historyDirectHours) || 72,
          idleExpireDays: Number(config.idleExpireDays) || 7,
          privateUnreadDelayMin: Number(config.privateUnreadDelayMin) || 15,
          privateReplyDelayMin: Number(config.privateReplyDelayMin) || 30
        },
        projects: (config.projects || []).map((project) => ({
          id: project.id,
          name: project.name,
          aliases: project.aliases,
          keywords: project.keywords
        })),
        templates: config.followupTemplates,
        sensitiveWords: config.sensitiveWords
      };
    },

    async updateSensitiveWords(args) {
      const words = Array.isArray(args && args.words) ? args.words : [];
      if (!words.length) {
        throw new Error('敏感词不能为空：清空会让自动发送失去保护');
      }
      config.sensitiveWords = words;
      store.run(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'sensitiveWords',
        JSON.stringify(words)
      );
      store.run(
        'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        'settings.sensitiveWords',
        'config',
        JSON.stringify({ count: words.length }),
        'ok',
        'user',
        Date.now()
      );
      return { ok: true, words };
    },

    /** 三项时效阈值可调，其余不暴露成配置项。 */
    async updateThresholds(args) {
      const next = {
        historyWeakHours: clamp(Number(args && args.historyWeakHours), 1, 168, 24),
        historyDirectHours: clamp(Number(args && args.historyDirectHours), 1, 336, 72),
        idleExpireDays: clamp(Number(args && args.idleExpireDays), 1, 60, 7)
      };
      Object.assign(config, next);
      store.run(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'thresholds',
        JSON.stringify(next)
      );
      store.run(
        'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        'settings.thresholds',
        'config',
        JSON.stringify(next),
        'ok',
        'user',
        Date.now()
      );
      return next;
    },

    /** 保存运行配置：只认白名单字段，热生效；dataDir/dbPath 需重载插件。 */
    async updateConfig(args) {
      const patch = (args && (args.values || args.patch)) || {};
      // 模型路由要么整对留空（跟随默认），要么成对出现，避免只固定一半而静默失效
      if ('llmProvider' in patch || 'llmModel' in patch) {
        const nextProvider = 'llmProvider' in patch ? String(patch.llmProvider || '').trim() : String(config.llmProvider || '').trim();
        const nextModel = 'llmModel' in patch ? String(patch.llmModel || '').trim() : String(config.llmModel || '').trim();
        if (nextProvider && !nextModel) {
          return { ok: false, error: '选了模型提供方就必须选模型；两个都留空表示跟随 DSH 默认模型' };
        }
      }
      const outcome = applyConfigPatch(config, patch);
      if (outcome.errors.length) {
        return { ok: false, error: outcome.errors.join('；'), errors: outcome.errors };
      }
      const keys = Object.keys(outcome.applied);
      if (!keys.length) return { ok: true, applied: {}, restart: [], savedAt: Date.now() };
      store.run(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        'runtimeConfig',
        JSON.stringify(configSnapshot(config))
      );
      store.run(
        'INSERT INTO audit (id, action, target, payload, result, operator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        'settings.runtimeConfig',
        'config',
        JSON.stringify({ keys }),
        'ok',
        'user',
        Date.now()
      );
      logger.info(`运行配置已更新：${keys.join('、')}`);
      return { ok: true, applied: outcome.applied, restart: outcome.restart, savedAt: Date.now() };
    },

    /** 读取 DSH 当前可用的提供方与模型（设置页下拉数据源）。 */
    async llmCatalog(args) {
      const service = ctx && typeof ctx.get === 'function' ? ctx.get('llm') : undefined;
      if (!service || typeof service.listProviders !== 'function') {
        return { ok: false, groups: [], failures: [], default: llm.selection ? llm.selection() : null, error: '当前 profile 没有可用的模型目录' };
      }
      const now = Date.now();
      if (!(args && args.refresh) && catalogCache && now - catalogAt < 60000) return catalogCache;
      const groups = [];
      const failures = [];
      for (const provider of service.listProviders() || []) {
        try {
          const models = await service.listModels(provider.id);
          const entries = [];
          for (const model of models || []) {
            let efforts = null;
            try {
              const info = typeof service.resolveModelInfo === 'function'
                ? await service.resolveModelInfo(provider.id, model.id)
                : null;
              if (info && info.reasoning && Array.isArray(info.reasoning.efforts) && info.reasoning.efforts.length) {
                efforts = info.reasoning.efforts.map((effort) => ({ id: effort.id, name: effort.name || effort.id }));
              }
            } catch {
              efforts = null;
            }
            entries.push({ id: model.id, name: model.name || model.id, efforts });
          }
          groups.push({ id: provider.id, name: provider.name || provider.id, models: entries });
        } catch (error) {
          failures.push({ id: provider.id, name: provider.name || provider.id, message: error instanceof Error ? error.message : String(error) });
        }
      }
      const result = {
        ok: true,
        groups,
        failures,
        default: llm.selection ? llm.selection() : null,
        fetchedAt: now
      };
      catalogCache = result;
      catalogAt = now;
      return result;
    },

    async patchStatus() {
      return patchStatus();
    },

    async tools() {
      return { available: Boolean(store) };
    },

    /** 诊断：查看默认模型选择与模型流的原始分片。 */
    async llmProbe(args) {
      const selection = llm.selection();
      if (!selection) return { selection: null, error: '没有可用的默认模型' };
      const service = llm.ctx && typeof llm.ctx.get === 'function' ? llm.ctx.get('llm') : undefined;
      if (!service) return { selection, error: '没有 llm 服务' };
      const chunks = [];
      try {
        const stream = service.stream({
          provider: selection.provider,
          model: selection.model,
          messages: [
            {
              role: 'user',
              content: [{ type: 'text', text: String((args && args.prompt) || '只回复两个字：收到') }]
            }
          ],
          maxTokens: 64
        });
        for await (const chunk of stream) {
          chunks.push(chunk);
          if (chunks.length >= 40) break;
        }
      } catch (error) {
        return { selection, chunks, error: error instanceof Error ? error.message : String(error) };
      }
      let direct = '';
      try {
        direct = await llm.complete({ prompt: String((args && args.prompt) || '只回复两个字：收到'), maxTokens: Number((args && args.maxTokens) || 128), reasoningEffort: args && args.effort });
      } catch (error) {
        direct = `ERR: ${error instanceof Error ? error.message : String(error)}`;
      }
      return { selection, chunkCount: chunks.length, direct };
    }
  };

  return async function dispatch(payload) {
    const op = payload && typeof payload.op === 'string' ? payload.op : '';
    const handler = handlers[op];
    if (!handler) {
      return { ok: false, error: `未知操作：${op}` };
    }
    try {
      const result = await handler(payload.args || {});
      return { ok: true, data: result === undefined ? null : result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`操作 ${op} 失败：${message}`);
      return { ok: false, error: message };
    }
  };
}

function clamp(value, min, max, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** 暴露给面板的配置（不含任何密钥或本机敏感路径细节）。 */
function publicConfig(config) {
  return {
    mcpPort: config.mcpPort,
    syncIntervalSec: config.syncIntervalSec,
    scanIntervalSec: config.scanIntervalSec,
    autoFollowup: config.autoFollowup,
    autoFollowupDailyLimit: config.autoFollowupDailyLimit,
    autoFollowupCooldownMin: config.autoFollowupCooldownMin,
    perDayTasks: config.perDayTasks,
    keepWeekend: config.keepWeekend,
    projects: (config.projects || []).map((project) => ({
      id: project.id,
      name: project.name,
      aliases: project.aliases,
      keywords: project.keywords
    }))
  };
}

/** 补丁状态检测：看客户端 mcp-tools.js 里是否已包含 send_message。 */
export function createPatchStatus(config) {
  return async function patchStatus() {
    const client = detectClientDir(config.clientDir);
    if (!client) {
      return { applied: false, detected: false, message: '未找到 EpointMsg 客户端安装目录' };
    }
    const backups = listBackups(client.dir);
    return {
      applied: null,
      detected: true,
      clientDir: client.dir,
      asar: client.asar,
      asarSize: safeSize(client.asar),
      backups,
      message: '请运行 scripts/patch-mcp/status.js 获取精确补丁状态'
    };
  };
}

function listBackups(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => /^app\.asar\.bak/.test(name))
      .map((name) => ({ name, size: safeSize(join(dir, name)) }))
      .slice(0, 10);
  } catch {
    return [];
  }
}

function safeSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
