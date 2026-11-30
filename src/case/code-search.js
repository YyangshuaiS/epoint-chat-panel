/**
 * 项目代码文本检索（需求文档 5.2.4 的 ripgrep 一层）。
 *
 * 不依赖外部 rg：直接遍历项目层/省版层/产品层目录，做正则逐行匹配，
 * 带文件大小、文件类型、命中数上限，保证有界返回。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';

const TEXT_EXTENSIONS = new Set([
  '.java', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.xml', '.yml', '.yaml',
  '.json', '.sql', '.html', '.css', '.properties', '.md', '.txt', '.config'
]);

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', 'target', 'dist', 'build', 'out', '.idea', '.vscode',
  '.codegraph', 'logs', '.gradle', '.mvn', '.cache'
]);

const MAX_FILE_BYTES = 512 * 1024;

/**
 * 在若干根目录下检索。
 * @param {Array<{label: string, path: string, writable?: boolean}>} roots
 * @param {{pattern: string, glob?: string, limit?: number, maxFiles?: number}} options
 */
export function searchCode(roots, options = {}) {
  const limit = Math.min(Number(options.limit) || 60, 300);
  const maxFiles = Math.min(Number(options.maxFiles) || 12000, 60000);
  const pattern = buildPattern(options.pattern);
  const globSuffix = options.glob ? String(options.glob).replace(/^\*+/, '') : '';
  const hits = [];
  let scanned = 0;
  let truncated = false;

  for (const root of roots) {
    if (!root || !root.path) continue;
    let stat;
    try {
      stat = statSync(root.path);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    // 枚举阶段也受配额约束，避免一次性把整棵源码树读进内存
    const budget = { count: 0, limit: maxFiles };
    const files = Array.from(walk(root.path, 0, budget));
    // 主源码（src/main）优先，避免在生成物/前端资源里耗尽配额
    files.sort((a, b) => priorityOf(a) - priorityOf(b));
    for (const file of files) {
      if (hits.length >= limit || scanned >= maxFiles) {
        truncated = true;
        break;
      }
      if (globSuffix && !file.endsWith(globSuffix)) continue;
      scanned += 1;
      let text;
      try {
        const info = statSync(file);
        if (info.size > MAX_FILE_BYTES) continue;
        text = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      if (text.includes('\u0000')) continue;
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        if (!pattern.test(lines[index])) continue;
        hits.push({
          layer: root.label,
          writable: Boolean(root.writable),
          file: file.replace(/\\/g, '/'),
          relative: relative(root.path, file).replace(/\\/g, '/'),
          line: index + 1,
          text: lines[index].trim().slice(0, 240)
        });
        if (hits.length >= limit) break;
      }
    }
    if (hits.length >= limit) break;
  }
  return { hits, scanned, truncated };
}

/** 报错原文/关键字的模糊检索：多关键词 OR。 */
export function buildPattern(source) {
  const raw = String(source || '').trim();
  if (!raw) return /$^/;
  // 已经是正则形式时直接使用
  if (raw.startsWith('/') && raw.lastIndexOf('/') > 0) {
    const last = raw.lastIndexOf('/');
    // 去掉 g/y：带状态的 exec/test 会跨行保留 lastIndex，导致隔行漏匹配
    const flags = (raw.slice(last + 1) || 'i').replace(/[gy]/g, '');
    try {
      return new RegExp(raw.slice(1, last), flags);
    } catch {
      /* 退回转义匹配 */
    }
  }
  const tokens = raw
    .split(/[\s,，;；]+/)
    .map((token) => token.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map(escapeRegExp);
  if (!tokens.length) return /$^/;
  try {
    return new RegExp(tokens.join('|'), 'i');
  } catch {
    return new RegExp(escapeRegExp(raw), 'i');
  }
}

/** 源码优先级：主源码 > 资源 > 其他。 */
function priorityOf(file) {
  const value = file.replace(/\\/g, '/');
  if (value.includes('/src/main/java/')) return 0;
  if (value.includes('/src/main/resources/')) return 1;
  if (value.includes('/src/')) return 2;
  return 3;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 同步目录遍历（生成器，带跳过规则与硬上限，避免在几十万文件的仓库上把内存撑爆）。 */
function* walk(dir, depth = 0, budget = { count: 0, limit: 60000 }) {
  if (depth > 12) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (budget.count >= budget.limit) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.') && entry.name !== '.claude') continue;
      yield* walk(full, depth + 1, budget);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (TEXT_EXTENSIONS.has(ext)) {
      budget.count += 1;
      yield full;
    }
  }
}

/** 读取 CLAUDE.md 的章节索引（标题 + 每节摘要）。 */
export function readClaudeSections(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { exists: false, error: error instanceof Error ? error.message : String(error), sections: [] };
  }
  const lines = text.split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const match = /^(#{1,3})\s+(.+)$/.exec(line);
    if (match) {
      if (current) {
        current.summary = summarize(current.lines);
        delete current.lines;
      }
      current = { title: match[2].trim(), level: match[1].length, lines: [] };
      sections.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) {
    current.summary = summarize(current.lines);
    delete current.lines;
  }
  return { exists: true, chars: text.length, sections };
}

/** 读取指定章节全文。 */
export function readClaudeSection(path, title) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const startIndex = lines.findIndex((line) => /^(#{1,3})\s+/.test(line) && line.includes(title));
  if (startIndex === -1) return null;
  const level = (/^(#{1,3})/.exec(lines[startIndex]) || ['', '##'])[1].length;
  const body = [lines[startIndex]];
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    const match = /^(#{1,3})\s+/.exec(lines[index]);
    if (match && match[1].length <= level) break;
    body.push(lines[index]);
  }
  return body.join('\n');
}

function summarize(lines) {
  const text = lines.join(' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, 80);
}
