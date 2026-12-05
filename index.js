/**
 * 新点即时通讯智能面板 · Host 插件入口。
 *
 * 职责：MCP 同步、SQLite 存储、待办/任务清单引擎、办理工作台、发送与审计，
 * 以及把面板需要的操作通过同源 HTTP 路由暴露给浏览器端（client.js）。
 * 不渲染任何 UI。
 */
import { resolveConfig, applyConfigPatch } from './src/config.js';
import { dbPath, detectClientDir, detectSettingPath, dataDir } from './src/paths.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './src/store/db.js';
import { McpBridge } from './src/bridge/mcp.js';
import { Syncer } from './src/sync/syncer.js';
import { DigestEngine } from './src/engine/digest.js';
import { TodoEngine } from './src/engine/todo.js';
import { ItemEngine } from './src/engine/item-engine.js';
import { ReportEngine } from './src/engine/report.js';
import { LlmHelper } from './src/engine/llm.js';
import { CaseRunner } from './src/case/runner.js';
import { Investigator } from './src/case/investigator.js';
import { Sender } from './src/send/sender.js';
import { createApi, createPatchStatus } from './src/api/routes.js';

const API_PATH = '/epoint-chat-panel/api';
const DEFAULT_EVENT_LIMIT = 5;

function createLogger(dir) {
  const prefix = '[epoint-chat-panel]';
  const write = (level, args) => {
    const text = args
      .map((arg) => {
        if (arg instanceof Error) return `${arg.message}\n${arg.stack || ''}`;
        if (typeof arg === 'object') {
          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        }
        return String(arg);
      })
      .join(' ');
    const line = `${new Date().toISOString()} [${level}] ${text}`;
    const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log';
    console[method](prefix, text);
    try {
      appendFileSync(join(dir || dataDir(), 'plugin.log'), `${line}\n`);
    } catch {
      /* 日志失败不能影响主流程 */
    }
  };
  return {
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args)
  };
}

/** 兼容不同宿主的 logger（有 ctx.logger 就优先用）。 */
function loggerOf(ctx, dir) {
  const fallback = createLogger(dir);
  const host = ctx && typeof ctx.get === 'function' ? ctx.get('logger') : undefined;
  if (!host || typeof host.info !== 'function') return fallback;
  return {
    info: (...args) => host.info(...args),
    warn: (...args) => (host.warn || host.info)(...args),
    error: (...args) => (host.error || host.warn || host.info)(...args)
  };
}

/**
 * 等服务就绪后再执行注册。
 *
 * 重启 Harness 时各插件的激活顺序不保证，本插件可能在 webServer / tools
 * 之前 apply；此时同步取服务会拿到 undefined，导致面板 API 或工具没注册。
 * 这里先尝试一次，未就绪则短间隔重试，插件卸载时清理定时器。
 */
function registerWhenReady(ctx, serviceName, run, logger, { retries = 60, interval = 500 } = {}) {
  let stopped = false;
  let timer = null;
  let done = false;
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
  const attempt = (left) => {
    if (stopped || done) return;
    const service = typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined;
    if (service) {
      done = true;
      try {
        run(service);
      } catch (error) {
        logger.error(`${serviceName} 注册失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    if (left <= 0) {
      logger.warn(`${serviceName} 服务始终未就绪，相关能力未注册（插件仍保持加载）`);
      return;
    }
    timer = setTimeout(() => attempt(left - 1), interval);
    if (typeof timer.unref === 'function') timer.unref();
  };
  ctx.effect(() => {
    attempt(retries);
    return stop;
  });
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  let logger;
  try {
    mkdirSync(dataDir(config.dataDir), { recursive: true });
  } catch {
    /* 目录创建失败时退化到 console */
  }
  logger = loggerOf(ctx, dataDir(config.dataDir));
  logger.info('插件开始加载');

  // 配置里的敏感词若已由面板保存过，优先用库里的
  let ready = null;
  const listeners = new Set();
  const state = {
    store: null,
    bridge: null,
    syncer: null,
    digest: null,
    todo: null,
    items: null,
    report: null,
    caseRunner: null,
    sender: null,
    llm: null,
    dispatch: null,
    lastEvent: null,
    disposed: false
  };

  /** 向面板推事件（客户端轮询 status 时取走最近一条）。 */
  function emit(type, payload) {
    state.lastEvent = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, type, payload, at: Date.now() };
    for (const listener of listeners) {
      try {
        listener(state.lastEvent);
      } catch {
        /* 监听者异常不影响主流程 */
      }
    }
  }

  async function ensureReady() {
    if (state.disposed) throw new Error('插件已卸载');
    if (ready) return ready;
    ready = (async () => {
      const store = await openStore(dbPath(config.dbPath, config.dataDir));
      state.store = store;

      // 面板保存过的运行配置（路径/模型/间隔/阈值/项目/模板）覆盖默认值
      const savedRuntime = store.get("SELECT value FROM settings WHERE key = 'runtimeConfig'");
      if (savedRuntime && savedRuntime.value) {
        try {
          const parsed = JSON.parse(savedRuntime.value);
          const outcome = applyConfigPatch(config, parsed || {});
          const keys = Object.keys(outcome.applied || {});
          if (keys.length) logger.info(`已应用面板保存的运行配置：${keys.join('、')}`);
          if (outcome.errors && outcome.errors.length) logger.warn(`运行配置部分无效：${outcome.errors.join('；')}`);
        } catch (error) {
          logger.warn(`运行配置解析失败，使用默认值：${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // 敏感词覆盖
      const saved = store.get("SELECT value FROM settings WHERE key = 'sensitiveWords'");
      if (saved && saved.value) {
        try {
          const words = JSON.parse(saved.value);
          if (Array.isArray(words) && words.length) config.sensitiveWords = words;
        } catch {
          /* 忽略损坏的值 */
        }
      }

      // 面板保存过的时效阈值优先
      const savedThresholds = store.get("SELECT value FROM settings WHERE key = 'thresholds'");
      if (savedThresholds && savedThresholds.value) {
        try {
          const parsed = JSON.parse(savedThresholds.value);
          if (parsed && typeof parsed === 'object') {
            for (const key of ['historyWeakHours', 'historyDirectHours', 'idleExpireDays']) {
              if (Number(parsed[key]) > 0) config[key] = Number(parsed[key]);
            }
          }
        } catch {
          /* 损坏的阈值退回默认 */
        }
      }

      const resolvePaths = () => {
        const client = detectClientDir(config.clientDir);
        return {
          clientDir: client ? client.dir : null,
          settingPath: detectSettingPath(config.settingPath, client ? client.dir : null)
        };
      };

      const bridge = new McpBridge(config, resolvePaths);
      state.bridge = bridge;
      // 传配置引用：面板改了模型路由，下一次调用立即生效
      const llm = new LlmHelper(ctx, logger, { config });
      state.llm = llm;
      const syncer = new Syncer({
        bridge,
        store,
        config,
        logger,
        onProgress: (progress) => emit('sync.progress', progress)
      });
      state.syncer = syncer;
      state.digest = new DigestEngine({ store, config, llm, logger });
      // 事项引擎先装，TodoEngine 只负责查询与状态机
      state.items = new ItemEngine({ store, config, llm, logger, syncer });
      try {
        const backfilled = state.items.backfillContext();
        if (backfilled.linked) {
          logger.info(`已为 ${backfilled.repaired} 个事项补齐 ${backfilled.linked} 条历史上下文`);
        }
      } catch (error) {
        logger.warn(`历史上下文补齐失败：${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const reassigned = state.items.backfillProjectByPeople();
        if (reassigned.updated) {
          logger.info(`已按人员配置纠正 ${reassigned.updated} 个事项的项目归属`);
        }
      } catch (error) {
        logger.warn(`项目归属回填失败：${error instanceof Error ? error.message : String(error)}`);
      }
      state.todo = new TodoEngine({ store, config, llm, logger, syncer, items: state.items });
      state.report = new ReportEngine({ store, config, llm, logger });
      state.caseRunner = new CaseRunner({ store, config, llm, logger, syncer });
      state.sender = new Sender({ bridge, store, config, logger, caseRunner: state.caseRunner });
      // 排查闭环：状态机 + 防抖续轮；ItemEngine 通过钩子属性接入（避免装配顺序耦合）
      state.investigator = new Investigator({
        store,
        config,
        llm,
        logger,
        caseRunner: state.caseRunner,
        sender: state.sender,
        emit
      });
      state.items.investigator = state.investigator;

      const patchStatus = createPatchStatus(config);
      state.dispatch = createApi({
        ctx,
        config,
        store,
        bridge,
        syncer,
        digest: state.digest,
        todo: state.todo,
        items: state.items,
        report: state.report,
        caseRunner: state.caseRunner,
        sender: state.sender,
        investigator: state.investigator,
        llm,
        patchStatus,
        logger
      });
      return state;
    })().catch((error) => {
      // 初始化失败（无 node:sqlite、磁盘满等）不应把后续请求永久钉死在 rejected 状态
      ready = null;
      throw error;
    });
    return ready;
  }

  // ---- 给 agent 用的工具（发送类工具不注册，避免模型自主发送） ----
  registerWhenReady(
    ctx,
    'tools',
    (tools) => {
      registerTools(ctx, tools, { ensureReady, config, logger });
      logger.info('已注册 agent 工具：chat_search_messages / chat_get_thread / project_locate / code_search');
    },
    logger
  );

  // ---- HTTP 路由：面板的所有读写都走这里（同源、带认证 cookie） ----
  registerWhenReady(
    ctx,
    'webServer',
    (webServer) => {
      if (typeof webServer.register !== 'function') {
        logger.warn('webServer 不支持 register，面板 API 未注册');
        return;
      }
      ctx.effect(() =>
        webServer.register({
          kind: 'prefix',
          path: API_PATH,
          handler: (req, res) => handleApiRequest(req, res, { ensureReady, logger })
        })
      );
      logger.info(`已注册面板 API：${API_PATH}`);
    },
    logger
  );

  async function handleApiRequest(req, res, context) {
    const { ensureReady: readyFn, logger: log } = context;
    try {
      if (req.method !== 'POST') {
        return writeJson(res, 405, { ok: false, error: '只接受 POST' });
      }
      // 只接受本机浏览器的同源请求；本机脚本调试需显式带 x-epoint-panel 头
      const origin = req.headers.origin;
      const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
      const hasPanelHeader = req.headers['x-epoint-panel'] === '1';
      if (origin) {
        if (!loopback.test(origin)) {
          return writeJson(res, 403, { ok: false, error: '拒绝跨站请求' });
        }
      } else if (!hasPanelHeader) {
        return writeJson(res, 403, { ok: false, error: '拒绝未标识来源的请求' });
      }
      const raw = await readBody(req, 2 * 1024 * 1024);
      let payload = {};
      if (raw) {
        try {
          payload = JSON.parse(raw);
        } catch {
          return writeJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        }
      }
      if (payload.op === 'events') {
        return writeJson(res, 200, { ok: true, data: state.lastEvent });
      }
      await readyFn();
      const result = await state.dispatch(payload);
      return writeJson(res, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error(`API 处理失败：${message}`);
      return writeJson(res, 500, { ok: false, error: message });
    }
  }

  // ---- 定时器：增量同步 + 待办扫描（每轮重读配置，改完间隔立即生效） ----
  ctx.effect(() => {
    let stopped = false;
    const timers = new Set();

    const later = (fn, delayMs) => {
      const timer = setTimeout(fn, delayMs);
      if (typeof timer.unref === 'function') timer.unref();
      timers.add(timer);
      return timer;
    };

    /** 递归排期：每次执行完再按当前配置算下一轮等待时长。 */
    const loop = (label, run, key, minSec) => {
      const schedule = () => {
        if (stopped) return;
        const sec = Math.max(minSec, Number(config[key]) || minSec);
        later(tick, sec * 1000);
      };
      const tick = () => {
        if (stopped) return;
        Promise.resolve()
          .then(run)
          .catch((error) => logger.warn(`${label}失败：${error instanceof Error ? error.message : String(error)}`))
          .finally(schedule);
      };
      schedule();
    };

    /** 消费未分析队列：轻量、可重入保护，失败只记日志。 */
    const drainQueue = (reason) => {
      if (stopped) return null;
      return ensureReady()
        .then((deps) => deps.todo.scan())
        .then((result) => {
          if (result && (result.created || result.merged || result.waiting)) {
            emit('item.updated', {
              created: result.created || 0,
              merged: result.merged || 0,
              waiting: result.waiting || 0,
              attention: result.attention || 0,
              expired: result.expired || 0
            });
          }
          return result;
        })
        .catch((error) => logger.warn(`${reason}失败：${error instanceof Error ? error.message : String(error)}`));
    };

    loop('定时同步', async () => {
      const deps = await ensureReady();
      if (deps.syncer.running) return null;
      const result = await deps.syncer.run({ incremental: true }).catch((error) => {
        logger.warn(`定时同步失败：${error.message}`);
        return null;
      });
      // 同步落库后再分析，避免扫描读到半截数据
      if (result && result.added) await drainQueue('同步后队列分析');
      return result;
    }, 'syncIntervalSec', 15);

    loop('队列分析', () => drainQueue('队列分析'), 'analysisIntervalSec', 30);

    // 批量解决复核（P1）：定时扫"会话有新消息的活跃事项"，确认已解决的自动收尾
    loop('批量解决复核', async () => {
      const deps = await ensureReady();
      if (!deps.investigator) return null;
      const result = await deps.investigator.reviewResolutions({ limit: 10 });
      if (result && (result.resolved || result.suspected)) {
        emit('item.updated', {
          kind: 'resolution',
          resolved: result.resolved || 0,
          suspected: result.suspected || 0
        });
      }
      return result;
    }, 'resolveCheckIntervalSec', 300);

    // 追问等待超时巡检（P1）：超时只提醒，不关闭事项、不自动重发
    loop('排查等待超时巡检', async () => {
      const deps = await ensureReady();
      if (!deps.investigator) return null;
      const result = deps.investigator.checkAwaitingTimeout();
      if (result && result.notified) emit('item.updated', { kind: 'invest.timeout', notified: result.notified });
      return result;
    }, 'analysisIntervalSec', 60);

    // 启动后 10 秒做一次轻量同步，让面板尽快有数据
    later(() => {
      ensureReady()
        .then((deps) => deps.syncer.run({ incremental: true }))
        .catch(() => { /* 首次同步失败交给定时器重试 */ });
    }, 10000);

    return () => {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      // 先停调度，再关库：避免还在跑的同步/扫描访问已关闭的连接
      state.disposed = true;
      if (state.store) {
        try {
          state.store.close();
        } catch {
          /* 关闭异常不影响卸载 */
        }
      }
    };
  });


  // 排查防抖定时器独立清理：不依赖定时器 effect 的执行顺序
  ctx.effect(() => () => {
    if (state.investigator) state.investigator.dispose();
  });

  logger.info(`已加载（数据目录 ${dataDir(config.dataDir)}）`);
}

/** 注册检索类工具（`chat_send_message` 刻意不注册，避免模型自主发送）。 */
function registerTools(ctx, rawTools, { ensureReady, config, logger }) {
  if (!rawTools || typeof rawTools.register !== 'function') return;

  /** 统一的文本输出声明。 */
  const textOutput = {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string', description: '结果正文' } },
      required: ['text']
    },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }]
  };

  const definitions = [
    {
      name: 'chat_search_messages',
      description: '在本地已同步的即时通讯记录里检索消息，返回命中的消息片段与会话信息。',
      parameters: {
        type: 'object',
        properties: {
          keyword: { type: 'string', description: '要检索的关键词' },
          conversationId: { type: 'string', description: '限定会话 id（形如 1_<userId> 或 3_<groupId>），可省略' },
          from: { type: 'number', description: '起始毫秒时间戳，可省略' },
          to: { type: 'number', description: '结束毫秒时间戳，可省略' },
          limit: { type: 'number', description: '返回条数上限，默认 20，最大 100' }
        },
        required: ['keyword']
      },
      output: textOutput,
      async execute(args) {
        const { store } = await ensureReady();
        const limit = Math.min(Number(args.limit) || 20, 100);
        const params = [`%${String(args.keyword || '')}%`];
        let sql = `SELECT m.message_uid AS uid, m.conversation_id AS conversationId, c.title AS conversationTitle,
                          m.sender_name AS senderName, m.direction, m.content_text AS text, m.sent_time AS sentTime
                   FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
                   WHERE m.content_text LIKE ?`;
        if (args.conversationId) {
          sql += ' AND m.conversation_id = ?';
          params.push(String(args.conversationId));
        }
        if (args.from) {
          sql += ' AND m.sent_time >= ?';
          params.push(Number(args.from));
        }
        if (args.to) {
          sql += ' AND m.sent_time <= ?';
          params.push(Number(args.to));
        }
        sql += ' ORDER BY m.sent_time DESC LIMIT ?';
        params.push(limit);
        const rows = store.all(sql, ...params);
        return {
          text: rows.length
            ? rows
                .map(
                  (row) =>
                    `${readableTime(row.sentTime)} [${row.conversationTitle || row.conversationId}] ${row.direction === 1 ? '我' : row.senderName}: ${row.text}`
                )
                .join('\n')
            : '未在本地库中找到匹配的消息'
        };
      }
    },
    {
      name: 'chat_get_thread',
      description: '取某个会话最近的消息上下文，用于还原问题经过。',
      parameters: {
        type: 'object',
        properties: {
          conversationId: { type: 'string', description: '会话 id（形如 1_<userId> 或 3_<groupId>）' },
          limit: { type: 'number', description: '返回条数，默认 20，最大 60' }
        },
        required: ['conversationId']
      },
      output: textOutput,
      async execute(args) {
        const { store } = await ensureReady();
        const limit = Math.min(Number(args.limit) || 20, 60);
        const rows = store.all(
          `SELECT sender_name AS senderName, direction, content_text AS text, sent_time AS sentTime
           FROM messages WHERE conversation_id = ? ORDER BY sent_time DESC LIMIT ?`,
          String(args.conversationId || ''),
          limit
        );
        return {
          text:
            rows
              .reverse()
              .map(
                (row) => `${readableTime(row.sentTime)} ${row.direction === 1 ? '我' : row.senderName}: ${row.text}`
              )
              .join('\n') || '该会话没有本地消息'
        };
      }
    },
    {
      name: 'project_locate',
      description: '判断某个会话或文本属于哪个项目（淮安/临沂/无锡）：优先按项目配置的人员归属，其次按文本关键词；并给出三层代码路径与可写模块。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要判断的项目相关文本（可省略，给了 conversationId 时会先按人员归属判断）' },
          conversationId: { type: 'string', description: '会话 id（形如 1_<userId> 或 3_<groupId>），可省略' }
        }
      },
      output: textOutput,
      async execute(args) {
        const { store } = await ensureReady();
        const { matchProject, writableModulesOf } = await import('./src/config.js');
        const { resolveProjectByPeople } = await import('./src/engine/project-people.js');
        let project = null;
        let basis = '';
        let member = '';
        const conversationId = String((args && args.conversationId) || '').trim();
        if (conversationId) {
          const conversation = store.get('SELECT * FROM conversations WHERE id = ?', conversationId);
          if (conversation) {
            const people = resolveProjectByPeople({ projects: config.projects, conversation, message: null, store });
            if (people) {
              project = people.project;
              basis = '按人员（' + (people.detail || '人员归属') + '）';
              member = String(people.memberLabel || '');
            }
          }
        }
        if (!project) {
          project = matchProject(config.projects, String((args && args.text) || ''));
          if (project) basis = '按文本关键词';
        }
        if (!project) {
          return { text: '未能判断项目：可以补 conversationId 按人员归属判断，或在设置里给项目配置 members（人员）；也可以明确说下是淮安、临沂还是无锡。' };
        }
        return {
          text: [
            `项目：${project.name}`,
            basis ? `归属依据：${basis}` : '',
            member ? `命中人员：${member}` : '',
            `项目层：${project.repoProject}`,
            project.repoProvince ? `省版层：${project.repoProvince}（只读）` : '',
            project.repoProduct ? `产品层：${project.repoProduct}（只读）` : '',
            project.claudeMdPath ? `项目约定：${project.claudeMdPath}` : '',
            `可改模块：${writableModulesOf(project).join('、') || '未见声明'}`
          ]
            .filter(Boolean)
            .join('\n')
        };
      }
    },
    {
      name: 'code_search',
      description: '在指定项目的代码层里做文本检索，返回 文件:行号 命中，用于给答复提供可回查的依据。',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: '项目 id：huaian / linyi / wuxi，可省略（默认第一个项目）' },
          pattern: { type: 'string', description: '检索关键词或正则，多个词用空格分隔' },
          limit: { type: 'number', description: '命中条数上限，默认 30，最大 80' }
        },
        required: ['pattern']
      },
      output: textOutput,
      async execute(args) {
        await ensureReady();
        const { searchCode } = await import('./src/case/code-search.js');
        const { layeredRoots } = await import('./src/case/runner.js');
        const projects = config.projects || [];
        const project =
          projects.find((entry) => entry.id === args.project) ||
          projects.find((entry) => entry.name === args.project) ||
          projects[0];
        if (!project) return { text: '没有配置任何项目路径' };
        const result = searchCode(layeredRoots(project), {
          pattern: String(args.pattern || ''),
          limit: Math.min(Number(args.limit) || 30, 80)
        });
        return {
          text: result.hits.length
            ? result.hits.map((hit) => `${hit.relative}:${hit.line} — ${hit.text}`).join('\n')
            : '未在项目中找到匹配内容'
        };
      }
    }
  ];

  for (const definition of definitions) {
    try {
      ctx.effect(() => rawTools.register(definition));
    } catch (error) {
      logger.warn(`注册工具 ${definition.name} 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** 毫秒时间戳 → 'YYYY-MM-DD HH:mm'。 */
function readableTime(timestamp) {
  const value = Number(timestamp);
  if (!value) return '';
  const date = new Date(value);
  const pad = (num) => String(num).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function writeJson(res, status, body) {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store'
  });
  res.end(text);
}

/** 读取请求体（带大小上限）。 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
