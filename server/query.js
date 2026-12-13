import { db } from './db.js';
import { likeParam, endOfDay } from './util.js';

/**
 * 记录查询构造器：列表与导出共用，保证两者统计口径完全一致。
 * collector 角色强制附加"执行人 = 自己"，忽略前端传入的 executor_id。
 */
export function buildSubmissionQuery(user, params = {}) {
  const projectId = Number(params.project_id);
  const where = ['s.project_id = ?'];
  const args = [projectId];

  if (params.include_deleted !== '1' && params.include_deleted !== true) {
    where.push("s.status = 'uploaded'");
  }

  let executorId = params.executor_id ? Number(params.executor_id) : null;
  if (user.role === 'collector') executorId = user.id;
  if (executorId) { where.push('s.executor_id = ?'); args.push(executorId); }

  if (params.from) { where.push('s.uploaded_at >= ?'); args.push(String(params.from)); }
  if (params.to) { where.push('s.uploaded_at <= ?'); args.push(endOfDay(String(params.to))); }
  if (params.seq) { where.push('s.seq_no = ?'); args.push(Number(params.seq)); }

  const q = String(params.q || '').trim();
  if (q) {
    // 关键字转义 + ESCAPE，避免 MySQL 把反斜杠当转义符导致搜不到
    const like = likeParam(q);
    where.push(`(s.executor_name LIKE ? ESCAPE '\\\\'
      OR CAST(s.seq_no AS CHAR) LIKE ? ESCAPE '\\\\'
      OR EXISTS (SELECT 1 FROM submission_values v WHERE v.submission_id = s.id AND v.\`value\` LIKE ? ESCAPE '\\\\'))`);
    args.push(like, like, like);
  }

  // 字段级筛选：field_filters = { "字段ID": "关键字" }
  let fieldFilters = params.field_filters;
  if (typeof fieldFilters === 'string') {
    try { fieldFilters = JSON.parse(fieldFilters); } catch { fieldFilters = null; }
  }
  if (fieldFilters && typeof fieldFilters === 'object') {
    for (const [fid, keyword] of Object.entries(fieldFilters)) {
      if (keyword === '' || keyword === null || keyword === undefined) continue;
      where.push(`EXISTS (SELECT 1 FROM submission_values v2 WHERE v2.submission_id = s.id AND v2.field_id = ? AND v2.\`value\` LIKE ? ESCAPE '\\\\')`);
      args.push(Number(fid), likeParam(String(keyword)));
    }
  }

  const whereSql = where.join(' AND ');
  return {
    whereSql,
    args,
    async count() {
      const row = await db.prepare(`SELECT COUNT(*) AS c FROM submissions s WHERE ${whereSql}`).get(...args);
      return Number(row.c);
    },
    async page(limit, offset) {
      return db.prepare(
        `SELECT s.* FROM submissions s WHERE ${whereSql} ORDER BY s.seq_no DESC LIMIT ? OFFSET ?`
      ).all(...args, Number(limit), Number(offset));
    },
    async all() {
      return db.prepare(
        `SELECT s.* FROM submissions s WHERE ${whereSql} ORDER BY s.seq_no ASC`
      ).all(...args);
    },
  };
}

/** 批量取出记录的值与图片，避免 N+1 查询 */
export async function hydrateSubmissions(submissions, { withImages = true, withFilePaths = false } = {}) {
  if (!submissions.length) return [];
  const ids = submissions.map((s) => s.id);
  const placeholders = ids.map(() => '?').join(',');

  const valueRows = await db.prepare(
    `SELECT submission_id, field_id, \`value\` FROM submission_values WHERE submission_id IN (${placeholders})`
  ).all(...ids);

  const valuesBySub = new Map();
  for (const v of valueRows) {
    if (!valuesBySub.has(v.submission_id)) valuesBySub.set(v.submission_id, {});
    let parsed; try { parsed = JSON.parse(v.value); } catch { parsed = v.value; }
    valuesBySub.get(v.submission_id)[v.field_id] = parsed;
  }

  const imagesBySub = new Map();
  if (withImages) {
    const imgRows = await db.prepare(
      `SELECT id, submission_id, field_id, mime, size, watermark${withFilePaths ? ', file_path' : ''} FROM image_assets
       WHERE submission_id IN (${placeholders}) ORDER BY field_id, created_at`
    ).all(...ids);
    for (const img of imgRows) {
      if (!imagesBySub.has(img.submission_id)) imagesBySub.set(img.submission_id, []);
      imagesBySub.get(img.submission_id).push({ ...img, url: `/api/images/${img.id}` });
    }
  }

  return submissions.map((s) => ({
    ...s,
    values: valuesBySub.get(s.id) || {},
    images: imagesBySub.get(s.id) || [],
  }));
}
