/**
 * 项目编辑器（含字段配置）。
 * 字段类型与单选/多选在创建后锁定；有数据的字段禁止删除（由服务端二次校验）。
 */
import { api, toast, confirmDialog, esc } from '/common.js';

const TYPE_LABEL = {
  seq: '编号列', checkbox: '勾选列', select: '选择列', text: '文字输入列',
  image: '图片列', date: '日期列', time: '时间列', executor: '执行人列', matrix: '矩阵列（行 × 列）',
};
const TYPE_ORDER = ['seq', 'checkbox', 'select', 'text', 'image', 'date', 'time', 'executor', 'matrix'];
const MATRIX_COL_TYPES = [
  ['seq', '编号（自动行号）'], ['number', '数字'], ['text', '文字'],
  ['select', '单选'], ['multiselect', '多选'], ['date', '日期'],
  ['image', '图片'], ['executor', '执行人（当前用户）'],
];

export async function openProjectEditor(projectId, { onSaved } = {}) {
  // 抽屉是单例：已经开着就别再叠一个（连点「编辑」或监听器重复时会叠出多个，
  // 看起来像「关闭要点好几次才退得出去」）
  if (document.querySelector('.drawer-mask')) return;
  let project = null;
  if (projectId) {
    try {
      project = await api(`/admin/projects/${projectId}`);
    } catch (err) {
      toast(err.message || '项目加载失败', 'err');
      return;
    }
  }

  const state = {
    name: project?.name || '',
    description: project?.description || '',
    status: project?.status || 'active',
    fields: (project?.fields || []).map((f) => ({
      id: f.id, name: f.name, type: f.type, multi: !!f.multi, required: !!f.required,
      sort: f.sort, config: { ...(f.config || {}) }, _new: false,
    })),
  };
  if (!state.fields.length) {
    state.fields.push({ id: null, name: '编号', type: 'seq', multi: false, required: false, sort: 0, config: {}, _new: true });
    state.fields.push({ id: null, name: '设备名称', type: 'text', multi: false, required: true, sort: 1, config: { multiline: false, maxLength: 60, placeholder: '', default: '' }, _new: true });
    state.fields.push({ id: null, name: '执行人', type: 'executor', multi: false, required: false, sort: 2, config: { allowAdminPick: false }, _new: true });
  }

  const mask = document.createElement('div');
  mask.className = 'drawer-mask';
  mask.innerHTML = `
    <div class="drawer">
      <div class="drawer-head">
        <h3>${projectId ? '编辑项目' : '新建项目'}</h3>
        <button class="btn ghost sm" data-act="close">关闭</button>
      </div>
      <div class="drawer-body">
        <div class="form-grid" style="margin-bottom:18px">
          <div class="form-item">
            <label>项目名称 *</label>
            <input class="input" id="pjName" maxlength="60" value="${esc(state.name)}" placeholder="例如：设备巡检记录" />
          </div>
          <div class="form-item">
            <label>项目状态</label>
            <select class="input" id="pjStatus">
              <option value="active">启用</option>
              <option value="disabled">停用（不可新建，已有草稿仍可上传）</option>
            </select>
          </div>
          <div class="form-item full">
            <label>项目简介</label>
            <textarea class="input" id="pjDesc" maxlength="500" rows="2" placeholder="选填，说明本次收集的目的">${esc(state.description)}</textarea>
          </div>
        </div>

        <div class="panel-head" style="padding-left:0;padding-right:0">
          <h3>字段配置 <span class="muted small">（${state.fields.length} 个）</span></h3>
          <button class="btn sm" id="addField">+ 添加字段</button>
        </div>
        <div class="field-editor" id="fieldList"></div>
        <div class="hint muted" style="margin-top:12px;font-size:12px">
          编号列与执行人列各只能有一个；选择列的单选/多选、所有字段的类型创建后不可修改。
        </div>
      </div>
      <div class="drawer-foot">
        <button class="btn ghost" data-act="close">取消</button>
        <button class="btn primary" id="saveProject">保存</button>
      </div>
    </div>`;

  // await 期间用户可能又点了一次「编辑」，落盘前再确认一次，避免叠出第二个抽屉
  if (document.querySelector('.drawer-mask')) return;
  document.body.appendChild(mask);
  document.getElementById('pjStatus').value = state.status;

  const listEl = mask.querySelector('#fieldList');

  const configHtml = (f) => {
    const c = f.config || {};
    switch (f.type) {
      case 'checkbox':
        return `<label><input type="checkbox" data-cfg="default" ${c.default ? 'checked' : ''}> 默认选中</label>`;
      case 'select': {
        const opts = Array.isArray(c.options) ? c.options : [];
        const defArr = Array.isArray(c.default)
          ? c.default.map(String)
          : (c.default == null ? [] : [String(c.default)]);
        return `<div class="opts">
          ${opts.map((o, i) => `<span class="opt-tag">${esc(o)}<button type="button" data-delopt="${i}" title="删除该选项">×</button></span>`).join('')}
          <input class="input" data-newopt="1" maxlength="50" placeholder="输入选项后回车" style="width:150px" />
          <button type="button" class="btn ghost sm" data-addopt="1">+ 添加</button>
          ${opts.length ? '' : '<span class="muted" style="font-size:12px">还没有选项，输入后回车添加（至少需要一个）</span>'}
        </div>
        <label>默认值</label>
        ${f.multi
          ? `<span class="opts">${opts.length
              ? opts.map((o) => `<label class="chip-toggle"><input type="checkbox" data-cfgdef="1" value="${esc(o)}" ${defArr.includes(o) ? 'checked' : ''}> ${esc(o)}</label>`).join('')
              : '<span class="muted" style="font-size:12px">先添加选项后可勾选默认值</span>'}</span>`
          : `<select class="input" data-cfg="default">
               <option value="">不选（留空）</option>
               ${opts.map((o) => `<option value="${esc(o)}" ${defArr[0] === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
             </select>`}`;
      }
      case 'text':
        return `<label><input type="checkbox" data-cfg="multiline" ${c.multiline ? 'checked' : ''}> 多行</label>
          <label>最大长度</label><input class="input" type="number" min="1" max="5000" data-cfg="maxLength" value="${Number(c.maxLength) || 200}" style="width:90px" />
          <label>占位提示</label><input class="input" data-cfg="placeholder" value="${esc(c.placeholder || '')}" style="width:140px" />
          <label>默认值</label><input class="input" data-cfg="default" value="${esc(c.default || '')}" style="width:120px" />`;
      case 'image':
        return `<label>最多张数</label><input class="input" type="number" min="1" max="20" data-cfg="maxImages" value="${Number(c.maxImages) || 1}" style="width:80px" />
          <label><input type="checkbox" data-cfg="requireCamera" ${c.requireCamera ? 'checked' : ''}> 必须拍照</label>
          <label><input type="checkbox" data-cfg="allowAlbum" ${c.allowAlbum !== false ? 'checked' : ''}> 允许相册</label>`;
      case 'date':
        return `<label><input type="checkbox" data-cfg="defaultToday" ${c.defaultToday ? 'checked' : ''}> 默认今天</label>
          <label><input type="checkbox" data-cfg="allowModify" ${c.allowModify !== false ? 'checked' : ''}> 允许修改</label>
          <label>最早</label><input class="input" type="date" data-cfg="min" value="${esc(c.min || '')}" style="width:140px" />
          <label>最晚</label><input class="input" type="date" data-cfg="max" value="${esc(c.max || '')}" style="width:140px" />`;
      case 'time':
        return `<label><input type="checkbox" data-cfg="defaultNow" ${c.defaultNow ? 'checked' : ''}> 默认当前时间</label>
          <label><input type="checkbox" data-cfg="allowModify" ${c.allowModify !== false ? 'checked' : ''}> 允许修改</label>
          <label>最早</label><input class="input" type="time" data-cfg="min" value="${esc(c.min || '')}" style="width:110px" />
          <label>最晚</label><input class="input" type="time" data-cfg="max" value="${esc(c.max || '')}" style="width:110px" />`;
      case 'executor':
        return `<label><input type="checkbox" data-cfg="allowAdminPick" ${c.allowAdminPick ? 'checked' : ''}> 允许管理员代选执行人</label>`;
      case 'matrix': {
        const rows = Array.isArray(c.rows) ? c.rows : [];
        const cols = Array.isArray(c.columns) ? c.columns : [];
        const allowAdd = c.allowAddRow !== false;
        return `<div class="mx-cfg">
          <div class="mx-cfg-row">
            <label>行维度名称</label>
            <input class="input" data-mx="rowLabel" value="${esc(c.rowLabel || '楼层')}" maxlength="10" style="width:100px" />
            <label class="chip-toggle"><input type="checkbox" data-mx="allowAddRow" ${allowAdd ? 'checked' : ''}> 允许现场追加行</label>
            <label>至少</label><input class="input" type="number" min="1" max="50" data-mx="minRows" value="${Number(c.minRows) || 1}" style="width:62px" />
            <label>最多</label><input class="input" type="number" min="1" max="50" data-mx="maxRows" value="${Number(c.maxRows) || 20}" style="width:62px" />
            <label class="chip-toggle"><input type="checkbox" data-mx="requireAllRows" ${c.requireAllRows ? 'checked' : ''}> 固定行必须全填</label>
          </div>
          <div class="mx-cfg-row">
            <label>固定行</label>
            <div class="opts" style="flex:1">
              ${rows.map((r, ri) => `<span class="opt-tag">${esc(r)}<button type="button" data-mxrow-del="${ri}" title="删除该行">×</button></span>`).join('')}
              <input class="input" data-mxrow-new="1" maxlength="20" placeholder="行标签，回车添加" style="width:150px" />
              <button type="button" class="btn ghost sm" data-mxrow-add="1">+ 添加行</button>
            </div>
          </div>
          <div class="mx-cfg-cols">
            <div class="mx-cfg-col-head">
              <span>子列（矩阵的列方向，最多 12 列）</span>
              <button type="button" class="btn ghost sm" data-mxcol-add="1">+ 添加子列</button>
            </div>
            ${cols.length ? cols.map((col, ci) => `
              <div class="mx-cfg-col">
                <span class="idx">${ci + 1}</span>
                <input class="input" data-mxcol="${col.key}.name" value="${esc(col.name)}" maxlength="20" placeholder="列名" style="width:110px" />
                <select class="input" data-mxcol="${col.key}.type" ${f.id ? 'disabled title="子列类型创建后不可修改"' : ''}>
                  ${MATRIX_COL_TYPES.map(([v, l]) => `<option value="${v}" ${col.type === v ? 'selected' : ''}>${l}</option>`).join('')}
                </select>
                <label class="chip-toggle"><input type="checkbox" data-mxcol="${col.key}.required" ${col.required ? 'checked' : ''}> 必填</label>
                ${col.type === 'number' ? `
                  <label>单位</label><input class="input" data-mxcol="${col.key}.unit" value="${esc(col.unit || '')}" maxlength="8" style="width:60px" />
                  <label>小数</label><input class="input" type="number" min="0" max="6" data-mxcol="${col.key}.decimals" value="${col.decimals ?? 2}" style="width:54px" />` : ''}
                ${col.type === 'text' ? `<label>长度</label><input class="input" type="number" min="1" max="2000" data-mxcol="${col.key}.maxLength" value="${Number(col.maxLength) || 60}" style="width:66px" />` : ''}
                ${col.type === 'select' || col.type === 'multiselect' ? `<input class="input" data-mxcol="${col.key}.options" value="${esc((col.options || []).join('、'))}" placeholder="选项，用、分隔" style="width:180px" />` : ''}
                ${col.type === 'image' ? `
                  <label>张数</label><input class="input" type="number" min="1" max="9" data-mxcol="${col.key}.maxImages" value="${Number(col.maxImages) || 1}" style="width:54px" />
                  <label class="chip-toggle"><input type="checkbox" data-mxcol="${col.key}.requireCamera" ${col.requireCamera ? 'checked' : ''}> 必须拍照</label>
                  <label class="chip-toggle"><input type="checkbox" data-mxcol="${col.key}.allowAlbum" ${col.allowAlbum !== false ? 'checked' : ''}> 允许相册</label>` : ''}
                ${col.type === 'seq' ? '<span class="muted" style="font-size:12px">自动行号，无需填写</span>' : ''}
                ${col.type === 'executor' ? '<span class="muted" style="font-size:12px">自动填当前提交人</span>' : ''}
                <button type="button" class="btn ghost sm" data-mxcol-up="${ci}" ${ci === 0 ? 'disabled' : ''}>↑</button>
                <button type="button" class="btn ghost sm" data-mxcol-down="${ci}" ${ci === cols.length - 1 ? 'disabled' : ''}>↓</button>
                <button type="button" class="btn ghost sm" data-mxcol-del="${ci}" style="color:var(--danger)">删除</button>
              </div>`).join('') : '<div class="muted" style="font-size:12px;padding:6px 0">还没有子列。至少添加一列才能保存</div>'}
          </div>
        </div>`;
      }
      default:
        return '<span class="muted" style="font-size:12px">该类型无额外配置</span>';
    }
  };

  const MAX_OPTS = 100;

  /** 往第 i 个字段追加一个选项；成功返回 true */
  function addOption(i, raw) {
    const f = state.fields[i];
    if (!f) return false;
    const val = String(raw ?? '').trim().slice(0, 50);
    if (!val) return false;
    if (!Array.isArray(f.config.options)) f.config.options = [];
    if (f.config.options.includes(val)) { toast('该选项已存在'); return false; }
    if (f.config.options.length >= MAX_OPTS) { toast(`选项最多 ${MAX_OPTS} 个`, 'err'); return false; }
    f.config.options.push(val);
    return true;
  }

  /* ── 矩阵列配置的读写（结构存在 f.config，改结构就整体重绘） ── */
  function mxConfig(f) {
    const c = (f.config = f.config || {});
    if (!Array.isArray(c.rows)) c.rows = [];
    if (!Array.isArray(c.columns)) c.columns = [];
    if (c.rowLabel === undefined) c.rowLabel = '楼层';
    if (c.allowAddRow === undefined) c.allowAddRow = true;
    if (c.minRows === undefined) c.minRows = 1;
    if (c.maxRows === undefined) c.maxRows = 20;
    if (c.requireAllRows === undefined) c.requireAllRows = false;
    return c;
  }

  function newColKey(cfg) {
    const used = new Set(cfg.columns.map((c) => c.key));
    let n = cfg.columns.length + 1;
    while (used.has(`c${n}`)) n += 1;
    return `c${n}`;
  }

  function applyMatrixTop(f, el) {
    const cfg = mxConfig(f);
    const k = el.dataset.mx;
    if (el.type === 'checkbox') cfg[k] = el.checked;
    else if (k === 'minRows' || k === 'maxRows') cfg[k] = Number(el.value) || (k === 'minRows' ? 1 : 20);
    else cfg[k] = el.value;
  }

  function applyMatrixCol(f, el) {
    const cfg = mxConfig(f);
    const [key, prop] = String(el.dataset.mxcol).split('.');
    const col = cfg.columns.find((c) => c.key === key);
    if (!col) return;
    if (prop === 'required') col.required = el.checked;
    else if (prop === 'requireCamera' || prop === 'allowAlbum') col[prop] = el.checked;
    else if (prop === 'options') col.options = el.value.split(/[、,，]/).map((x) => x.trim()).filter(Boolean);
    else if (prop === 'decimals' || prop === 'maxLength' || prop === 'min' || prop === 'max' || prop === 'maxImages') col[prop] = Number(el.value);
    else col[prop] = el.value;
  }

  function handleMatrixClick(f, i, e) {
    const cfg = mxConfig(f);
    const rowAdd = e.target.closest('[data-mxrow-add]');
    const rowDel = e.target.closest('[data-mxrow-del]');
    const colAdd = e.target.closest('[data-mxcol-add]');
    const colDel = e.target.closest('[data-mxcol-del]');
    const colUp = e.target.closest('[data-mxcol-up]');
    const colDown = e.target.closest('[data-mxcol-down]');

    if (rowAdd || rowDel) {
      if (rowDel) {
        cfg.rows.splice(Number(rowDel.dataset.mxrowDel), 1);
      } else {
        const input = listEl.querySelector(`[data-i="${i}"] [data-mxrow-new]`);
        const val = String(input?.value || '').trim().slice(0, 20);
        if (!val) { toast('请先输入行标签'); return; }
        if (cfg.rows.includes(val)) { toast('该行已存在'); return; }
        if (cfg.rows.length >= 50) { toast('固定行最多 50 个', 'err'); return; }
        cfg.rows.push(val);
      }
      renderFields();
      return;
    }
    if (colAdd) {
      if (cfg.columns.length >= 12) { toast('子列最多 12 个', 'err'); return; }
      cfg.columns.push({ key: newColKey(cfg), name: '新列', type: 'text', required: false, maxLength: 60 });
      renderFields();
      return;
    }
    if (colDel) {
      cfg.columns.splice(Number(colDel.dataset.mxcolDel), 1);
      renderFields();
      return;
    }
    if (colUp || colDown) {
      const idx = colUp ? Number(colUp.dataset.mxcolUp) : Number(colDown.dataset.mxcolDown);
      const to = colUp ? idx - 1 : idx + 1;
      if (to < 0 || to >= cfg.columns.length) return;
      const [moved] = cfg.columns.splice(idx, 1);
      cfg.columns.splice(to, 0, moved);
      renderFields();
    }
  }

  function renderFields({ focusOpt = -1 } = {}) {
    listEl.innerHTML = state.fields.map((f, i) => `
      <div class="field-row" data-i="${i}">
        <div class="field-row-head">
          <span class="idx">${i + 1}</span>
          <input class="input name" data-k="name" value="${esc(f.name)}" placeholder="字段名称" maxlength="50" />
          <select class="input" data-k="type" ${f.id ? 'disabled title="类型创建后不可修改"' : ''}>
            ${TYPE_ORDER.map((t) => `<option value="${t}" ${f.type === t ? 'selected' : ''}>${TYPE_LABEL[t]}</option>`).join('')}
          </select>
          ${f.type === 'select'
            ? `<select class="input" data-k="multi" ${f.id ? 'disabled title="单选/多选创建后不可修改"' : ''}>
                 <option value="0" ${f.multi ? '' : 'selected'}>单选</option>
                 <option value="1" ${f.multi ? 'selected' : ''}>多选</option>
               </select>`
            : ''}
          <label class="chip-toggle"><input type="checkbox" data-k="required" ${f.required ? 'checked' : ''}> 必填</label>
          <button class="btn ghost sm" data-act="up" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn ghost sm" data-act="down" ${i === state.fields.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="btn ghost sm" data-act="del" style="color:var(--danger)">删除</button>
        </div>
        <div class="field-cfg">${configHtml(f)}</div>
      </div>`).join('');

    if (focusOpt >= 0) {
      const inp = listEl.querySelector(`[data-i="${focusOpt}"] [data-newopt]`);
      inp?.focus();
    }
  }

  renderFields();

  /* 字段列表事件 */
  listEl.addEventListener('input', (e) => {
    const row = e.target.closest('[data-i]');
    if (!row) return;
    const i = Number(row.dataset.i);
    const f = state.fields[i];
    if (e.target.dataset.mx) { applyMatrixTop(f, e.target); return; }
    if (e.target.dataset.mxcol) { applyMatrixCol(f, e.target); return; }
    const k = e.target.dataset.k;
    if (k === 'name') f.name = e.target.value;
    else if (k === 'type') { f.type = e.target.value; f.config = {}; if (f.type === 'matrix') mxConfig(f); renderFields(); }
    else if (k === 'multi') f.multi = e.target.value === '1';
    else if (e.target.dataset.cfg) {
      const key = e.target.dataset.cfg;
      if (e.target.type === 'checkbox') f.config[key] = e.target.checked;
      else f.config[key] = e.target.value;
    }
  });

  listEl.addEventListener('change', (e) => {
    const row = e.target.closest('[data-i]');
    if (!row) return;
    const i = Number(row.dataset.i);
    const f = state.fields[i];
    if (e.target.dataset.mx) { applyMatrixTop(f, e.target); return; }
    if (e.target.dataset.mxcol) {
      applyMatrixCol(f, e.target);
      // 切了子列类型要换一整套配置控件
      if (String(e.target.dataset.mxcol).endsWith('.type')) renderFields();
      return;
    }
    if (e.target.dataset.k === 'required') f.required = e.target.checked;
    if (e.target.dataset.cfg === 'default' && e.target.type === 'checkbox') f.config.default = e.target.checked;
    // <select> 的默认值也在这里兜一次（部分浏览器/程序化赋值只触发 change）
    if (e.target.dataset.cfg && e.target.tagName === 'SELECT') f.config[e.target.dataset.cfg] = e.target.value;
    // 多选列的默认值：勾选集合
    if (e.target.dataset.cfgdef) {
      f.config.default = [...row.querySelectorAll('[data-cfgdef]:checked')].map((x) => x.value);
    }
  });

  listEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    const optDel = e.target.closest('[data-delopt]');
    const addOpt = e.target.closest('[data-addopt]');
    const row = e.target.closest('[data-i]');
    if (!row) return;
    const i = Number(row.dataset.i);
    const f = state.fields[i];

    if (addOpt) {
      if (addOption(i, row.querySelector('[data-newopt]')?.value)) renderFields({ focusOpt: i });
      return;
    }
    if (optDel) {
      const idx = Number(optDel.dataset.delopt);
      const removed = (f.config.options || [])[idx];
      f.config.options = (f.config.options || []).filter((_, x) => x !== idx);
      // 同步清理指向被删选项的默认值，避免保存时被服务端静默丢弃
      if (Array.isArray(f.config.default)) {
        f.config.default = f.config.default.filter((v) => v !== removed);
      } else if (f.config.default === removed) {
        f.config.default = f.multi ? [] : null;
      }
      renderFields();
      return;
    }
    if (e.target.closest('[data-mxrow-add],[data-mxrow-del],[data-mxcol-add],[data-mxcol-del],[data-mxcol-up],[data-mxcol-down]')) {
      handleMatrixClick(f, i, e);
      return;
    }
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === 'up' && i > 0) {
      [state.fields[i - 1], state.fields[i]] = [state.fields[i], state.fields[i - 1]];
      renderFields();
    } else if (act === 'down' && i < state.fields.length - 1) {
      [state.fields[i + 1], state.fields[i]] = [state.fields[i], state.fields[i + 1]];
      renderFields();
    } else if (act === 'del') {
      if (f.id) {
        const ok = await confirmDialog({
          title: '删除字段', danger: true, okText: '删除',
          message: `确定删除字段「${f.name}」？\n若该字段已有数据，服务端会拒绝保存。`,
        });
        if (!ok) return;
      }
      state.fields.splice(i, 1);
      renderFields();
    }
  });

  // 输入框内回车添加选项（也支持「+ 添加」按钮，见 click 分支）
  listEl.addEventListener('keydown', (e) => {
    // 注意：空值属性 data-newopt 的 dataset 值是 ""，不能用真值判断
    if (e.key === 'Enter' && e.target.hasAttribute('data-mxrow-new')) {
      e.preventDefault();
      const rowEl = e.target.closest('[data-i]');
      const idx = Number(rowEl.dataset.i);
      handleMatrixClick(state.fields[idx], idx, { target: rowEl.querySelector('[data-mxrow-add]') });
      return;
    }
    if (e.key !== 'Enter' || !e.target.hasAttribute('data-newopt')) return;
    e.preventDefault();
    const row = e.target.closest('[data-i]');
    if (!row) return;
    const i = Number(row.dataset.i);
    if (addOption(i, e.target.value)) renderFields({ focusOpt: i });
  });

  mask.querySelector('#addField').addEventListener('click', () => {
    state.fields.push({
      id: null, name: '', type: 'text', multi: false, required: false,
      sort: state.fields.length, config: { multiline: false, maxLength: 200, placeholder: '', default: '' }, _new: true,
    });
    renderFields();
    listEl.lastElementChild?.querySelector('[data-k="name"]')?.focus();
  });

  /* 关闭：点「关闭/取消」、按 Esc 走同一条路径，且只执行一次；点遮罩不关闭 */
  const close = () => {
    if (!mask.isConnected) return;
    document.removeEventListener('keydown', onKey);
    mask.remove();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  /* 保存 */
  mask.querySelector('#saveProject').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const name = mask.querySelector('#pjName').value.trim();
    const description = mask.querySelector('#pjDesc').value.trim();
    const status = mask.querySelector('#pjStatus').value;

    if (!name) { toast('请填写项目名称', 'err'); return; }
    if (!state.fields.length) { toast('项目至少需要一个字段', 'err'); return; }
    for (const f of state.fields) {
      if (!String(f.name || '').trim()) { toast('字段名称不能为空', 'err'); return; }
      if (f.type === 'select' && !(f.config?.options || []).length) {
        toast(`选择列「${f.name}」至少需要一个选项`, 'err');
        return;
      }
    }

    const body = {
      name, description, status,
      fields: state.fields.map((f, i) => ({
        ...(f.id ? { id: f.id } : {}),
        name: f.name.trim(),
        type: f.type,
        multi: f.type === 'select' ? f.multi : false,
        required: !!f.required,
        sort: i,
        config: f.config,
      })),
    };

    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      if (projectId) await api(`/admin/projects/${projectId}`, { method: 'PUT', body });
      else await api('/admin/projects', { method: 'POST', body });
      toast(projectId ? '项目已更新' : '项目已创建');
      close();
      onSaved?.();
    } catch (err) {
      toast(err.message || '保存失败', 'err');
      btn.disabled = false;
      btn.textContent = '保存';
    }
  });

  mask.addEventListener('click', (e) => {
    // 点遮罩不关闭：只能点「保存」「取消」或右上角「关闭」
    if (e.target.closest('[data-act="close"]')) close();
  });
}
