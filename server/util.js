export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const bad = (msg, extra) => new HttpError(400, msg, extra);
export const forbidden = (msg = '无权限') => new HttpError(403, msg);
export const notFound = (msg = '资源不存在') => new HttpError(404, msg);

/** 真实客户端 IP：反代场景优先取 X-Forwarded-For 第一段 */
export function clientIp(req) {
  if (!req) return '';
  const xff = typeof req.get === 'function' ? req.get('x-forwarded-for') : req.headers?.['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || req.ip || '';
}

export function asInt(v, fallback = null) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

export function str(v, { name = '参数', max = 200, required = false } = {}) {
  if (v === undefined || v === null) {
    if (required) throw bad(`${name}不能为空`);
    return '';
  }
  const s = String(v);
  if (required && !s.trim()) throw bad(`${name}不能为空`);
  if (s.length > max) throw bad(`${name}长度不能超过 ${max} 个字符`);
  return s;
}

export function isIsoDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function isIsoTime(s) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

/** 纯日期补全到当天末尾，避免 uploaded_at <= '2026-12-12' 漏掉当天记录 */
export function endOfDay(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s)) ? `${s}T23:59:59.999Z` : s;
}

/**
 * LIKE 参数转义：MySQL 默认转义符是反斜杠，
 * 关键字里的 \ % _ 必须转义并配合 ESCAPE '\\' 使用。
 */
export function likeParam(keyword) {
  const escaped = String(keyword).replace(/[\\%_]/g, (c) => `\\${c}`);
  return `%${escaped}%`;
}
