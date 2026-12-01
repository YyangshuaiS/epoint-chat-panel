/**
 * 配置读取与默认值。
 *
 * 插件不导出 Config（避免依赖宿主内部的 schemastery），
 * 所有配置项在 cordis.patch.yml 里给出，缺失时用这里的默认值兜底。
 */

/** 默认三个项目的注册表（对应本机三层代码库，见需求文档 5.2 / 附录 C）。 */
export const DEFAULT_PROJECTS = [
  {
    id: 'huaian',
    name: '淮安',
    aliases: ['淮安市公共资源交易', '淮安'],
    repoProject: 'E:/workspace/huaianCS',
    repoProvince: 'E:/workspace/jiangsu',
    repoProduct: 'E:/BZBCODE/7.1.40.5/SubSys',
    claudeMdPath: 'E:/workspace/huaianCS/CLAUDE.md',
    codegraphIndex: 'E:/workspace/huaianCS/.codegraph/codegraph.db',
    keywords: ['E3208000', 'HAYX', 'HAGQCG', 'HAJD'],
    owner: ''
  },
  {
    id: 'linyi',
    name: '临沂',
    aliases: ['临沂市公共资源交易', '临沂'],
    repoProject: 'E:/workspace/linyi/dzjy-linyi-test',
    repoProvince: null,
    repoProduct: 'E:/BZBCODE/8.0',
    claudeMdPath: 'E:/workspace/linyi/dzjy-linyi-test/CLAUDE.md',
    codegraphIndex: 'E:/workspace/linyi/dzjy-linyi-test/.codegraph/codegraph.db',
    keywords: ['SDGP37', '26GCXM', '26GCJT'],
    owner: ''
  },
  {
    id: 'wuxi',
    name: '无锡',
    aliases: ['无锡市公共资源', '无锡'],
    repoProject: 'E:/workspace/WXSL',
    repoProvince: null,
    repoProduct: null,
    claudeMdPath: 'E:/workspace/WXSL/CLAUDE.md',
    codegraphIndex: 'E:/workspace/WXSL/.codegraph/codegraph.db',
    keywords: ['WXYX', 'E3202000'],
    owner: ''
  }
];

/** 固定追问模板（需求文档 6.7）：自动发送只能命中这些文案。 */
export const FOLLOWUP_TEMPLATES = [
  {
    id: 'page-url',
    name: '页面地址类',
    match: ['页面', '地址', '哪个页面', '链接', '入口', '菜单'],
    text: '麻烦补充下具体页面地址，我看下对应逻辑。'
  },
  {
    id: 'project-no',
    name: '项目编号类',
    match: ['项目编号', '标段', '标段编号', '哪个项目', '项目号'],
    text: '麻烦补充下项目编号/标段编号。'
  },
  {
    id: 'error-text',
    name: '报错信息类',
    match: ['报错', '异常', '错误', '日志', '堆栈', '截图'],
    text: '麻烦补充下报错截图或报错原文。'
  },
  {
    id: 'environment',
    name: '环境类',
    match: ['环境', '测试环境', '正式环境', '生产', '预发'],
    text: '麻烦确认下是测试环境还是正式环境。'
  },
  {
    id: 'reproduce',
    name: '复现步骤类',
    match: ['复现', '步骤', '怎么操作', '如何操作'],
    text: '麻烦补充下复现步骤。'
  }
];

/** 默认敏感词（自动发送前拦截，命中转人工）。 */
export const DEFAULT_SENSITIVE_WORDS = [
  '客户', '业主', '招标人', '投标人', '中标价', '合同金额', '万元', '亿元', '部队', '军工', '涉密', '保密'
];

/** 默认配置。 */
export const DEFAULT_CONFIG = {
  mcpPort: 9527,
  mcpHost: '127.0.0.1',
  /** 客户端安装目录（含 resources/app.asar）；为空时自动探测。 */
  clientDir: '',
  /** setting_rong.json 路径；为空时按 clientDir/用户 Roaming 自动探测。 */
  settingPath: '',
  /** 插件数据目录（panel.db/日志/导出）；为空用 <DSH_HOME>/epoint-chat-panel。 */
  dataDir: '',
  /** 数据库文件（也可填目录）；为空用 <数据目录>/panel.db。 */
  dbPath: '',
  syncIntervalSec: 60,
  scanIntervalSec: 300,
  /** 事项队列轮询间隔：只要还有未分析消息就更快回收。 */
  analysisIntervalSec: 120,
  /** 历史回看窗口：弱信号 24 小时，直接找我 72 小时。 */
  historyWeakHours: 24,
  historyDirectHours: 72,
  /** 无活动事项自动过期天数（置顶/有截止时间/稍后中的不参与）。 */
  idleExpireDays: 7,
  /** 私聊静默：未读 15 分钟、已读未回 30 分钟才进候选。 */
  privateUnreadDelayMin: 15,
  privateReplyDelayMin: 30,
  /** 关注摘要回看天数。 */
  attentionDays: 3,
  /** 发送成功后是否自动切下一条（默认关闭，避免误切）。 */
  autoNextAfterSend: false,
  /** 首次全量同步单会话翻页上限（保护）。 */
  maxPagesPerConversation: 600,
  autoFollowup: true,
  autoFollowupDailyLimit: 3,
  autoFollowupCooldownMin: 30,
  /** LLM 固定走官方 DeepSeek 账号，不跟随 DSH 默认的第三方套餐路由。 */
  llmProvider: 'deepseek-account',
  llmModel: 'deepseek-flash',
  llmReasoningEffort: 'low',
  perDayTasks: 5,
  keepWeekend: false,
  projects: DEFAULT_PROJECTS,
  followupTemplates: FOLLOWUP_TEMPLATES,
  sensitiveWords: DEFAULT_SENSITIVE_WORDS,
  /** 办理工作台检索上限。 */
  codeSearchLimit: 80,
  /** LLM 精炼单批上限（批越大越容易被 max_tokens 截断）。 */
  llmBatchSize: 8
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 合并用户配置与默认值（浅合并 + 数组合并替换）。 */
export function resolveConfig(raw) {
  const config = { ...DEFAULT_CONFIG };
  if (!isObject(raw)) return config;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      config[key] = value;
      continue;
    }
    if (isObject(value) && isObject(config[key])) {
      config[key] = { ...config[key], ...value };
      continue;
    }
    config[key] = value;
  }
  return config;
}

/** 按 id / 别名 / 关键词匹配项目。 */
export function matchProject(projects, text) {
  if (!text) return null;
  const haystack = String(text);
  for (const project of projects || []) {
    const names = [project.id, project.name, ...(project.aliases || [])].filter(Boolean);
    for (const name of names) {
      if (haystack.includes(name)) return project;
    }
  }
  for (const project of projects || []) {
    for (const keyword of project.keywords || []) {
      if (keyword && haystack.toUpperCase().includes(String(keyword).toUpperCase())) return project;
    }
  }
  return null;
}

/** 该项目可写的模块（来自项目约定的绝对底线）。 */
export function writableModulesOf(project) {
  const map = {
    huaian: ['ZtbCustomMis_huaian'],
    linyi: [],
    wuxi: []
  };
  return map[project && project.id] || [];
}

// ---------------------------------------------------------------- 可配置项

/**
 * 面板「设置」页可编辑的配置项（也是 updateConfig 的白名单）。
 * - type: text / number / boolean / select / json
 * - restart: 改动后需要重载插件（涉及已打开的资源）
 */
export const CONFIG_FIELDS = [
  { key: 'clientDir', group: 'path', label: '通讯客户端安装目录', type: 'text',
    placeholder: '例如 C:/Users/xxx/AppData/Local/Programs/EpointMsg',
    help: '含 resources/app.asar 的目录；留空按常见安装位置自动探测' },
  { key: 'settingPath', group: 'path', label: '客户端配置文件 setting_rong.json', type: 'text',
    placeholder: '留空自动探测',
    help: 'MCP 令牌来源；留空按 Roaming/EpointMsg 与安装目录自动探测' },
  { key: 'mcpHost', group: 'path', label: 'MCP 主机', type: 'text', placeholder: '127.0.0.1' },
  { key: 'mcpPort', group: 'path', label: 'MCP 端口', type: 'number', min: 1, max: 65535 },
  { key: 'dataDir', group: 'path', label: '数据目录', type: 'text', restart: true,
    placeholder: '留空用 <DSH_HOME>/epoint-chat-panel',
    help: 'panel.db、日志与导出文件的位置' },
  { key: 'dbPath', group: 'path', label: '消息数据库', type: 'text', restart: true,
    placeholder: '留空用 <数据目录>/panel.db',
    help: '可填 .db 文件或目录（目录下取 panel.db）' },

  { key: 'llmProvider', group: 'model', label: '模型提供方', type: 'text',
    placeholder: '留空跟随 DSH 当前默认模型',
    help: '填 deepseek-account 等固定路由；留空则用 DSH 里选中的默认模型' },
  { key: 'llmModel', group: 'model', label: '模型名称', type: 'text', placeholder: 'deepseek-flash' },
  { key: 'llmReasoningEffort', group: 'model', label: '推理档位', type: 'select',
    options: ['none', 'low', 'medium', 'high'],
    help: '长输出的任务清单必须用 none，否则正文会被推理吃光' },

  { key: 'syncIntervalSec', group: 'rhythm', label: '同步间隔（秒）', type: 'number', min: 15, max: 3600 },
  { key: 'analysisIntervalSec', group: 'rhythm', label: '队列分析间隔（秒）', type: 'number', min: 30, max: 3600 },

  { key: 'historyWeakHours', group: 'item', label: '弱信号回看（小时）', type: 'number', min: 1, max: 168 },
  { key: 'historyDirectHours', group: 'item', label: '直接找我回看（小时）', type: 'number', min: 1, max: 336 },
  { key: 'idleExpireDays', group: 'item', label: '无活动归档（天）', type: 'number', min: 1, max: 60 },
  { key: 'privateUnreadDelayMin', group: 'item', label: '私聊未读静默（分钟）', type: 'number', min: 0, max: 240 },
  { key: 'privateReplyDelayMin', group: 'item', label: '私聊已读未回静默（分钟）', type: 'number', min: 0, max: 480 },
  { key: 'attentionDays', group: 'item', label: '关注摘要回看（天）', type: 'number', min: 1, max: 30 },

  { key: 'perDayTasks', group: 'report', label: '每天任务条数', type: 'number', min: 1, max: 20 },
  { key: 'keepWeekend', group: 'report', label: '任务清单包含周末', type: 'boolean' },

  { key: 'autoFollowup', group: 'auto', label: '允许自动追问', type: 'boolean',
    help: '只对固定模板、非敏感词、未超频的同事会话生效' },
  { key: 'autoFollowupDailyLimit', group: 'auto', label: '单会话每日上限', type: 'number', min: 1, max: 50 },
  { key: 'autoFollowupCooldownMin', group: 'auto', label: '冷却（分钟）', type: 'number', min: 1, max: 1440 },

  { key: 'projects', group: 'data', label: '项目映射', type: 'json', maxItems: 30,
    normalizeItem: normalizeProject,
    help: '数组；每项含 id/name/aliases/keywords 与代码仓库路径' },
  { key: 'followupTemplates', group: 'data', label: '固定追问模板', type: 'json', maxItems: 30,
    normalizeItem: normalizeTemplate,
    help: '数组；每项含 id/name/match/text，自动追问只能命中这些文案' }
];

function normalizeProject(item) {
  if (!item || typeof item !== 'object') throw new Error('每一项必须是对象');
  const id = String(item.id || '').trim();
  if (!id) throw new Error('缺少 id');
  const list = (value) => (Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : []);
  return {
    id,
    name: String(item.name || id).trim(),
    aliases: list(item.aliases),
    keywords: list(item.keywords),
    repoProject: String(item.repoProject || '').trim(),
    repoProvince: item.repoProvince ? String(item.repoProvince) : null,
    repoProduct: item.repoProduct ? String(item.repoProduct) : null,
    claudeMdPath: String(item.claudeMdPath || '').trim(),
    codegraphIndex: String(item.codegraphIndex || '').trim(),
    owner: String(item.owner || '').trim()
  };
}

function normalizeTemplate(item) {
  if (!item || typeof item !== 'object') throw new Error('每一项必须是对象');
  const id = String(item.id || '').trim();
  const text = String(item.text || '').trim();
  if (!id || !text) throw new Error('每项需要 id 与 text');
  return {
    id,
    name: String(item.name || id).trim(),
    match: Array.isArray(item.match) ? item.match.map((entry) => String(entry).trim()).filter(Boolean) : [],
    text
  };
}

function parseJsonish(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return [];
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('不是合法 JSON');
  }
}

/** 单个字段的取值校验与归一化（非法值抛错，由调用方收集）。 */
export function normalizeFieldValue(field, value) {
  const type = field.type || 'text';
  if (type === 'number') {
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error('必须是数字');
    const min = field.min === undefined ? -Infinity : field.min;
    const max = field.max === undefined ? Infinity : field.max;
    return Math.min(max, Math.max(min, Math.round(number)));
  }
  if (type === 'boolean') return value === true || value === 'true' || value === 1 || value === '1';
  if (type === 'select') {
    const text = String(value == null ? '' : value);
    const options = field.options || [];
    if (!options.includes(text)) throw new Error('只能是 ' + options.join(' / '));
    return text;
  }
  if (type === 'json') {
    const list = parseJsonish(value);
    if (!Array.isArray(list)) throw new Error('必须是 JSON 数组');
    const maxItems = field.maxItems || 50;
    if (list.length > maxItems) throw new Error('最多 ' + maxItems + ' 条');
    return list.map((item) => (field.normalizeItem ? field.normalizeItem(item) : item));
  }
  const text = String(value == null ? '' : value).trim();
  if (field.maxLength && text.length > field.maxLength) throw new Error('长度不能超过 ' + field.maxLength);
  return text;
}

/** 白名单字段的当前值快照（供面板表单回填）。 */
export function configSnapshot(config) {
  const out = {};
  for (const field of CONFIG_FIELDS) out[field.key] = config[field.key];
  return out;
}

/**
 * 应用一批配置改动：只认白名单字段，逐项校验，非法项只报错不写入。
 * @returns {{applied: object, errors: string[], restart: string[]}}
 */
export function applyConfigPatch(config, patch) {
  const applied = {};
  const errors = [];
  const restart = [];
  const input = patch && typeof patch === 'object' ? patch : {};
  for (const field of CONFIG_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, field.key)) continue;
    try {
      const next = normalizeFieldValue(field, input[field.key]);
      config[field.key] = next;
      applied[field.key] = next;
      if (field.restart) restart.push(field.key);
    } catch (error) {
      errors.push((field.label || field.key) + '：' + (error instanceof Error ? error.message : String(error)));
    }
  }
  return { applied, errors, restart };
}
