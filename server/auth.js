import crypto from 'node:crypto';
import { db, nowISO, verifyPassword } from './db.js';
import { HttpError, forbidden, clientIp } from './util.js';
import { audit } from './audit.js';

const SESSION_DAYS = 30;

export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const created = nowISO();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await db.prepare('INSERT INTO sessions(token, user_id, created_at, expires_at) VALUES(?,?,?,?)')
    .run(token, userId, created, expires);
  return { token, expires_at: expires };
}

export async function destroySession(token) {
  if (token) await db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

export async function login(username, password, req) {
  const row = await db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim());
  const ctx = (userId, name) => ({ user: { id: userId ?? null, username: name ?? null }, ip: clientIp(req) });
  if (!row || !verifyPassword(password, row.password_hash)) {
    await audit(ctx(row?.id, username), 'login', 'user', row?.id, { username }, 'fail');
    throw new HttpError(401, '账号或密码错误');
  }
  if (row.status !== 'active') throw new HttpError(403, '账号已停用');
  const session = await createSession(row.id);
  await audit(ctx(row.id, row.username), 'login', 'user', row.id, { username: row.username }, 'ok');
  return {
    token: session.token,
    expires_at: session.expires_at,
    user: { id: row.id, username: row.username, name: row.name, role: row.role },
  };
}

/**
 * 鉴权中间件。token 提取优先级：
 * X-IG-Token 头 → ig_token 参数 → token 参数 → Authorization: Bearer（仅 64 位 hex）
 * 云网关会用自己的内部令牌覆写 Authorization 与 token 参数，故自定义头优先生效。
 */
export function requireAuth(req, res, next) {
  (async () => {
    let token = '';
    const custom = req.get('x-ig-token');
    if (custom) token = String(custom).trim();
    if (!token && typeof req.query.ig_token === 'string') token = req.query.ig_token.trim();
    if (!token && typeof req.query.token === 'string') token = req.query.token.trim();
    if (!token) {
      const header = req.get('authorization') || '';
      const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      if (/^[0-9a-f]{64}$/.test(bearer)) token = bearer;
    }
    if (!token) throw new HttpError(401, '未登录');

    const row = await db.prepare(
      `SELECT s.token, s.expires_at, u.id, u.username, u.name, u.role, u.status
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`
    ).get(token);

    if (!row) throw new HttpError(401, '登录已失效，请重新登录');
    if (row.expires_at < nowISO()) {
      await destroySession(token);
      throw new HttpError(401, '登录已过期，请重新登录');
    }
    if (row.status !== 'active') throw new HttpError(403, '账号已停用');

    req.user = { id: row.id, username: row.username, name: row.name, role: row.role };
    req.token = token;
  })().then(() => next(), next);
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return next(new HttpError(401, '未登录'));
    if (!roles.includes(req.user.role)) return next(forbidden('当前角色无此操作权限'));
    next();
  };
}

/**
 * 项目访问级别：manage（管理员）| collect | view | null
 * 未授权项目一律返回 null，调用方转 403/404。
 */
export async function projectAccess(user, projectId) {
  if (!user) return null;
  if (user.role === 'admin') return 'manage';
  const perms = (await db.prepare('SELECT perm FROM project_permissions WHERE project_id = ? AND user_id = ?')
    .all(projectId, user.id)).map((r) => r.perm);
  if (perms.includes('collect')) return 'collect';
  if (perms.includes('view')) return 'view';
  return null;
}

/** 可填写：管理员全部；收集员需 collect；查看者不可填写 */
export async function canCollect(user, projectId) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'collector') return false;
  const row = await db.prepare("SELECT 1 AS ok FROM project_permissions WHERE project_id=? AND user_id=? AND perm='collect'")
    .get(projectId, user.id);
  return row != null;
}
