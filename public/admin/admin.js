import { api, getToken, getUser, clearSession, toast, esc, fmtTime, relTime, confirmDialog, authQuery, ROLE_NAMES } from '/common.js';
import { openProjectEditor } from './admin-projects.js';

const bodyEl = document.getElementById('body');
const titleEl = document.getElementById('pageTitle');
const subEl = document.getElementById('pageSub');
const topActions = document.getElementById('topActions');
const navEl = document.getElementById('sideNav');

/**
 * body 的内容每次路由都重绘，但 #body 元素本身不变。
 * 若在 render 函数里直接 bodyEl.addEventListener，每进一次页面就多挂一个监听，
 * 表现为：点一次「编辑」同时弹出多个一模一样的抽屉，要连点几次「关闭」才退得出去。
 * 所以统一走 bindBodyClick —— 同一时刻只保留一个代理处理函数。
 */
let bodyClickHandler = null;
function bindBodyClick(fn) {
  if (bodyClickHandler) bodyEl.removeEventListener('click', bodyClickHandler);
  bodyClickHandler = fn;
  bodyEl.addEventListener('click', fn);
}

const NAV = [
  { key: 'dashboard', label: '概览', icon: '◧', roles: ['admin'] },
  { key: 'projects', label: '项目管理', icon: '▤', roles: ['admin', 'viewer'] },
  { key: 'data', label: '数据管理', icon: '⌗', roles: ['admin', 'viewer', 'collector'] },
  { key: 'users', label: '用户与权限', icon: '☰', roles: ['admin'] },
  { key: 'config', label: '系统设置', icon: '⚙', roles: ['admin'] },
  { key: 'audit', label: '审计日志', icon: '≡', roles: ['admin'] },
];

const TITLES = {
  dashboard: ['概览', '系统运行与收集情况总览'],
  projects: ['项目管理', '配置收集项目、字段与权限'],
  data: ['数据管理', '查询、查看、删除与导出已上传数据'],
  users: ['用户与权限', '管理账号、角色与项目授权'],
  config: ['系统设置', '导出上限与水印默认值'],
  audit: ['审计日志', '登录、配置、上传、删除、导出操作留痕'],
};

const ACTION_LABEL = {
  login: '登录', logout: '退出', upload: '上传记录', project_create: '创建项目', project_update: '更新项目',
  project_delete: '删除项目', project_duplicate: '复制项目', permission_update: '更新授权',
  user_create: '新建用户', user_update: '更新用户', user_disable: '停用用户', password_change: '修改密码',
  submission_delete: '删除记录', submission_restore: '恢复记录', submission_purge: '彻底删除',
  export_create: '创建导出', export_download: '下载导出', config_update: '修改配置',
};

const S = {
  user: getUser(),
  page: 'dashboard',
  data: {
    projectId: null, page: 1, pageSize: 20,
    q: '', seq: '', from: '', to: '', executor_id: '', include_deleted: false,
    fields: [], rows: [], total: 0, selected: new Set(), project: null,
  },
  users: [],
};

/* ─────────── 外壳 ─────────── */

function renderNav() {
  const role = S.user.role;
  navEl.innerHTML = NAV.filter((n) => n.roles.includes(role)).map((n) => `
    <a data-nav="${n.key}"><span class="ico">${n.icon}</span><span>${n.label}</span></a>`).join('');
  navEl.onclick = (e) => {
    const a = e.target.closest('[data-nav]');
    if (a) location.hash = `#${a.dataset.nav}`;
  };
  document.getElementById('sideUser').innerHTML = `<b>${esc(S.user.name)}</b>${ROLE_NAMES[role] || ''} · ${esc(S.user.username)}`;
}

function setActiveNav(page) {
  navEl.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === page));
}

const RENDERERS = {
  dashboard: renderDashboard,
  projects: renderProjects,
  data: renderData,
  users: renderUsers,
  config: renderConfig,
  audit: renderAudit,
};

async function route() {
  // 未登录（或会话已被清）时不渲染：initShell 已跳转到登录页，
  // 这里再往下走会碰 S.user.role 抛空指针，控制台留一条无意义的报错
  if (!S.user || !getToken()) return;
  const hash = (location.hash || '#dashboard').slice(1);
  let page = RENDERERS[hash] ? hash : 'dashboard';
  const allowed = NAV.find((n) => n.key === page)?.roles?.includes(S.user.role);
  if (!allowed) page = S.user.role === 'collector' ? 'data' : (S.user.role === 'viewer' ? 'data' : 'dashboard');

  S.page = page;
  setActiveNav(page);
  const [t, sub] = page === 'data' && S.user.role === 'collector'
    ? ['我的记录', '仅显示你本人提交的已上传记录']
    : (TITLES[page] || ['管理后台', '']);
  titleEl.textContent = t;
  subEl.textContent = sub;
  topActions.innerHTML = '';
  bodyEl.innerHTML = `<div class="empty"><span class="spinner dark"></span></div>`;

  try {
    await RENDERERS[page]();
  } catch (err) {
    if (err.status === 401) { clearSession(); location.replace('/'); return; }
    bodyEl.innerHTML = `<div class="empty"><div class="big">⚠️</div><div>${esc(err.message)}</div></div>`;
  }
}

/* ─────────── 概览 ─────────── */

async function renderDashboard() {
  const [stats, projectsRes, auditRes] = await Promise.all([
    api('/admin/stats'),
    api('/admin/projects'),
    api('/admin/audit?pageSize=8'),
  ]);

  bodyEl.innerHTML = `
    <div class="stat-grid">
      <div class="stat accent"><div class="label">总记录数</div><div class="value">${stats.submissions}</div></div>
      <div class="stat"><div class="label">今日新增</div><div class="value">${stats.today_submissions}<small>条</small></div></div>
      <div class="stat"><div class="label">项目</div><div class="value">${stats.active_projects}<small>/ ${stats.projects} 启用</small></div></div>
      <div class="stat"><div class="label">活跃用户</div><div class="value">${stats.users}</div></div>
    </div>

    <div class="panel">
      <div class="panel-head"><h3>项目概览</h3><button class="btn sm" id="goProjects">管理项目</button></div>
      <div class="panel-body tight table-wrap">
        <table class="table">
          <thead><tr><th>项目</th><th>状态</th><th>字段</th><th>记录</th><th>成员</th><th>结构版本</th></tr></thead>
          <tbody>
            ${projectsRes.projects.length ? projectsRes.projects.map((p) => `
              <tr>
                <td><b>${esc(p.name)}</b><div class="muted small">${esc(p.description || '')}</div></td>
                <td><span class="badge ${p.status === 'active' ? 'ok' : 'warn'}">${p.status === 'active' ? '启用' : '停用'}</span></td>
                <td class="num">${p.field_count}</td>
                <td class="num">${p.submission_count}</td>
                <td class="num">${p.member_count}</td>
                <td class="num">v${p.schema_version}</td>
              </tr>`).join('') : '<tr><td colspan="6" class="empty">暂无项目</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head"><h3>最近操作</h3><button class="btn sm" id="goAudit">查看全部</button></div>
      <div class="panel-body tight table-wrap">
        <table class="table">
          <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>结果</th></tr></thead>
          <tbody>
            ${auditRes.logs.length ? auditRes.logs.map((l) => `
              <tr>
                <td class="num muted">${fmtTime(l.created_at)}</td>
                <td>${esc(l.username || '—')}</td>
                <td>${esc(ACTION_LABEL[l.action] || l.action)}</td>
                <td class="muted">${esc(l.target_type || '')}${l.target_id ? ' #' + esc(String(l.target_id).slice(0, 12)) : ''}</td>
                <td><span class="badge ${l.result === 'ok' ? 'ok' : 'danger'}">${l.result === 'ok' ? '成功' : '失败'}</span></td>
              </tr>`).join('') : '<tr><td colspan="5" class="empty">暂无日志</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>`;

  document.getElementById('goProjects').addEventListener('click', () => { location.hash = '#projects'; });
  document.getElementById('goAudit').addEventListener('click', () => { location.hash = '#audit'; });
}

/* ─────────── 项目管理 ─────────── */

async function renderProjects() {
  const { projects } = await api('/admin/projects');
  const isAdmin = S.user.role === 'admin';

  topActions.innerHTML = isAdmin ? '<button class="btn primary" id="newProject">+ 新建项目</button>' : '';

  bodyEl.innerHTML = `
    <div class="panel">
      <div class="panel-body tight table-wrap">
        <table class="table">
          <thead><tr><th>项目</th><th>状态</th><th>字段</th><th>记录</th><th>成员</th><th>结构</th><th>更新时间</th><th>操作</th></tr></thead>
          <tbody>
            ${projects.length ? projects.map((p) => `
              <tr data-pid="${p.id}">
                <td><b>${esc(p.name)}</b><div class="muted small ellipsis">${esc(p.description || '')}</div></td>
                <td><span class="badge ${p.status === 'active' ? 'ok' : 'warn'}">${p.status === 'active' ? '启用' : '停用'}</span></td>
                <td class="num">${p.field_count}</td>
                <td class="num">${p.submission_count}</td>
                <td class="num">${p.member_count}</td>
                <td class="num">v${p.schema_version}</td>
                <td class="num muted">${fmtTime(p.updated_at)}</td>
                <td class="actions">
                  <span class="link" data-act="data">数据</span>
                  ${isAdmin ? `<span class="link" data-act="edit">编辑</span>
                  <span class="link" data-act="copy">复制</span>
                  <span class="link danger" data-act="del">删除</span>` : ''}
                </td>
              </tr>`).join('') : '<tr><td colspan="8" class="empty">暂无项目</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>`;

  document.getElementById('newProject')?.addEventListener('click', () => {
    openProjectEditor(null, { onSaved: () => route() });
  });

  bindBodyClick(async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const rowEl = e.target.closest('[data-pid]');
    if (!rowEl) return; // 不是项目表格里的按钮（例如切换页面瞬间的残留点击）
    const pid = Number(rowEl.dataset.pid);
    const p = projects.find((x) => x.id === pid);

    if (act === 'data') { location.hash = '#data'; S.data.projectId = pid; route(); return; }

    if (act === 'edit') { openProjectEditor(pid, { onSaved: () => route() }); return; }

    if (act === 'copy') {
      try {
        await api(`/admin/projects/${pid}/duplicate`, { method: 'POST' });
        toast('已复制项目结构');
        route();
      } catch (err) { toast(err.message, 'err'); }
      return;
    }

    if (act === 'del') {
      const ok = await confirmDialog({
        title: '删除项目', danger: true, okText: '删除',
        message: `确定删除项目「${p.name}」？\n删除后项目将从列表消失，已有记录与图片仍保留在库中。`,
      });
      if (!ok) return;
      try {
        await api(`/admin/projects/${pid}`, { method: 'DELETE' });
        toast('项目已删除');
        route();
      } catch (err) { toast(err.message, 'err'); }
    }
  });
}

/* ─────────── 数据管理 ─────────── */

async function loadUsersForFilter() {
  if (S.user.role !== 'admin') return [];
  if (S.users.length) return S.users;
  try { S.users = (await api('/admin/users')).users; } catch { S.users = []; }
  return S.users;
}

async function renderData() {
  const isAdmin = S.user.role === 'admin';
  const isCollector = S.user.role === 'collector';
  const { projects } = await api('/admin/projects');
  const projectList = projects.filter((p) => isCollector || isAdmin || true);

  if (!S.data.projectId || !projectList.some((p) => p.id === Number(S.data.projectId))) {
    S.data.projectId = projectList[0]?.id ?? null;
  }

  topActions.innerHTML = '';
  if (!projectList.length) {
    bodyEl.innerHTML = '<div class="empty"><div class="big">📋</div><div>暂无可用项目</div></div>';
    return;
  }

  const users = isAdmin ? await loadUsersForFilter() : [];
  const d = S.data;

  bodyEl.innerHTML = `
    <div class="toolbar">
      <select class="input" id="fProject">
        ${projectList.map((p) => `<option value="${p.id}" ${Number(d.projectId) === p.id ? 'selected' : ''}>${esc(p.name)}${p.status === 'disabled' ? '（已停用）' : ''}</option>`).join('')}
      </select>
      <input class="input wide" id="fQ" placeholder="关键字：执行人 / 编号 / 字段内容" value="${esc(d.q)}" />
      <input class="input" id="fSeq" type="number" placeholder="编号" value="${esc(d.seq)}" style="width:96px" />
      ${isAdmin ? `<select class="input" id="fExecutor">
        <option value="">全部执行人</option>
        ${users.filter((u) => u.role === 'collector' || u.role === 'admin').map((u) => `<option value="${u.id}" ${String(d.executor_id) === String(u.id) ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}
      </select>` : ''}
      <span class="filter-label">上传时间</span>
      <input class="input" id="fFrom" type="date" value="${esc(d.from)}" style="width:150px" />
      <input class="input" id="fTo" type="date" value="${esc(d.to)}" style="width:150px" />
      ${isAdmin ? `<label class="chip-toggle"><input type="checkbox" id="fDeleted" ${d.include_deleted ? 'checked' : ''}> 含已删除</label>` : ''}
      <button class="btn" id="fSearch">查询</button>
      <button class="btn ghost" id="fReset">重置</button>
      <span class="spacer"></span>
      ${!isCollector ? '<button class="btn primary" id="exportBtn">⤓ 导出 XLSX</button>' : ''}
    </div>

    <div class="panel">
      <div class="panel-body tight table-wrap" id="dataTable">
        <div class="empty"><span class="spinner dark"></span></div>
      </div>
      <div class="pager" id="pager"></div>
    </div>

    ${isAdmin ? `<div class="toolbar" id="bulkBar" style="display:none">
      <span class="muted small" id="selInfo"></span>
      <span class="spacer"></span>
      <button class="btn sm" id="restoreSel">恢复</button>
      <button class="btn danger sm" id="deleteSel">软删除</button>
      <button class="btn ghost sm" id="purgeSel">彻底删除</button>
    </div>` : ''}`;

  const bind = (id, ev, fn) => document.getElementById(id)?.addEventListener(ev, fn);

  bind('fSearch', 'click', () => {
    d.q = document.getElementById('fQ').value.trim();
    d.seq = document.getElementById('fSeq').value.trim();
    d.from = document.getElementById('fFrom').value;
    d.to = document.getElementById('fTo').value;
    d.executor_id = document.getElementById('fExecutor')?.value || '';
    d.include_deleted = document.getElementById('fDeleted')?.checked || false;
    d.page = 1;
    d.selected.clear();
    fetchData();
  });
  bind('fReset', 'click', () => {
    Object.assign(d, { q: '', seq: '', from: '', to: '', executor_id: '', include_deleted: false, page: 1 });
    d.selected.clear();
    renderData();
  });
  bind('fProject', 'change', (e) => {
    d.projectId = Number(e.target.value);
    d.page = 1;
    d.selected.clear();
    fetchData();
  });
  bind('exportBtn', 'click', startExport);

  await fetchData();

  bind('deleteSel', 'click', () => bulkDelete(false));
  bind('restoreSel', 'click', () => bulkRestore());
  bind('purgeSel', 'click', () => bulkDelete(true));

  /* 拉数据 */
  async function fetchData() {
    const tableEl = document.getElementById('dataTable');
    if (!tableEl) return;
    tableEl.innerHTML = '<div class="empty"><span class="spinner dark"></span></div>';
    const qs = new URLSearchParams({
      project_id: String(d.projectId),
      page: String(d.page),
      pageSize: String(d.pageSize),
    });
    for (const k of ['q', 'seq', 'from', 'to', 'executor_id']) if (d[k]) qs.set(k, d[k]);
    if (d.include_deleted) qs.set('include_deleted', '1');

    try {
      const res = await api(`/admin/submissions?${qs}`);
      d.fields = res.fields;
      d.rows = res.rows;
      d.total = res.total;
      d.project = res.project;
      renderTable();
      renderPager();
    } catch (err) {
      tableEl.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  }

  function valueCell(f, row) {
    const v = row.values?.[f.id];
    if (f.type === 'image') {
      const imgs = (row.images || []).filter((im) => im.field_id === f.id);
      return imgs.length
        ? `<div class="thumb-row">${imgs.slice(0, 4).map((im) => `<img src="${im.url}?${authQuery()}" alt="">`).join('')}${imgs.length > 4 ? `<span class="muted small">+${imgs.length - 4}</span>` : ''}</div>`
        : '<span class="muted">—</span>';
    }
    if (v === null || v === undefined || v === '') return '<span class="muted">—</span>';
    if (f.type === 'checkbox') return v ? '是' : '否';
    if (Array.isArray(v)) return esc(v.join('、'));
    return `<span class="ellipsis">${esc(String(v))}</span>`;
  }

  function renderTable() {
    const tableEl = document.getElementById('dataTable');
    if (!tableEl) return;
    const cols = d.fields.filter((f) => f.type !== 'image').slice(0, 5);
    tableEl.innerHTML = `
      <table class="table">
        <thead>
          <tr>
            ${isAdmin ? '<th style="width:32px"><input type="checkbox" id="selAll"></th>' : ''}
            <th>编号</th><th>执行人</th><th>上传时间</th>
            ${cols.map((f) => `<th>${esc(f.name)}</th>`).join('')}
            <th>状态</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${d.rows.length ? d.rows.map((r) => `
            <tr data-rid="${r.id}" class="${d.selected.has(r.id) ? 'sel' : ''}">
              ${isAdmin ? `<td><input type="checkbox" data-sel="${r.id}" ${d.selected.has(r.id) ? 'checked' : ''}></td>` : ''}
              <td class="num"><b>#${r.seq_no}</b></td>
              <td>${esc(r.executor_name)}</td>
              <td class="num muted">${fmtTime(r.uploaded_at)}</td>
              ${cols.map((f) => `<td>${valueCell(f, r)}</td>`).join('')}
              <td><span class="badge ${r.status === 'uploaded' ? 'ok' : 'danger'}">${r.status === 'uploaded' ? '已上传' : '已删除'}</span></td>
              <td class="actions"><span class="link" data-open="${r.id}">详情</span></td>
            </tr>`).join('') : `<tr><td colspan="${isAdmin ? 8 + cols.length : 7 + cols.length}" class="empty">当前条件下没有记录</td></tr>`}
        </tbody>
      </table>`;

    tableEl.querySelectorAll('[data-open]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        openDetail(Number(el.dataset.open));
      });
    });
    tableEl.querySelectorAll('tr[data-rid]').forEach((tr) => {
      tr.addEventListener('click', (e) => {
        if (e.target.closest('input')) return;
        openDetail(Number(tr.dataset.rid));
      });
    });

    const selAll = document.getElementById('selAll');
    if (selAll) {
      selAll.addEventListener('change', () => {
        if (selAll.checked) d.rows.forEach((r) => d.selected.add(r.id));
        else d.selected.clear();
        renderTable();
        updateBulkBar();
      });
    }
    tableEl.querySelectorAll('[data-sel]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = Number(cb.dataset.sel);
        if (cb.checked) d.selected.add(id); else d.selected.delete(id);
        cb.closest('tr').classList.toggle('sel', cb.checked);
        updateBulkBar();
      });
    });
    updateBulkBar();
  }

  function updateBulkBar() {
    const bar = document.getElementById('bulkBar');
    if (!bar) return;
    bar.style.display = d.selected.size ? 'flex' : 'none';
    const info = document.getElementById('selInfo');
    if (info) info.textContent = `已选择 ${d.selected.size} 条`;
  }

  function renderPager() {
    const el = document.getElementById('pager');
    if (!el) return;
    const pages = Math.max(1, Math.ceil(d.total / d.pageSize));
    el.innerHTML = `
      <span>共 ${d.total} 条 · 第 ${d.page} / ${pages} 页</span>
      <button class="btn sm" id="pgPrev" ${d.page <= 1 ? 'disabled' : ''}>上一页</button>
      <button class="btn sm" id="pgNext" ${d.page >= pages ? 'disabled' : ''}>下一页</button>`;
    document.getElementById('pgPrev')?.addEventListener('click', () => { d.page -= 1; fetchData(); });
    document.getElementById('pgNext')?.addEventListener('click', () => { d.page += 1; fetchData(); });
  }

  async function openDetail(id) {
    let row = d.rows.find((r) => r.id === id);
    try {
      const detail = await api(`/admin/submissions/${id}`);
      if (detail) row = { ...row, ...detail };
    } catch { /* 用列表里的数据兜底 */ }
    if (!row) return;

    const fields = row.fields || d.fields;
    const mask = document.createElement('div');
    mask.className = 'drawer-mask';
    mask.innerHTML = `
      <div class="drawer">
        <div class="drawer-head">
          <h3>记录 #${row.seq_no} ${row.status === 'deleted' ? '<span class="badge danger">已删除</span>' : ''}</h3>
          <button class="btn ghost sm" data-close>关闭</button>
        </div>
        <div class="drawer-body">
          <div class="detail-grid">
            <div class="detail-row"><div class="detail-label">编号</div><div class="detail-value">#${row.seq_no}</div></div>
            <div class="detail-row"><div class="detail-label">执行人</div><div class="detail-value">${esc(row.executor_name)}</div></div>
            <div class="detail-row"><div class="detail-label">上传时间</div><div class="detail-value">${fmtTime(row.uploaded_at)}</div></div>
            ${fields.filter((f) => f.type !== 'seq' && f.type !== 'executor').map((f) => {
              const v = row.values?.[f.id];
              if (f.type === 'image') {
                const imgs = (row.images || []).filter((im) => im.field_id === f.id);
                return `<div class="detail-row"><div class="detail-label">${esc(f.name)}</div>
                  <div class="detail-value">${imgs.length ? imgs.map((im) => `<img src="${im.url}?${authQuery()}" data-big="${im.url}?${authQuery()}" alt="">`).join('') : '<span class="muted">无</span>'}</div></div>`;
              }
              if (f.type === 'matrix') {
                const cfg = f.config || {};
                const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
                const list = Array.isArray(v) ? v : [];
                const cellHtml = (c, it, ri) => {
                  const cv = it.cells ? it.cells[c.key] : '';
                  if (c.type === 'seq') return esc(String(ri + 1));
                  if (c.type === 'image') {
                    const ids = Array.isArray(cv) ? cv : [];
                    return ids.length
                      ? ids.map((id) => `<img class="mx-thumb" src="/api/images/${esc(String(id))}?${authQuery()}" data-big="/api/images/${esc(String(id))}?${authQuery()}" alt="">`).join('')
                      : '—';
                  }
                  if (Array.isArray(cv)) return cv.length ? esc(cv.join('、')) : '—';
                  return cv === null || cv === undefined || cv === '' ? '—' : esc(String(cv));
                };
                const table = list.length
                  ? `<div class="mx-table-wrap"><table class="mx-table">
                       <thead><tr><th>${esc(cfg.rowLabel || '行')}</th>${cols.map((c) => `<th>${esc(c.name)}${c.unit ? `(${esc(c.unit)})` : ''}</th>`).join('')}</tr></thead>
                       <tbody>${list.map((it, ri) => `<tr><td class="mx-th">${esc(it.row || '—')}</td>${cols.map((c) => `<td>${cellHtml(c, it, ri)}</td>`).join('')}</tr>`).join('')}</tbody>
                     </table></div>`
                  : '<span class="muted">未填写</span>';
                return `<div class="detail-row mx-detail"><div class="detail-label">${esc(f.name)}<span class="muted small"> · ${list.length} 行</span></div><div class="detail-value">${table}</div></div>`;
              }
              let text = v;
              if (v === null || v === undefined || v === '') text = '—';
              else if (f.type === 'checkbox') text = v ? '是' : '否';
              else if (Array.isArray(v)) text = v.join('、');
              return `<div class="detail-row"><div class="detail-label">${esc(f.name)}</div><div class="detail-value">${esc(String(text))}</div></div>`;
            }).join('')}
          </div>
          ${row.status === 'uploaded' && isAdmin ? `<div style="margin-top:16px;display:flex;gap:8px">
            <button class="btn danger sm" data-act="del">软删除该记录</button>
          </div>` : ''}
        </div>
      </div>`;
    document.body.appendChild(mask);
    mask.addEventListener('click', async (e) => {
      // 点遮罩不关闭：只能点右上角「关闭」
      if (e.target.closest('[data-close]')) { mask.remove(); return; }
      const big = e.target.closest('[data-big]');
      if (big) { window.open(big.dataset.big, '_blank'); return; }
      if (e.target.closest('[data-act="del"]')) {
        const ok = await confirmDialog({ title: '删除记录', message: `确定删除记录 #${row.seq_no}？删除后编号不回收。`, danger: true, okText: '删除' });
        if (!ok) return;
        try {
          await api('/admin/submissions/delete', { method: 'POST', body: { ids: [row.id] } });
          toast('已删除');
          mask.remove();
          fetchData();
        } catch (err) { toast(err.message, 'err'); }
      }
    });
  }

  async function bulkDelete(purge) {
    const ids = [...d.selected];
    if (!ids.length) return;
    const ok = await confirmDialog({
      title: purge ? '彻底删除' : '软删除',
      danger: true,
      okText: purge ? '彻底删除' : '删除',
      message: purge
        ? `将物理删除 ${ids.length} 条记录及其图片，不可恢复。仅能删除已软删除的记录。`
        : `将软删除 ${ids.length} 条记录，可在“含已删除”中恢复。编号不回收。`,
    });
    if (!ok) return;
    try {
      if (purge) {
        for (const id of ids) await api(`/admin/submissions/${id}/purge`, { method: 'DELETE' });
      } else {
        await api('/admin/submissions/delete', { method: 'POST', body: { ids } });
      }
      toast(purge ? '已彻底删除' : '已删除');
      d.selected.clear();
      fetchData();
    } catch (err) { toast(err.message, 'err'); }
  }

  async function bulkRestore() {
    const ids = [...d.selected];
    if (!ids.length) return;
    try {
      for (const id of ids) await api(`/admin/submissions/${id}/restore`, { method: 'POST' });
      toast('已恢复');
      d.selected.clear();
      fetchData();
    } catch (err) { toast(err.message, 'err'); }
  }

  /* 导出：202 建任务 → 轮询 → 下载 */
  async function startExport() {
    const btn = document.getElementById('exportBtn');
    btn.disabled = true;
    btn.textContent = '导出中…';
    const filters = {};
    for (const k of ['q', 'seq', 'from', 'to', 'executor_id']) if (d[k]) filters[k] = d[k];
    if (d.include_deleted) filters.include_deleted = '1';

    let timer = null;
    try {
      const task = await api('/admin/export', { method: 'POST', body: { project_id: d.projectId, filters } });
      let dots = 0;
      timer = setInterval(() => { dots = (dots + 1) % 4; btn.textContent = `导出中${'.'.repeat(dots)}`; }, 400);

      for (;;) {
        await new Promise((r) => setTimeout(r, 1200));
        const t = await api(`/admin/export/${task.id}`);
        if (t.status === 'done') {
          clearInterval(timer);
          await downloadExport(t);
          toast(`导出完成：${t.record_count} 条 / ${t.image_count} 张图片`);
          break;
        }
        if (t.status === 'failed') throw new Error(t.error || '导出失败');
      }
    } catch (err) {
      if (timer) clearInterval(timer);
      toast(err.message || '导出失败', 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '⤓ 导出 XLSX';
    }
  }

  async function downloadExport(task) {
    const res = await api(`/admin/export/${task.id}/download`, { raw: true });
    if (!res.ok) throw new Error('下载失败');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = task.file_name || `export_${task.id}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
}

/* ─────────── 用户与权限 ─────────── */

async function renderUsers() {
  const [usersRes, projectsRes] = await Promise.all([api('/admin/users'), api('/admin/projects')]);
  const users = usersRes.users;
  S.users = users;

  topActions.innerHTML = '<button class="btn primary" id="newUser">+ 新建用户</button>';

  bodyEl.innerHTML = `
    <div class="panel">
      <div class="panel-head"><h3>账号</h3></div>
      <div class="panel-body tight table-wrap">
        <table class="table">
          <thead><tr><th>账号</th><th>姓名</th><th>角色</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
          <tbody>
            ${users.map((u) => `
              <tr data-uid="${u.id}">
                <td><b>${esc(u.username)}</b></td>
                <td>${esc(u.name)}</td>
                <td><span class="badge info">${ROLE_NAMES[u.role] || u.role}</span></td>
                <td><span class="badge ${u.status === 'active' ? 'ok' : 'danger'}">${u.status === 'active' ? '正常' : '已停用'}</span></td>
                <td class="num muted">${fmtTime(u.created_at)}</td>
                <td class="actions">
                  <span class="link" data-act="edit">编辑</span>
                  ${u.status === 'active' && u.id !== S.user.id ? '<span class="link danger" data-act="disable">停用</span>' : ''}
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h3>项目授权</h3>
        <div style="display:flex;gap:8px;align-items:center">
          <select class="input" id="permProject" style="width:200px">
            ${projectsRes.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}
          </select>
          <button class="btn primary sm" id="savePerm">保存授权</button>
        </div>
      </div>
      <div class="panel-body" id="permBox"><div class="empty"><span class="spinner dark"></span></div></div>
      <div class="hint muted" style="padding:0 16px 14px;font-size:12px">
        查看权限可查询与导出；收集权限可填写并上传。查看者角色不能授予收集权限。管理员默认拥有全部项目。
      </div>
    </div>`;

  // 必须包一层：直接传函数会把 MouseEvent 当 u 传进去，导致「新建」被误判成「编辑」
  document.getElementById('newUser').addEventListener('click', () => openUserEditor());

  bindBodyClick(async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const rowEl = e.target.closest('[data-uid]');
    if (!rowEl) return;
    const uid = Number(rowEl.dataset.uid);
    const u = users.find((x) => x.id === uid);
    if (act === 'edit') { openUserEditor(u); return; }
    if (act === 'disable') {
      const ok = await confirmDialog({ title: '停用账号', danger: true, okText: '停用', message: `确定停用「${u.name}」？其登录会话会立即失效。` });
      if (!ok) return;
      try { await api(`/admin/users/${uid}`, { method: 'DELETE' }); toast('已停用'); route(); }
      catch (err) { toast(err.message, 'err'); }
    }
  });

  const loadPerm = async () => {
    const pid = Number(document.getElementById('permProject').value);
    const box = document.getElementById('permBox');
    box.innerHTML = '<div class="empty"><span class="spinner dark"></span></div>';
    try {
      const { members } = await api(`/admin/projects/${pid}/permissions`);
      const map = new Map();
      for (const m of members) {
        if (!map.has(m.user_id)) map.set(m.user_id, new Set());
        map.get(m.user_id).add(m.perm);
      }
      box.innerHTML = `
        <table class="table">
          <thead><tr><th>成员</th><th>角色</th><th>查看</th><th>收集</th></tr></thead>
          <tbody>
            ${users.filter((u) => u.role !== 'admin').map((u) => {
              const perms = map.get(u.id) || new Set();
              return `<tr>
                <td><b>${esc(u.name)}</b> <span class="muted small">${esc(u.username)}</span></td>
                <td><span class="badge">${ROLE_NAMES[u.role]}</span></td>
                <td><input type="checkbox" data-p="${u.id}" data-perm="view" ${perms.has('view') ? 'checked' : ''}></td>
                <td><input type="checkbox" data-p="${u.id}" data-perm="collect" ${perms.has('collect') ? 'checked' : ''} ${u.role === 'viewer' ? 'disabled' : ''}></td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>`;
    } catch (err) {
      box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  };

  document.getElementById('permProject').addEventListener('change', loadPerm);
  document.getElementById('savePerm').addEventListener('click', async () => {
    const pid = Number(document.getElementById('permProject').value);
    const members = [];
    const box = document.getElementById('permBox');
    box.querySelectorAll('input[data-p]').forEach((cb) => {
      if (!cb.checked) return;
      const uid = Number(cb.dataset.p);
      let m = members.find((x) => x.user_id === uid);
      if (!m) { m = { user_id: uid, perms: [] }; members.push(m); }
      if (!m.perms.includes(cb.dataset.perm)) m.perms.push(cb.dataset.perm);
    });
    try {
      await api(`/admin/projects/${pid}/permissions`, { method: 'PUT', body: { members } });
      toast('授权已保存');
      loadPerm();
    } catch (err) { toast(err.message, 'err'); }
  });

  await loadPerm();

  function openUserEditor(target) {
    if (document.querySelector('.drawer-mask')) return; // 抽屉单例，避免叠层
    // 只认带 id 的用户对象；传进来事件、undefined 等一律按「新建」处理（防御性兜底）
    const u = target && Number.isFinite(Number(target.id)) && target.id !== null ? target : null;
    const isEdit = !!u;
    const mask = document.createElement('div');
    mask.className = 'drawer-mask';
    mask.innerHTML = `
      <div class="drawer" style="width:min(460px,92vw)">
        <div class="drawer-head"><h3>${isEdit ? '编辑用户' : '新建用户'}</h3><button class="btn ghost sm" data-close>关闭</button></div>
        <div class="drawer-body">
          <div class="form-grid" style="grid-template-columns:1fr">
            <div class="form-item"><label>账号 *</label>
              <input class="input" id="uName" value="${esc(u?.username || '')}" ${isEdit ? 'disabled' : ''} placeholder="登录账号" maxlength="32" />
              ${isEdit ? '<div class="hint">账号创建后不可修改</div>' : ''}
            </div>
            <div class="form-item"><label>姓名 *</label><input class="input" id="uReal" value="${esc(u?.name || '')}" maxlength="32" /></div>
            <div class="form-item"><label>角色</label>
              <select class="input" id="uRole">
                ${['admin', 'viewer', 'collector'].map((r) => `<option value="${r}" ${u?.role === r ? 'selected' : ''}>${ROLE_NAMES[r]}</option>`).join('')}
              </select>
            </div>
            ${isEdit ? `<div class="form-item"><label>状态</label>
              <select class="input" id="uStatus">
                <option value="active" ${u.status === 'active' ? 'selected' : ''}>正常</option>
                <option value="disabled" ${u.status === 'disabled' ? 'selected' : ''}>停用</option>
              </select></div>` : ''}
            <div class="form-item"><label>${isEdit ? '重置密码（留空不改）' : '初始密码 *'}</label>
              <input class="input" id="uPwd" type="password" placeholder="至少 6 位" autocomplete="new-password" />
            </div>
          </div>
        </div>
        <div class="drawer-foot">
          <button class="btn ghost" data-close>取消</button>
          <button class="btn primary" id="saveUser">保存</button>
        </div>
      </div>`;
    document.body.appendChild(mask);

    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const close = () => {
      if (!mask.isConnected) return;
      document.removeEventListener('keydown', onKey);
      mask.remove();
    };
    document.addEventListener('keydown', onKey);

    mask.querySelector('#saveUser').addEventListener('click', async () => {
      const username = mask.querySelector('#uName').value.trim();
      const name = mask.querySelector('#uReal').value.trim();
      const role = mask.querySelector('#uRole').value;
      const pwd = mask.querySelector('#uPwd').value;
      if (!name) { toast('请填写姓名', 'err'); return; }
      if (!isEdit && (!username || pwd.length < 6)) { toast('账号必填，密码至少 6 位', 'err'); return; }
      if (isEdit && pwd && pwd.length < 6) { toast('密码至少 6 位', 'err'); return; }

      try {
        if (isEdit) {
          const body = { name, role, ...(pwd ? { password: pwd } : {}) };
          const st = mask.querySelector('#uStatus')?.value;
          if (st) body.status = st;
          await api(`/admin/users/${u.id}`, { method: 'PUT', body });
        } else {
          await api('/admin/users', { method: 'POST', body: { username, name, role, password: pwd } });
        }
        toast('已保存');
        close();
        route();
      } catch (err) { toast(err.message, 'err'); }
    });

    mask.addEventListener('click', (e) => {
      // 点遮罩不关闭：只能点「保存」「取消」或右上角「关闭」
      if (e.target.closest('[data-close]')) close();
    });
  }
}

/* ─────────── 系统设置 ─────────── */

async function renderConfig() {
  const { config } = await api('/admin/config');
  const w = config.watermark || {};

  bodyEl.innerHTML = `
    <div class="panel" style="max-width:760px">
      <div class="panel-head"><h3>导出与上传限制</h3></div>
      <div class="panel-body">
        <div class="form-grid">
          <div class="form-item"><label>单次导出最大记录数</label>
            <input class="input" type="number" id="cMaxRecords" min="1" max="100000" value="${config.export_max_records}" />
            <div class="hint">默认 500，范围 1 - 100000</div></div>
          <div class="form-item"><label>单次导出最大图片数</label>
            <input class="input" type="number" id="cMaxImages" min="1" max="500000" value="${config.export_max_images}" />
            <div class="hint">默认 2000，范围 1 - 500000</div></div>
          <div class="form-item"><label>下载链接有效期（小时）</label>
            <input class="input" type="number" id="cHours" min="1" max="168" value="${config.export_link_hours}" />
            <div class="hint">默认 24，范围 1 - 168</div></div>
          <div class="form-item"><label>单张图片大小上限（MB）</label>
            <input class="input" type="number" id="cImgMb" min="1" max="50" value="${config.upload_max_image_mb}" />
            <div class="hint">默认 10，范围 1 - 50</div></div>
        </div>
      </div>
    </div>

    <div class="panel" style="max-width:760px">
      <div class="panel-head"><h3>水印默认值</h3></div>
      <div class="panel-body">
        <div class="form-grid">
          <div class="form-item full"><label>水印模板</label>
            <input class="input" id="wTemplate" value="${esc(w.template || '')}" maxlength="300" />
            <div class="hint">默认 <code>{执行人} | {拍摄时间}</code>，只保留人员与时间。可用变量：{执行人}、{拍摄时间}；<code>|</code> 分隔会渲染成多行。</div></div>
          <div class="form-item"><label>位置</label>
            <select class="input" id="wPosition">
              <option value="bottom-right" ${w.position === 'bottom-right' ? 'selected' : ''}>右下角</option>
              <option value="bottom-left" ${w.position === 'bottom-left' ? 'selected' : ''}>左下角</option>
              <option value="top-right" ${w.position === 'top-right' ? 'selected' : ''}>右上角</option>
              <option value="top-left" ${w.position === 'top-left' ? 'selected' : ''}>左上角</option>
            </select></div>
          <div class="form-item"><label>透明度（0.1 - 1）</label>
            <input class="input" type="number" id="wOpacity" step="0.05" min="0.1" max="1" value="${w.opacity ?? 0.75}" /></div>
          <div class="form-item"><label>字号（10 - 80）</label>
            <input class="input" type="number" id="wFont" min="10" max="80" value="${w.fontSize ?? 28}" /></div>
        </div>
        <div style="margin-top:18px"><button class="btn primary" id="saveConfig">保存设置</button></div>
      </div>
    </div>`;

  document.getElementById('saveConfig').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const config2 = {
      export_max_records: Number(document.getElementById('cMaxRecords').value),
      export_max_images: Number(document.getElementById('cMaxImages').value),
      export_link_hours: Number(document.getElementById('cHours').value),
      upload_max_image_mb: Number(document.getElementById('cImgMb').value),
      watermark: {
        template: document.getElementById('wTemplate').value,
        position: document.getElementById('wPosition').value,
        opacity: Number(document.getElementById('wOpacity').value),
        fontSize: Number(document.getElementById('wFont').value),
      },
    };
    btn.disabled = true;
    try {
      await api('/admin/config', { method: 'PUT', body: { config: config2 } });
      toast('设置已保存');
    } catch (err) { toast(err.message, 'err'); }
    btn.disabled = false;
  });
}

/* ─────────── 审计日志 ─────────── */

async function renderAudit() {
  const params = new URLSearchParams({ page: '1', pageSize: '30' });
  let page = 1;
  let filters = { action: '', user: '', from: '', to: '' };

  topActions.innerHTML = '';

  bodyEl.innerHTML = `
    <div class="toolbar">
      <select class="input" id="aAction">
        <option value="">全部动作</option>
        ${Object.entries(ACTION_LABEL).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
      </select>
      <input class="input" id="aUser" placeholder="操作人账号" />
      <span class="filter-label">时间</span>
      <input class="input" id="aFrom" type="date" style="width:150px" />
      <input class="input" id="aTo" type="date" style="width:150px" />
      <button class="btn" id="aSearch">查询</button>
      <span class="spacer"></span>
      <button class="btn ghost sm" id="aReload">刷新</button>
    </div>
    <div class="panel">
      <div class="panel-body tight table-wrap" id="auditTable"></div>
      <div class="pager" id="auditPager"></div>
    </div>`;

  async function load() {
    const el = document.getElementById('auditTable');
    el.innerHTML = '<div class="empty"><span class="spinner dark"></span></div>';
    const qs = new URLSearchParams({ page: String(page), pageSize: '30' });
    for (const [k, v] of Object.entries(filters)) if (v) qs.set(k, v);
    try {
      const res = await api(`/admin/audit?${qs}`);
      el.innerHTML = `
        <table class="table">
          <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>IP</th><th>结果</th><th>详情</th></tr></thead>
          <tbody>
            ${res.logs.length ? res.logs.map((l) => `
              <tr>
                <td class="num muted">${fmtTime(l.created_at)}</td>
                <td>${esc(l.username || '—')}</td>
                <td>${esc(ACTION_LABEL[l.action] || l.action)}</td>
                <td class="muted">${esc(l.target_type || '')}${l.target_id ? ' #' + esc(String(l.target_id).slice(0, 16)) : ''}</td>
                <td class="num muted small">${esc(l.ip || '—')}</td>
                <td><span class="badge ${l.result === 'ok' ? 'ok' : 'danger'}">${l.result === 'ok' ? '成功' : '失败'}</span></td>
                <td class="audit-detail ellipsis">${esc(l.detail || '')}</td>
              </tr>`).join('') : '<tr><td colspan="7" class="empty">没有日志</td></tr>'}
          </tbody>
        </table>`;
      const pages = Math.max(1, Math.ceil(res.total / 30));
      document.getElementById('auditPager').innerHTML = `
        <span>共 ${res.total} 条 · 第 ${page} / ${pages} 页</span>
        <button class="btn sm" id="aPrev" ${page <= 1 ? 'disabled' : ''}>上一页</button>
        <button class="btn sm" id="aNext" ${page >= pages ? 'disabled' : ''}>下一页</button>`;
      document.getElementById('aPrev')?.addEventListener('click', () => { page -= 1; load(); });
      document.getElementById('aNext')?.addEventListener('click', () => { page += 1; load(); });
    } catch (err) {
      el.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  }

  document.getElementById('aSearch').addEventListener('click', () => {
    filters = {
      action: document.getElementById('aAction').value,
      user: document.getElementById('aUser').value.trim(),
      from: document.getElementById('aFrom').value,
      to: document.getElementById('aTo').value,
    };
    page = 1;
    load();
  });
  document.getElementById('aReload').addEventListener('click', () => load());

  await load();
}

/* ─────────── 启动 ─────────── */

function initShell() {
  if (!getToken() || !S.user) { location.replace('/'); return false; }
  if (!['admin', 'viewer', 'collector'].includes(S.user.role)) { location.replace('/'); return false; }
  renderNav();
  document.getElementById('logoutBtn').addEventListener('click', async () => {
    try { await api('/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    clearSession();
    location.replace('/');
  });
  document.getElementById('toPwa').addEventListener('click', () => { location.href = '/pwa/'; });
  window.addEventListener('hashchange', route);
  return true;
}

if (initShell()) route();
