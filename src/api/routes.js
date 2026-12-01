/**
 * Client → Host 的操作分发。
 *
 * 面板（浏览器）通过同源 POST /epoint-chat-panel/api 调用这里的 op，
 * 请求体形如 { op: 'listTodos', args: {...} }。
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { detectClientDir, dataDir } from '../paths.js';

export function createApi(deps) {
  const {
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
      return todo.scan({ force: Boolean(args && args.force) });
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

    async getSettings() {
      return {
        config: publicConfig(config),
        thresholds: {
          historyWeakHours: Number(config.historyWeakHours) || 24,
          historyDirectHours: Number(config.historyDirectHours) || 72,
          idleExpireDays: Number(config.idleExpireDays) || 7,
          privateUnreadDelayMin: Number(config.privateUnreadDelayMin) || 15,
          privateReplyDelayMin: Number(config.privateReplyDelayMin) || 30
        },
        // 面板只需要项目名称与匹配规则，本机绝对路径不外泄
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
