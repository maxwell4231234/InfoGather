import express from 'express';
import { db, nowISO, getConfig } from '../db.js';
import { requireAuth, requireRole, projectAccess } from '../auth.js';
import { asInt, bad, forbidden, notFound } from '../util.js';
import { saveImage, imageAbsPath } from '../storage.js';

const router = express.Router();

/** 上传图片（客户端已完成水印与压缩），返回 asset id 供记录提交时引用 */
router.post('/uploads', requireAuth, requireRole('admin', 'collector'), async (req, res, next) => {
  try {
    const fieldId = asInt(req.query.field_id ?? req.body?.field_id);
    if (!fieldId) throw bad('缺少 field_id');
    const field = await db.prepare('SELECT * FROM fields WHERE id = ?').get(fieldId);
    if (!field) throw notFound('字段不存在');
    // 普通图片字段直接上传；矩阵字段必须带 col 且该子列是图片类型
    const colKey = String(req.query.col || '').trim();
    if (field.type === 'matrix') {
      let cfg = {};
      try { cfg = JSON.parse(field.config || '{}'); } catch { cfg = {}; }
      const col = (Array.isArray(cfg.columns) ? cfg.columns : []).find((c) => c.key === colKey);
      if (!col) throw bad('矩阵子列不存在或已删除');
      if (col.type !== 'image') throw bad('该子列不是图片列');
    } else if (field.type !== 'image') {
      throw bad('该字段不是图片字段');
    }
    if (!(await projectAccess(req.user, field.project_id))) throw forbidden('未授权上传到该项目');

    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) throw bad('未收到图片数据');
    const maxMb = Number(await getConfig('upload_max_image_mb', 10)) || 10;
    if (buf.length > maxMb * 1024 * 1024) throw bad(`单张图片不能超过 ${maxMb}MB`);

    let saved;
    try {
      saved = saveImage(buf, { ownerId: req.user.id, fieldId });
    } catch (err) {
      if (err.message === 'UNSUPPORTED_IMAGE') throw bad('仅支持 JPG / PNG / WebP 图片');
      throw err;
    }

    let watermark = null;
    if (req.query.watermark) {
      try { watermark = JSON.parse(String(req.query.watermark)).summary || String(req.query.watermark); } catch { watermark = String(req.query.watermark); }
    }

    await db.prepare(
      `INSERT INTO image_assets(id, owner_id, submission_id, field_id, file_path, mime, size, watermark, created_at)
       VALUES(?,?,NULL,?,?,?,?,?,?)`
    ).run(saved.id, req.user.id, fieldId, saved.file_path, saved.mime, saved.size, watermark, nowISO());

    res.status(201).json({
      id: saved.id,
      field_id: fieldId,
      size: saved.size,
      mime: saved.mime,
      url: `/api/images/${saved.id}`,
    });
  } catch (err) { next(err); }
});

/** 图片读取：按角色与项目权限鉴权，草稿图仅上传者本人可见 */
router.get('/images/:id', requireAuth, async (req, res, next) => {
  try {
    const asset = await db.prepare('SELECT * FROM image_assets WHERE id = ?').get(req.params.id);
    if (!asset) throw notFound('图片不存在');

    let allowed = req.user.role === 'admin';
    if (!allowed) {
      if (!asset.submission_id) {
        allowed = asset.owner_id === req.user.id;
      } else {
        const sub = await db.prepare('SELECT * FROM submissions WHERE id = ?').get(asset.submission_id);
        if (!sub || sub.status !== 'uploaded') {
          allowed = false;
        } else if (sub.executor_id === req.user.id) {
          allowed = true;
        } else if (req.user.role === 'viewer' || req.user.role === 'collector') {
          const level = await projectAccess(req.user, sub.project_id);
          allowed = level === 'view' || level === 'manage';
        }
      }
    }
    if (!allowed) throw forbidden('无权查看该图片');

    const abs = imageAbsPath(asset.file_path);
    if (!abs) throw notFound('图片文件已丢失');
    res.setHeader('Content-Type', asset.mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(abs);
  } catch (err) { next(err); }
});

export default router;
