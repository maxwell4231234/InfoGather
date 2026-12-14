import { api, getUser, getToken, clearSession, toast, confirmDialog, fmtTime, relTime, esc, authQuery, ROLE_NAMES } from '/common.js';
import * as store from './idb.js';
import { mountForm, initialValues } from './form.js';
import { blobUrl } from './watermark.js';

const view = document.getElementById('view');

// #view 是常驻容器（内容靠 innerHTML 换），监听只能绑一次。
// 放在渲染函数里绑会随每次打开记录不断累加，点一次图片会连开好几个标签页。
view.addEventListener('click', (e) => {
  const img = e.target.closest('[data-img]');
  if (img) window.open(img.src, '_blank');
});
const titleEl = document.getElementById('appbarTitle');
const actionsEl = document.getElementById('appbarActions');
const actionHost = document.getElementById('actionHost');

const S = {
  user: getUser(),
  projects: [],
  drafts: [],
  uploaded: [],
  online: navigator.onLine,
  uploading: new Set(),
  offlineCache: false,
};

const isImg = (v) => Array.isArray(v) && v.length && v[0] && (v[0].blob || v[0].remoteId || v[0].url);

/* ─────────── 路由与外壳 ─────────── */

let renderSeq = 0;
// 已提示过「恢复草稿」的草稿 id：同步完成会触发重渲染，避免同一条重复弹提示
const restoredNotified = new Set();

function setBar(title, { back = false, actions = '' } = {}) {
  titleEl.textContent = title;
  actionsEl.innerHTML = actions;
  const backBtn = document.getElementById('navBack');
  backBtn.style.visibility = back ? 'visible' : 'hidden';
}

document.getElementById('navBack').addEventListener('click', () => history.back());

function defaultActions() {
  const u = S.user || {};
  return `<button class="icon-btn" id="userBtn" title="账号">${esc((u.name || '我').slice(0, 1))}</button>`;
}

function bindDefaultActions() {
  const btn = document.getElementById('userBtn');
  if (!btn) return;
  btn.addEventListener('click', openUserMenu);
}

async function openUserMenu() {
  const u = S.user || {};
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal">
      <div class="modal-title">${esc(u.name || '')}</div>
      <div class="modal-body">账号 ${esc(u.username || '')} · ${ROLE_NAMES[u.role] || ''}</div>
      <div class="modal-foot" style="flex-direction:column;align-items:stretch">
        ${u.role !== 'collector' ? '<button class="btn" data-act="admin">管理后台</button>' : ''}
        <button class="btn danger" data-act="logout">退出登录</button>
        <button class="btn ghost" data-act="close">关闭</button>
      </div>
    </div>`;
  document.body.appendChild(mask);
  mask.addEventListener('click', async (e) => {
    // 点遮罩不关闭：只能点面板内的按钮（关闭 / 退出登录 / 管理后台）
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'admin') { location.href = '/admin/'; return; }
    if (act === 'logout') {
      try { await api('/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
      clearSession();
      location.replace('/');
      return;
    }
    mask.remove();
  });
}

/* ─────────── 数据加载与同步 ─────────── */

async function loadCache() {
  const [projects, drafts, uploaded] = await Promise.all([
    store.all('projects'), store.all('drafts'), store.all('uploaded'),
  ]);
  S.projects = projects.sort((a, b) => (a.status === 'disabled') - (b.status === 'disabled') || b.id - a.id);
  S.drafts = drafts.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  S.uploaded = uploaded;
}

async function syncProjects({ silent = false, rerender = true } = {}) {
  try {
    const data = await api('/projects');
    const old = new Map((await store.all('projects')).map((p) => [p.id, p]));
    const warns = [];
    for (const p of data.projects) {
      const prev = old.get(p.id);
      if (prev && Number(prev.schema_version) !== Number(p.schema_version)) {
        const pending = S.drafts.filter((d) => d.project_id === p.id && d.status !== 'uploaded').length;
        if (pending) warns.push(`${p.name} 结构已更新至 v${p.schema_version}，有 ${pending} 条草稿待检查`);
      }
      await store.put('projects', p);
    }
    const ids = new Set(data.projects.map((p) => p.id));
    for (const p of old.values()) if (!ids.has(p.id)) await store.del('projects', p.id);

    S.offlineCache = false;
    S.lastSync = Date.now();
    await loadCache();
    if (rerender) renderRoute({ keepScroll: true });
    if (warns.length && !silent) toast(warns[0], 'err');
    return true;
  } catch (err) {
    if (err.status === 401) { clearSession(); location.replace('/'); return false; }
    S.offlineCache = true;
    if (!silent) toast('当前离线，显示本地缓存', 'err');
    if (rerender) renderRoute({ keepScroll: true });
    return false;
  }
}

async function ensureProjectFields(project) {
  if (project.fields && project.fields.length) return project;
  try {
    const data = await api(`/projects/${project.id}/schema`);
    project.fields = data.fields;
    project.schema_version = data.schema_version;
    project.config = data.config;
    await store.put('projects', project);
  } catch { /* 离线用缓存 */ }
  return project;
}

/* ─────────── 上传队列 ─────────── */

/** 矩阵行是否有实际内容（seq / executor 由服务端回填，不算；空数组不算） */
function matrixRowHasValue(cells, cols) {
  return (Array.isArray(cols) ? cols : []).some((c) => {
    if (c.type === 'seq' || c.type === 'executor') return false;
    const v = cells ? cells[c.key] : '';
    if (Array.isArray(v)) return v.length > 0;
    return v !== '' && v !== null && v !== undefined;
  });
}

function snapshotForCache(draft, fields) {
  const values = {};
  for (const f of fields) {
    const v = draft.values?.[f.id];
    if (f.type === 'image') {
      values[f.id] = (Array.isArray(v) ? v : []).map((it) => ({ text: it.text, shotAt: it.shotAt }));
    } else if (f.type === 'matrix') {
      // 矩阵图片子列只留 asset id：Blob 不进缓存，草稿里的缩略图靠 blob 单独存。
      // 整行没填的要丢掉，与服务端落库口径一致，否则详情页会先按缓存渲染出空行。
      const cols = Array.isArray(f.config?.columns) ? f.config.columns : [];
      values[f.id] = (Array.isArray(v) ? v : []).filter((row) => matrixRowHasValue(row.cells, cols)).map((row) => {
        const cells = {};
        for (const [k, cv] of Object.entries(row.cells || {})) {
          cells[k] = Array.isArray(cv)
            ? cv.map((x) => (x && typeof x === 'object' ? x.remoteId || '' : x)).filter((x) => x !== '')
            : cv;
        }
        return { row: row.row, cells };
      });
    } else if (f.type !== 'seq' && f.type !== 'executor') {
      values[f.id] = v;
    }
  }
  return values;
}

async function uploadDraft(draft) {
  if (S.uploading.has(draft.id)) return null;
  if (!navigator.onLine) {
    draft.status = 'queued';
    await store.put('drafts', draft);
    const e = new Error('当前离线，已加入待上传队列');
    e.offline = true;
    throw e;
  }

  const project = S.projects.find((p) => p.id === draft.project_id)
    || await store.get('projects', draft.project_id);
  const fields = project?.fields || draft.fields_snapshot || [];

  S.uploading.add(draft.id);
  draft.status = 'uploading';
  await store.put('drafts', draft);

  try {
    const values = {};
    for (const f of fields) {
      if (f.type === 'seq' || f.type === 'executor') continue;
      const v = draft.values?.[f.id];
      if (f.type === 'image') {
        const ids = [];
        for (const item of (Array.isArray(v) ? v : [])) {
          if (item.remoteId) { ids.push(item.remoteId); continue; }
          if (!item.blob) continue;
          const res = await api(`/uploads?field_id=${f.id}`, {
            method: 'POST',
            body: item.blob,
            headers: { 'Content-Type': item.blob.type || 'image/jpeg' },
          });
          item.remoteId = res.id;
          ids.push(res.id);
          if (!item.text) item.text = '已上传';
          await store.put('drafts', draft); // 记住已上传图片，重试不重复传
        }
        values[f.id] = ids;
      } else if (f.type === 'matrix') {
        // 矩阵里的图片子列：逐行逐列上传，单元格最终存 asset id 数组
        const imgCols = (Array.isArray(f.config?.columns) ? f.config.columns : [])
          .filter((c) => c.type === 'image');
        const rows = Array.isArray(v) ? v : [];
        const outRows = [];
        for (const row of rows) {
          const cells = { ...(row.cells || {}) };
          for (const c of imgCols) {
            const items = Array.isArray(cells[c.key]) ? cells[c.key] : [];
            const ids = [];
            for (const item of items) {
              if (!item || typeof item !== 'object') { if (item) ids.push(String(item)); continue; }
              if (item.remoteId) { ids.push(item.remoteId); continue; }
              if (!item.blob) continue;
              const res = await api(`/uploads?field_id=${f.id}&col=${encodeURIComponent(c.key)}`, {
                method: 'POST',
                body: item.blob,
                headers: { 'Content-Type': item.blob.type || 'image/jpeg' },
              });
              item.remoteId = res.id;
              ids.push(res.id);
              if (!item.text) item.text = '已上传';
              await store.put('drafts', draft); // 记住已上传图片，重试不重复传
            }
            cells[c.key] = ids;
          }
          outRows.push({ row: row.row, cells });
        }
        values[f.id] = outRows;
      } else {
        values[f.id] = v;
      }
    }

    const res = await api('/submissions', {
      method: 'POST',
      body: {
        project_id: draft.project_id,
        schema_version: draft.schema_version,
        client_uuid: draft.client_uuid,
        values,
        ...(draft.values?.__executorId ? { executor_id: draft.values.__executorId } : {}),
      },
    });

    await store.put('uploaded', {
      id: res.id,
      seq_no: res.seq_no,
      uploaded_at: res.uploaded_at,
      project_id: draft.project_id,
      executor_name: S.user?.name,
      values: snapshotForCache(draft, fields),
      images: (draft.values?.[fields.find((f) => f.type === 'image')?.id] || [])
        .filter((it) => it.remoteId)
        .map((it) => ({ id: it.remoteId, url: `/api/images/${it.remoteId}`, field_id: fields.find((f) => f.type === 'image')?.id })),
      fields_snapshot: fields,
    });
    await store.del('drafts', draft.id);
    S.drafts = S.drafts.filter((d) => d.id !== draft.id);
    await loadCache();
    return res;
  } catch (err) {
    if (err.status === 409) {
      draft.status = 'queued';
      draft.error = '项目结构已更新，请先同步';
      await store.put('drafts', draft);
    } else if (err.status === 401) {
      clearSession();
      location.replace('/');
    } else {
      draft.status = 'failed';
      draft.error = err.message || '上传失败';
      draft.updated_at = Date.now();
      await store.put('drafts', draft);
    }
    throw err;
  } finally {
    S.uploading.delete(draft.id);
  }
}

async function uploadQueue(projectId = null, { silent = false } = {}) {
  let list = S.drafts.filter((d) => d.status === 'queued' || d.status === 'failed');
  if (projectId) list = list.filter((d) => d.project_id === projectId);
  if (!list.length) { if (!silent) toast('没有待上传的草稿'); return; }
  if (!navigator.onLine) { if (!silent) toast('当前离线，联网后会自动上传', 'err'); return; }

  let ok = 0; let fail = 0;
  for (const d of list) {
    try { await uploadDraft(d); ok += 1; } catch { fail += 1; if (fail >= 2) break; }
  }
  renderRoute({ keepScroll: true });
  if (!silent) toast(fail ? `上传完成 ${ok} 条，失败 ${fail} 条` : `全部上传成功（${ok} 条）`, fail ? 'err' : 'ok');
}

let autoTimer = null;
function startAutoUpload() {
  if (autoTimer) return;
  autoTimer = setInterval(() => {
    if (!navigator.onLine || document.hidden) return;
    if (!S.drafts.some((d) => d.status === 'queued')) return;
    uploadQueue(null, { silent: true }).catch(() => {});
  }, 45000);
}

/* ─────────── 渲染入口 ─────────── */

function renderRoute({ keepScroll = false } = {}) {
  const seq = ++renderSeq;
  const hash = location.hash.replace(/^#/, '') || '/';
  const parts = hash.split('/').filter(Boolean);
  actionHost.innerHTML = '';

  if (!keepScroll) window.scrollTo({ top: 0 });

  if (parts[0] === 'p' && parts[1]) {
    const pid = Number(parts[1]);
    if (parts[2] === 'new') return renderEditor(pid, null, seq);
    if (parts[2] === 'edit' && parts[3]) return renderEditor(pid, parts[3], seq);
    if (parts[2] === 'rec' && parts[3]) return renderRecord(pid, parts[3], seq);
    return renderProject(pid, seq);
  }
  return renderList(seq);
}

/* ─────────── 项目列表 ─────────── */

function projectPending(pid) {
  return S.drafts.filter((d) => d.project_id === pid && (d.status === 'queued' || d.status === 'failed')).length;
}

function totalPending() {
  return S.drafts.filter((d) => d.status === 'queued' || d.status === 'failed').length;
}

async function renderList(seq) {
  setBar('资料收集', { actions: defaultActions() });
  bindDefaultActions();

  const pending = totalPending();
  const offline = !navigator.onLine || S.offlineCache;
  const list = S.projects;

  // 回到列表且在线、距上次同步超过 10 秒时静默同步一次，避免看到陈旧状态
  if (!offline && Date.now() - (S.lastSync || 0) > 10000) {
    S.lastSync = Date.now();
    syncProjects({ silent: true, rerender: true });
  }

  view.innerHTML = `
    ${offline ? `<div class="netbar"><span>⚠</span><div>当前离线，可继续填写，联网后自动上传</div></div>` : ''}
    ${pending ? `<div class="queue-banner"><span>⏳</span><div class="grow">有 <b>${pending}</b> 条草稿待上传</div><button class="btn primary sm" id="upAll">立即上传</button></div>` : ''}
    <div class="proj-list" id="projList">
      ${list.length ? list.map((p) => {
        const pend = projectPending(p.id);
        const disabled = p.status === 'disabled';
        return `<button class="proj-card" data-pid="${p.id}" ${disabled ? 'data-disabled="1"' : ''}>
          <div class="proj-main">
            <div class="proj-title">${esc(p.name)}${disabled ? '<span class="badge warn">已停用</span>' : ''}</div>
            <div class="proj-desc">${esc(p.description || '暂无简介')}</div>
            <div class="proj-meta">
              <span class="kv">${p.field_count || (p.fields || []).length} 个字段</span>
              ${pend ? `<span class="kv pending">待上传 ${pend}</span>` : '<span class="kv">无待上传</span>'}
            </div>
          </div>
          <div class="proj-go">›</div>
        </button>`;
      }).join('') : `<div class="empty"><div class="big">📋</div><div>暂无被授权项目<br>请联系管理员分配项目权限</div></div>`}
    </div>
    <div class="foot-tip">下拉或点击右上角同步最新项目结构</div>`;

  document.getElementById('projList')?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-pid]');
    if (card) location.hash = `/p/${card.dataset.pid}`;
  });
  document.getElementById('upAll')?.addEventListener('click', (e) => {
    e.stopPropagation();
    uploadQueue();
  });
  if (seq !== renderSeq) return;
}

/* ─────────── 项目详情 ─────────── */

async function renderProject(pid, seq) {
  const project = S.projects.find((p) => p.id === pid) || await store.get('projects', pid);
  if (!project) {
    setBar('项目不存在', { back: true });
    view.innerHTML = `<div class="empty"><div class="big">🔍</div><div>项目不存在或无权限</div></div>`;
    return;
  }
  await ensureProjectFields(project);
  if (seq !== renderSeq) return;

  const fields = project.fields || [];
  const disabled = project.status === 'disabled';
  const drafts = S.drafts.filter((d) => d.project_id === pid);
  const uploaded = S.uploaded.filter((u) => u.project_id === pid)
    .sort((a, b) => Number(b.seq_no) - Number(a.seq_no));

  setBar(project.name, { back: true, actions: defaultActions() });
  bindDefaultActions();

  const canNew = !disabled && project.can_collect !== false;
  view.innerHTML = `
    ${disabled ? `<div class="netbar"><span>⚠</span><div>项目已停用：不可新建记录，已有草稿仍可上传</div></div>` : ''}
    <div class="hero">
      <div class="hero-title">${esc(project.name)}</div>
      <div class="hero-desc">${esc(project.description || '')}</div>
      <div class="hero-meta">
        <span class="kv">${fields.length} 个字段</span>
        <span class="kv">结构 v${project.schema_version}</span>
        <span class="badge ${disabled ? 'warn' : 'ok'}">${disabled ? '已停用' : '进行中'}</span>
      </div>
    </div>

    <div class="section-head">
      <h3>本地草稿 ${drafts.length ? `<span class="count">${drafts.length}</span>` : ''}</h3>
      ${canNew ? '<button class="btn primary sm" id="newBtn">+ 新增记录</button>' : '<button class="btn sm" disabled>新增已禁用</button>'}
    </div>
    <div class="rows" id="draftRows">
      ${drafts.length ? drafts.map((d) => `
        <div class="row-item" data-draft="${esc(d.id)}">
          <div class="row-main">
            <div class="row-title">${esc(summarizeDraft(d, fields))}</div>
            <div class="row-sub">更新于 ${relTime(new Date(d.updated_at || Date.now()).toISOString())}${d.error ? ` · <span class="err-txt">${esc(d.error)}</span>` : ''}</div>
          </div>
          <div class="row-side">
            ${d.status === 'failed' ? '<span class="badge danger">上传失败</span>' : (d.status === 'queued' ? '<span class="badge warn">待上传</span>' : '<span class="badge">草稿</span>')}
            <button class="row-del" data-del-draft="${esc(d.id)}" title="删除草稿">删除</button>
          </div>
        </div>`).join('') : '<div class="empty sm">还没有草稿，点击“新增记录”开始</div>'}
    </div>

    <div class="section-head">
      <h3>我的已上传 ${uploaded.length ? `<span class="count">${uploaded.length}</span>` : ''}</h3>
      ${uploaded.length ? '<button class="btn ghost sm" id="syncRec">刷新</button>' : ''}
    </div>
    <div class="rows" id="recRows">
      ${uploaded.length ? uploaded.map((r) => `
        <div class="row-item" data-rec="${r.id}">
          <div class="row-main">
            <div class="row-title">编号 ${esc(r.seq_no)}</div>
            <div class="row-sub">${fmtTime(r.uploaded_at)} · ${esc(summarizeUploaded(r, fields))}</div>
          </div>
          <div class="row-side"><span class="badge ok">已上传</span></div>
        </div>`).join('') : '<div class="empty sm">暂无已上传记录</div>'}
    </div>`;

  document.getElementById('newBtn')?.addEventListener('click', () => {
    if (!navigator.onLine && !project.fields) {
      toast('离线且无字段缓存，请先联网打开一次', 'err');
      return;
    }
    location.hash = `/p/${pid}/new`;
  });

  document.getElementById('draftRows')?.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-del-draft]');
    if (delBtn) {
      e.stopPropagation();
      const id = delBtn.dataset.delDraft;
      const d = S.drafts.find((x) => x.id === id);
      const ok = await confirmDialog({
        title: '删除草稿',
        message: `确定删除这条本地草稿？\n${summarizeDraft(d || {}, fields)}\n\n删除后不可恢复，已上传的记录不受影响。`,
        danger: true,
        okText: '删除',
      });
      if (!ok) return;
      await store.del('drafts', id);
      S.drafts = S.drafts.filter((x) => x.id !== id);
      renderRoute({ keepScroll: true });
      toast('草稿已删除');
      return;
    }
    const item = e.target.closest('[data-draft]');
    if (!item) return;
    location.hash = `/p/${pid}/edit/${item.dataset.draft}`;
  });

  document.getElementById('recRows')?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-rec]');
    if (item) location.hash = `/p/${pid}/rec/${item.dataset.rec}`;
  });

  document.getElementById('syncRec')?.addEventListener('click', async () => {
    try {
      const data = await api(`/my/submissions?project_id=${pid}`);
      for (const s of data.submissions) {
        await store.put('uploaded', { ...s, project_id: pid, fields_snapshot: fields });
      }
      await loadCache();
      renderRoute({ keepScroll: true });
      toast('已刷新');
    } catch { toast('刷新失败', 'err'); }
  });
}

function summarizeDraft(draft, fields) {
  const parts = [];
  for (const f of fields) {
    if (parts.length >= 2) break;
    const v = draft.values?.[f.id];
    if (v === null || v === undefined || v === '') continue;
    if (f.type === 'image') { if (Array.isArray(v) && v.length) parts.push(`${v.length} 张图`); continue; }
    if (f.type === 'select' && Array.isArray(v)) { if (v.length) parts.push(v.join('/')); continue; }
    if (f.type === 'checkbox') { parts.push(v ? '是' : '否'); continue; }
    if (f.type === 'seq' || f.type === 'executor') continue;
    parts.push(String(v).slice(0, 14));
  }
  return parts.join(' · ') || '未填写内容';
}

function summarizeUploaded(rec, fields) {
  const parts = [];
  for (const f of fields) {
    if (parts.length >= 2) break;
    const v = rec.values?.[f.id];
    if (v === null || v === undefined || v === '') continue;
    if (f.type === 'seq' || f.type === 'executor') continue;
    if (f.type === 'select' && Array.isArray(v)) { if (v.length) parts.push(v.join('/')); continue; }
    if (f.type === 'checkbox') { parts.push(v ? '是' : '否'); continue; }
    parts.push(String(v).slice(0, 14));
  }
  return parts.join(' · ') || '—';
}

/* ─────────── 编辑器 ─────────── */

async function renderEditor(pid, draftId, seq) {
  const project = S.projects.find((p) => p.id === pid) || await store.get('projects', pid);
  if (!project) { location.hash = '/'; return; }
  await ensureProjectFields(project);
  const fields = project.fields || [];

  const disabled = project.status === 'disabled';
  let draft = draftId ? S.drafts.find((d) => d.id === draftId) : null;
  if (draftId && !draft) draft = await store.get('drafts', draftId);

  // 新建入口：若该项目已有未完成的草稿（status='draft'），恢复最近一条，
  // 避免刷新后丢失现场输入、也避免每次刷新都产生新草稿。
  let restored = false;
  if (!draftId) {
    const pending = S.drafts
      .filter((d) => d.project_id === pid && d.status === 'draft')
      .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))[0];
    if (pending) { draft = pending; restored = true; }
  }

  if (!draft && disabled) {
    toast('项目已停用，不能新增记录', 'err');
    location.hash = `/p/${pid}`;
    return;
  }

  const isNew = !draft;
  if (!draft) {
    draft = {
      id: store.uid(),
      client_uuid: store.uid(),
      project_id: pid,
      project_name: project.name,
      schema_version: project.schema_version,
      values: {},
      status: 'draft',
      created_at: Date.now(),
      updated_at: Date.now(),
      fields_snapshot: fields,
    };
  }

  // 合并默认值：项目新增字段自动带默认值，旧值保留
  draft.values = { ...initialValues(fields), ...(draft.values || {}) };
  draft.fields_snapshot = fields;

  if (seq !== renderSeq) return;

  setBar(isNew ? '新增记录' : '编辑草稿', {
    back: true,
    actions: `<span class="save-state" id="saveState">自动保存</span>`,
  });
  if (restored && !restoredNotified.has(draft.id)) {
    restoredNotified.add(draft.id);
    setTimeout(() => toast('已恢复上次未完成的草稿'), 400);
  }

  const outdated = Number(draft.schema_version) < Number(project.schema_version);

  let executorOptions = null;
  if (S.user?.role === 'admin' && fields.some((f) => f.type === 'executor' && f.config?.allowAdminPick)) {
    try { executorOptions = (await api('/admin/users')).users.filter((u) => u.status === 'active'); } catch { /* ignore */ }
  }

  view.innerHTML = `
    <div class="ed-head">
      <div>
        <div class="ed-title">${esc(project.name)}</div>
        <div class="muted small">${fields.length} 个字段 · 结构版本 v${project.schema_version}</div>
      </div>
      <span class="seq-pill pending">编号 待分配</span>
    </div>
    ${outdated ? `<div class="netbar info"><span>ℹ</span><div>项目结构已更新至 v${project.schema_version}，请检查新增/变更的必填项后再上传</div></div>` : ''}
    ${disabled ? `<div class="netbar"><span>⚠</span><div>项目已停用，本草稿仍可上传</div></div>` : ''}
    <div id="formHost" class="form-host"></div>
    <div class="ed-foot">
      <button class="btn" id="saveDraft">保存草稿</button>
      <button class="btn primary grow" id="submitBtn">上传</button>
    </div>`;

  let saveTimer = null;
  let disposed = false;
  let dirtySinceSave = false;

  const setSaveState = (state, text) => {
    const el = document.getElementById('saveState');
    if (!el) return;
    el.className = `save-state ${state}`;
    el.textContent = text;
  };

  const persistNow = async () => {
    draft.updated_at = Date.now();
    draft.schema_version = project.schema_version;
    await store.put('drafts', draft);
    if (!S.drafts.some((d) => d.id === draft.id)) S.drafts.unshift(draft);
    dirtySinceSave = false;
  };

  const persist = async () => {
    if (disposed) return;
    await persistNow();
    setSaveState('saved', `已保存 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`);
  };

  const form = mountForm({
    container: document.getElementById('formHost'),
    fields,
    values: draft.values,
    project,
    user: S.user,
    seqLabel: '待分配',
    executorOptions,
    onChange: () => {
      dirtySinceSave = true;
      setSaveState('dirty', '未保存');
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => persist(), 600);
    },
  });

  document.getElementById('saveDraft').addEventListener('click', async () => {
    clearTimeout(saveTimer);
    await persist();
    toast('草稿已保存');
  });

  document.getElementById('submitBtn').addEventListener('click', async (e) => {
    // 必须在第一个 await 之前取 currentTarget：事件派发结束后 currentTarget 会被置空
    const btn = e.currentTarget;
    clearTimeout(saveTimer);
    if (dirtySinceSave || isNew) await persistNow();

    const errors = form.validate();
    if (errors.length) {
      form.focusError(errors[0].field_id);
      toast(`还有 ${errors.length} 项需要完善`, 'err');
      return;
    }

    btn.disabled = true;
    btn.textContent = '上传中…';
    try {
      const res = await uploadDraft(draft);
      if (res) {
        toast(`上传成功，编号 ${res.seq_no}`);
        disposed = true;
        location.hash = `/p/${pid}`;
        return;
      }
      btn.disabled = false;
      btn.textContent = '上传';
    } catch (err) {
      btn.disabled = false;
      btn.textContent = '上传';
      if (err.offline) {
        toast('当前离线，已加入待上传队列，联网后自动上传', 'err');
        disposed = true;
        location.hash = `/p/${pid}`;
        return;
      }
      if (err.status === 422 && Array.isArray(err.body?.errors)) {
        form.applyServerErrors(err.body.errors);
        form.focusError(err.body.errors[0]?.field_id);
        toast(err.body.errors[0]?.message || '校验未通过', 'err');
        return;
      }
      if (err.status === 409) {
        toast('项目结构已更新，正在同步…', 'err');
        await syncProjects({ silent: true });
        return;
      }
      toast(err.message || '上传失败，请重试', 'err');
    }
  });

  // 离开页面时立即落盘，避免防抖窗口内丢失
  window.addEventListener('hashchange', () => {
    if (!disposed && dirtySinceSave) { clearTimeout(saveTimer); persistNow(); }
  }, { once: true });
}

/* ─────────── 已上传记录（只读） ─────────── */

async function renderRecord(pid, recordId, seq) {
  const id = Number(recordId);
  let cached = S.uploaded.find((x) => x.id === id);
  let detail = null;
  let fields = [];

  const project = S.projects.find((p) => p.id === pid) || await store.get('projects', pid);
  await ensureProjectFields(project);
  fields = project?.fields || [];

  if (!cached) {
    try {
      detail = await api(`/submissions/${id}`);
      fields = detail.fields || fields;
      cached = {
        id: detail.id,
        seq_no: detail.seq_no,
        uploaded_at: detail.uploaded_at,
        project_id: detail.project_id,
        executor_name: detail.executor_name,
        values: detail.values,
        images: detail.images,
        fields_snapshot: fields,
      };
      await store.put('uploaded', cached);
      await loadCache();
    } catch (err) {
      toast(err.message || '记录加载失败', 'err');
      location.hash = `/p/${pid}`;
      return;
    }
  } else if (navigator.onLine) {
    api(`/submissions/${id}`).then(async (d) => {
      detail = d;
      await store.put('uploaded', { ...cached, values: d.values, images: d.images, fields_snapshot: d.fields || fields });
      await loadCache();
      if (seq === renderSeq) renderRoute({ keepScroll: true });
    }).catch(() => {});
  }

  if (seq !== renderSeq && !detail) return;

  const rec = cached;
  const vals = rec.values || {};
  const imgs = rec.images || [];
  const fs = fields.length ? fields : (rec.fields_snapshot || []);

  setBar(`记录 #${rec.seq_no}`, { back: true, actions: defaultActions() });
  bindDefaultActions();

  view.innerHTML = `
    <div class="rec-head">
      <div class="rec-seq">编号 ${esc(rec.seq_no)}</div>
      <div class="rec-meta">${esc(rec.executor_name || '')} · ${fmtTime(rec.uploaded_at)}</div>
      <span class="badge ok">已上传 · 只读</span>
    </div>
    <div class="rec-body">
      ${fs.map((f) => {
        if (f.type === 'seq') return '';
        if (f.type === 'image') {
          const list = imgs.filter((im) => im.field_id === f.id);
          return `<div class="rec-row">
            <div class="rec-label">${esc(f.name)}</div>
            <div class="rec-imgs">${list.length ? list.map((im) => `<img src="${im.url}?${authQuery()}" data-img="${im.id}" alt="">`).join('') : '<span class="muted">无图片</span>'}</div>
          </div>`;
        }
        const v = vals[f.id];
        if (f.type === 'matrix') {
          const cfg = f.config || {};
          const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
          const rows = Array.isArray(v) ? v : [];
          const cellHtml = (c, it, ri) => {
            const cv = it.cells ? it.cells[c.key] : '';
            if (c.type === 'seq') return esc(String(ri + 1));
            if (c.type === 'image') {
              const ids = Array.isArray(cv) ? cv : [];
              return ids.length
                ? ids.map((id) => `<img class="mx-thumb" data-img="${esc(String(id))}" src="/api/images/${esc(String(id))}?${authQuery()}" alt="">`).join('')
                : '—';
            }
            if (Array.isArray(cv)) return cv.length ? esc(cv.join('、')) : '—';
            return cv === null || cv === undefined || cv === '' ? '—' : esc(String(cv));
          };
          const body = rows.length
            ? `<div class="mx-table-wrap"><table class="mx-table">
                 <thead><tr><th>${esc(cfg.rowLabel || '行')}</th>${cols.map((c) => `<th>${esc(c.name)}${c.unit ? `(${esc(c.unit)})` : ''}</th>`).join('')}</tr></thead>
                 <tbody>${rows.map((it, ri) => `<tr><td class="mx-th">${esc(it.row || '—')}</td>${cols.map((c) => `<td>${cellHtml(c, it, ri)}</td>`).join('')}</tr>`).join('')}</tbody>
               </table></div>`
            : '<span class="muted">未填写</span>';
          return `<div class="rec-row">
            <div class="rec-label">${esc(f.name)}</div>
            <div class="rec-value">${body}</div>
          </div>`;
        }
        let text = '—';
        if (v !== null && v !== undefined && v !== '') {
          if (f.type === 'checkbox') text = v ? '是' : '否';
          else if (Array.isArray(v)) text = v.join('、');
          else text = String(v);
        }
        return `<div class="rec-row">
          <div class="rec-label">${esc(f.name)}</div>
          <div class="rec-value">${esc(text)}</div>
        </div>`;
      }).join('')}
    </div>
    <div class="foot-tip">已上传记录不可编辑或删除，如需更正请联系管理员</div>`;

}

/* ─────────── 启动 ─────────── */

async function init() {
  if (!getToken() || !S.user) { location.replace('/'); return; }

  await loadCache();
  renderRoute();
  startAutoUpload();

  syncProjects({ silent: false, rerender: true });

  window.addEventListener('online', () => {
    S.online = true;
    toast('网络已恢复，正在同步…');
    syncProjects({ silent: true }).then(() => uploadQueue(null, { silent: true }));
  });
  window.addEventListener('offline', () => {
    S.online = false;
    toast('已离线，可继续填写', 'err');
    renderRoute({ keepScroll: true });
  });
  window.addEventListener('hashchange', () => renderRoute());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && navigator.onLine) {
      if (S.drafts.some((d) => d.status === 'queued')) uploadQueue(null, { silent: true });
    }
  });

  // Service Worker：仅安全上下文注册
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

init();
