/**
 * 测试库辅助：验收脚本每次运行前清空独立测试库，绝不触碰生产库。
 *
 * 需要预先创建测试库并授权（部署脚本可代为创建）：
 *   CREATE DATABASE infogather_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
 *   GRANT ALL PRIVILEGES ON infogather_test.* TO 'infogather'@'localhost';
 *
 * 可用 TEST_DB_NAME 覆盖库名。
 */
import mysql from 'mysql2/promise';

const CONF = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'infogather',
  password: process.env.DB_PASSWORD || '',
};

export function testDbName(fallback) {
  const name = process.env.TEST_DB_NAME || fallback;
  const prod = process.env.DB_NAME || 'infogather';
  if (name === prod) {
    throw new Error(
      `测试库名「${name}」与生产库同名，拒绝执行（会清空所有表）。请设置 TEST_DB_NAME 指向独立库。`
    );
  }
  return name;
}

export async function resetTestDb(name) {
  let conn;
  try {
    conn = await mysql.createConnection({ ...CONF, database: name });
  } catch (err) {
    if (err.code === 'ER_BAD_DB_ERROR') {
      throw new Error(
        `测试库「${name}」不存在。请先创建并授权给 ${CONF.user}：\n`
        + `  CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n`
        + `  GRANT ALL PRIVILEGES ON \`${name}\`.* TO '${CONF.user}'@'${CONF.host === '127.0.0.1' ? 'localhost' : CONF.host}';\n`
        + '  FLUSH PRIVILEGES;'
      );
    }
    throw err;
  }

  try {
    const [rows] = await conn.query('SHOW TABLES');
    if (!rows.length) return;
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const row of rows) {
      const table = Object.values(row)[0];
      await conn.query(`DROP TABLE IF EXISTS \`${table}\``);
    }
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  } finally {
    await conn.end();
  }
}
