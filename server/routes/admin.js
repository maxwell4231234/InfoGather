import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { db, nowISO, tx, allConfig, getConfig, setConfig, hashPassword, FIELD_TYPES, MATRIX_COL_TYPES, EXPORT_DIR } from '../db.js';
import { requireAuth, requireRole, projectAccess } from '../auth.js';
import { asInt, bad, forbidden, notFound, str, isIsoDate, isIsoTime, HttpError, likeParam } from '../util.js';
import { parseField, getFields, requireProject } from '../fields.js';
import { buildSubmissionQuery, hydrateSubmissions } from '../query.js';
import { estimateExport, runExportTask } from '../export.js';
import { audit } from '../audit.js';
import { removeImage } from '../storage.js';

const router = express.Router();
router.use(requireAuth);

const adminOnly = requireRole('admin');

/* ───────────────────────── 项目 ───────────────────────── */

async function projectSummary(row) {
  const [fc, sc, mc] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS c FROM fields WHERE project_id = ?').get(row.id),
    db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE project_id = ? AND status = 'uploaded'").get(row.id),
    db.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM project_permissions WHERE project_id = ?').get(row.id),
  ]);
  let config = {};
  try { config = JSON.parse(row.config || '{}'); } catch { config = {}; }
  return {
    id: row.id, name: row.name, description: row.description, status: row.status,
    schema_version: row.schema_version, config,
    created_at: row.created_at, updated_at: row.updated_at,
    field_count: Number(fc.c), submission_count: Number(sc.c), member_count: Number(mc.c),
  };
}

router.get('/projects', async (req, res, next) => {
  try {
    const rows = req.user.role === 'admin'
      ? await db.prepare('SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY id DESC').all()
      : await db.prepare(
        `SELECT DISTINCT p.* FROM projects p JOIN project_permissions pp ON pp.project_id = p.id
         WHERE pp.user_id = ? AND p.deleted_at IS NULL ORDER BY p.id DESC`
      ).all(req.user.id);
    const projects = [];
    for (const row of rows) projects.push(await projectSummary(row));
    res.json({ projects });
  } catch (err) { next(err); }
});

router.get('/projects/:id', async (req, res, next) => {
  try {
    const p = await requireProject(asInt(req.params.id));
    if (!(await projectAccess(req.user, p.id))) throw forbidden('未授权访问该项目');
    const members = await db.prepare(
      `SELECT pp.user_id, pp.perm, u.name, u.username, u.role FROM project_permissions pp
       JOIN users u ON u.id = pp.user_id WHERE pp.project_id = ?`
    ).all(p.id);
    const summary = await projectSummary(await db.prepare('SELECT * FROM projects WHERE id = ?').get(p.id));
    res.json({ ...summary, fields: p.fields, members });
  } catch (err) { next(err); }
});

/**
 * 矩阵列配置归一化。
 * 行标签固定为主、可追加；子列 key 一旦生成就必须稳定（旧数据按 key 存 cells），
 * 因此沿用前端回传的合法 key，只有新增列才分配 c1..cN。
 */
function normalizeMatrixConfig(input, fieldName) {
  const cfg = { ...input };
  const rows = (Array.isArray(cfg.rows) ? cfg.rows : [])
    .map((x) => String(x).trim().slice(0, 20)).filter(Boolean);
  const uniqueRows = [...new Set(rows)];
  if (uniqueRows.length > 50) throw bad(`矩阵列「${fieldName}」最多 50 个固定行`);

  const maxRows = Math.min(Math.max(Number(cfg.maxRows) || (uniqueRows.length || 20), 1), 50);
  const minRows = Math.min(Math.max(Number(cfg.minRows) || 1, 1), maxRows);
  const allowAddRow = cfg.allowAddRow !== false;
  if (!allowAddRow && !uniqueRows.length) {
    throw bad(`矩阵列「${fieldName}」不允许追加行时必须至少配置一个固定行`);
  }

  const rawCols = Array.isArray(cfg.columns) ? cfg.columns : [];
  if (!rawCols.length) throw bad(`矩阵列「${fieldName}」至少需要一个子列`);
  if (rawCols.length > 12) throw bad(`矩阵列「${fieldName}」最多 12 个子列`);

  const usedKeys = new Set();
  let auto = 0;
  const columns = rawCols.map((raw) => {
    const colName = String(raw.name || '').trim().slice(0, 20);
    if (!colName) throw bad(`矩阵列「${fieldName}」的子列名称不能为空`);
    const colType = MATRIX_COL_TYPES.includes(raw.type) ? raw.type : null;
    if (!colType) throw bad(`矩阵列「${fieldName}」的子列「${colName}」类型不合法`);

    let key = String(raw.key || '').trim();
    if (!/^[A-Za-z0-9_]{1,16}$/.test(key) || usedKeys.has(key)) {
      do { auto += 1; key = `c${auto}`; } while (usedKeys.has(key));
    }
    usedKeys.add(key);

    const out = { key, name: colName, type: colType, required: !!raw.required };
    if (colType === 'number') {
      out.unit = String(raw.unit || '').slice(0, 8);
      out.decimals = Math.min(Math.max(Number(raw.decimals ?? 2), 0), 6);
      out.min = raw.min === '' || raw.min === null || raw.min === undefined ? null : Number(raw.min);
      out.max = raw.max === '' || raw.max === null || raw.max === undefined ? null : Number(raw.max);
      if (out.min !== null && !Number.isFinite(out.min)) out.min = null;
      if (out.max !== null && !Number.isFinite(out.max)) out.max = null;
    } else if (colType === 'text') {
      out.maxLength = Math.min(Math.max(Number(raw.maxLength) || 60, 1), 2000);
      out.unit = '';
    } else if (colType === 'select' || colType === 'multiselect') {
      const options = (Array.isArray(raw.options) ? raw.options : [])
        .map((x) => String(x).trim()).filter(Boolean).slice(0, 100);
      if (!options.length) throw bad(`矩阵列「${fieldName}」的子列「${colName}」至少需要一个选项`);
      out.options = [...new Set(options)];
      out.unit = '';
    } else if (colType === 'image') {
      out.maxImages = Math.min(Math.max(Number(raw.maxImages) || 1, 1), 9);
      out.requireCamera = !!raw.requireCamera;
      out.allowAlbum = raw.allowAlbum !== false;
      out.unit = '';
    } else {
      // seq（自动行号）/ executor（当前执行人）/ date：无额外配置项
      out.unit = '';
    }
    return out;
  });

  return {
    rowLabel: String(cfg.rowLabel || '行').trim().slice(0, 10) || '行',
    rows: uniqueRows,
    allowAddRow,
    maxRows,
    minRows,
    requireAllRows: !!cfg.requireAllRows,
    columns,
  };
}

function normalizeFieldInput(raw) {
  const name = String(raw.name || '').trim();
  if (!name) throw bad('字段名称不能为空');
  if (name.length > 50) throw bad('字段名称不能超过 50 字');
  const type = FIELD_TYPES.includes(raw.type) ? raw.type : null;
  if (!type) throw bad(`字段类型不合法：${raw.type || '(空)'}`);
  const multi = type === 'select' && raw.multi ? 1 : 0;
  const required = raw.required ? 1 : 0;
  const sort = Number.isFinite(Number(raw.sort)) ? Number(raw.sort) : 0;
  const config = { ...(raw.config || {}) };

  if (type === 'seq') return { name, type, multi: 0, required: 0, sort, config: {} };

  if (type === 'select') {
    const options = Array.isArray(config.options)
      ? config.options.map((x) => String(x).trim()).filter(Boolean) : [];
    if (!options.length) throw bad(`选择列「${name}」至少需要一个选项`);
    config.options = [...new Set(options)];
    if (config.default != null) {
      if (multi) {
        const arr = Array.isArray(config.default) ? config.default : [config.default];
        config.default = arr.map(String).filter((x) => config.options.includes(x));
      } else {
        config.default = config.options.includes(String(config.default)) ? String(config.default) : null;
      }
    } else {
      config.default = multi ? [] : null;
    }
  } else if (type === 'checkbox') {
    config.default = !!config.default;
  } else if (type === 'text') {
    config.multiline = !!config.multiline;
    config.maxLength = Math.min(Math.max(Number(config.maxLength) || 200, 1), 5000);
    config.placeholder = String(config.placeholder || '').slice(0, 100);
    config.default = String(config.default ?? '').slice(0, config.maxLength);
  } else if (type === 'image') {
    config.maxImages = Math.min(Math.max(Number(config.maxImages) || 1, 1), 20);
    config.requireCamera = !!config.requireCamera;
    config.allowAlbum = config.allowAlbum !== false;
    if (!config.requireCamera && !config.allowAlbum) throw bad('图片列必须允许拍照或相册至少一种来源');
  } else if (type === 'date') {
    config.defaultToday = !!config.defaultToday;
    config.allowModify = config.allowModify !== false;
    config.min = config.min && isIsoDate(String(config.min)) ? String(config.min) : '';
    config.max = config.max && isIsoDate(String(config.max)) ? String(config.max) : '';
  } else if (type === 'time') {
    config.defaultNow = !!config.defaultNow;
    config.allowModify = config.allowModify !== false;
    config.min = config.min && isIsoTime(String(config.min)) ? String(config.min) : '';
    config.max = config.max && isIsoTime(String(config.max)) ? String(config.max) : '';
  } else if (type === 'executor') {
    config.allowAdminPick = !!config.allowAdminPick;
  } else if (type === 'matrix') {
    Object.assign(config, normalizeMatrixConfig(config, name));
  }

  return { name, type, multi, required, sort, config };
}

function structureSnapshot(fields) {
  return JSON.stringify(fields
    .map((f) => ({ name: f.name, type: f.type, multi: f.multi, required: f.required, sort: f.sort, config: f.config }))
    .sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)));
}

async function createProject(req, body, { createdBy }) {
  const name = str(body.name, { name: '项目名称', max: 60, required: true });
  const description = str(body.description, { name: '项目简介', max: 500 });
  const status = body.status === 'disabled' ? 'disabled' : 'active';
  const fieldsInput = Array.isArray(body.fields) ? body.fields.map(normalizeFieldInput) : [];
  if (!fieldsInput.length) throw bad('项目至少需要一个字段');
  if (fieldsInput.filter((f) => f.type === 'seq').length > 1) throw bad('编号列只能有一个');
  if (fieldsInput.filter((f) => f.type === 'executor').length > 1) throw bad('执行人列只能有一个');

  const t = nowISO();
  const config = { watermark: await getConfig('watermark') };

  return tx(async (conn) => {
    const info = await conn.prepare(
      `INSERT INTO projects(name, description, status, schema_version, config, created_by, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?)`
    ).run(name, description, status, 1, JSON.stringify(config), createdBy, t, t);
    const pid = Number(info.lastInsertRowid);
    const ins = conn.prepare('INSERT INTO fields(project_id, name, type, multi, required, sort, config) VALUES(?,?,?,?,?,?,?)');
    for (let i = 0; i < fieldsInput.length; i += 1) {
      const f = fieldsInput[i];
      await ins.run(pid, f.name, f.type, f.multi, f.required, Number.isFinite(f.sort) ? f.sort : i, JSON.stringify(f.config));
    }
    await conn.prepare('INSERT IGNORE INTO project_seq(project_id, last_no) VALUES(?, 0)').run(pid);
    return pid;
  });
}

router.post('/projects', adminOnly, async (req, res, next) => {
  try {
    const pid = await createProject(req, req.body || {}, { createdBy: req.user.id });
    await audit(req, 'project_create', 'project', pid, { name: req.body?.name });
    res.status(201).json({ id: pid });
  } catch (err) { next(err); }
});

router.put('/projects/:id', adminOnly, async (req, res, next) => {
  try {
    const pid = asInt(req.params.id);
    const project = await requireProject(pid);
    const body = req.body || {};

    const name = body.name === undefined ? project.name : str(body.name, { name: '项目名称', max: 60, required: true });
    const description = body.description === undefined ? project.description : str(body.description, { name: '项目简介', max: 500 });
    const status = body.status === undefined ? project.status : (body.status === 'disabled' ? 'disabled' : 'active');
    const config = body.config && typeof body.config === 'object' ? body.config : project.config;

    const existing = await db.prepare('SELECT * FROM fields WHERE project_id = ? ORDER BY sort, id').all(pid);
    const existingParsed = existing.map(parseField);
    let fieldsChanged = false;

    if (Array.isArray(body.fields)) {
      const inputs = body.fields.map((raw) => {
        const norm = normalizeFieldInput(raw);
        return { ...norm, id: raw.id ? Number(raw.id) : null };
      });
      if (inputs.filter((f) => f.type === 'seq').length > 1) throw bad('编号列只能有一个');
      if (inputs.filter((f) => f.type === 'executor').length > 1) throw bad('执行人列只能有一个');

      const byId = new Map(existingParsed.map((f) => [f.id, f]));
      for (const input of inputs) {
        if (!input.id) continue;
        const old = byId.get(input.id);
        if (!old) throw bad(`字段 ${input.id} 不属于该项目`);
        if (old.type !== input.type) {
          throw bad(`字段「${old.name}」类型创建后不可修改（${old.type} → ${input.type}）。如需变更请新建字段并迁移数据`);
        }
        if (old.type === 'select' && old.multi !== !!input.multi) {
          throw bad(`选择列「${old.name}」的单选/多选在创建时已固定，不可修改`);
        }
        // 矩阵子列类型同样锁定：改了类型，已有数据（按 key 存 cells）就对不上了
        if (old.type === 'matrix') {
          const oldCols = new Map((old.config.columns || []).map((c) => [c.key, c]));
          for (const col of input.config.columns || []) {
            const prev = oldCols.get(col.key);
            if (prev && prev.type !== col.type) {
              throw bad(`矩阵列「${old.name}」的子列「${prev.name}」类型创建后不可修改（${prev.type} → ${col.type}）`);
            }
          }
        }
      }

      const keepIds = new Set(inputs.filter((f) => f.id).map((f) => f.id));
      for (const old of existingParsed) {
        if (keepIds.has(old.id)) continue;
        const used = await db.prepare('SELECT 1 AS ok FROM submission_values WHERE field_id = ? LIMIT 1').get(old.id);
        if (used) throw bad(`字段「${old.name}」已有数据，不能删除。如需调整请保留该字段或新建字段`);
      }

      const afterSnapshot = inputs.map((f, i) => ({
        name: f.name, type: f.type, multi: f.multi, required: f.required,
        sort: Number.isFinite(f.sort) ? f.sort : i, config: f.config,
      }));
      const beforeSnapshot = existingParsed.map((f) => ({
        name: f.name, type: f.type, multi: f.multi, required: f.required, sort: f.sort, config: f.config,
      }));
      fieldsChanged = structureSnapshot(afterSnapshot) !== structureSnapshot(beforeSnapshot);

      await tx(async (conn) => {
        const insField = conn.prepare('INSERT INTO fields(project_id, name, type, multi, required, sort, config) VALUES(?,?,?,?,?,?,?)');
        const updField = conn.prepare('UPDATE fields SET name=?, required=?, sort=?, config=? WHERE id=? AND project_id=?');
        const delField = conn.prepare('DELETE FROM fields WHERE id=? AND project_id=?');

        for (let index = 0; index < inputs.length; index += 1) {
          const f = inputs[index];
          const sort = Number.isFinite(f.sort) ? f.sort : index;
          if (f.id) await updField.run(f.name, f.required, sort, JSON.stringify(f.config), f.id, pid);
          else await insField.run(pid, f.name, f.type, f.multi, f.required, sort, JSON.stringify(f.config));
        }
        for (const old of existingParsed) {
          if (!keepIds.has(old.id)) await delField.run(old.id, pid);
        }
        await conn.prepare('UPDATE projects SET name=?, description=?, status=?, config=?, schema_version=?, updated_at=? WHERE id=?')
          .run(name, description, status, JSON.stringify(config), project.schema_version + (fieldsChanged ? 1 : 0), nowISO(), pid);
      });
    } else {
      await db.prepare('UPDATE projects SET name=?, description=?, status=?, config=?, updated_at=? WHERE id=?')
        .run(name, description, status, JSON.stringify(config), nowISO(), pid);
    }

    await audit(req, 'project_update', 'project', pid, { name, status, fieldsChanged });
    const updated = await requireProject(pid);
    res.json({
      ...(await projectSummary(await db.prepare('SELECT * FROM projects WHERE id = ?').get(pid))),
      fields: updated.fields,
    });
  } catch (err) { next(err); }
});

router.delete('/projects/:id', adminOnly, async (req, res, next) => {
  try {
    const pid = asInt(req.params.id);
    await requireProject(pid);
    await db.prepare('UPDATE projects SET deleted_at = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(nowISO(), 'disabled', nowISO(), pid);
    await audit(req, 'project_delete', 'project', pid, null);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post('/projects/:id/duplicate', adminOnly, async (req, res, next) => {
  try {
    const pid = asInt(req.params.id);
    const project = await requireProject(pid);
    const newId = await createProject(req, {
      name: `${project.name} 副本`,
      description: project.description,
      status: 'active',
      fields: project.fields.map((f) => ({ name: f.name, type: f.type, multi: f.multi, required: f.required, sort: f.sort, config: f.config })),
    }, { createdBy: req.user.id });
    await audit(req, 'project_duplicate', 'project', newId, { from: pid });
    res.status(201).json({ id: newId });
  } catch (err) { next(err); }
});

/* ───────────────────────── 项目权限 ───────────────────────── */

router.get('/projects/:id/permissions', adminOnly, async (req, res, next) => {
  try {
    const pid = asInt(req.params.id);
    await requireProject(pid);
    const members = await db.prepare(
      `SELECT pp.user_id, pp.perm, u.name, u.username, u.role
       FROM project_permissions pp JOIN users u ON u.id = pp.user_id WHERE pp.project_id = ?`
    ).all(pid);
    res.json({ members });
  } catch (err) { next(err); }
});

router.put('/projects/:id/permissions', adminOnly, async (req, res, next) => {
  try {
    const pid = asInt(req.params.id);
    await requireProject(pid);
    const members = Array.isArray(req.body?.members) ? req.body.members : [];

    await tx(async (conn) => {
      const ins = conn.prepare('INSERT IGNORE INTO project_permissions(project_id, user_id, perm) VALUES(?,?,?)');
      const getUser = conn.prepare('SELECT * FROM users WHERE id = ?');
      await conn.prepare('DELETE FROM project_permissions WHERE project_id = ?').run(pid);
      for (const m of members) {
        const uid = Number(m.user_id);
        const user = await getUser.get(uid);
        if (!user) continue;
        const perms = Array.isArray(m.perms) ? m.perms : (m.perm ? [m.perm] : []);
        for (const p of perms) {
          if (p !== 'view' && p !== 'collect') continue;
          if (user.role === 'viewer' && p === 'collect') continue; // 查看者不能收集
          await ins.run(pid, uid, p === 'collect' ? 'collect' : 'view');
        }
      }
    });
    await audit(req, 'permission_update', 'project', pid, { count: members.length });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/* ───────────────────────── 用户 ───────────────────────── */

router.get('/users', adminOnly, async (req, res, next) => {
  try {
    const users = await db.prepare('SELECT id, username, name, role, status, created_at FROM users ORDER BY id').all();
    res.json({ users });
  } catch (err) { next(err); }
});

router.post('/users', adminOnly, async (req, res, next) => {
  try {
    const username = str(req.body?.username, { name: '账号', max: 32, required: true });
    const name = str(req.body?.name, { name: '姓名', max: 32, required: true });
    const password = String(req.body?.password || '');
    const role = ['admin', 'viewer', 'collector'].includes(req.body?.role) ? req.body.role : null;
    if (!role) throw bad('角色不合法');
    if (password.length < 6) throw bad('密码至少 6 位');
    if (await db.prepare('SELECT 1 AS ok FROM users WHERE username = ?').get(username)) throw bad('账号已存在');
    const info = await db.prepare('INSERT INTO users(username, name, password_hash, role, status, created_at) VALUES(?,?,?,?,?,?)')
      .run(username, name, hashPassword(password), role, 'active', nowISO());
    await audit(req, 'user_create', 'user', Number(info.lastInsertRowid), { username, role });
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  } catch (err) { next(err); }
});

router.put('/users/:id', adminOnly, async (req, res, next) => {
  try {
    const uid = asInt(req.params.id);
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
    if (!user) throw notFound('用户不存在');
    const name = req.body?.name === undefined ? user.name : str(req.body.name, { name: '姓名', max: 32, required: true });
    const role = req.body?.role === undefined ? user.role : (['admin', 'viewer', 'collector'].includes(req.body.role) ? req.body.role : user.role);
    const status = req.body?.status === undefined ? user.status : (req.body.status === 'disabled' ? 'disabled' : 'active');
    if (uid === req.user.id && (role !== 'admin' || status !== 'active')) throw bad('不能降级或停用当前登录的管理员账号');
    await db.prepare('UPDATE users SET name = ?, role = ?, status = ? WHERE id = ?').run(name, role, status, uid);
    if (req.body?.password) {
      if (String(req.body.password).length < 6) throw bad('密码至少 6 位');
      await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(req.body.password), uid);
      await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
    }
    if (status === 'disabled') await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
    await audit(req, 'user_update', 'user', uid, { role, status });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.delete('/users/:id', adminOnly, async (req, res, next) => {
  try {
    const uid = asInt(req.params.id);
    if (uid === req.user.id) throw bad('不能停用当前登录账号');
    await db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(uid);
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(uid);
    await audit(req, 'user_disable', 'user', uid, null);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/* ───────────────────────── 记录查询 / 删除 ───────────────────────── */

router.get('/submissions', async (req, res, next) => {
  try {
    const projectId = asInt(req.query.project_id);
    if (!projectId) throw bad('缺少 project_id');
    const access = await projectAccess(req.user, projectId);
    if (!access) throw forbidden('未授权访问该项目');
    if (req.user.role === 'viewer' && access !== 'view') throw forbidden('未授权访问该项目');

    const project = await requireProject(projectId);
    const fields = await getFields(projectId);
    const q = buildSubmissionQuery(req.user, { ...req.query, project_id: projectId });
    const total = await q.count();
    const page = Math.max(1, asInt(req.query.page, 1));
    const pageSize = Math.min(Math.max(asInt(req.query.pageSize, 20), 1), 200);
    const rows = await hydrateSubmissions(await q.page(pageSize, (page - 1) * pageSize));

    res.json({ total, page, pageSize, fields, project: { id: project.id, name: project.name, status: project.status }, rows });
  } catch (err) { next(err); }
});

router.get('/submissions/:id', async (req, res, next) => {
  try {
    const id = asInt(req.params.id);
    const sub = await db.prepare('SELECT * FROM submissions WHERE id = ?').get(id);
    if (!sub) throw notFound('记录不存在');
    const access = await projectAccess(req.user, sub.project_id);
    if (!access) throw forbidden('未授权访问该项目');
    if (req.user.role === 'collector' && sub.executor_id !== req.user.id) throw forbidden('只能查看自己提交的记录');
    if (req.user.role === 'viewer' && access !== 'view') throw forbidden('未授权访问该项目');

    const [hydrated] = await hydrateSubmissions([sub]);
    res.json({ ...hydrated, fields: await getFields(sub.project_id), deleted: sub.status === 'deleted' });
  } catch (err) { next(err); }
});

router.post('/submissions/delete', adminOnly, async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
    if (!ids.length) throw bad('请选择要删除的记录');
    let changed = 0;
    await tx(async (conn) => {
      const stmt = conn.prepare("UPDATE submissions SET status = 'deleted', deleted_at = ?, deleted_by = ? WHERE id = ? AND status = 'uploaded'");
      for (const id of ids) {
        const r = await stmt.run(nowISO(), req.user.id, id);
        changed += Number(r.changes);
      }
    });
    await audit(req, 'submission_delete', 'submission', ids.join(','), { count: changed, soft: true });
    res.json({ ok: true, deleted: changed });
  } catch (err) { next(err); }
});

router.post('/submissions/:id/restore', adminOnly, async (req, res, next) => {
  try {
    const id = asInt(req.params.id);
    await db.prepare("UPDATE submissions SET status = 'uploaded', deleted_at = NULL, deleted_by = NULL WHERE id = ?").run(id);
    await audit(req, 'submission_restore', 'submission', id, null);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.delete('/submissions/:id/purge', adminOnly, async (req, res, next) => {
  try {
    const id = asInt(req.params.id);
    const sub = await db.prepare('SELECT * FROM submissions WHERE id = ?').get(id);
    if (!sub) throw notFound('记录不存在');
    if (sub.status !== 'deleted') throw bad('请先软删除后再彻底删除');
    await tx(async (conn) => {
      const imgs = await conn.prepare('SELECT file_path FROM image_assets WHERE submission_id = ?').all(id);
      for (const img of imgs) removeImage(img.file_path);
      await conn.prepare('DELETE FROM image_assets WHERE submission_id = ?').run(id);
      await conn.prepare('DELETE FROM submission_values WHERE submission_id = ?').run(id);
      await conn.prepare('DELETE FROM submissions WHERE id = ?').run(id);
    });
    await audit(req, 'submission_purge', 'submission', id, { seq_no: sub.seq_no });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

/* ───────────────────────── 导出 ───────────────────────── */

function publicTask(t) {
  const expired = t.expires_at ? t.expires_at < nowISO() : false;
  return {
    id: t.id, project_id: t.project_id, username: t.username, status: t.status,
    record_count: t.record_count, image_count: t.image_count, error: t.error,
    created_at: t.created_at, finished_at: t.finished_at, expires_at: t.expires_at,
    file_name: t.file_name,
    expired,
    download_url: t.status === 'done' && !expired ? `/api/admin/export/${t.id}/download` : null,
  };
}

router.post('/export', requireRole('admin', 'viewer'), async (req, res, next) => {
  try {
    const projectId = asInt(req.body?.project_id);
    if (!projectId) throw bad('缺少 project_id');
    const access = await projectAccess(req.user, projectId);
    if (!access) throw forbidden('未授权访问该项目');
    if (req.user.role === 'viewer' && access !== 'view') throw forbidden('未授权导出该项目');

    const maxRecords = Number(await getConfig('export_max_records', 500)) || 500;
    const maxImages = Number(await getConfig('export_max_images', 2000)) || 2000;
    const filters = req.body?.filters && typeof req.body.filters === 'object' ? req.body.filters : {};
    const { records, images } = await estimateExport(req.user, projectId, filters);

    if (records === 0) throw bad('当前筛选条件下没有可导出的记录');
    if (records > maxRecords || images > maxImages) {
      return res.status(422).json({
        error: `本次导出 ${records} 条记录 / ${images} 张图片，超出上限（${maxRecords} 条 / ${maxImages} 张），请缩小筛选范围后分批导出`,
        code: 'EXPORT_LIMIT',
        record_count: records,
        image_count: images,
        max_records: maxRecords,
        max_images: maxImages,
      });
    }

    const taskId = crypto.randomUUID();
    const hours = Number(await getConfig('export_link_hours', 24)) || 24;
    await db.prepare(
      `INSERT INTO export_tasks(id, project_id, user_id, username, status, filters, record_count, image_count, created_at, expires_at)
       VALUES(?,?,?,?,'pending',?,?,?,?,?)`
    ).run(taskId, projectId, req.user.id, req.user.username, JSON.stringify(filters), records, images, nowISO(),
      new Date(Date.now() + hours * 3600000).toISOString());

    await audit(req, 'export_create', 'export_task', taskId, { project_id: projectId, records, images });
    setImmediate(() => { runExportTask(taskId).catch((e) => console.error('[export]', e)); });
    res.status(202).json({ id: taskId, status: 'pending', record_count: records, image_count: images });
  } catch (err) { next(err); }
});

router.get('/exports', async (req, res, next) => {
  try {
    const rows = req.user.role === 'admin'
      ? await db.prepare('SELECT * FROM export_tasks ORDER BY created_at DESC LIMIT 50').all()
      : await db.prepare('SELECT * FROM export_tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(req.user.id);
    res.json({ tasks: rows.map(publicTask) });
  } catch (err) { next(err); }
});

router.get('/export/:id', async (req, res, next) => {
  try {
    const t = await db.prepare('SELECT * FROM export_tasks WHERE id = ?').get(req.params.id);
    if (!t) throw notFound('导出任务不存在');
    if (req.user.role !== 'admin' && t.user_id !== req.user.id) throw forbidden('无权查看该导出任务');
    res.json(publicTask(t));
  } catch (err) { next(err); }
});

router.get('/export/:id/download', async (req, res, next) => {
  try {
    const t = await db.prepare('SELECT * FROM export_tasks WHERE id = ?').get(req.params.id);
    if (!t) throw notFound('导出任务不存在');
    if (req.user.role !== 'admin' && t.user_id !== req.user.id) throw forbidden('无权下载该导出文件');
    if (t.status !== 'done') throw bad('导出尚未完成');
    if (t.expires_at && t.expires_at < nowISO()) {
      await audit(req, 'export_download', 'export_task', t.id, { reason: 'expired' }, 'fail');
      throw new HttpError(410, '下载链接已过期，请重新导出');
    }
    const abs = path.join(EXPORT_DIR, `${t.id}.xlsx`);
    await audit(req, 'export_download', 'export_task', t.id, null);
    res.download(abs, t.file_name || `export_${t.id}.xlsx`);
  } catch (err) { next(err); }
});

/* ───────────────────────── 配置 / 审计 / 概览 ───────────────────────── */

router.get('/config', adminOnly, async (req, res, next) => {
  try {
    res.json({ config: await allConfig() });
  } catch (err) { next(err); }
});

router.put('/config', adminOnly, async (req, res, next) => {
  try {
    const patch = req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body || {};
    const updated = {};
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'export_max_records') {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 1 || n > 100000) throw bad('单次导出最大记录数需在 1 - 100000 之间');
        await setConfig(key, Math.floor(n)); updated[key] = Math.floor(n);
      } else if (key === 'export_max_images') {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 1 || n > 500000) throw bad('单次导出最大图片数需在 1 - 500000 之间');
        await setConfig(key, Math.floor(n)); updated[key] = Math.floor(n);
      } else if (key === 'export_link_hours') {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 1 || n > 168) throw bad('下载链接有效期需在 1 - 168 小时之间');
        await setConfig(key, Math.floor(n)); updated[key] = Math.floor(n);
      } else if (key === 'watermark') {
        const w = value || {};
        const template = String(w.template || '').slice(0, 300);
        if (!template) throw bad('水印模板不能为空');
        const position = ['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(w.position) ? w.position : 'bottom-right';
        const opacity = Math.min(Math.max(Number(w.opacity) || 0.75, 0.1), 1);
        const fontSize = Math.min(Math.max(Number(w.fontSize) || 28, 10), 80);
        const conf = { template, position, opacity, fontSize };
        await setConfig(key, conf); updated[key] = conf;
      } else if (key === 'upload_max_image_mb') {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 1 || n > 50) throw bad('单张图片大小上限需在 1 - 50MB 之间');
        await setConfig(key, Math.floor(n)); updated[key] = Math.floor(n);
      }
    }
    await audit(req, 'config_update', 'system_config', null, updated);
    res.json({ config: await allConfig() });
  } catch (err) { next(err); }
});

router.get('/audit', adminOnly, async (req, res, next) => {
  try {
    const page = Math.max(1, asInt(req.query.page, 1));
    const pageSize = Math.min(Math.max(asInt(req.query.pageSize, 30), 1), 200);
    const where = [];
    const args = [];
    if (req.query.action) { where.push('action = ?'); args.push(String(req.query.action)); }
    if (req.query.user) {
      where.push("(username LIKE ? ESCAPE '\\\\' OR username = ?)");
      args.push(likeParam(String(req.query.user)), String(req.query.user));
    }
    if (req.query.from) { where.push('created_at >= ?'); args.push(String(req.query.from)); }
    if (req.query.to) { where.push('created_at <= ?'); args.push(`${String(req.query.to)}T23:59:59.999Z`); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = await db.prepare(`SELECT COUNT(*) AS c FROM audit_logs ${whereSql}`).get(...args);
    const logs = await db.prepare(`SELECT * FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...args, pageSize, (page - 1) * pageSize);
    res.json({ total: Number(totalRow.c), page, pageSize, logs });
  } catch (err) { next(err); }
});

router.get('/stats', async (req, res, next) => {
  try {
    // "今日"按 UTC+8 日界：先取本地日期，再换算成 UTC 起点
    const localToday = new Date(Date.now() + 480 * 60000).toISOString().slice(0, 10);
    const todayStartUtc = new Date(`${localToday}T00:00:00+08:00`).toISOString();
    const [p1, p2, s1, s2, u1] = await Promise.all([
      db.prepare('SELECT COUNT(*) AS c FROM projects WHERE deleted_at IS NULL').get(),
      db.prepare("SELECT COUNT(*) AS c FROM projects WHERE deleted_at IS NULL AND status = 'active'").get(),
      db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE status = 'uploaded'").get(),
      db.prepare("SELECT COUNT(*) AS c FROM submissions WHERE status='uploaded' AND uploaded_at >= ?").get(todayStartUtc),
      db.prepare("SELECT COUNT(*) AS c FROM users WHERE status = 'active'").get(),
    ]);
    res.json({
      projects: Number(p1.c),
      active_projects: Number(p2.c),
      submissions: Number(s1.c),
      today_submissions: Number(s2.c),
      users: Number(u1.c),
    });
  } catch (err) { next(err); }
});

export default router;
