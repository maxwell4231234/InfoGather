/* 公共工具：会话、请求、提示、格式化。被登录页、PWA 与后台共用。 */

const TOKEN_KEY = 'ig_token';
const USER_KEY = 'ig_user';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function getUser() {
  try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch { return null; }
}

export function setSession(token, user) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user || null));
}

export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

/** 图片直链用：<img> 无法带自定义头，因此用查询参数传递 */
export function authQuery() {
  const t = getToken();
  return t ? `token=${encodeURIComponent(t)}&ig_token=${encodeURIComponent(t)}` : '';
}

export class ApiError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body || {};
  }
}

/**
 * 统一请求封装。
 * - 自动带 X-IG-Token
 * - 非 2xx 抛 ApiError（带 status，便于 401/409/422 分支处理）
 * - 401 且非登录接口时清会话（由调用方决定是否跳转）
 */
export async function api(pathname, { method = 'GET', body, headers = {}, raw = false } = {}) {
  const url = pathname.startsWith('/api') ? pathname : `/api${pathname}`;
  const h = { ...headers };
  const token = getToken();
  if (token) h['X-IG-Token'] = token;

  let payload = body;
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer) && typeof body !== 'string') {
    payload = JSON.stringify(body);
    h['Content-Type'] = 'application/json';
  }

  const res = await fetch(url, { method, headers: h, body: payload });
  if (raw) return res;

  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }

  if (!res.ok) {
    const err = new ApiError(res.status, (data && data.error) || `请求失败（${res.status}）`, data);
    if (res.status === 401 && !url.includes('/auth/login')) clearSession();
    throw err;
  }
  return data;
}

/* ───────────────────────── 提示与确认 ───────────────────────── */

let toastHost = null;

export function toast(message, type = 'ok') {
  if (!toastHost) {
    toastHost = document.createElement('div');
    toastHost.id = 'toast-host';
    document.body.appendChild(toastHost);
  }
  // 同一句提示已在显示中就不重复叠加（路由切换/重复触发时很容易出现）
  for (const old of toastHost.querySelectorAll('.toast:not(.out)')) {
    if (old.textContent === message) return;
  }
  // 同时最多 3 条，超出时先移除最早的，避免遮挡页面底部内容
  const alive = toastHost.querySelectorAll('.toast:not(.out)');
  if (alive.length >= 3) alive[0].remove();

  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  toastHost.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 240); }, type === 'err' ? 3600 : 2400);
}

/** 二次确认，返回 Promise<boolean> */
export function confirmDialog({ title = '请确认', message = '', okText = '确定', danger = false } = {}) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML = `
      <div class="modal">
        <div class="modal-title">${esc(title)}</div>
        <div class="modal-body">${esc(message)}</div>
        <div class="modal-foot">
          <button class="btn ghost" data-act="cancel">取消</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-act="ok">${esc(okText)}</button>
        </div>
      </div>`;
    document.body.appendChild(mask);
    const close = (v) => { mask.remove(); resolve(v); };
    mask.addEventListener('click', (e) => {
      if (e.target === mask) return close(false);
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'ok') close(true);
      if (act === 'cancel') close(false);
    });
  });
}

/* ───────────────────────── 格式化 ───────────────────────── */

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function relTime(iso) {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '—';
  const diff = Date.now() - t;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)} 天前`;
  return fmtTime(iso).slice(0, 10);
}

export const ROLE_NAMES = { admin: '管理员', viewer: '查看者', collector: '收集员' };
