import { db, nowISO } from './db.js';
import { clientIp } from './util.js';

/**
 * 关键操作审计：登录、配置变更、上传、删除、导出。
 * 写入失败只打印日志，绝不影响业务主流程。
 */
export async function audit(req, action, targetType = null, targetId = null, detail = null, result = 'ok') {
  try {
    await db.prepare(
      `INSERT INTO audit_logs(user_id, username, action, target_type, target_id, detail, ip, result, created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`
    ).run(
      req?.user?.id ?? null,
      req?.user?.username ?? null,
      action,
      targetType,
      targetId == null ? null : String(targetId),
      detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)),
      clientIp(req),
      result,
      nowISO()
    );
  } catch (err) {
    console.error('[audit] 写入失败:', err.message);
  }
}
