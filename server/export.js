import ExcelJS from 'exceljs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { db, nowISO, getConfig, EXPORT_DIR } from './db.js';
import { getFields } from './fields.js';
import { buildSubmissionQuery, hydrateSubmissions } from './query.js';
import { imageAbsPath } from './storage.js';

let sharpLib = null;
try { sharpLib = (await import('sharp')).default; } catch { sharpLib = null; }

const EXT_BY_MIME = { 'image/jpeg': 'jpeg', 'image/png': 'png' };

/** 统计导出规模，用于上限校验（与列表查询同源，保证口径一致） */
export async function estimateExport(user, projectId, filters = {}) {
  const q = buildSubmissionQuery(user, { ...filters, project_id: projectId });
  const records = await q.count();
  let images = 0;
  if (records) {
    const ids = (await q.all()).map((r) => r.id);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      const row = await db.prepare(`SELECT COUNT(*) AS c FROM image_assets WHERE submission_id IN (${ph})`).get(...ids);
      images = Number(row.c);
    }
  }
  return { records, images };
}

/**
 * 统一转 JPEG 并归一化方向。
 *
 * 关键：嵌入图的像素分辨率**不再跟着显示尺寸走**。以前按「显示尺寸 ×2」重采样，
 * 150px 的格子只嵌入 240px 的图，Excel 里放大看、打印、或高 DPI 屏上都是一片糊。
 * 现在保留原图细节（长边上限 IMG_SRC_MAX_PX，约为单张显示尺寸的 8 倍），
 * 显示的大小仍由 ext 决定——Excel 缩放显示用的是全分辨率图，放大/打印都清楚。
 * 返回宽高比供保持比例排版。
 */
async function normalizeImage(asset) {
  const abs = imageAbsPath(asset.file_path);
  if (!abs) return null;
  const raw = readFileSync(abs);
  if (sharpLib) {
    try {
      const { data, info } = await sharpLib(raw, { failOn: 'none' })
        .rotate() // 按 EXIF 摆正，顺便丢掉 EXIF（含定位信息）
        .resize({ width: IMG_SRC_MAX_PX, height: IMG_SRC_MAX_PX, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: IMG_JPEG_QUALITY, mozjpeg: true, chromaSubsampling: '4:4:4' })
        .toBuffer({ resolveWithObject: true });
      return { buffer: data, extension: 'jpeg', ratio: info.width / info.height };
    } catch { /* fall through */ }
  }
  const ext = EXT_BY_MIME[asset.mime];
  if (!ext) return null; // 无 sharp 时无法处理 webp，跳过而不是写入损坏图片
  return { buffer: raw, extension: ext, ratio: null };
}

function cellText(field, value) {
  if (value === null || value === undefined) return '';
  switch (field.type) {
    case 'checkbox': return value ? '是' : '否';
    case 'select': return Array.isArray(value) ? value.join('、') : String(value);
    case 'image': return '';
    case 'matrix': return ''; // 矩阵按行展开成多列，这里不产出文本
    default: return String(value);
  }
}

// ── 图片排版参数 ────────────────────────────────────────────────
// ExcelJS 列宽单位是「字符」，实际像素 ≈ width * 7 + 5（Calibri 11）。
// 行高单位是 pt，实际像素 = pt / 0.75。
const IMG_PAD_PX = 6;        // 单元格内边距
const IMG_GAP_PX = 6;        // 图片间距
const IMG_TARGET_PX = 150;   // 单张照片期望显示边长（原为 110，且张数多时被压到 46）
const IMG_MIN_PX = 64;       // 允许压缩到的下限
const IMG_SRC_MAX_PX = 1200; // 嵌入图源长边上限：显示是 150px，8 倍余量够放大与打印
const IMG_JPEG_QUALITY = 85; // 嵌入 JPEG 质量：80 在小图上细节已经糊了
const IMG_MAX_COL_PX = 1400; // 单个图片列内容宽度上限（Excel 列宽上限 255 字符 ≈ 1790px）
const IMG_MAX_ROW_PX = 520;  // 单行内容高度上限（Excel 行高上限 409pt ≈ 545px）
const EMU_PER_PX = 9525;     // OOXML 中 1 像素 = 9525 EMU（96 DPI）
const COL_WIDTH_CHARS = 44;

/**
 * 读取图片宽高比（只读文件头，不解码像素）。
 * EXIF 方向 5~8 表示旋转 90/270，需交换宽高才与 rotate() 后的视觉一致。
 */
async function peekRatio(asset) {
  if (!sharpLib) return null;
  const abs = imageAbsPath(asset.file_path);
  if (!abs) return null;
  try {
    const m = await sharpLib(abs).metadata();
    if (!m.width || !m.height) return null;
    const swap = (m.orientation || 1) >= 5 && (m.orientation || 1) <= 8;
    const w = swap ? m.height : m.width;
    const h = swap ? m.width : m.height;
    return w / h;
  } catch { return null; }
}

/**
 * 为一个字段的 n 张照片挑选网格布局：优先「接近正方形 + 每张尽量大」，
 * 同时保证横不超列宽、竖不超行高。
 * ratioW 是格子宽高比（该字段图片统一为竖图时 < 1，可省掉横向无效留白）。
 */
function planImageGrid(n, ratioW = 1) {
  let best = null;
  for (let perRow = 1; perRow <= n; perRow++) {
    const rows = Math.ceil(n / perRow);
    const size = Math.min(
      IMG_TARGET_PX,
      Math.floor((IMG_MAX_COL_PX - IMG_PAD_PX * 2 - IMG_GAP_PX * (perRow - 1)) / perRow / ratioW),
      Math.floor((IMG_MAX_ROW_PX - IMG_PAD_PX * 2 - IMG_GAP_PX * (rows - 1)) / rows)
    );
    if (size < IMG_MIN_PX) continue;
    // 同尺寸下：优先行数/列数接近的方正布局，其次少留空格、少占行高
    const empty = perRow * rows - n;
    const score = size * 1000 - Math.abs(perRow - rows) * 10 - empty * 12 + perRow * 0.5;
    if (!best || score > best.score) best = { perRow, rows, size, score };
  }
  if (!best) {
    const perRow = Math.ceil(Math.sqrt(n));
    best = { perRow, rows: Math.ceil(n / perRow), size: IMG_MIN_PX, score: 0 };
  }
  return { ...best, ratioW };
}

/** 一格内容占用的像素尺寸（含内边距与间距） */
function gridBoxPx(perRow, rows, size, ratioW = 1) {
  return {
    w: IMG_PAD_PX * 2 + perRow * size * ratioW + (perRow - 1) * IMG_GAP_PX,
    h: IMG_PAD_PX * 2 + rows * size + (rows - 1) * IMG_GAP_PX,
  };
}

/**
 * 执行导出任务：生成 XLSX（图片嵌入单元格），更新任务状态。
 * 图片归一化方向后按长边 1200px / JPEG q85 嵌入（显示缩到 150px 一格），
 * 按张数自动排布，行高列宽自适应。
 */
export async function runExportTask(taskId) {
  const task = await db.prepare('SELECT * FROM export_tasks WHERE id = ?').get(taskId);
  if (!task) return;

  const setStatus = (status, patch = {}) => db.prepare(
    `UPDATE export_tasks SET status = ?, error = ?, file_path = ?, file_name = ?, record_count = ?, image_count = ?, finished_at = ? WHERE id = ?`
  ).run(
    status,
    patch.error ?? null,
    patch.file_path ?? task.file_path ?? null,
    patch.file_name ?? task.file_name ?? null,
    patch.record_count ?? task.record_count ?? 0,
    patch.image_count ?? task.image_count ?? 0,
    status === 'done' || status === 'failed' ? nowISO() : null,
    taskId
  );

  try {
    await setStatus('running');
    const project = await db.prepare('SELECT * FROM projects WHERE id = ?').get(task.project_id);
    if (!project) throw new Error('项目不存在');
    const user = await db.prepare('SELECT id, username, name, role FROM users WHERE id = ?').get(task.user_id);
    const fields = await getFields(task.project_id);
    const filters = task.filters ? JSON.parse(task.filters) : {};
    // 同一张图片可能在多条记录中重复出现（复制项目等），按资源缓存，避免重复解码
    const imgCache = new Map();
    const imgRatioCache = new Map();

    const q = buildSubmissionQuery(user, { ...filters, project_id: task.project_id });
    const submissions = await hydrateSubmissions(await q.all(), { withImages: true, withFilePaths: true });

    const wb = new ExcelJS.Workbook();
    wb.creator = 'InfoGather';
    wb.created = new Date();

    // 列定义：编号 / 项目字段 / 执行人 / 上传时间，避免与字段列重复
    const hasSeq = fields.some((f) => f.type === 'seq');
    const hasExecutor = fields.some((f) => f.type === 'executor');
    // 有矩阵列时表头占两行（字段名 / 子列名），冻结线要下移一行
    const hasMatrix = fields.some((f) => f.type === 'matrix');
    const ws = wb.addWorksheet('记录', {
      views: [{ state: 'frozen', ySplit: hasMatrix ? 2 : 1 }],
    });

    // 先扫描每个图片字段的最大张数：列宽是列级属性，必须按该列最多的那条记录来定，
    // 否则张数多的行会把图片挤到相邻单元格（即照片重叠）。
    // 同时探出该列图片的宽高比：整列都是竖图时按竖版格子排版，避免每格两侧留大片空白。
    const maxImgByField = new Map();
    const ratioByField = new Map(); // fieldId -> 该列最大宽高比
    for (const sub of submissions) {
      for (const f of fields) {
        if (f.type !== 'image') continue;
        const imgs = sub.images.filter((im) => im.field_id === f.id);
        if (imgs.length > (maxImgByField.get(f.id) || 0)) maxImgByField.set(f.id, imgs.length);
        if (!imgs.length) continue;
        let mx = ratioByField.get(f.id) || 0;
        for (const im of imgs) {
          const key = `ratio:${im.id ?? im.file_path}`;
          let r = imgRatioCache.get(key);
          if (r === undefined) { r = await peekRatio(im); imgRatioCache.set(key, r); }
          if (r && r > mx) mx = r;
        }
        if (mx) ratioByField.set(f.id, mx);
      }
    }
    const imgPlanByField = new Map();
    for (const [fid, n] of maxImgByField) {
      // 只有整列都是竖图才压缩格宽；混有横图时用方形格，避免互相挤压
      const mx = ratioByField.get(fid) || 1;
      imgPlanByField.set(fid, planImageGrid(n, mx < 1 ? Math.max(0.5, mx) : 1));
    }

    // 矩阵里的图片子列：列宽按"该列最多几张"定；缩略图属于展开后的某一行，按行锚定。
    const maxImgByLeaf = new Map(); // `m:<fieldId>:<colKey>` -> 最大张数
    for (const sub of submissions) {
      for (const f of fields) {
        if (f.type !== 'matrix') continue;
        const imgCols = (Array.isArray(f.config?.columns) ? f.config.columns : []).filter((c) => c.type === 'image');
        if (!imgCols.length) continue;
        const rows = Array.isArray(sub.values[f.id]) ? sub.values[f.id] : [];
        for (const c of imgCols) {
          let mx = 0;
          for (const row of rows) {
            const ids = Array.isArray(row?.cells?.[c.key]) ? row.cells[c.key] : [];
            if (ids.length > mx) mx = ids.length;
          }
          const key = `m:${f.id}:${c.key}`;
          if (mx > (maxImgByLeaf.get(key) || 0)) maxImgByLeaf.set(key, mx);
        }
      }
    }
    const imgPlanByLeaf = new Map();
    for (const [key, n] of maxImgByLeaf) {
      if (n) imgPlanByLeaf.set(key, planImageGrid(n, 1)); // 矩阵缩略图统一方形格
    }

    // 叶子列：普通字段占 1 列；矩阵列展开成「行标签列 + N 个子列」。
    // 矩阵字段在表头第一行横向合并成组标题，第二行才是子列名。
    const leaves = [];
    const matrixSpan = new Map(); // fieldId -> { from, to }（0-based 叶子下标）
    const paintHeader = (cell, tone = 'primary') => {
      cell.font = tone === 'primary'
        ? { bold: true, size: 11, color: { argb: 'FFFFFFFF' } }
        : { bold: true, size: 11, color: { argb: 'FF1B3A6B' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: tone === 'primary' ? 'FF2F5AF3' : 'FFD9E3FB' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    };

    if (!hasSeq) leaves.push({ kind: 'meta', key: 'meta:seq', header: '编号', width: 12 });
    for (const f of fields) {
      if (f.type === 'matrix') {
        const cfg = f.config || {};
        const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
        const from = leaves.length;
        leaves.push({
          kind: 'matrixRow', key: `m:${f.id}:row`, field: f,
          header: String(cfg.rowLabel || '行'), width: 12,
        });
        for (const c of cols) {
          const leafKey = `m:${f.id}:${c.key}`;
          let width;
          if (c.type === 'image') {
            const plan = imgPlanByLeaf.get(leafKey);
            // 字符宽 ← 像素宽：px ≈ chars * 7 + 5；向下取整会让图片压到相邻单元格
            width = plan
              ? Math.max(10, Math.ceil((gridBoxPx(plan.perRow, plan.rows, plan.size, plan.ratioW).w - 5) / 7))
              : 16;
          } else if (c.type === 'number') width = 11;
          else if (c.type === 'text') width = 18;
          else if (c.type === 'seq') width = 8;
          else if (c.type === 'executor') width = 12;
          else if (c.type === 'multiselect') width = 20;
          else width = 13;
          leaves.push({
            kind: 'matrixCell', key: leafKey, field: f, col: c,
            header: `${c.name}${c.unit ? `(${c.unit})` : ''}`,
            width,
          });
        }
        matrixSpan.set(f.id, { from, to: leaves.length - 1 });
        continue;
      }
      let width;
      if (f.type === 'image') {
        const plan = imgPlanByField.get(f.id);
        // 字符宽 ← 像素宽：px ≈ chars * 7 + 5。必须向上取整，
        // 向下取整会让单元格比图片总宽窄 1px，最后一列图片压到相邻单元格上。
        width = plan
          ? Math.max(12, Math.ceil((gridBoxPx(plan.perRow, plan.rows, plan.size, plan.ratioW).w - 5) / 7))
          : COL_WIDTH_CHARS;
      } else {
        width = f.type === 'text' && f.config?.multiline ? 36 : 18;
      }
      leaves.push({
        kind: 'field',
        key: `f:${f.id}`,
        field: f,
        header: f.type === 'seq' ? '编号' : (f.type === 'executor' ? '执行人' : f.name),
        width,
      });
    }
    if (!hasExecutor) leaves.push({ kind: 'meta', key: 'meta:executor', header: '执行人', width: 14 });
    leaves.push({ kind: 'meta', key: 'meta:uploaded', header: '上传时间', width: 21 });

    if (!hasMatrix) {
      ws.columns = leaves.map((l) => ({ header: l.header, key: l.key, width: l.width }));
      const headerRow = ws.getRow(1);
      paintHeader(headerRow.getCell(1));
      for (let i = 0; i < leaves.length; i += 1) paintHeader(ws.getCell(1, i + 1));
      headerRow.height = 26;
    } else {
      // 两行表头：第一行非矩阵列纵向合并、矩阵字段横向合并成组名；第二行放子列名
      ws.columns = leaves.map((l) => ({ key: l.key, width: l.width }));
      for (let i = 0; i < leaves.length; i += 1) {
        const l = leaves[i];
        if (l.kind === 'matrixRow' || l.kind === 'matrixCell') {
          ws.getCell(2, i + 1).value = l.header;
          paintHeader(ws.getCell(2, i + 1), 'secondary');
        } else {
          ws.getCell(1, i + 1).value = l.header;
          paintHeader(ws.getCell(1, i + 1));
          if (ws.mergeCells(1, i + 1, 2, i + 1)) paintHeader(ws.getCell(1, i + 1));
        }
      }
      for (const f of fields) {
        if (f.type !== 'matrix') continue;
        const span = matrixSpan.get(f.id);
        if (!span) continue;
        if (span.to > span.from) ws.mergeCells(1, span.from + 1, 1, span.to + 1);
        const c = ws.getCell(1, span.from + 1);
        c.value = f.name;
        paintHeader(c);
      }
      ws.getRow(1).height = 26;
      ws.getRow(2).height = 26;
    }

    let imageCount = 0;
    for (const sub of submissions) {
      // 该记录占几行 = 各矩阵字段行数的最大值（没有矩阵字段时就是 1 行）
      const matrixRows = new Map();
      let span = 1;
      for (const f of fields) {
        if (f.type !== 'matrix') continue;
        const arr = Array.isArray(sub.values[f.id]) ? sub.values[f.id] : [];
        matrixRows.set(f.id, arr);
        if (arr.length > span) span = arr.length;
      }

      // 矩阵单元格取值：编号列写行号、图片列留空（单独嵌入）、执行人空值回落到记录执行人
      const matrixCellValue = (leaf, k) => {
        const rowObj = (matrixRows.get(leaf.field.id) || [])[k];
        const cells = rowObj?.cells || {};
        const col = leaf.col;
        if (col.type === 'seq') return k + 1;
        if (col.type === 'image') return '';
        if (col.type === 'executor') return cells[col.key] || sub.executor_name || '';
        const v = cells[col.key];
        if (Array.isArray(v)) return v.length ? v.join('、') : '';
        return v === null || v === undefined ? '' : v;
      };

      const values = leaves.map((l) => {
        if (l.kind === 'meta') {
          if (l.key === 'meta:seq') return sub.seq_no;
          if (l.key === 'meta:executor') return sub.executor_name;
          return sub.uploaded_at.replace('T', ' ').slice(0, 19);
        }
        const f = l.field;
        if (l.kind === 'matrixRow') return (matrixRows.get(f.id) || [])[0]?.row || '';
        if (l.kind === 'matrixCell') return matrixCellValue(l, 0);
        const v = sub.values[f.id];
        return f.type === 'seq' ? sub.seq_no : (f.type === 'executor' ? sub.executor_name : cellText(f, v));
      });

      const row = ws.addRow(values);
      row.alignment = { vertical: 'middle', wrapText: true };
      row.height = 24;
      const r0 = row.number;

      if (span > 1) {
        // 第 2..N 行只填矩阵列；其余列随后纵向合并成一个单元格
        for (let k = 1; k < span; k += 1) {
          for (let i = 0; i < leaves.length; i += 1) {
            const l = leaves[i];
            let v = '';
            if (l.kind === 'matrixRow') v = (matrixRows.get(l.field.id) || [])[k]?.row || '';
            else if (l.kind === 'matrixCell') v = matrixCellValue(l, k);
            else continue;
            const c = ws.getCell(r0 + k, i + 1);
            c.value = v;
            c.alignment = { vertical: 'middle', wrapText: true };
          }
          ws.getRow(r0 + k).height = 24;
        }
        for (let i = 0; i < leaves.length; i += 1) {
          const l = leaves[i];
          if (l.kind === 'matrixRow' || l.kind === 'matrixCell') continue;
          // 图片锚在首行，参与合并会被 Excel 拉伸变形，故跳过
          if (l.field && l.field.type === 'image') continue;
          ws.mergeCells(r0, i + 1, r0 + span - 1, i + 1);
        }
      }

      // 图片嵌入：按「输出行」聚合（普通图片列锚在首行，矩阵图片列锚在自己那一行），
      // 先按行算出所需行高，再统一嵌入 —— 边嵌边改行高会让先放的图片纵向错位。
      const imgById = new Map((sub.images || []).map((im) => [im.id, im]));
      const rowImages = new Map(); // excel 行号 -> 该行的图片任务
      const addImgTask = (excelRow, ci, imgs, plan) => {
        if (!imgs.length) return;
        // 行内张数少于该列最大张数时，按实际张数排，但仍受列宽上限约束
        const perRow = Math.max(1, Math.min(plan.perRow, imgs.length));
        const rowsN = Math.ceil(imgs.length / perRow);
        const ratioW = plan.ratioW || 1;
        if (!rowImages.has(excelRow)) rowImages.set(excelRow, []);
        rowImages.get(excelRow).push({ ci, imgs, size: plan.size, perRow, rows: rowsN, ratioW });
      };

      for (let ci = 0; ci < leaves.length; ci += 1) {
        const l = leaves[ci];
        if (l.kind === 'field' && l.field.type === 'image') {
          const imgs = sub.images.filter((im) => im.field_id === l.field.id);
          addImgTask(row.number, ci, imgs, imgPlanByField.get(l.field.id) || planImageGrid(imgs.length));
        } else if (l.kind === 'matrixCell' && l.col.type === 'image') {
          const plan = imgPlanByLeaf.get(l.key) || planImageGrid(1);
          for (let k = 0; k < span; k += 1) {
            const rowObj = (matrixRows.get(l.field.id) || [])[k];
            const ids = Array.isArray(rowObj?.cells?.[l.col.key]) ? rowObj.cells[l.col.key] : [];
            const imgs = ids.map((id) => imgById.get(id)).filter(Boolean);
            addImgTask(row.number + k, ci, imgs, plan);
          }
        }
      }

      for (const [excelRow, list] of rowImages) {
        let neededPx = 24 / 0.75;
        for (const c of list) neededPx = Math.max(neededPx, gridBoxPx(c.perRow, c.rows, c.size, c.ratioW).h);
        const heightPt = Math.min(409, Math.round(neededPx * 0.75)); // Excel 行高上限 409pt
        const r = ws.getRow(excelRow);
        r.height = Math.max(r.height || 0, heightPt);
      }

      for (const [excelRow, list] of rowImages) {
        for (const c of list) {
          for (let idx = 0; idx < c.imgs.length; idx++) {
            const im = c.imgs[idx];
            const key = `${im.id ?? im.file_path}`;
            let norm = imgCache.get(key);
            if (norm === undefined) { norm = await normalizeImage(im); imgCache.set(key, norm); }
            if (!norm) continue; // 不支持的格式直接跳过，绝不写入损坏图片
            imageCount += 1;

            // 保持宽高比：在「格宽 × size」的格子里等比内缩 + 居中，避免横图被压扁
            const ratio = norm.ratio || 1;
            const boxW = Math.max(1, Math.round(c.size * c.ratioW));
            let w = boxW;
            let h = c.size;
            if (ratio > boxW / c.size) h = Math.max(1, Math.round(boxW / ratio));
            else w = Math.max(1, Math.round(c.size * ratio));

            const rowIdx = Math.floor(idx / c.perRow);
            const colIdx = idx % c.perRow;
            const xPx = IMG_PAD_PX + colIdx * (boxW + IMG_GAP_PX) + (boxW - w) / 2;
            const yPx = IMG_PAD_PX + rowIdx * (c.size + IMG_GAP_PX) + (c.size - h) / 2;

            const imageId = wb.addImage({ buffer: norm.buffer, extension: norm.extension });
            // 必须用 nativeColOff/nativeRowOff（单位 EMU，1px = 9525）而不是给 tl.col 传小数：
            // ExcelJS 的 Anchor.set col 会按 `width * 10000` 缩放小数部分，
            // 与真实列宽像素（width*7+5）差 6.75 倍，横向偏移会被压缩，多张图会挤成一团。
            ws.addImage(imageId, {
              tl: {
                nativeCol: c.ci,
                nativeColOff: Math.round(xPx * EMU_PER_PX),
                nativeRow: excelRow - 1,
                nativeRowOff: Math.round(yPx * EMU_PER_PX),
              },
              ext: { width: w, height: h },
              editAs: 'oneCell',
            });
          }
          const cell = ws.getCell(excelRow, c.ci + 1);
          cell.alignment = { vertical: 'middle', horizontal: 'center' };
        }
      }
    }

    // 两行表头 + 合并单元格会让自动筛选的列头错位，矩阵项目就不挂筛选了
    if (!hasMatrix) {
      ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: leaves.length } };
    }

    const fileName = `${project.name}_${nowISO().slice(0, 10)}_${taskId.slice(0, 8)}.xlsx`;
    const filePath = path.join(EXPORT_DIR, `${taskId}.xlsx`);
    await wb.xlsx.writeFile(filePath);

    const hours = Number(await getConfig('export_link_hours', 24)) || 24;
    await db.prepare('UPDATE export_tasks SET status=?, file_path=?, file_name=?, record_count=?, image_count=?, finished_at=?, expires_at=?, error=NULL WHERE id=?')
      .run('done', fileName, fileName, submissions.length, imageCount, nowISO(),
        new Date(Date.now() + hours * 3600000).toISOString(), taskId);

    console.log(`[export] 任务 ${taskId} 完成：${submissions.length} 条记录 / ${imageCount} 张图片`);
  } catch (err) {
    console.error(`[export] 任务 ${taskId} 失败：`, err.message);
    await setStatus('failed', { error: String(err.message).slice(0, 1000) }).catch(() => {});
  }
}
