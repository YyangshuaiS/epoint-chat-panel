#!/usr/bin/env node
/**
 * asar 结构校验（补丁前后都要能过）。
 *
 * 检查项：
 * 1. 头部 JSON 可解析、文件数与原文一致；
 * 2. 每个非 unpacked 文件的 offset/size 落在数据区内且互不重叠；
 * 3. 抽样文件内容可读、integrity 与实际内容一致；
 * 4. 被 patch 的文件确实包含标记字符串。
 */
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

export function parseHeader(asarPath) {
  const fd = openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    const payloadSize = head.readUInt32LE(0);
    const headerLen = head.readUInt32LE(4);
    const jsonLen = head.readUInt32LE(12);
    if (payloadSize !== 4) return { ok: false, errors: ['payloadSize != 4'] };
    const jsonBuf = Buffer.alloc(jsonLen);
    readSync(fd, jsonBuf, 0, jsonLen, 16);
    const tree = JSON.parse(jsonBuf.toString('utf8'));
    const size = statSync(asarPath).size;
    const dataStart = 8 + headerLen;
    return { ok: true, tree, jsonLen, headerLen, dataStart, size };
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  } finally {
    closeSync(fd);
  }
}

function walk(node, prefix, out) {
  for (const [name, child] of Object.entries((node && node.files) || {})) {
    const path = `${prefix}/${name}`;
    if (child && child.files) walk(child, path, out);
    else out.push({ path, size: Number(child.size || 0), offset: Number(child.offset || 0), unpacked: Boolean(child.unpacked), integrity: child.integrity });
  }
}

export function readEntryBytes(asarPath, dataStart, entry) {
  const fd = openSync(asarPath, 'r');
  try {
    const buf = Buffer.alloc(entry.size);
    readSync(fd, buf, 0, entry.size, dataStart + entry.offset);
    return buf;
  } finally {
    closeSync(fd);
  }
}

/**
 * 校验一个 asar 文件。
 * @param {string} asarPath
 * @param {{expectEntries?: number, patchMarks?: Array<{file: string, marks: string[]}>}} options
 */
export function validateAsar(asarPath, options = {}) {
  const errors = [];
  const warnings = [];
  const parsed = parseHeader(asarPath);
  if (!parsed.ok) return { ok: false, errors: parsed.errors, warnings };

  const { tree, dataStart, size } = parsed;
  const entries = [];
  walk(tree, '', entries);
  const dataEnd = size;

  if (options.expectEntries !== undefined && entries.length !== options.expectEntries) {
    errors.push(`文件数不一致：${entries.length} != ${options.expectEntries}`);
  }

  // 边界与重叠
  const ranges = [];
  let maxEnd = 0;
  for (const entry of entries) {
    if (entry.unpacked) continue;
    if (entry.offset < 0) errors.push(`${entry.path} offset 为负`);
    const end = entry.offset + entry.size;
    if (dataStart + end > dataEnd) {
      errors.push(`${entry.path} 超出数据区（端 ${dataStart + end} > 文件 ${dataEnd}）`);
    }
    ranges.push({ path: entry.path, start: entry.offset, end });
    maxEnd = Math.max(maxEnd, end);
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let index = 1; index < ranges.length; index += 1) {
    if (ranges[index].start < ranges[index - 1].end) {
      errors.push(`文件区间重叠：${ranges[index - 1].path} 与 ${ranges[index].path}`);
      if (errors.length > 20) break;
    }
  }
  // 数据区应被完整覆盖（允许少量对齐留白）
  const gap = dataEnd - dataStart - maxEnd;
  if (gap > 16) warnings.push(`数据区尾部有 ${gap} 字节未被任何文件使用`);

  // 抽样完整性
  const sample = entries.filter((entry) => !entry.unpacked && entry.integrity && entry.integrity.hash);
  const picks = [sample[0], sample[Math.floor(sample.length / 2)], sample[sample.length - 1]].filter(Boolean);
  for (const entry of picks) {
    try {
      const buf = readEntryBytes(asarPath, dataStart, entry);
      const hash = createHash('sha256').update(buf).digest('hex');
      if (hash !== entry.integrity.hash) errors.push(`${entry.path} 完整性不匹配`);
    } catch (error) {
      errors.push(`${entry.path} 读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 补丁标记
  for (const mark of options.patchMarks || []) {
    const entry = entries.find((item) => item.path === mark.file);
    if (!entry) {
      errors.push(`缺少文件 ${mark.file}`);
      continue;
    }
    const text = readEntryBytes(asarPath, dataStart, entry).toString('utf8');
    for (const needle of mark.marks) {
      if (!text.includes(needle)) errors.push(`${mark.file} 缺少补丁标记 ${needle}`);
    }
  }

  return { ok: errors.length === 0, errors, warnings, entries: entries.length, dataStart, size };
}
