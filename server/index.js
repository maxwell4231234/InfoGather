import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { initDb, closeDb, db } from './db.js';
import authRoutes from './routes/auth.js';
import projectRoutes from './routes/projects.js';
import uploadRoutes from './routes/uploads.js';
import submissionRoutes from './routes/submissions.js';
import adminRoutes from './routes/admin.js';
import { HttpError } from './util.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');
// nginx 反代后取真实 IP（审计日志依赖）
app.set('trust proxy', true);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

app.use(express.json({ limit: '4mb' }));
// 图片上传按原始二进制接收（客户端已压缩 + 打水印）
app.use('/api/uploads', express.raw({ type: () => true, limit: '12mb' }));

app.use('/api/auth', authRoutes);
app.use('/api', uploadRoutes);
app.use('/api', projectRoutes);
app.use('/api', submissionRoutes);
app.use('/api/admin', adminRoutes);

app.get('/api/health', async (req, res) => {
  try {
    await db.query('SELECT 1');
    res.json({ ok: true, db: 'up', time: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({ ok: false, db: 'down', error: err.message, time: new Date().toISOString() });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: '接口不存在' });
});

app.use(express.static(PUBLIC, {
  extensions: ['html'],
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js') || filePath.endsWith('.webmanifest') || filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));

app.get('/', (req, res) => res.sendFile(path.join(PUBLIC, 'index.html')));

/* ───────────────────────── 统一错误处理 ───────────────────────── */

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // 请求体过大
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: '上传内容超过大小限制' });
  }
  const status = err instanceof HttpError ? err.status : 500;
  if (status >= 500) console.error('[error]', req.method, req.originalUrl, err);
  const body = { error: err.message || '服务端错误' };
  if (err.extra && typeof err.extra === 'object') Object.assign(body, err.extra);
  res.status(status).json(body);
});

/* ───────────────────────── 启动 ───────────────────────── */

let server = null;

async function main() {
  await initDb();
  server = app.listen(PORT, HOST, () => {
    console.log(`[http] 监听 http://${HOST}:${PORT}（静态目录 ${PUBLIC}）`);
  });
}

async function shutdown(sig) {
  console.log(`[http] 收到 ${sig}，正在关闭…`);
  if (server) await new Promise((r) => server.close(r));
  try { await closeDb(); } catch { /* ignore */ }
  process.exit(0);
}

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { shutdown(sig); });

main().catch((err) => {
  console.error('[启动失败]', err.message);
  process.exit(1);
});

export default app;
