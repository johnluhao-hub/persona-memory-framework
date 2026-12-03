import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './runtime/storage.mjs';

function guardRuntime(filePath) {
  let cursor = path.dirname(path.resolve(filePath));
  for (;;) {
    if (fs.existsSync(path.join(cursor, '_状态', 'runtime-config.json'))) {
      if (config(cursor)) throw new Error('runtime enabled: direct writes are blocked; use the journaled CLI or runtime coordinator');
      return;
    }
    const parent = path.dirname(cursor); if (parent === cursor) return; cursor = parent;
  }
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function readOwner(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    return { ok: true, owner: parsed };
  } catch (err) {
    return { ok: false, owner: null, error: String(err && err.message || err) };
  }
}

export function withFileLock(filePath, fn, options = {}) {
  guardRuntime(filePath);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
  const pollMs = Number.isFinite(options.pollMs) ? Math.max(1, options.pollMs) : 25;

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const lockPath = filePath + '.lock';
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() });

  const deadline = Date.now() + timeoutMs;
  let fd;
  let acquired = false;
  let lastConflictErr;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      acquired = true;
      break;
    } catch (err) {
      const code = err && err.code;
      if (code !== 'EEXIST' && code !== 'EACCES' && code !== 'EPERM') {
        throw err;
      }
      lastConflictErr = err;
    }
    if (Date.now() >= deadline) {
      const info = readOwner(lockPath);
      const ownerDesc = info.ok
        ? JSON.stringify(info.owner)
        : `<无法解析锁内容：${info.error}>`;
      const conflictDesc = lastConflictErr
        ? ` 最后一次获取冲突：code=${String(lastConflictErr.code)} message=${String(lastConflictErr.message)}`
        : '';
      throw new Error(
        `获取文件锁超时（${timeoutMs}ms）：${lockPath} 当前 owner=${ownerDesc}。${conflictDesc}` +
        '本版本不会自动删除任何遗留锁，请人工核查该锁是否仍被存活进程持有后再手动处理（确认无人持有后删除该 .lock 文件）。'
      );
    }
    Atomics.wait(sleepCell, 0, 0, pollMs);
  }

  try {
    fs.writeFileSync(fd, payload, 'utf8');
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    throw err;
  }

  const release = () => {
    try {
      const info = readOwner(lockPath);
      if (info.ok && info.owner && info.owner.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch { /* 释放失败不掩盖业务异常 */ }
  };

  const finalize = () => {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    release();
  };
  let result;
  try {
    result = fn();
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).finally(finalize);
    }
  } catch (err) {
    finalize();
    throw err;
  }
  finalize();
  return result;
}

export function atomicWriteFile(filePath, content, encoding = 'utf8') {
  guardRuntime(filePath);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'wx');
    fs.writeFileSync(fd, content, encoding);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { /* ignore */ }
  }
}
