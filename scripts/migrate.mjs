/**
 * 独立迁移入口：部署脚本在 systemd 启动前调用，也可手动执行。
 * 幂等：重复执行只会补齐缺失的表与种子数据。
 * 用法：node scripts/migrate.mjs
 */
import { initDb, closeDb, DB_CONF } from '../server/db.js';

try {
  await initDb({ retries: 5, delayMs: 1000 });
  console.log(`[migrate] 完成：${DB_CONF.user}@${DB_CONF.host}:${DB_CONF.port}/${DB_CONF.database}`);
} catch (err) {
  console.error('[migrate] 失败：', err.message);
  process.exitCode = 1;
} finally {
  await closeDb();
}
