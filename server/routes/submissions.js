import express from 'express';
import { db, nowISO, tx } from '../db.js';
import { requireAuth, requireRole, projectAccess, canCollect } from '../auth.js';
import { asInt, bad, forbidden, notFound, clientIp, HttpError } from '../util.js';
import { requireProject, getFields, validateValues } from '../fields.js';
import { audit } from '../audit.js';

const router = express.Router();

/**
 * 上传一条记录。
 * - 项目停用后仍允许上传（新建入口由 PWA 禁用）
 * - 序号在事务内用 LAST_INSERT_ID(last_no + 1) 原子分配：并发唯一、不跳号、删除不回收
 * - client_uuid 幂等：重复提交返回已有序号，不重复占号
 */
router.post('/submissions', requireAuth, requireRole('admin', 'collector'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const projectId = asInt(body.project_id);
    if (!projectId) throw bad('缺少 project_id');
    const project = await requireProject(projectId);
    if (!(await canCollect(req.user, projectId))) throw forbidden('无该项目的填写权限');

    if (body.schema_version != null && Number(body.schema_version) > project.schema_version) {
      return res.status(409).json({
        error: '项目结构已更新，请先同步最新字段后再上传',
        code: 'SCHEMA_OUTDATED',
        server_schema_version: project.schema_version,
      });
    }

    // 幂等优先：同一 client_uuid 的重试必须直接拿回已有序号，
    // 不能被后续字段校验/图片占用校验拦住（否则网络超时重试会永远失败）。
    const clientUuid = body.client_uuid ? String(body.client_uuid).slice(0, 64) : null;
    if (clientUuid) {
      const existing = await db.prepare(
        'SELECT id, seq_no, uploaded_at FROM submissions WHERE project_id = ? AND client_uuid = ?'
      ).get(projectId, clientUuid);
      if (existing) {
        return res.json({ id: existing.id, seq_no: existing.seq_no, uploaded_at: existing.uploaded_at, duplicate: true });
      }
    }

    const fields = await getFields(projectId);
    const { clean, assets, errors } = validateValues(fields, body.values || {});
    if (errors.length) {
      throw new HttpError(422, '字段校验未通过', { code: 'VALIDATION_FAILED', errors });
    }

    // 图片归属校验：只能引用本人上传且未被其它记录占用的图片
    for (const item of assets) {
      const row = await db.prepare('SELECT * FROM image_assets WHERE id = ?').get(item.assetId);
      if (!row) throw bad('图片不存在或已失效，请重新上传');
      if (row.owner_id !== req.user.id) throw forbidden('图片不属于当前用户');
      if (row.submission_id) throw bad('图片已被其他记录使用');
      if (row.field_id !== item.fieldId) throw bad('图片与字段不匹配');
    }

    // 执行人：默认当前登录用户；管理员可代选
    let executorId = req.user.id;
    let executorName = req.user.name;
    if (req.user.role === 'admin' && body.executor_id) {
      const u = await db.prepare("SELECT id, name FROM users WHERE id = ? AND status = 'active'").get(Number(body.executor_id));
      if (!u) throw bad('指定的执行人不存在或已停用');
      executorId = u.id;
      executorName = u.name;
    }

    // 矩阵里的「编号列」「执行人列」由服务端回填：行号按清洗后的行顺序，执行人取本次提交的执行人。
    // 客户端不可伪造，也不依赖采集端是否渲染了这两个只读列。
    for (const f of fields) {
      if (f.type !== 'matrix') continue;
      const cols = Array.isArray(f.config?.columns) ? f.config.columns : [];
      const rows = Array.isArray(clean[f.id]) ? clean[f.id] : [];
      if (!cols.length || !rows.length) continue;
      for (let i = 0; i < rows.length; i += 1) {
        const cells = rows[i].cells || (rows[i].cells = {});
        for (const c of cols) {
          if (c.type === 'seq') cells[c.key] = i + 1;
          else if (c.type === 'executor') cells[c.key] = executorName;
        }
      }
    }

    const uploadedAt = nowISO();
    // 计数器行放在事务外保证存在：单语句自动提交，避免长事务里的间隙锁与其他事务死锁
    await db.prepare('INSERT IGNORE INTO project_seq(project_id, last_no) VALUES(?, 0)').run(projectId);

    const saved = await tx(async (t) => {
      // 原子自增：LAST_INSERT_ID(expr) 在连接级完成「读-加-写」，单行排他更新天然串行
      const upd = await t.prepare('UPDATE project_seq SET last_no = LAST_INSERT_ID(last_no + 1) WHERE project_id = ?')
        .run(projectId);
      if (!upd.changes) throw new HttpError(500, '序号计数器缺失');
      const seqRow = await t.prepare('SELECT LAST_INSERT_ID() AS next_no').get();
      const next = Number(seqRow.next_no);

      const info = await t.prepare(
        `INSERT INTO submissions(project_id, executor_id, executor_name, seq_no, status, schema_version, client_uuid, ip, uploaded_at)
         VALUES(?,?,?,?,'uploaded',?,?,?,?)`
      ).run(projectId, executorId, executorName, next, project.schema_version, clientUuid, clientIp(req), uploadedAt);
      const submissionId = Number(info.lastInsertRowid);

      const insVal = t.prepare('INSERT INTO submission_values(submission_id, field_id, `value`) VALUES(?,?,?)');
      for (const f of fields) {
        let value = clean[f.id];
        if (f.type === 'seq') value = next;
        else if (f.type === 'executor') value = executorName;
        await insVal.run(submissionId, f.id, JSON.stringify(value ?? null));
      }

      const bindImg = t.prepare('UPDATE image_assets SET submission_id = ? WHERE id = ?');
      for (const item of assets) await bindImg.run(submissionId, item.assetId);

      return { id: submissionId, seq_no: next };
    });

    await audit(req, 'upload', 'submission', saved.id, {
      project_id: projectId, seq_no: saved.seq_no, image_count: assets.length, executor: executorName,
    });

    res.status(201).json({ ...saved, uploaded_at: uploadedAt, duplicate: false });
  } catch (err) { next(err); }
});

/** 记录详情：收集员仅限自己的记录 */
router.get('/submissions/:id', requireAuth, async (req, res, next) => {
  try {
    const id = asInt(req.params.id);
    const sub = await db.prepare('SELECT * FROM submissions WHERE id = ?').get(id);
    if (!sub || sub.status !== 'uploaded') throw notFound('记录不存在或已删除');

    const access = await projectAccess(req.user, sub.project_id);
    if (!access) throw forbidden('未授权访问该项目');
    if (req.user.role === 'collector' && sub.executor_id !== req.user.id) {
      throw forbidden('只能查看自己提交的记录');
    }
    if (req.user.role === 'viewer' && access !== 'view') throw forbidden('未授权访问');

    const fields = await getFields(sub.project_id);
    const values = {};
    for (const v of await db.prepare('SELECT field_id, `value` FROM submission_values WHERE submission_id = ?').all(id)) {
      try { values[v.field_id] = JSON.parse(v.value); } catch { values[v.field_id] = v.value; }
    }
    const images = (await db.prepare('SELECT id, field_id, mime, size, watermark FROM image_assets WHERE submission_id = ? ORDER BY field_id')
      .all(id)).map((r) => ({ ...r, url: `/api/images/${r.id}` }));

    res.json({
      id: sub.id,
      project_id: sub.project_id,
      seq_no: sub.seq_no,
      executor_id: sub.executor_id,
      executor_name: sub.executor_name,
      uploaded_at: sub.uploaded_at,
      schema_version: sub.schema_version,
      fields,
      values,
      images,
    });
  } catch (err) { next(err); }
});

export default router;
