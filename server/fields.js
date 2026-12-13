import { db, MATRIX_SERVER_COLS } from './db.js';
import { HttpError, isIsoDate, isIsoTime } from './util.js';

const TZ_OFFSET_MIN = 480; // 字段默认值统一按 UTC+8 计算

export function localDate(d = new Date()) {
  return new Date(d.getTime() + TZ_OFFSET_MIN * 60000).toISOString().slice(0, 10);
}
export function localTime(d = new Date()) {
  return new Date(d.getTime() + TZ_OFFSET_MIN * 60000).toISOString().slice(11, 16);
}

export function parseField(row) {
  let config = {};
  try { config = JSON.parse(row.config || '{}'); } catch { config = {}; }
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    multi: !!row.multi,
    required: !!row.required,
    sort: row.sort,
    config,
  };
}

export async function getFields(projectId) {
  const rows = await db.prepare('SELECT * FROM fields WHERE project_id = ? ORDER BY sort, id').all(projectId);
  return rows.map(parseField);
}

export function parseProject(row, fields) {
  let config = {};
  try { config = JSON.parse(row.config || '{}'); } catch { config = {}; }
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    status: row.status,
    schema_version: row.schema_version,
    config,
    created_at: row.created_at,
    updated_at: row.updated_at,
    fields: fields || [],
  };
}

export async function getProject(projectId) {
  const row = await db.prepare('SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL').get(projectId);
  if (!row) return null;
  return parseProject(row, await getFields(row.id));
}

export async function requireProject(projectId) {
  const p = await getProject(projectId);
  if (!p) throw new HttpError(404, '项目不存在或已删除');
  return p;
}

const isEmpty = (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

/**
 * 单元格空值判定：数组按长度判，否则空的多选 / 图片列会被当成"已填"，
 * 必填校验与"整行未填"判定都会漏。
 */
const isBlankCell = (v) => v === null || v === undefined || v === ''
  || (Array.isArray(v) && v.length === 0);

/** 各类型"空值"的落库形态：数字 null、数组 []、其它空串 */
function blankFor(type) {
  if (type === 'number') return null;
  if (type === 'multiselect' || type === 'image') return [];
  return '';
}

/**
 * 矩阵单元格校验。
 * 子列类型：number / text / select / multiselect / date / image，
 * 以及服务端填充的 seq（自动行号）与 executor（当前执行人）——后两者忽略客户端值。
 * image 返回的 assets 会交给外层统一做"图片归属 + 未被占用"校验。
 * @returns {{ value?: any, assets?: string[], error?: string }}
 */
function validateMatrixCell(col, raw) {
  const empty = raw === null || raw === undefined || (typeof raw === 'string' && raw === '');
  switch (col.type) {
    case 'seq':
    case 'executor':
      return { value: null }; // 服务端写入，不信任客户端提交值
    case 'number': {
      if (empty) return { value: null };
      const n = Number(raw);
      if (!Number.isFinite(n)) return { error: '必须是数字' };
      const min = col.min === null || col.min === undefined || col.min === '' ? null : Number(col.min);
      const max = col.max === null || col.max === undefined || col.max === '' ? null : Number(col.max);
      if (min !== null && Number.isFinite(min) && n < min) return { error: `不能小于 ${min}` };
      if (max !== null && Number.isFinite(max) && n > max) return { error: `不能大于 ${max}` };
      const dec = col.decimals === null || col.decimals === undefined || col.decimals === ''
        ? null : Math.min(Math.max(Number(col.decimals), 0), 6);
      return { value: dec === null || !Number.isFinite(dec) ? n : Number(n.toFixed(dec)) };
    }
    case 'text': {
      const v = empty ? '' : String(raw).replace(/\s+$/, '');
      const max = Number(col.maxLength) || 0;
      if (max && v.length > max) return { error: `不能超过 ${max} 字` };
      return { value: v };
    }
    case 'select': {
      if (empty) return { value: '' };
      const options = Array.isArray(col.options) ? col.options.map(String) : [];
      const v = String(raw);
      if (!options.includes(v)) return { error: `选项不合法：${v}` };
      return { value: v };
    }
    case 'multiselect': {
      const options = Array.isArray(col.options) ? col.options.map(String) : [];
      const arr = (Array.isArray(raw) ? raw : (empty ? [] : [raw]))
        .filter((x) => x !== null && x !== undefined && x !== '')
        .map(String);
      const invalid = arr.filter((x) => !options.includes(x));
      if (invalid.length) return { error: `选项不合法：${invalid.join('、')}` };
      return { value: [...new Set(arr)] };
    }
    case 'date': {
      if (empty) return { value: '' };
      const v = String(raw);
      if (!isIsoDate(v)) return { error: '日期格式应为 YYYY-MM-DD' };
      return { value: v };
    }
    case 'image': {
      const maxImages = Math.min(Math.max(Number(col.maxImages) || 1, 1), 9);
      const arr = (Array.isArray(raw) ? raw : (empty ? [] : [raw])).filter(Boolean).map(String);
      if (arr.length > maxImages) return { error: `最多上传 ${maxImages} 张图片` };
      if (new Set(arr).size !== arr.length) return { error: '图片重复提交' };
      return { value: arr, assets: arr };
    }
    default:
      return { error: `不支持的列类型 ${col.type}` };
  }
}

/**
 * 矩阵列校验：行标签唯一、固定行约束、追加行、行数上下限、子列类型与必填。
 * @returns {{ rows: Array<{row:string, cells:Object}>, assets: Array<{assetId:string, fieldId:number}> }}
 */
function validateMatrix(f, raw, fail) {
  const cfg = f.config || {};
  const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
  const fixedRows = Array.isArray(cfg.rows) ? cfg.rows.map(String) : [];
  const allowAdd = cfg.allowAddRow !== false;
  const maxRows = Math.min(Math.max(Number(cfg.maxRows) || 20, 1), 50);
  const minRows = Math.min(Math.max(Number(cfg.minRows) || 1, 1), maxRows);
  const requireAll = !!cfg.requireAllRows;
  const rowLabel = String(cfg.rowLabel || '行');
  const assets = [];
  const emptyResult = { rows: [], assets };

  if (!cols.length) { fail(f, '矩阵列还没有配置子列'); return emptyResult; }

  const list = Array.isArray(raw) ? raw : [];
  if (!list.length) {
    if (f.required) fail(f, `请至少填写 1 行${rowLabel}`);
    return emptyResult;
  }
  if (list.length > maxRows) fail(f, `最多 ${maxRows} 行${rowLabel}`);

  const out = [];
  const seen = new Set();
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index] || {};
    const cells = item.cells && typeof item.cells === 'object' ? item.cells : {};
    // 整行全空 = 没填这一行：直接忽略，不报必填（固定行留着空白是允许的，
    // 除非 requireAllRows 要求 5 层全填）。否则"只填部分楼层"会永远过不去。
    // 注意两点：数组要按长度判（空空的多选/图片不算填了）；
    // seq / executor 是服务端回填的，不能拿它们当"这一行有内容"的证据。
    const anyValue = cols.some((c) => !MATRIX_SERVER_COLS.includes(c.type) && !isBlankCell(cells[c.key]));
    if (!anyValue) continue;

    const row = String(item.row ?? '').trim().slice(0, 20);
    if (!row) { fail(f, `第 ${index + 1} 行的${rowLabel}未填写`); continue; }
    if (seen.has(row)) { fail(f, `${rowLabel}「${row}」重复`); continue; }
    if (!allowAdd && fixedRows.length && !fixedRows.includes(row)) {
      fail(f, `${rowLabel}「${row}」不在可填范围内`);
      continue;
    }
    seen.add(row);

    const cleanCells = {};
    let rowHasValue = false;
    for (const col of cols) {
      const rawCell = cells[col.key];
      if (!isBlankCell(rawCell)) rowHasValue = true; // 计入"已填行"看原始输入，与是否合法无关
      const { value, error, assets: cellAssets } = validateMatrixCell(col, rawCell);
      if (error) {
        fail(f, `${row} 的「${col.name}」${error}`);
        cleanCells[col.key] = blankFor(col.type);
        continue; // 已报格式错误就不再重复报必填
      }
      if (Array.isArray(cellAssets) && cellAssets.length) {
        for (const assetId of cellAssets) assets.push({ assetId, fieldId: f.id });
      }
      const isBlank = isBlankCell(value);
      // seq / executor 由服务端回填，不参与必填判断（否则客户端永远填不上就报错）
      if (col.required && isBlank && !MATRIX_SERVER_COLS.includes(col.type)) {
        fail(f, `${row} 的「${col.name}」不能为空`);
      }
      cleanCells[col.key] = isBlank ? blankFor(col.type) : value;
    }
    out.push({ row, cells: cleanCells, empty: !rowHasValue });
  }

  if (requireAll) {
    const missing = fixedRows.filter((r) => !seen.has(r));
    if (missing.length) fail(f, `以下${rowLabel}未填写：${missing.join('、')}`);
  }
  if (out.length < minRows) fail(f, `至少需要填写 ${minRows} 行${rowLabel}`);
  return { rows: out.map(({ row, cells }) => ({ row, cells })), assets };
}


/**
 * 按字段定义校验并清洗一条记录的值。
 * @returns {{ clean: Record<number, any>, assets: Array<{assetId:string, fieldId:number}>, errors: Array }}
 */
export function validateValues(fields, values) {
  const errors = [];
  const clean = {};
  const assets = [];
  const src = values && typeof values === 'object' ? values : {};

  const fail = (f, message) => errors.push({ field_id: f.id, field_name: f.name, message });

  for (const f of fields) {
    const raw = src[f.id] ?? src[String(f.id)];
    const cfg = f.config || {};

    switch (f.type) {
      case 'seq':
      case 'executor':
        clean[f.id] = null; // 服务端写入
        break;

      case 'checkbox': {
        let v;
        if (raw === undefined || raw === null || raw === '') v = !!cfg.default;
        else if (typeof raw === 'boolean') v = raw;
        else if (typeof raw === 'number') v = raw !== 0;
        else v = ['true', '1', '是', 'yes', 'on'].includes(String(raw).toLowerCase());
        clean[f.id] = v;
        break;
      }

      case 'select': {
        const options = Array.isArray(cfg.options) ? cfg.options.map(String) : [];
        if (f.multi) {
          let arr = Array.isArray(raw) ? raw : (isEmpty(raw) ? [] : [raw]);
          arr = arr.filter((x) => x !== null && x !== undefined && x !== '').map(String);
          if (!arr.length && cfg.default != null) {
            arr = Array.isArray(cfg.default) ? cfg.default.map(String) : [String(cfg.default)];
          }
          const invalid = arr.filter((x) => !options.includes(x));
          if (invalid.length) fail(f, `选项不合法：${invalid.join('、')}`);
          if (f.required && !arr.length) fail(f, '请至少选择一项');
          clean[f.id] = [...new Set(arr)];
        } else {
          let v = isEmpty(raw) ? (cfg.default == null ? null : String(cfg.default)) : String(raw);
          if (v !== null && !options.includes(v)) { fail(f, `选项不合法：${v}`); v = null; }
          if (f.required && v === null) fail(f, '请选择一项');
          clean[f.id] = v;
        }
        break;
      }

      case 'text': {
        let v = raw === undefined || raw === null ? String(cfg.default ?? '') : String(raw);
        if (cfg.multiline === false) v = v.replace(/[\r\n]+/g, ' ');
        const max = Number(cfg.maxLength) || 0;
        if (max && v.length > max) fail(f, `文字长度超过 ${max} 字`);
        if (f.required && !v.trim()) fail(f, `${f.name}为必填项`);
        clean[f.id] = v;
        break;
      }

      case 'image': {
        let arr = Array.isArray(raw) ? raw : (isEmpty(raw) ? [] : [raw]);
        arr = arr.filter(Boolean).map(String);
        const maxImages = Number(cfg.maxImages) || 1;
        if (arr.length > maxImages) fail(f, `最多上传 ${maxImages} 张图片`);
        if (f.required && !arr.length) fail(f, '请至少上传一张图片');
        if (new Set(arr).size !== arr.length) fail(f, '图片重复提交');
        clean[f.id] = arr;
        for (const aid of arr) assets.push({ assetId: aid, fieldId: f.id });
        break;
      }

      case 'date': {
        let v = isEmpty(raw) ? '' : String(raw);
        if (!v && cfg.defaultToday) v = localDate();
        if (!v && f.required) { fail(f, '请选择日期'); break; }
        if (v && !isIsoDate(v)) { fail(f, '日期格式应为 YYYY-MM-DD'); break; }
        if (v && cfg.min && v < cfg.min) fail(f, `日期不能早于 ${cfg.min}`);
        if (v && cfg.max && v > cfg.max) fail(f, `日期不能晚于 ${cfg.max}`);
        clean[f.id] = v;
        break;
      }

      case 'time': {
        let v = isEmpty(raw) ? '' : String(raw);
        if (!v && cfg.defaultNow) v = localTime();
        if (!v && f.required) { fail(f, '请选择时间'); break; }
        if (v && !isIsoTime(v)) { fail(f, '时间格式应为 HH:mm'); break; }
        if (v && cfg.min && v < cfg.min) fail(f, `时间不能早于 ${cfg.min}`);
        if (v && cfg.max && v > cfg.max) fail(f, `时间不能晚于 ${cfg.max}`);
        clean[f.id] = v;
        break;
      }

      case 'matrix': {
        const res = validateMatrix(f, raw, fail);
        clean[f.id] = res.rows;
        assets.push(...res.assets);
        break;
      }

      default:
        fail(f, `未知字段类型 ${f.type}`);
    }
  }

  return { clean, assets, errors };
}
