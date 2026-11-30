#!/usr/bin/env node
/**
 * 极简 asar 读写（供 patch-mcp 使用，不依赖 @electron/asar）。
 *
 * 格式（Electron 44）：
 *   [uint32 4][uint32 headerLen][uint32 payloadSize][uint32 jsonLen][json...padding][data...]
 *   data_start = 8 + headerLen
 * 每个文件节点的 offset 相对 data_start；unpacked 文件的实体在
 * app.asar.unpacked 目录，asar 内只留标记。
 *
 * 注意：原 asar 的数据区顺序不一定等于树遍历顺序，因此重写时统一按
 * 树遍历顺序重新排布并更新 offset，同时重算被修改文件的 integrity。
 */
import {
  openSync,
  readSync,
  writeSync,
  closeSync,
  statSync,
  readdirSync,
  mkdirSync,
  copyFileSync,
  existsSync,
  writeFileSync
} from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';

/** 读取 asar：返回 { tree, entries, headerLen, dataStart, size }。 */
export function readAsar(asarPath) {
  const fd = openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    const payloadSize = head.readUInt32LE(0);
    const headerLen = head.readUInt32LE(4);
    const jsonLen = head.readUInt32LE(12);
    if (payloadSize !== 4) throw new Error('asar 头部格式不符合预期（payloadSize != 4）');
    const jsonBuf = Buffer.alloc(jsonLen);
    readSync(fd, jsonBuf, 0, jsonLen, 16);
    const tree = JSON.parse(jsonBuf.toString('utf8'));
    const dataStart = 8 + headerLen;
    const entries = [];
    walk(tree, '', entries);
    return { path: asarPath, tree, entries, headerLen, dataStart, size: statSync(asarPath).size };
  } finally {
    closeSync(fd);
  }
}

function walk(node, prefix, out) {
  const files = node && node.files ? node.files : {};
  for (const [name, child] of Object.entries(files)) {
    const path = `${prefix}/${name}`;
    if (child && child.files) {
      walk(child, path, out);
    } else {
      out.push({
        path,
        size: Number(child.size || 0),
        offset: Number(child.offset || 0),
        unpacked: Boolean(child.unpacked),
        integrity: child.integrity || '',
        node: child
      });
    }
  }
}

/** 读出某个文件的字节。 */
export function readEntry(asar, entry) {
  if (entry.unpacked) {
    const unpackedPath = `${asar.path}.unpacked/${entry.path.replace(/^\//, '')}`;
    const fd = openSync(unpackedPath, 'r');
    try {
      const buf = Buffer.alloc(entry.size);
      readSync(fd, buf, 0, entry.size, 0);
      return buf;
    } finally {
      closeSync(fd);
    }
  }
  const fd = openSync(asar.path, 'r');
  try {
    const buf = Buffer.alloc(entry.size);
    readSync(fd, buf, 0, entry.size, asar.dataStart + entry.offset);
    return buf;
  } finally {
    closeSync(fd);
  }
}

/** 文本文件读取。 */
export function readText(asar, entry) {
  return readEntry(asar, entry).toString('utf8');
}

/**
 * 计算 asar integrity（Electron 用的分块 SHA256 描述对象）。
 * 结构：{ algorithm: 'SHA256', hash: <整体 hex>, blockSize, blocks: [<每块 hex>] }
 */
function integrityOf(buffer, previous) {
  const blockSize = Number((previous && previous.blockSize) || 4194304);
  const blocks = [];
  for (let cursor = 0; cursor < buffer.length; cursor += blockSize) {
    blocks.push(createHash('sha256').update(buffer.subarray(cursor, cursor + blockSize)).digest('hex'));
  }
  if (!blocks.length) blocks.push(createHash('sha256').update(buffer).digest('hex'));
  return {
    algorithm: 'SHA256',
    hash: createHash('sha256').update(buffer).digest('hex'),
    blockSize,
    blocks
  };
}

/**
 * 重打包 asar（按树遍历顺序重排数据区）。
 * @param {string} asarPath 目标路径
 * @param {Map<string, Buffer>} overrides 路径 → 新内容
 * @param {string} sourceAsar 原 asar 路径（读取未修改文件内容）
 */
export function writeAsar(asarPath, overrides, sourceAsar) {
  const source = readAsar(sourceAsar);
  const dataParts = [];
  let offset = 0;

  for (const entry of source.entries) {
    const override = overrides.get(entry.path);
    if (override) {
      entry.node.size = override.length;
      entry.node.integrity = integrityOf(override, entry.node.integrity);
      if (entry.unpacked) {
        const unpackedPath = `${asarPath}.unpacked/${entry.path.replace(/^\//, '')}`;
        mkdirSync(dirname(unpackedPath), { recursive: true });
        writeFileSync(unpackedPath, override);
        continue;
      }
      entry.node.offset = String(offset);
      dataParts.push(override);
      offset += override.length;
      continue;
    }
    if (entry.unpacked) continue; // 实体不在 asar 内，只保留节点
    const content = readEntry(source, entry);
    entry.node.offset = String(offset);
    dataParts.push(content);
    offset += content.length;
  }

  const json = JSON.stringify(source.tree);
  const jsonBuf = Buffer.from(json, 'utf8');
  const padding = (4 - (jsonBuf.length % 4)) % 4;
  const paddedLen = jsonBuf.length + padding;
  const payloadSize = 4 + paddedLen;
  const headerLen = 8 + paddedLen;

  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(headerLen, 4);
  head.writeUInt32LE(payloadSize, 8);
  head.writeUInt32LE(jsonBuf.length, 12);

  const fd = openSync(asarPath, 'w');
  try {
    writeSync(fd, head, 0, 16, 0);
    writeSync(fd, jsonBuf, 0, jsonBuf.length, 16);
    if (padding) writeSync(fd, Buffer.alloc(padding), 0, padding, 16 + jsonBuf.length);
    let cursor = 16 + paddedLen;
    for (const part of dataParts) {
      writeSync(fd, part, 0, part.length, cursor);
      cursor += part.length;
    }
  } finally {
    closeSync(fd);
  }
  return { bytes: 16 + paddedLen + offset, files: source.entries.length, entries: source.entries.length };
}

/** 备份 asar 到带时间戳的文件。 */
export function backupAsar(asarPath, destinationDir) {
  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .slice(0, 19);
  const target = join(destinationDir || dirname(asarPath), `app.asar.bak.${stamp}`);
  copyFileSync(asarPath, target);
  return target;
}

/** 列出可用的备份（新的在前）。 */
export function listBackups(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => /^app\.asar\.bak\./.test(name))
      .sort()
      .reverse()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

export function exists(path) {
  return existsSync(path);
}
