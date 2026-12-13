#!/usr/bin/env node
/**
 * 启动器：统一入口，便于 systemd / 容器以同一种方式启动。
 * 数据库为 MariaDB（mysql2 驱动），不依赖任何实验性 Node 参数。
 */
import { spawn } from 'node:child_process';

const [major, minor] = process.versions.node.split('.').map(Number);
const ok = major > 20 || (major === 20 && minor >= 6);

if (!ok) {
  console.error(`当前 Node v${process.versions.node} 版本过低，请使用 Node 20.6 及以上（推荐 22 LTS）。`);
  process.exit(1);
}

const child = spawn(process.execPath, ['--no-warnings', 'server/index.js'], {
  stdio: 'inherit',
  env: process.env,
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    try { child.kill(sig); } catch { /* ignore */ }
  });
}

child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
child.on('error', (err) => {
  console.error('[start] 启动失败：', err.message);
  process.exit(1);
});
