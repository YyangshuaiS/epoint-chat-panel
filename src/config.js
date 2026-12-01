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
