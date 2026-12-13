/**
 * 动态表单渲染：8 类字段 + 前端校验 + 错误定位。
 * mountForm 内部直接改写传入的 values 对象，调用方读同一引用即可。
 */
import { processImage, DEFAULT_WATERMARK, blobUrl } from './watermark.js';
import { esc, authQuery } from '/common.js';

export function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function nowTimeStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 按字段定义生成初始值 */
export function initialValues(fields) {
  const v = {};
  for (const f of fields) {
    const c = f.config || {};
    switch (f.type) {
      case 'seq': v[f.id] = null; break;
      case 'executor': v[f.id] = null; break;
      case 'checkbox': v[f.id] = !!c.default; break;
      case 'select': v[f.id] = f.multi ? (Array.isArray(c.default) ? [...c.default] : []) : (c.default ?? null); break;
      case 'text': v[f.id] = c.default ?? ''; break;
      case 'image': v[f.id] = []; break;
      case 'date': v[f.id] = c.defaultToday ? todayStr() : ''; break;
      case 'time': v[f.id] = c.defaultNow ? nowTimeStr() : ''; break;
      case 'matrix': {
        // 固定行预填成空行；没有固定行时先给一行空行，由录入人自己填行标签
        const rows = Array.isArray(c.rows) ? c.rows.map(String) : [];
        v[f.id] = (rows.length ? rows : ['']).map((row) => ({ row, cells: {} }));
        break;
      }
      default: v[f.id] = '';
    }
  }
  return v;
}

const IMG_ACCEPT = 'image/*';

export function mountForm({
  container,
  fields,
  values,
  project,
  user,
  onChange = () => {},
  seqLabel = '待分配',
  readOnly = false,
  executorOptions = null,
}) {
  const watermark = project?.config?.watermark || DEFAULT_WATERMARK;
  const errors = new Map(); // fieldId -> message

  container.innerHTML = '';
  const nodes = new Map();

  for (const f of fields) {
    const row = document.createElement('div');
    row.className = 'ff';
    row.dataset.fid = String(f.id);
    row.innerHTML = `
      <div class="ff-head">
        <span class="ff-name">${esc(f.name)}${f.required ? '<i class="req">*</i>' : ''}</span>
        <span class="ff-err" data-err></span>
      </div>
      <div class="ff-body"></div>`;
    const body = row.querySelector('.ff-body');
    container.appendChild(row);
    nodes.set(f.id, row);

    const mark = () => {
      row.classList.remove('has-err');
      const errEl = row.querySelector('[data-err]');
      if (errors.has(f.id)) {
        row.classList.add('has-err');
        errEl.textContent = errors.get(f.id);
      } else {
        errEl.textContent = '';
      }
    };
    const update = () => {
      errors.delete(f.id);
      mark();
      onChange();
    };

    switch (f.type) {
      case 'seq': {
        body.innerHTML = `<div class="seq-pill pending">编号 ${esc(seqLabel)}</div>`;
        break;
      }

      case 'executor': {
        if (user?.role === 'admin' && f.config?.allowAdminPick && Array.isArray(executorOptions) && executorOptions.length) {
          const sel = document.createElement('select');
          sel.className = 'input';
          sel.innerHTML = `<option value="">当前用户（${esc(user.name)}）</option>`
            + executorOptions.map((u) => `<option value="${u.id}">${esc(u.name)}（${esc(u.username)}）</option>`).join('');
          sel.value = values.__executorId ? String(values.__executorId) : '';
          sel.addEventListener('change', () => {
            values.__executorId = sel.value ? Number(sel.value) : null;
            update();
          });
          body.appendChild(sel);
        } else {
          body.innerHTML = `<div class="ro-value">${esc(user?.name || '当前登录用户')}<span class="muted"> · 自动记录</span></div>`;
        }
        break;
      }

      case 'checkbox': {
        const label = document.createElement('label');
        label.className = 'switch-row';
        label.innerHTML = `<span data-txt>${values[f.id] ? '是' : '否'}</span>
          <input type="checkbox" ${readOnly ? 'disabled' : ''}><i class="switch"></i>`;
        const input = label.querySelector('input');
        input.checked = !!values[f.id];
        input.addEventListener('change', () => {
          values[f.id] = input.checked;
          label.querySelector('[data-txt]').textContent = input.checked ? '是' : '否';
          update();
        });
        body.appendChild(label);
        break;
      }

      case 'select': {
        const options = Array.isArray(f.config?.options) ? f.config.options.map(String) : [];
        if (f.multi) {
          const box = document.createElement('div');
          box.className = 'chips';
          const cur = new Set(Array.isArray(values[f.id]) ? values[f.id] : []);
          for (const opt of options) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `chip${cur.has(opt) ? ' on' : ''}`;
            chip.textContent = opt;
            chip.disabled = readOnly;
            chip.addEventListener('click', () => {
              if (cur.has(opt)) cur.delete(opt); else cur.add(opt);
              chip.classList.toggle('on', cur.has(opt));
              values[f.id] = [...cur];
              update();
            });
            box.appendChild(chip);
          }
          body.appendChild(box);
        } else if (options.length <= 5) {
          const box = document.createElement('div');
          box.className = 'chips';
          for (const opt of ['', ...options]) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = `chip${(values[f.id] ?? '') === opt ? ' on' : ''}`;
            chip.textContent = opt === '' ? '未选择' : opt;
            chip.disabled = readOnly;
            chip.addEventListener('click', () => {
              values[f.id] = opt === '' ? null : opt;
              box.querySelectorAll('.chip').forEach((c) => c.classList.remove('on'));
              chip.classList.add('on');
              update();
            });
            box.appendChild(chip);
          }
          body.appendChild(box);
        } else {
          const sel = document.createElement('select');
          sel.className = 'input';
          sel.disabled = readOnly;
          sel.innerHTML = `<option value="">请选择</option>`
            + options.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('');
          sel.value = values[f.id] ?? '';
          sel.addEventListener('change', () => { values[f.id] = sel.value || null; update(); });
          body.appendChild(sel);
        }
        break;
      }

      case 'text': {
        const multiline = !!f.config?.multiline;
        const el = document.createElement(multiline ? 'textarea' : 'input');
        el.className = 'input';
        if (!multiline) el.type = 'text';
        if (f.config?.maxLength) el.maxLength = Number(f.config.maxLength);
        if (f.config?.placeholder) el.placeholder = String(f.config.placeholder);
        el.value = values[f.id] ?? '';
        el.disabled = readOnly;
        el.addEventListener('input', () => { values[f.id] = el.value; update(); });
        body.appendChild(el);
        if (f.config?.maxLength) {
          const tip = document.createElement('div');
          tip.className = 'ff-tip';
          const refresh = () => { tip.textContent = `${el.value.length} / ${f.config.maxLength}`; };
          refresh();
          el.addEventListener('input', refresh);
          body.appendChild(tip);
        }
        break;
      }

      case 'image': {
        const box = document.createElement('div');
        box.className = 'img-box';
        body.appendChild(box);

        const renderGrid = () => {
          const items = Array.isArray(values[f.id]) ? values[f.id] : [];
          box.innerHTML = '';
          items.forEach((item, idx) => {
            const cell = document.createElement('div');
            cell.className = 'img-cell';
            const src = item.previewUrl || (item.blob ? blobUrl(item.blob) : '');
            cell.innerHTML = `${src ? `<img src="${src}" alt="">` : '<div class="img-ph">已上传</div>'}
              ${readOnly ? '' : '<button type="button" class="img-del" title="删除">×</button>'}`;
            if (item.blob && !item.previewUrl) item.previewUrl = src;
            const del = cell.querySelector('.img-del');
            if (del) {
              del.addEventListener('click', () => {
                items.splice(idx, 1);
                values[f.id] = items;
                renderGrid();
                update();
              });
            }
            cell.addEventListener('click', (e) => {
              if (e.target.closest('.img-del')) return;
              if (src) window.open(src, '_blank');
            });
            box.appendChild(cell);
          });
        };
        renderGrid();

        if (!readOnly) {
          const actions = document.createElement('div');
          actions.className = 'img-actions';
          const maxImages = Number(f.config?.maxImages) || 1;
          const allowAlbum = f.config?.allowAlbum !== false;
          const requireCamera = !!f.config?.requireCamera;

          const pick = (camera) => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = IMG_ACCEPT;
            if (camera) input.capture = 'environment';
            input.multiple = !camera;
            input.addEventListener('change', async () => {
              const files = [...(input.files || [])];
              if (!files.length) return;
              const items = Array.isArray(values[f.id]) ? values[f.id] : [];
              for (const file of files) {
                if (items.length >= maxImages) { alert(`最多 ${maxImages} 张图片`); break; }
                try {
                  const processed = await processImage(file, {
                    watermark,
                    vars: {
                      项目名称: project?.name || '',
                      记录编号: seqLabel === '待分配' ? '' : seqLabel,
                      字段名称: f.name,
                      执行人: user?.name || '',
                      拍摄时间: new Date().toLocaleString('zh-CN'),
                    },
                  });
                  items.push({ blob: processed.blob, text: processed.text, shotAt: processed.shotAt });
                  values[f.id] = items;
                  renderGrid();
                  update();
                } catch (err) {
                  alert(err.message || '图片处理失败');
                }
              }
            });
            input.click();
          };

          if (requireCamera) {
            const b1 = document.createElement('button');
            b1.type = 'button';
            b1.className = 'btn primary sm';
            b1.textContent = '拍照';
            b1.addEventListener('click', () => pick(true));
            actions.appendChild(b1);
            if (allowAlbum) {
              const b2 = document.createElement('button');
              b2.type = 'button';
              b2.className = 'btn sm';
              b2.textContent = '从相册选择';
              b2.addEventListener('click', () => pick(false));
              actions.appendChild(b2);
            }
          } else if (allowAlbum) {
            const b1 = document.createElement('button');
            b1.type = 'button';
            b1.className = 'btn primary sm';
            b1.textContent = '添加图片';
            b1.addEventListener('click', () => pick(false));
            actions.appendChild(b1);
          }

          const tip = document.createElement('span');
          tip.className = 'ff-tip';
          tip.style.margin = '0 0 0 4px';
          tip.textContent = `最多 ${maxImages} 张，自动加水印`;
          actions.appendChild(tip);
          body.appendChild(actions);
        }
        break;
      }

      case 'matrix': {
        const cfg = f.config || {};
        const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
        const fixedRows = Array.isArray(cfg.rows) ? cfg.rows.map(String) : [];
        const allowAdd = cfg.allowAddRow !== false;
        const maxRows = Math.min(Math.max(Number(cfg.maxRows) || 20, 1), 50);
        const rowLabel = String(cfg.rowLabel || '行');

        const box = document.createElement('div');
        box.className = 'mx';
        body.appendChild(box);

        const listOf = () => {
          if (!Array.isArray(values[f.id])) values[f.id] = [];
          return values[f.id];
        };

        /**
         * 图片子列：每行一个缩略图格子，支持拍照/相册，上限按子列配置。
         * 图片项以 { blob, text, shotAt } 存在 cells[key] 里，上传时由 app.js 换成 asset id。
         */
        const imageCell = (col, item) => {
          const wrap = document.createElement('div');
          wrap.className = 'mx-img';
          const maxImages = Math.min(Math.max(Number(col.maxImages) || 1, 1), 9);
          const itemsOf = () => {
            item.cells = item.cells || {};
            if (!Array.isArray(item.cells[col.key])) item.cells[col.key] = [];
            return item.cells[col.key];
          };

          const renderImgs = () => {
            const items = itemsOf();
            wrap.innerHTML = '';
            items.forEach((it, idx) => {
              const cell = document.createElement('div');
              cell.className = 'mx-img-cell';
              const src = it.previewUrl || (it.blob ? blobUrl(it.blob) : '');
              cell.innerHTML = `${src ? `<img src="${src}" alt="">` : '<i class="mx-img-ph">已上传</i>'}`
                + (readOnly ? '' : '<button type="button" class="mx-img-del" title="删除">×</button>');
              if (it.blob && !it.previewUrl) it.previewUrl = src;
              const del = cell.querySelector('.mx-img-del');
              if (del) {
                del.addEventListener('click', (e) => {
                  e.stopPropagation();
                  items.splice(idx, 1);
                  renderImgs();
                  update();
                });
              }
              cell.addEventListener('click', (e) => {
                if (e.target.closest('.mx-img-del')) return;
                if (src) window.open(src, '_blank');
              });
              wrap.appendChild(cell);
            });
            if (!readOnly && items.length < maxImages) {
              const add = document.createElement('button');
              add.type = 'button';
              add.className = 'mx-img-add';
              add.textContent = '+';
              add.title = `添加图片（最多 ${maxImages} 张）`;
              add.addEventListener('click', () => pick());
              wrap.appendChild(add);
            }
          };

          const pick = () => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = IMG_ACCEPT;
            if (col.requireCamera) input.capture = 'environment';
            input.multiple = !col.requireCamera;
            input.addEventListener('change', async () => {
              const files = [...(input.files || [])];
              const items = itemsOf();
              for (const file of files) {
                if (items.length >= maxImages) { alert(`每行最多 ${maxImages} 张图片`); break; }
                try {
                  const processed = await processImage(file, {
                    watermark,
                    vars: {
                      项目名称: project?.name || '',
                      记录编号: seqLabel === '待分配' ? '' : seqLabel,
                      字段名称: `${f.name}·${col.name}`,
                      执行人: user?.name || '',
                      拍摄时间: new Date().toLocaleString('zh-CN'),
                    },
                  });
                  items.push({ blob: processed.blob, text: processed.text, shotAt: processed.shotAt });
                  renderImgs();
                  update();
                } catch (err) {
                  alert(err.message || '图片处理失败');
                }
              }
            });
            input.click();
          };

          renderImgs();
          return wrap;
        };

        const cellInput = (col, item, ri) => {
          let el;
          if (col.type === 'seq') {
            // 自动行号：只读展示，服务端写入同名值
            el = document.createElement('div');
            el.className = 'mx-ro';
            el.textContent = String(ri + 1);
            return el;
          }
          if (col.type === 'executor') {
            el = document.createElement('div');
            el.className = 'mx-ro';
            el.textContent = user?.name || '当前用户';
            return el;
          }
          if (col.type === 'image') return imageCell(col, item);
          if (col.type === 'multiselect') {
            const boxEl = document.createElement('div');
            boxEl.className = 'chips';
            const opts = Array.isArray(col.options) ? col.options.map(String) : [];
            const cur = new Set(Array.isArray(item.cells?.[col.key]) ? item.cells[col.key].map(String) : []);
            for (const opt of opts) {
              const chip = document.createElement('button');
              chip.type = 'button';
              chip.className = `chip${cur.has(opt) ? ' on' : ''}`;
              chip.textContent = opt;
              chip.disabled = readOnly;
              chip.addEventListener('click', () => {
                if (cur.has(opt)) cur.delete(opt); else cur.add(opt);
                chip.classList.toggle('on', cur.has(opt));
                item.cells = item.cells || {};
                item.cells[col.key] = [...cur];
                update();
              });
              boxEl.appendChild(chip);
            }
            return boxEl;
          }
          if (col.type === 'select') {
            el = document.createElement('select');
            el.className = 'input';
            el.innerHTML = '<option value="">请选择</option>'
              + (Array.isArray(col.options) ? col.options : []).map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('');
          } else if (col.type === 'date') {
            el = document.createElement('input');
            el.type = 'date';
            el.className = 'input';
          } else if (col.type === 'number') {
            el = document.createElement('input');
            el.type = 'number';
            el.className = 'input';
            el.inputMode = 'decimal';
            el.step = 'any';
            if (col.min !== null && col.min !== undefined && col.min !== '') el.min = col.min;
            if (col.max !== null && col.max !== undefined && col.max !== '') el.max = col.max;
          } else {
            el = document.createElement('input');
            el.type = 'text';
            el.className = 'input';
            if (col.maxLength) el.maxLength = Number(col.maxLength);
          }
          const cur = item.cells ? item.cells[col.key] : '';
          el.value = cur === null || cur === undefined ? '' : String(cur);
          el.disabled = readOnly;
          const onEdit = () => {
            item.cells = item.cells || {};
            item.cells[col.key] = el.value;
            update();
          };
          el.addEventListener('input', onEdit);
          el.addEventListener('change', onEdit);
          return el;
        };

        /** 只读展示：编号=行号、图片=缩略图、多选=顿号连接 */
        const cellDisplay = (col, item, ri) => {
          const v = item.cells ? item.cells[col.key] : '';
          if (col.type === 'seq') return esc(String(ri + 1));
          if (col.type === 'image') {
            const ids = Array.isArray(v) ? v : [];
            return ids.length
              ? ids.map((id) => `<img class="mx-thumb" src="/api/images/${esc(String(id))}?${authQuery()}" alt="">`).join('')
              : '—';
          }
          if (Array.isArray(v)) return v.length ? esc(v.join('、')) : '—';
          return v === null || v === undefined || v === '' ? '—' : esc(String(v));
        };

        const renderReadOnlyTable = () => {
          const list = listOf();
          if (!list.length) { box.innerHTML = '<div class="muted small">未填写</div>'; return; }
          box.innerHTML = `<div class="mx-table-wrap"><table class="mx-table">
            <thead><tr><th>${esc(rowLabel)}</th>${cols.map((c) => `<th>${esc(c.name)}${c.unit ? `(${esc(c.unit)})` : ''}</th>`).join('')}</tr></thead>
            <tbody>${list.map((item, ri) => `<tr><td class="mx-th">${esc(item.row || '—')}</td>${cols.map((c) => `<td>${cellDisplay(c, item, ri)}</td>`).join('')}</tr>`).join('')}</tbody>
          </table></div>`;
        };

        const render = () => {
          if (readOnly) { renderReadOnlyTable(); return; }
          const list = listOf();
          box.innerHTML = '';

          list.forEach((item, ri) => {
            const card = document.createElement('div');
            card.className = 'mx-row';
            card.dataset.ri = String(ri);

            const head = document.createElement('div');
            head.className = 'mx-row-head';
            const idx = document.createElement('span');
            idx.className = 'mx-row-idx';
            idx.textContent = String(ri + 1);
            head.appendChild(idx);

            const isFixed = fixedRows.includes(item.row);
            if (isFixed || !allowAdd) {
              const name = document.createElement('span');
              name.className = 'mx-row-name';
              name.textContent = item.row || '—';
              head.appendChild(name);
            } else {
              const inp = document.createElement('input');
              inp.className = 'input mx-row-input';
              inp.value = item.row || '';
              inp.placeholder = rowLabel;
              inp.maxLength = 20;
              inp.addEventListener('input', () => { item.row = inp.value; update(); });
              head.appendChild(inp);
            }

            if (allowAdd && !isFixed && list.length > 1) {
              const del = document.createElement('button');
              del.type = 'button';
              del.className = 'mx-del';
              del.textContent = '删除';
              del.addEventListener('click', () => {
                list.splice(ri, 1);
                render();
                update();
              });
              head.appendChild(del);
            }
            card.appendChild(head);

            const grid = document.createElement('div');
            grid.className = 'mx-cells';
            for (const col of cols) {
              const cellEl = document.createElement('label');
              cellEl.className = 'mx-cell';
              const label = document.createElement('span');
              label.className = 'mx-label';
              label.innerHTML = `${esc(col.name)}${col.unit ? ` <i>(${esc(col.unit)})</i>` : ''}${col.required ? '<b class="req">*</b>' : ''}`;
              cellEl.appendChild(label);
              cellEl.appendChild(cellInput(col, item, ri));
              grid.appendChild(cellEl);
            }
            card.appendChild(grid);
            box.appendChild(card);
          });

          if (allowAdd && list.length < maxRows) {
            const add = document.createElement('button');
            add.type = 'button';
            add.className = 'btn sm mx-add';
            add.textContent = `+ 添加${rowLabel}`;
            add.addEventListener('click', () => {
              list.push({ row: '', cells: {} });
              render();
              const cards = box.querySelectorAll('.mx-row');
              const last = cards[cards.length - 1];
              last?.querySelector('.mx-row-input, .mx-cells .input')?.focus();
              update();
            });
            box.appendChild(add);
          }
        };

        render();
        break;
      }

      case 'date': {
        const el = document.createElement('input');
        el.type = 'date';
        el.className = 'input';
        if (f.config?.min) el.min = f.config.min;
        if (f.config?.max) el.max = f.config.max;
        el.value = values[f.id] || '';
        el.disabled = readOnly || f.config?.allowModify === false;
        el.addEventListener('change', () => { values[f.id] = el.value; update(); });
        body.appendChild(el);
        break;
      }

      case 'time': {
        const el = document.createElement('input');
        el.type = 'time';
        el.className = 'input';
        if (f.config?.min) el.min = f.config.min;
        if (f.config?.max) el.max = f.config.max;
        el.value = values[f.id] || '';
        el.disabled = readOnly || f.config?.allowModify === false;
        el.addEventListener('change', () => { values[f.id] = el.value; update(); });
        body.appendChild(el);
        break;
      }

      default:
        body.innerHTML = `<div class="muted">未知字段类型：${esc(f.type)}</div>`;
    }

    // 捕获校验错误后重新渲染错误态
    row._markError = (msg) => {
      if (msg) { errors.set(f.id, msg); } else { errors.delete(f.id); }
      mark();
    };
  }

  /** 提交前本地校验，返回 [{field_id, message}] */
  function validate() {
    const out = [];
    const set = (f, msg) => { errors.set(f.id, msg); out.push({ field_id: f.id, message: msg }); };

    for (const f of fields) {
      const v = values[f.id];
      const c = f.config || {};
      switch (f.type) {
        case 'text': {
          const s = String(v ?? '');
          if (f.required && !s.trim()) set(f, `${f.name}为必填项`);
          else if (c.maxLength && s.length > Number(c.maxLength)) set(f, `文字长度超过 ${c.maxLength} 字`);
          break;
        }
        case 'checkbox': break;
        case 'select': {
          if (f.multi) {
            const arr = Array.isArray(v) ? v : [];
            if (f.required && !arr.length) set(f, '请至少选择一项');
          } else if (f.required && (v === null || v === '' || v === undefined)) {
            set(f, '请选择一项');
          }
          break;
        }
        case 'image': {
          const arr = Array.isArray(v) ? v : [];
          const maxImages = Number(c.maxImages) || 1;
          if (f.required && !arr.length) set(f, '请至少上传一张图片');
          else if (arr.length > maxImages) set(f, `最多上传 ${maxImages} 张图片`);
          break;
        }
        case 'date': {
          if (f.required && !v) set(f, '请选择日期');
          else if (v && c.min && v < c.min) set(f, `日期不能早于 ${c.min}`);
          else if (v && c.max && v > c.max) set(f, `日期不能晚于 ${c.max}`);
          break;
        }
        case 'time': {
          if (f.required && !v) set(f, '请选择时间');
          else if (v && c.min && v < c.min) set(f, `时间不能早于 ${c.min}`);
          else if (v && c.max && v > c.max) set(f, `时间不能晚于 ${c.max}`);
          break;
        }
        case 'matrix': {
          const cols = Array.isArray(c.columns) ? c.columns : [];
          const rowLabel = String(c.rowLabel || '行');
          const list = Array.isArray(v) ? v : [];
          const hasValue = (cells) => cols.some((col) => {
            // 编号 / 执行人由服务端回填，不参与"这行填了没"的判断
            if (col.type === 'seq' || col.type === 'executor') return false;
            const t = cells ? cells[col.key] : '';
            if (Array.isArray(t)) return t.length > 0;
            return t !== '' && t !== null && t !== undefined;
          });
          const filled = list.filter((item) => hasValue(item.cells));
          if (f.required && !filled.length) { set(f, `请至少填写一行${rowLabel}`); break; }
          const noLabel = filled.find((item) => !String(item.row || '').trim());
          if (noLabel) { set(f, `请填写${rowLabel}名称`); break; }
          const dup = filled.map((x) => String(x.row || '').trim()).filter(Boolean);
          const dupHit = dup.find((x, i) => dup.indexOf(x) !== i);
          if (dupHit) { set(f, `${rowLabel}「${dupHit}」重复`); break; }
          // 整行空白视为"这行没填"，不参与必填校验（与后端一致）
          for (const item of filled) {
            const miss = cols.find((col) => {
              if (col.type === 'seq' || col.type === 'executor') return false;
              if (!col.required) return false;
              const cv = item.cells ? item.cells[col.key] : '';
              return Array.isArray(cv) ? cv.length === 0 : (cv === '' || cv === null || cv === undefined);
            });
            if (miss) { set(f, `${item.row || rowLabel} 的「${miss.name}」不能为空`); break; }
          }
          const minRows = Math.max(Number(c.minRows) || 1, 1);
          if (filled.length && filled.length < minRows) set(f, `至少需要填写 ${minRows} 行${rowLabel}`);
          break;
        }
        default: break;
      }
    }

    for (const f of fields) {
      const row = nodes.get(f.id);
      if (row?._markError) row._markError(errors.get(f.id) || null);
    }
    return out;
  }

  /** 滚动并高亮第一个错误字段 */
  function focusError(fieldId) {
    const row = nodes.get(fieldId);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('flash');
    setTimeout(() => row.classList.remove('flash'), 1200);
  }

  /** 用服务端返回的字段级错误标记 */
  function applyServerErrors(list) {
    for (const e of list || []) {
      if (e.field_id != null) {
        errors.set(Number(e.field_id), e.message);
        const row = nodes.get(Number(e.field_id));
        if (row?._markError) row._markError(e.message);
      }
    }
  }

  return { values, validate, focusError, applyServerErrors, errors, nodes };
}
