import express from 'express';
import { db } from '../db.js';
import { requireAuth, projectAccess, canCollect } from '../auth.js';
import { asInt, forbidden, notFound } from '../util.js';
import { parseProject, getFields, requireProject } from '../fields.js';

const router = express.Router();

async function projectCards(user) {
  const rows = user.role === 'admin'
    ? await db.prepare("SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY (status = 'disabled'), id DESC").all()
    : await db.prepare(
      `SELECT DISTINCT p.* FROM projects p
       JOIN project_permissions pp ON pp.project_id = p.id
       WHERE pp.user_id = ? AND p.deleted_at IS NULL
       ORDER BY (p.status = 'disabled'), p.id DESC`
    ).all(user.id);

  const out = [];
  for (const row of rows) {
    const proj = parseProject(row, await getFields(row.id));
    out.push({
      ...proj,
      field_count: proj.fields.length,
      can_collect: await canCollect(user, row.id),
      access: await projectAccess(user, row.id),
    });
  }
  return out;
}

/** PWA：当前用户可用项目（含停用项目并标记），一次带字段结构便于离线缓存 */
router.get('/projects', requireAuth, async (req, res, next) => {
  try {
    res.json({ projects: await projectCards(req.user), server_time: new Date().toISOString() });
  } catch (err) { next(err); }
});

router.get('/projects/:id/schema', requireAuth, async (req, res, next) => {
  try {
    const id = asInt(req.params.id);
    const project = await requireProject(id);
    if (!(await projectAccess(req.user, id))) throw forbidden('未授权访问该项目');
    res.json({
      project_id: project.id,
      name: project.name,
      status: project.status,
      schema_version: project.schema_version,
      config: project.config,
      fields: project.fields,
      can_collect: await canCollect(req.user, id),
    });
  } catch (err) { next(err); }
});

router.get('/projects/:id', requireAuth, async (req, res, next) => {
  try {
    const id = asInt(req.params.id);
    const project = await requireProject(id);
    if (!(await projectAccess(req.user, id))) throw forbidden('未授权访问该项目');
    res.json({ ...project, can_collect: await canCollect(req.user, id) });
  } catch (err) { next(err); }
});

/** PWA：我的已上传记录（仅当前用户，只读） */
router.get('/my/submissions', requireAuth, async (req, res, next) => {
  try {
    const projectId = asInt(req.query.project_id);
    if (!projectId) throw notFound('缺少 project_id');
    const rows = await db.prepare(
      `SELECT id, seq_no, uploaded_at, status FROM submissions
       WHERE project_id = ? AND executor_id = ? AND status = 'uploaded'
       ORDER BY seq_no DESC`
    ).all(projectId, req.user.id);
    const values = await db.prepare(
      `SELECT v.submission_id, v.field_id, v.\`value\` FROM submission_values v
       JOIN submissions s ON s.id = v.submission_id
       WHERE s.project_id = ? AND s.executor_id = ? AND s.status = 'uploaded'`
    ).all(projectId, req.user.id);
    const bySub = new Map();
    for (const v of values) {
      if (!bySub.has(v.submission_id)) bySub.set(v.submission_id, {});
      let val; try { val = JSON.parse(v.value); } catch { val = v.value; }
      bySub.get(v.submission_id)[v.field_id] = val;
    }
    res.json({
      submissions: rows.map((r) => ({ ...r, values: bySub.get(r.id) || {} })),
    });
  } catch (err) { next(err); }
});

export default router;
