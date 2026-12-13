import { api, setSession, getToken, getUser, clearSession } from '/common.js';

const form = document.getElementById('loginForm');
const errEl = document.getElementById('loginErr');
const btn = document.getElementById('loginBtn');

/** 登录后按角色跳转：admin → 后台，viewer → 后台数据页，collector → 采集端 */
function redirectFor(role) {
  if (role === 'collector') location.replace('/pwa/');
  else if (role === 'viewer') location.replace('/admin/#data');
  else location.replace('/admin/');
}

// 已有会话则直接进入对应端（token 可能已过期，后台/pwa 会自行处理 401）
const token = getToken();
const user = getUser();
if (token && user) redirectFor(user.role);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errEl.textContent = '';
  const username = document.getElementById('username').value.trim();
  const password = document.getElementById('password').value;
  if (!username || !password) {
    errEl.textContent = '请输入账号和密码';
    return;
  }

  btn.disabled = true;
  btn.textContent = '登录中…';
  try {
    const res = await api('/auth/login', { method: 'POST', body: { username, password } });
    setSession(res.token, res.user);
    redirectFor(res.user.role);
  } catch (err) {
    errEl.textContent = err.message || '登录失败';
    clearSession();
    btn.disabled = false;
    btn.textContent = '登录';
  }
});
