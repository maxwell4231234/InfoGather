import mysql from 'mysql2/promise';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ───────────────────────── 目录 ───────────────────────── */

// 数据目录（导出文件、初始凭据）；图片目录可独立挂载到大容量磁盘
export const DATA_DIR = process.env.INFO_DATA_DIR || path.join(ROOT, 'data');
export const UPLOAD_DIR = process.env.INFO_UPLOAD_DIR || path.join(DATA_DIR, 'uploads');
export const EXPORT_DIR = process.env.INFO_EXPORT_DIR || path.join(DATA_DIR, 'exports');
for (const d of [DATA_DIR, UPLOAD_DIR, EXPORT_DIR]) mkdirSync(d, { recursive: true });

/* ───────────────────────── 连接 ───────────────────────── */

export const DB_CONF = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'infogather',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'infogather',
};

export const pool = mysql.createPool({
  ...DB_CONF,
  charset: 'utf8mb4',
  connectionLimit: Math.min(Math.max(Number(process.env.DB_POOL || 10), 2), 50),
  waitForConnections: true,
  queueLimit: 0,
  timezone: 'Z',
  dateStrings: true,
  supportBigNumbers: true,
  bigNumberStrings: false,
  multipleStatements: false,
  enableKeepAlive: true,
});

/**
 * 语句门面：保持 `db.prepare(sql).get(...) / .all(...) / .run(...)` 的调用形态。
 * run() 返回 { changes, lastInsertRowid } 便于业务层统一处理写入结果。
 */
function makeStmt(runner, sql) {
  const send = (params) => runner.query(sql, params.length ? params : undefined);
  return {
    async get(...p) {
      const [rows] = await send(p);
      return rows[0];
    },
    async all(...p) {
      const [rows] = await send(p);
      return rows;
    },
    async run(...p) {
      const [res] = await send(p);
      return {
        changes: res.affectedRows ?? 0,
        lastInsertRowid: res.insertId ?? 0,
        raw: res,
      };
    },
  };
}

export const db = {
  prepare: (sql) => makeStmt(pool, sql),
  async query(sql, params) {
    const [rows] = await pool.query(sql, params);
    return rows;
  },
  async exec(sql) {
    await pool.query(sql);
  },
};

async function runTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const scoped = {
      prepare: (sql) => makeStmt(conn, sql),
      async query(sql, params) {
        const [rows] = await conn.query(sql, params);
        return rows;
      },
    };
    const out = await fn(scoped);
    await conn.commit();
    return out;
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * 事务：回调收到的 `t` 与 db 同形，但绑定在同一连接上。
 * 事务内必须用 t 执行语句，否则会走连接池另一条连接而脱离事务。
 *
 * InnoDB 在并发下可能给出死锁或锁等待超时，属正常现象：整体回滚后重试。
 */
export async function tx(fn, { retries = 4 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runTx(fn);
    } catch (err) {
      const retryable = err?.code === 'ER_LOCK_DEADLOCK' || err?.code === 'ER_LOCK_WAIT_TIMEOUT';
      if (!retryable || attempt >= retries) throw err;
      console.warn(`[db] 事务冲突（${err.code}），第 ${attempt} 次重试`);
      await new Promise((r) => setTimeout(r, 20 * attempt + Math.floor(Math.random() * 40)));
    }
  }
}

/* ───────────────────────── 初始化 ───────────────────────── */

function splitSql(text) {
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function migrate({ quiet = false } = {}) {
  const ddl = readFileSync(path.join(ROOT, 'server', 'schema.sql'), 'utf8');
  for (const stmt of splitSql(ddl)) await pool.query(stmt);
  if (!quiet) {
    console.log(`[db] schema 已就绪（${DB_CONF.user}@${DB_CONF.host}:${DB_CONF.port}/${DB_CONF.database}）`);
  }
}

export const nowISO = () => new Date().toISOString();

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  try {
    const [algo, salt, hash] = String(stored).split('$');
    if (algo !== 'scrypt' || !salt || !hash) return false;
    const calc = crypto.scryptSync(String(password), salt, 32).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(hash, 'hex'));
  } catch {
    return false;
  }
}

/* ───────────────────────── 系统配置 ───────────────────────── */

export async function getConfig(key, fallback = null) {
  const row = await db.prepare('SELECT cfg_value FROM system_config WHERE cfg_key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.cfg_value); } catch { return fallback; }
}

export async function setConfig(key, value) {
  await db.prepare(
    'INSERT INTO system_config(cfg_key, cfg_value) VALUES(?, ?) ON DUPLICATE KEY UPDATE cfg_value = VALUES(cfg_value)'
  ).run(key, JSON.stringify(value));
}

export async function allConfig() {
  const rows = await db.prepare('SELECT cfg_key, cfg_value FROM system_config').all();
  const out = {};
  for (const row of rows) {
    try { out[row.cfg_key] = JSON.parse(row.cfg_value); } catch { out[row.cfg_key] = row.cfg_value; }
  }
  return out;
}

export const DEFAULT_CONFIG = {
  export_max_records: 500,
  export_max_images: 2000,
  export_link_hours: 24,
  upload_max_image_mb: 10,
  watermark: {
    // 水印只保留人员与时间：项目名 / 记录编号 / 字段名一律不上画面
    template: '{执行人} | {拍摄时间}',
    position: 'bottom-right',
    opacity: 0.75,
    fontSize: 28,
  },
};

export const DEFAULT_FIELD_CONFIG = {
  checkbox: { default: false },
  select: { options: [], default: null },
  text: { multiline: false, maxLength: 200, placeholder: '', default: '' },
  image: { maxImages: 3, requireCamera: false, allowAlbum: true },
  date: { defaultToday: true, allowModify: true, min: '', max: '' },
  time: { defaultNow: true, allowModify: true, min: '', max: '' },
  seq: {},
  executor: { allowAdminPick: false },
};

/* ───────────────────────── 种子数据 ───────────────────────── */

async function seed() {
  const [rows] = await pool.query('SELECT COUNT(*) AS c FROM users');
  if (Number(rows[0].c) > 0) return;

  const t = nowISO();
  const accounts = [
    { username: 'admin', name: '系统管理员', role: 'admin', env: 'ADMIN_PASSWORD' },
    { username: 'viewer', name: '王查看', role: 'viewer', env: 'VIEWER_PASSWORD' },
    { username: 'collector', name: '李收集', role: 'collector', env: 'COLLECTOR_PASSWORD' },
    { username: 'collector2', name: '赵收集', role: 'collector', env: 'COLLECTOR2_PASSWORD' },
  ];

  // 初始密码优先取环境变量（部署脚本注入），否则随机生成；明文只落在本机 600 权限文件
  const lines = [];
  for (const a of accounts) {
    const fromEnv = process.env[a.env] && String(process.env[a.env]).length >= 6;
    const password = fromEnv ? String(process.env[a.env]) : crypto.randomBytes(9).toString('base64url');
    await db.prepare(
      'INSERT INTO users(username, name, password_hash, role, status, created_at) VALUES(?,?,?,?,?,?)'
    ).run(a.username, a.name, hashPassword(password), a.role, 'active', t);
    lines.push(`${a.name}\t${a.username}\t${password}\t${fromEnv ? '来自环境变量' : '随机生成'}`);
  }

  const credFile = path.join(DATA_DIR, 'INITIAL_ACCOUNTS.txt');
  writeFileSync(
    credFile,
    `姓名\t账号\t初始密码\t说明\n${lines.join('\n')}\n`,
    { mode: 0o600 }
  );
  console.log(`[seed] 已创建 ${accounts.length} 个初始账号，凭据见 ${credFile}`);

  for (const [k, v] of Object.entries(DEFAULT_CONFIG)) await setConfig(k, v);

  const adminId = (await db.prepare("SELECT id FROM users WHERE username='admin'").get()).id;
  const viewerId = (await db.prepare("SELECT id FROM users WHERE username='viewer'").get()).id;
  const colId = (await db.prepare("SELECT id FROM users WHERE username='collector'").get()).id;

  const info = await db.prepare(
    'INSERT INTO projects(name, description, status, schema_version, config, created_by, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)'
  ).run(
    '设备巡检记录',
    '现场设备巡检资料收集示例项目，含全部字段类型',
    'active',
    1,
    JSON.stringify({ watermark: DEFAULT_CONFIG.watermark }),
    adminId, t, t
  );
  const pid = Number(info.lastInsertRowid);

  const fields = [
    { name: '编号', type: 'seq', multi: 0, required: 0, sort: 0, config: {} },
    { name: '设备名称', type: 'text', multi: 0, required: 1, sort: 1, config: { multiline: false, maxLength: 60, placeholder: '请输入设备名称', default: '' } },
    { name: '设备类型', type: 'select', multi: 0, required: 0, sort: 2, config: { options: ['水泵', '风机', '电机', '阀门'], default: '水泵' } },
    { name: '巡检项目', type: 'select', multi: 1, required: 1, sort: 3, config: { options: ['温度', '压力', '振动', '噪音', '泄漏'], default: [] } },
    { name: '是否正常', type: 'checkbox', multi: 0, required: 0, sort: 4, config: { default: true } },
    { name: '巡检说明', type: 'text', multi: 0, required: 0, sort: 5, config: { multiline: true, maxLength: 500, placeholder: '补充说明（选填）', default: '' } },
    { name: '巡检照片', type: 'image', multi: 0, required: 1, sort: 6, config: { maxImages: 3, requireCamera: true, allowAlbum: true } },
    { name: '巡检日期', type: 'date', multi: 0, required: 0, sort: 7, config: { defaultToday: true, allowModify: true, min: '', max: '' } },
    { name: '巡检时间', type: 'time', multi: 0, required: 0, sort: 8, config: { defaultNow: true, allowModify: true, min: '', max: '' } },
    { name: '执行人', type: 'executor', multi: 0, required: 0, sort: 9, config: { allowAdminPick: false } },
  ];
  const insField = db.prepare(
    'INSERT INTO fields(project_id, name, type, multi, required, sort, config) VALUES(?,?,?,?,?,?,?)'
  );
  for (const f of fields) {
    await insField.run(pid, f.name, f.type, f.multi, f.required, f.sort, JSON.stringify(f.config));
  }

  const insPerm = db.prepare('INSERT IGNORE INTO project_permissions(project_id, user_id, perm) VALUES(?,?,?)');
  await insPerm.run(pid, colId, 'collect');
  await insPerm.run(pid, colId, 'view');
  await insPerm.run(pid, viewerId, 'view');

  await db.prepare('INSERT IGNORE INTO project_seq(project_id, last_no) VALUES(?, 0)').run(pid);
  console.log('[seed] 演示项目与示例账号已就绪');
}

/**
 * 启动时初始化：连接重试 → 建表 → 种子数据。
 * 生产环境 systemd 启动时 MariaDB 可能尚未就绪，故带重试。
 */
export async function initDb({ retries = 20, delayMs = 1000, quiet = false } = {}) {
  let lastErr;
  for (let i = 1; i <= retries; i += 1) {
    try {
      const conn = await pool.getConnection();
      await conn.ping();
      conn.release();
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (i === 1 && !quiet) {
        console.warn(`[db] 连接 ${DB_CONF.host}:${DB_CONF.port}/${DB_CONF.database} 失败，重试中…`);
      }
      if (i < retries) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  if (lastErr) {
    throw new Error(
      `无法连接 MariaDB（${DB_CONF.user}@${DB_CONF.host}:${DB_CONF.port}/${DB_CONF.database}）：${lastErr.message}`
    );
  }
  await migrate({ quiet });
  await seed();
}

export async function closeDb() {
  await pool.end();
}

export const FIELD_TYPES = ['seq', 'checkbox', 'select', 'text', 'image', 'date', 'time', 'executor', 'matrix'];

/**
 * 矩阵列允许的子列类型。
 * seq / executor 是**服务端填充**的列：行号与执行人不接受客户端值，写入时统一回填，
 * 因此它们不参与必填校验，也不做输入格式校验。
 * image 子列的值是图片 asset id 数组，上传走 /uploads?field_id=<矩阵字段>&col=<子列 key>。
 */
export const MATRIX_COL_TYPES = ['seq', 'number', 'text', 'select', 'multiselect', 'date', 'image', 'executor'];

/** 矩阵里由服务端取值、客户端不可编辑的子列类型 */
export const MATRIX_SERVER_COLS = ['seq', 'executor'];
