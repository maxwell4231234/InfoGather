# InfoGather 开发需求文档（V3.0 · MariaDB 版）

> **文档性质**：本文件是「已经上线运行的实现」的完整规格化描述，用于交给其他 AI Agent 作为从零重建的依据。
> **权威性原则**：凡本文与代码冲突，以本文为准；凡本文未写明，按"第 0 章 施工约定"的默认规则处理，**不得自行扩展功能**。
> **禁止事项**：不得改用 SQLite / MySQL 5.7 / 内存数据库；不得引入 ORM；不得把时间字段改成 `DATETIME`；不得增加本文第 13 章"明确不实现"里的功能。

**版本**：V3.0（实现演进至 3.2.1：`matrix` 矩阵列及其 8 种子列类型见 6.4；导出图片清晰度、两级表头与矩阵图片按行锚定见 9.1 / 9.4；水印只保留执行人与拍摄时间，见 11.x 与 7.x 系统配置）
**数据库**：MariaDB 10.6+ / 11.x，InnoDB，`utf8mb4_unicode_ci`
**运行时**：Node.js ≥ 20.6（推荐 22 LTS），Express 4
**部署基线**：Debian 13 + nginx + systemd

---

## 0. 施工约定（AI Agent 必读）

### 0.1 交付物清单

| 路径                           | 说明                                                  |
|:------------------------------ |:----------------------------------------------------- |
| `start.mjs`                    | 统一启动入口，被 systemd 调用                         |
| `server/index.js`              | Express 应用装配、静态资源、错误处理                  |
| `server/db.js`                 | MariaDB 连接池、语句门面、事务、迁移、种子数据        |
| `server/schema.sql`            | **完整 DDL**（幂等，可重复执行）                      |
| `server/auth.js`               | 会话、鉴权中间件、项目权限判定                        |
| `server/fields.js`             | 字段解析、字段级校验与清洗                            |
| `server/query.js`              | 记录查询构造器（列表与导出共用）、批量水合            |
| `server/export.js`             | XLSX 异步导出（图片嵌入单元格）                       |
| `server/audit.js`              | 审计日志写入                                          |
| `server/storage.js`            | 图片落盘、读取、删除                                  |
| `server/util.js`               | HttpError、参数解析、IP、日期格式校验                 |
| `server/routes/auth.js`        | 登录/登出/当前用户/改密                               |
| `server/routes/projects.js`    | 采集端项目与"我的记录"                                |
| `server/routes/uploads.js`     | 图片上传与读取                                        |
| `server/routes/submissions.js` | 记录上传与详情                                        |
| `server/routes/admin.js`       | 后台全部管理接口                                      |
| `public/`                      | 登录页 + 采集端 PWA + 管理后台（原生 JS，无构建步骤） |
| `scripts/migrate.mjs`          | 独立建表 + 种子                                       |
| `scripts/smoke-test.mjs`       | API 验收（34 项）                                     |
| `scripts/e2e-ui.mjs`           | 浏览器验收（17 项，Puppeteer）                        |
| `deploy/deploy.sh`             | Debian 一键部署引导脚本                               |

### 0.2 三条铁律

1. **时间一律用 `VARCHAR(32)` 存 UTC ISO 字符串**（如 `2026-12-12T01:09:29.462Z`）。不用 `DATETIME`、不用 `TIMESTAMP`、不用 `NOW()`。理由：字典序即时间序，跨时区迁移零误差，比较运算可直接用字符串。
2. **序号分配必须在事务内、用 `LAST_INSERT_ID(last_no + 1)` 单语句原子自增**，禁止 `SELECT MAX(seq_no)+1`，禁止 `SELECT ... FOR UPDATE` 后计算。
3. **事务内的所有 SQL 必须用回调参数 `t` 执行**，不能用全局 `db`，否则语句会落到池里另一条连接上、脱离事务。

### 0.3 前端约定

- 原生 ES Module，**无打包、无框架、无构建步骤**，浏览器直接 `<script type="module">` 加载。
- 所有请求走 `public/common.js` 的 `api()` 封装；图片直链必须带鉴权参数。
- 不使用 cookie 存会话，token 存 `localStorage`，通过 `X-IG-Token` 头发送。

---

## 1. 产品定义

### 1.1 目标

现场资料收集系统。管理员在后台配置"项目 + 字段"，执行人用手机 PWA 在线/离线填写并上传，服务端分配项目内自增编号、存储带水印图片、按角色查询与导出 XLSX（图片嵌入单元格）。

四条核心能力：

1. 字段可后台自定义（8 类字段），新增收集任务不改代码。
2. PWA 可安装、可离线填写、联网自动上传。
3. 图片客户端拍/选、自动加水印、自动压缩。
4. 服务端提供配置、查询、软删除、异步导出、审计、权限控制。

### 1.2 角色与权限矩阵

角色只有三种，存 `users.role`：`admin`、`viewer`、`collector`。

| 能力                         | admin         | viewer                 | collector              |
|:---------------------------- |:-------------:|:----------------------:|:----------------------:|
| 创建/编辑/停用/删除/复制项目 | ✓             | ✗                      | ✗                      |
| 配置字段、分配项目权限       | ✓             | ✗                      | ✗                      |
| 查看项目列表                 | 全部项目      | 被授权项目             | 被授权项目             |
| 进入采集端填写并上传         | ✓（全部项目） | ✗                      | ✓（需 `collect` 权限） |
| 查询已上传记录               | 全部          | 被授权项目             | **仅自己提交的**       |
| 查看记录详情                 | 全部          | 被授权项目             | 仅自己                 |
| 删除/恢复/彻底删除记录       | ✓             | ✗                      | ✗                      |
| 导出 XLSX                    | ✓             | ✓（被授权且仅 `view`） | ✗                      |
| 用户与角色管理               | ✓             | ✗                      | ✗                      |
| 查看审计日志                 | ✓             | ✗                      | ✗                      |
| 修改系统配置                 | ✓             | ✗                      | ✗                      |

**项目级权限**存 `project_permissions.perm`，取值仅 `view` / `collect`，可同时拥有。
判定函数 `projectAccess(user, projectId)` 返回 `'manage' | 'collect' | 'view' | null`：

```
admin                                → 'manage'
存在 collect 权限                     → 'collect'（优先于 view）
仅存在 view 权限                      → 'view'
无记录                                → null
```

`canCollect(user, projectId)`：`admin` 恒 true；`collector` 需存在 `collect` 权限；`viewer` 恒 false。

### 1.3 术语

| 术语     | 含义                                         |
|:-------- |:-------------------------------------------- |
| 项目     | 一次收集任务，对应一张自定义字段的表         |
| 字段     | 表格列，8 类之一，有配置 JSON                |
| 记录     | 一行已上传数据，有项目内唯一 `seq_no`        |
| 草稿     | 仅存在于 PWA 本地 IndexedDB，服务端不可见    |
| 待上传   | 草稿状态之一，进入上传队列                   |
| 结构版本 | `projects.schema_version`，字段结构变化即 +1 |

---

## 2. 技术栈与硬约束

| 项         | 取值                                             | 说明                                              |
|:---------- |:------------------------------------------------ |:------------------------------------------------- |
| 运行时     | Node.js ≥ 20.6                                   | 低于此版本 `start.mjs` 直接退出                   |
| Web 框架   | Express 4                                        | 不用 Koa/Fastify/Nest                             |
| 数据库驱动 | `mysql2/promise`                                 | 必须用连接池，不用 ORM                            |
| 数据库     | MariaDB 10.6+ / 11.x                             | InnoDB，`utf8mb4_unicode_ci`                      |
| XLSX       | `exceljs`                                        | 图片用 `addImage` + `tl.col/tl.row` 锚定          |
| 图片处理   | `sharp`                                          | 仅导出时用于统一转 JPEG；**客户端压缩不用 sharp** |
| 前端       | 原生 ESM + IndexedDB + Service Worker            | 无构建                                            |
| 会话       | 64 位十六进制随机 token，存 `sessions` 表，30 天 | 不用 JWT                                          |

**必须声明的依赖**（`package.json`）：

```json
{
  "type": "module",
  "engines": { "node": ">=20.6" },
  "dependencies": { "express": "^4.22.0", "mysql2": "^3.26.6", "exceljs": "^4.4.0", "sharp": "^0.35.6" },
  "devDependencies": { "puppeteer-core": "^26.1.0" }
}
```

### 2.1 环境变量（全部可选，有默认值）

| 变量                                                                                | 默认                 | 用途                           |
|:----------------------------------------------------------------------------------- |:-------------------- |:------------------------------ |
| `PORT`                                                                              | `3000`               | HTTP 监听端口                  |
| `HOST`                                                                              | `0.0.0.0`            | 监听地址                       |
| `DB_HOST`                                                                           | `127.0.0.1`          | MariaDB 主机                   |
| `DB_PORT`                                                                           | `3306`               | 端口                           |
| `DB_USER`                                                                           | `infogather`         | 用户                           |
| `DB_PASSWORD`                                                                       | 空                   | 密码                           |
| `DB_NAME`                                                                           | `infogather`         | 库名                           |
| `DB_POOL`                                                                           | `10`                 | 池大小，限制在 2–50            |
| `INFO_DATA_DIR`                                                                     | `<项目根>/data`      | 数据目录（导出文件、初始凭据） |
| `INFO_UPLOAD_DIR`                                                                   | `<DATA_DIR>/uploads` | 图片目录（可独立挂盘）         |
| `INFO_EXPORT_DIR`                                                                   | `<DATA_DIR>/exports` | 导出文件目录                   |
| `ADMIN_PASSWORD` / `VIEWER_PASSWORD` / `COLLECTOR_PASSWORD` / `COLLECTOR2_PASSWORD` | 无（随机生成）       | 首次种子账号密码，需 ≥6 位     |

---

## 3. 数据库设计

### 3.1 通用约定

- 引擎 `InnoDB`，字符集 `utf8mb4`，排序规则 `utf8mb4_unicode_ci`。
- 主键自增统一 `INT UNSIGNED AUTO_INCREMENT`；日志类表用 `BIGINT UNSIGNED`。
- 所有时间列 `VARCHAR(32)`，存 UTC ISO 字符串，由应用侧 `new Date().toISOString()` 生成。
- JSON 一律存 `TEXT`，读写时 `JSON.stringify` / `JSON.parse`。
- 布尔值用 `TINYINT(1)`，存 0/1，读出为数字。
- 展示名与业务名分离：`submissions.executor_name` 冗余存姓名，避免联表。
- `sql_mode` 含 `STRICT_TRANS_TABLES`，超长字符串会报错而非截断，因此每个写入点都必须先按列宽截断/校验。

### 3.2 完整 DDL（`server/schema.sql`，必须逐字一致）

```sql
-- 用户
CREATE TABLE IF NOT EXISTS users (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT,
  username      VARCHAR(64)  NOT NULL,
  name          VARCHAR(64)  NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role          VARCHAR(16)  NOT NULL,
  status        VARCHAR(16)  NOT NULL DEFAULT 'active',
  created_at    VARCHAR(32)  NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_users_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 会话
CREATE TABLE IF NOT EXISTS sessions (
  token      CHAR(64)     NOT NULL,
  user_id    INT UNSIGNED NOT NULL,
  created_at VARCHAR(32)  NOT NULL,
  expires_at VARCHAR(32)  NOT NULL,
  PRIMARY KEY (token),
  KEY ix_sessions_user (user_id),
  KEY ix_sessions_exp (expires_at),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 项目
CREATE TABLE IF NOT EXISTS projects (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name           VARCHAR(120) NOT NULL,
  description    VARCHAR(1000) NULL,
  status         VARCHAR(16)  NOT NULL DEFAULT 'active',
  schema_version INT UNSIGNED NOT NULL DEFAULT 1,
  config         TEXT         NULL,
  created_by     INT UNSIGNED NULL,
  created_at     VARCHAR(32)  NOT NULL,
  updated_at     VARCHAR(32)  NOT NULL,
  deleted_at     VARCHAR(32)  NULL,
  PRIMARY KEY (id),
  KEY ix_projects_deleted (deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 字段
CREATE TABLE IF NOT EXISTS fields (
  id         INT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id INT UNSIGNED NOT NULL,
  name       VARCHAR(120) NOT NULL,
  type       VARCHAR(16)  NOT NULL,
  multi      TINYINT(1)   NOT NULL DEFAULT 0,
  required   TINYINT(1)   NOT NULL DEFAULT 0,
  sort       INT          NOT NULL DEFAULT 0,
  config     TEXT         NULL,
  PRIMARY KEY (id),
  KEY ix_fields_project (project_id, sort),
  CONSTRAINT fk_fields_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 项目授权
CREATE TABLE IF NOT EXISTS project_permissions (
  id         INT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id INT UNSIGNED NOT NULL,
  user_id    INT UNSIGNED NOT NULL,
  perm       VARCHAR(16)  NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_perm (project_id, user_id, perm),
  KEY ix_perm_user (user_id),
  CONSTRAINT fk_perm_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE,
  CONSTRAINT fk_perm_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 项目序号计数器（每项目一行）
CREATE TABLE IF NOT EXISTS project_seq (
  project_id INT UNSIGNED NOT NULL,
  last_no    INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id),
  CONSTRAINT fk_seq_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 记录
CREATE TABLE IF NOT EXISTS submissions (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id     INT UNSIGNED NOT NULL,
  executor_id    INT UNSIGNED NOT NULL,
  executor_name  VARCHAR(64)  NOT NULL,
  seq_no         INT UNSIGNED NOT NULL,
  status         VARCHAR(16)  NOT NULL DEFAULT 'uploaded',
  schema_version INT UNSIGNED NOT NULL,
  client_uuid    VARCHAR(64)  NULL,
  ip             VARCHAR(64)  NULL,
  uploaded_at    VARCHAR(32)  NOT NULL,
  deleted_at     VARCHAR(32)  NULL,
  deleted_by     INT UNSIGNED NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_sub_seq (project_id, seq_no),
  UNIQUE KEY ux_sub_client (project_id, client_uuid),
  KEY ix_sub_executor (executor_id),
  KEY ix_sub_uploaded (uploaded_at),
  KEY ix_sub_status (project_id, status),
  CONSTRAINT fk_sub_project FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 记录的字段值（每字段一行，值为 JSON）
CREATE TABLE IF NOT EXISTS submission_values (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  submission_id INT UNSIGNED NOT NULL,
  field_id      INT UNSIGNED NOT NULL,
  `value`       MEDIUMTEXT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY ux_val (submission_id, field_id),
  KEY ix_val_sub (submission_id),
  KEY ix_val_field (field_id),
  CONSTRAINT fk_val_sub FOREIGN KEY (submission_id) REFERENCES submissions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 图片资产
CREATE TABLE IF NOT EXISTS image_assets (
  id            VARCHAR(36)  NOT NULL,
  owner_id      INT UNSIGNED NOT NULL,
  submission_id INT UNSIGNED NULL,
  field_id      INT UNSIGNED NOT NULL,
  file_path     VARCHAR(255) NOT NULL,
  mime          VARCHAR(64)  NOT NULL,
  size          INT UNSIGNED NOT NULL,
  watermark     VARCHAR(1000) NULL,
  created_at    VARCHAR(32)  NOT NULL,
  PRIMARY KEY (id),
  KEY ix_img_sub (submission_id, field_id),
  KEY ix_img_owner (owner_id),
  CONSTRAINT fk_img_sub FOREIGN KEY (submission_id) REFERENCES submissions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 审计日志
CREATE TABLE IF NOT EXISTS audit_logs (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id     INT UNSIGNED NULL,
  username    VARCHAR(64)  NULL,
  action      VARCHAR(64)  NOT NULL,
  target_type VARCHAR(32)  NULL,
  target_id   VARCHAR(255) NULL,
  detail      TEXT         NULL,
  ip          VARCHAR(64)  NULL,
  result      VARCHAR(16)  NOT NULL DEFAULT 'ok',
  created_at  VARCHAR(32)  NOT NULL,
  PRIMARY KEY (id),
  KEY ix_audit_time (created_at),
  KEY ix_audit_action (action),
  KEY ix_audit_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 系统配置（键值，值为 JSON）
CREATE TABLE IF NOT EXISTS system_config (
  cfg_key   VARCHAR(64) NOT NULL,
  cfg_value TEXT        NOT NULL,
  PRIMARY KEY (cfg_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 导出任务
CREATE TABLE IF NOT EXISTS export_tasks (
  id           VARCHAR(36)  NOT NULL,
  project_id   INT UNSIGNED NOT NULL,
  user_id      INT UNSIGNED NOT NULL,
  username     VARCHAR(64)  NULL,
  status       VARCHAR(16)  NOT NULL DEFAULT 'pending',
  filters      TEXT         NULL,
  file_path    VARCHAR(255) NULL,
  file_name    VARCHAR(255) NULL,
  record_count INT UNSIGNED NOT NULL DEFAULT 0,
  image_count  INT UNSIGNED NOT NULL DEFAULT 0,
  error        VARCHAR(1000) NULL,
  created_at   VARCHAR(32)  NOT NULL,
  finished_at  VARCHAR(32)  NULL,
  expires_at   VARCHAR(32)  NULL,
  PRIMARY KEY (id),
  KEY ix_export_user (user_id, created_at),
  KEY ix_export_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

### 3.3 不变式（必须有测试覆盖）

| 编号 | 不变式                                                                                      |
|:---- |:------------------------------------------------------------------------------------------- |
| DB-1 | `(project_id, seq_no)` 唯一；序号从 1 开始连续递增；删除记录后不回收、不重排                |
| DB-2 | `(project_id, client_uuid)` 唯一；`client_uuid` 为 `NULL` 时不受约束（MySQL 允许多个 NULL） |
| DB-3 | `submissions.status` 只有 `uploaded` / `deleted` 两态；草稿不入库                           |
| DB-4 | `project_seq` 每个项目恰好一行，项目创建时同步插入 `last_no = 0`                            |
| DB-5 | `image_assets.submission_id` 为 `NULL` 表示草稿图（尚未绑定记录），非空表示已绑定           |
| DB-6 | 一张图片只能绑定一条记录（绑定后 `submission_id` 非空，上传时校验并拒绝复用）               |
| DB-7 | `fields` 中 `type='seq'` 最多 1 个、`type='executor'` 最多 1 个                             |
| DB-8 | 字段类型与单选/多选标识创建后不可修改                                                       |

### 3.4 初始化与种子

`initDb()` 流程：**连接重试（20 次 × 1s）→ 执行 schema → 种子数据**。

种子仅在 `users` 表为空时执行：

1. 创建 4 个账号：`admin`（系统管理员 / admin）、`viewer`（王查看 / viewer）、`collector`（李收集 / collector）、`collector2`（赵收集 / collector）。密码取对应环境变量，没有则 `crypto.randomBytes(9).toString('base64url')`。
2. 明文密码写入 `DATA_DIR/INITIAL_ACCOUNTS.txt`，文件权限 `0600`，格式 `姓名\t账号\t初始密码\t说明`。
3. 写入 5 项默认系统配置（见 4.11）。
4. 创建演示项目「设备巡检记录」，共 10 个字段、覆盖全部 8 类（编号、设备名称[text 必填]、设备类型[select 单选]、巡检项目[select 多选 必填]、是否正常[checkbox]、巡检说明[text 多行]、巡检照片[image 必填 最多3张 必须拍照]、巡检日期[date]、巡检时间[time]、执行人[executor]）。
5. 授权：`collector` 获得 `collect` + `view`，`viewer` 获得 `view`。

密码哈希：`scrypt$<salt>$<hash>`，`crypto.scryptSync(password, salt, 32)`，salt 为 16 字节 hex。校验用 `timingSafeEqual`。

---

## 4. 后端 API 契约

### 4.1 通用约定

**基础路径**：`/api`。所有接口返回 JSON（图片读取与文件下载除外）。

**鉴权**：token 按以下优先级提取，任一处命中即用：

1. 请求头 `X-IG-Token`
2. 查询参数 `ig_token`
3. 查询参数 `token`
4. 请求头 `Authorization: Bearer <token>`，**仅当 token 匹配 `^[0-9a-f]{64}$` 时才接受**（用于规避云网关注入的 `sit_` 内部令牌）

> 前端浏览器里 `<img src>` 无法带自定义头，因此图片直链统一用 `?ig_token=xxx`。

**统一错误响应**：

```json
{ "error": "人类可读的中文提示" }
```

带机器码时追加 `code` 字段。HTTP 状态码语义：`400` 参数错误 / `401` 未登录或会话过期 / `403` 无权限或账号停用 / `404` 不存在 / `409` 结构版本冲突 / `410` 下载链接过期 / `422` 校验失败或导出超限 / `500` 服务端错误。

**时间格式**：请求与响应一律 `2026-12-12T09:59:46.123Z`（UTC ISO，毫秒 3 位）。日期字段 `YYYY-MM-DD`，时间字段 `HH:mm`。

**分页**：`page` 从 1 开始；`pageSize` 默认 20、上限 200（审计日志默认 30）。

**幂等与状态码**：新建资源返回 `201`，异步任务返回 `202`，重复提交返回 `200` 且带 `duplicate: true`。

### 4.2 认证

| 方法 | 路径                 | 权限 | 说明                 |
|:---- |:-------------------- |:---- |:-------------------- |
| POST | `/api/auth/login`    | 公开 | 登录                 |
| POST | `/api/auth/logout`   | 登录 | 登出，删除当前 token |
| GET  | `/api/auth/me`       | 登录 | 当前用户             |
| POST | `/api/auth/password` | 登录 | 修改自己的密码       |

**POST /api/auth/login**

```json
// 请求
{ "username": "admin", "password": "xxxxxx" }
// 200 响应
{
  "token": "64位hex",
  "expires_at": "2027-01-11T01:00:00.000Z",
  "user": { "id": 1, "username": "admin", "name": "系统管理员", "role": "admin" }
}
```

规则：账号不存在或密码错误统一返回 `401 账号或密码错误`（不区分，防枚举）；`status != 'active'` 返回 `403 账号已停用`；成功与失败都写审计（`action='login'`，失败 `result='fail'`）。会话有效期 30 天。

**POST /api/auth/password**：`{old_password, new_password}`。原密码错误 `400`；新密码长度 < 6 → `400 新密码至少 6 位`。

### 4.3 采集端项目

| 方法 | 路径                       | 权限             | 说明                                                 |
|:---- |:-------------------------- |:---------------- |:---------------------------------------------------- |
| GET  | `/api/projects`            | 登录             | 我的项目列表（**含停用**，带字段结构），用于离线缓存 |
| GET  | `/api/projects/:id`        | 项目成员或 admin | 单项目详情                                           |
| GET  | `/api/projects/:id/schema` | 项目成员或 admin | 字段结构 + 版本号                                    |
| GET  | `/api/my/submissions`      | 登录             | 我在某项目下**自己**的已上传记录                     |

**GET /api/projects**

```json
{
  "projects": [{
    "id": 1, "name": "设备巡检记录", "description": "…",
    "status": "active",            // active | disabled
    "schema_version": 3,
    "config": { "watermark": { "template": "…", "position": "bottom-right", "opacity": 0.75, "fontSize": 28 } },
    "created_at": "…", "updated_at": "…",
    "fields": [ { "id": 1, "name": "编号", "type": "seq", "multi": false, "required": false, "sort": 0, "config": {} } ],
    "field_count": 10,
    "can_collect": true,
    "access": "collect"            // manage | collect | view | null
  }],
  "server_time": "2026-12-12T01:00:00.000Z"
}
```

排序：`ORDER BY (status='disabled'), id DESC`（启用的在前，停用的沉底）。admin 见全部未删除项目；其他角色只看有授权的。**已软删除项目不出现在任何列表**。

**GET /api/projects/:id/schema**

```json
{
  "project_id": 1, "name": "设备巡检记录", "status": "active",
  "schema_version": 3,
  "config": { "watermark": { … } },
  "fields": [ … ],
  "can_collect": true
}
```

**GET /api/my/submissions?project_id=N**

```json
{ "submissions": [ { "id": 12, "seq_no": 5, "uploaded_at": "…", "status": "uploaded", "values": { "2": "水泵", "3": ["温度","压力"] } } ] }
```

只返回 `status='uploaded'` 且 `executor_id = 当前用户` 的记录，按 `seq_no DESC`。`values` 的键是**字段 id 的字符串形式**，值是原始 JSON 值。

### 4.4 图片

| 方法 | 路径                      | 权限                                | 说明                 |
|:---- |:------------------------- |:----------------------------------- |:-------------------- |
| POST | `/api/uploads?field_id=N` | admin / collector 且有 collect 权限 | 上传一张已加水印的图 |
| GET  | `/api/images/:id`         | 见下方规则                          | 读取图片二进制       |

**POST /api/uploads**

- Body 是**原始二进制**（不是 multipart），`Content-Type` 任意，客户端已压缩并打水印。
- 可选 `watermark` 查询参数：JSON 字符串 `{"summary":"…"}` 或纯文本，落库到 `image_assets.watermark`。
- 校验：字段存在且 `type='image'`；有项目 collect 权限；缓冲区非空；大小 ≤ `upload_max_image_mb`（默认 10MB）；按魔数嗅探，仅接受 JPEG / PNG / WebP。

```json
// 201
{ "id": "uuid", "field_id": 7, "size": 183245, "mime": "image/jpeg", "url": "/api/images/uuid" }
```

落盘：文件名 `<uuid>.<jpg|png|webp>`，存 `INFO_UPLOAD_DIR`；库里 `file_path` **只存文件名**，不存绝对路径（便于换盘迁移）。此时 `submission_id` 为 `NULL`（草稿图）。

**GET /api/images/:id** 可见性判定：

1. admin 恒可见；
2. 草稿图（`submission_id IS NULL`）仅 `owner_id` 本人可见；
3. 已绑定图：记录必须 `status='uploaded'`；本人提交的可见；其他角色需有该项目 `view` 或 `manage` 权限。

响应带 `Cache-Control: private, max-age=3600`，文件不存在返回 `404 图片文件已丢失`。

### 4.5 记录上传与详情

| 方法 | 路径                   | 权限                                | 说明         |
|:---- |:---------------------- |:----------------------------------- |:------------ |
| POST | `/api/submissions`     | admin / collector 且有 collect 权限 | 上传一条记录 |
| GET  | `/api/submissions/:id` | 见规则                              | 记录详情     |

**POST /api/submissions**

```json
{
  "project_id": 1,
  "client_uuid": "草稿的 uuid，可选，≤64 字符",
  "schema_version": 3,
  "values": {
    "2": "水泵",
    "3": ["温度", "压力"],
    "4": true,
    "7": ["图片assetId1", "图片assetId2"],
    "8": "2026-12-12",
    "9": "09:30"
  },
  "executor_id": 5   // 仅 admin 可传，代选执行人
}
```

执行顺序（**必须严格按此顺序**，任一步失败即终止且不入库）：

1. `requireProject` 校验项目存在未删除。
2. `canCollect` 校验填写权限。
3. 若传了 `schema_version` 且 **大于**服务端版本 → `409 SCHEMA_OUTDATED`，响应体带 `server_schema_version`。
4. 取字段列表，`validateValues` 逐字段校验与清洗（见 5.4），有错 → `422 VALIDATION_FAILED`。
5. 图片归属校验：asset 必须存在、`owner_id` 是本人、`submission_id` 为空（未被占用）、`field_id` 与引用字段一致。
6. 确定执行人：默认当前用户；admin 传 `executor_id` 时校验该用户存在且 active。
7. `client_uuid` 幂等：已存在则直接返回 `200 {id, seq_no, uploaded_at, duplicate: true}`，**不分配新序号、不写审计**。
8. 事务外执行 `INSERT IGNORE INTO project_seq(project_id, last_no) VALUES(?,0)`（保证计数器行存在，且不在长事务里做间隙锁）。
9. 事务内分配序号、插记录、插全部字段值、绑定图片。
10. 写审计 `action='upload'`。
11. 返回 `201 {id, seq_no, uploaded_at, duplicate: false}`。

**重要**：项目 `status='disabled'` **不阻断上传**（对应"停用后已有草稿仍可上传"），新建入口由前端禁用。

**GET /api/submissions/:id** 响应：

```json
{
  "id": 12, "project_id": 1, "seq_no": 5,
  "executor_id": 3, "executor_name": "李收集",
  "uploaded_at": "…", "schema_version": 3,
  "fields": [ … ],
  "values": { "2": "水泵" },
  "images": [ { "id": "uuid", "field_id": 7, "mime": "image/jpeg", "size": 183245, "watermark": "…", "url": "/api/images/uuid" } ]
}
```

`status` 必须为 `uploaded`（已删记录返回 `404 记录不存在或已删除`）。collector 只能看自己的，viewer 需 `view` 权限。

### 4.6 后台 · 项目与字段

以下全部挂在 `/api/admin`，**路由组统一先过 `requireAuth`**。

| 方法   | 路径                                  | 权限           | 说明                   |
|:------ |:------------------------------------- |:-------------- |:---------------------- |
| GET    | `/api/admin/projects`                 | admin / viewer | 项目列表（带统计）     |
| GET    | `/api/admin/projects/:id`             | 有该项目权限   | 项目详情 + 字段 + 成员 |
| POST   | `/api/admin/projects`                 | admin          | 创建项目               |
| PUT    | `/api/admin/projects/:id`             | admin          | 更新项目/字段          |
| DELETE | `/api/admin/projects/:id`             | admin          | 软删除项目             |
| POST   | `/api/admin/projects/:id/duplicate`   | admin          | 复制项目结构           |
| GET    | `/api/admin/projects/:id/permissions` | admin          | 读授权成员             |
| PUT    | `/api/admin/projects/:id/permissions` | admin          | 覆盖式写授权成员       |

**GET /api/admin/projects** 每项：

```json
{
  "id": 1, "name": "…", "description": "…", "status": "active",
  "schema_version": 3, "config": {…},
  "created_at": "…", "updated_at": "…",
  "field_count": 10, "submission_count": 42, "member_count": 2
}
```

`submission_count` 只统计 `status='uploaded'`；`member_count` 统计 `COUNT(DISTINCT user_id)`。

**POST /api/admin/projects** 请求：

```json
{
  "name": "设备巡检记录",
  "description": "…",
  "status": "active",
  "fields": [
    { "name": "设备名称", "type": "text", "required": true, "sort": 1, "config": { "multiline": false, "maxLength": 60, "placeholder": "请输入设备名称", "default": "" } },
    { "name": "巡检项目", "type": "select", "multi": true, "required": true, "sort": 3, "config": { "options": ["温度","压力"], "default": [] } }
  ]
}
```

校验规则：

- 项目名 1–60 字必填；简介 ≤500 字。
- `fields` 至少 1 个。
- `seq` 类型最多 1 个，`executor` 类型最多 1 个。
- 每个字段的名称 1–50 字；`type` 必须是 8 类之一。
- 创建时 `schema_version = 1`，`project.config.watermark` 取系统默认水印配置。
- 同步插入 `project_seq(last_no=0)`。
- 响应 `201 { "id": 1 }`。

**PUT /api/admin/projects/:id** 语义（部分更新，`undefined` 表示不改）：

- 不传 `fields` → 只更新 `name/description/status/config`，**不动结构版本**。
- 传 `fields` → 全量覆盖字段集合。带 `id` 的视为更新（**只允许改 `name / required / sort / config`**），不带 `id` 的视为新增，缺失的 `id` 视为删除。
- 更新时若 `type` 与原字段不同 → `400 字段「X」类型创建后不可修改`。
- select 字段若 `multi` 与原值不同 → `400 选择列「X」的单选/多选在创建时已固定，不可修改`。
- 删除字段前检查 `submission_values` 是否有引用，有 → `400 字段「X」已有数据，不能删除`。
- **结构版本递增条件**：对字段集合做规范化快照（`name/type/multi/required/sort/config`，按 `sort` 再按 `name` 排序）后序列化比对，仅当快照变化才 `schema_version + 1`。
- 响应：项目统计对象 + `fields`。

**DELETE /api/admin/projects/:id**：软删除，`deleted_at = now`、`status='disabled'`，写审计 `project_delete`。不删记录、不删图片。响应 `{ "ok": true }`。

**POST /api/admin/projects/:id/duplicate**：复制名称（加「 副本」后缀）、简介、全部字段，`status='active'`，新项目 `schema_version=1`，**不复制记录、不复制授权**。响应 `201 { "id": 新项目id }`。

**PUT /api/admin/projects/:id/permissions** 请求：

```json
{ "members": [ { "user_id": 3, "perms": ["collect", "view"] }, { "user_id": 2, "perms": ["view"] } ] }
```

语义：**先删除该项目全部授权，再按请求重建**（同一事务内）。`perms` 只接受 `view` / `collect`，其它值忽略；`viewer` 角色即使传 `collect` 也忽略（查看者不能收集）。不存在的 `user_id` 跳过。响应 `{ "ok": true }`。

### 4.7 后台 · 用户

| 方法   | 路径                   | 权限  | 说明                  |
|:------ |:---------------------- |:----- |:--------------------- |
| GET    | `/api/admin/users`     | admin | 用户列表              |
| POST   | `/api/admin/users`     | admin | 新建用户              |
| PUT    | `/api/admin/users/:id` | admin | 改姓名/角色/状态/密码 |
| DELETE | `/api/admin/users/:id` | admin | 停用用户（软）        |

- 新建：`username` 1–32 必填且唯一（重复 `400 账号已存在`）；`name` 1–32 必填；`password` ≥6；`role` ∈ {admin, viewer, collector}。响应 `201 {id}`。
- 修改：`name/role/status/password` 都是可选。传 `password` 会同时**清空该用户全部会话**。`status='disabled'` 也会清空会话。
- **自保护**：不能把当前登录账号降级为非 admin 或停用 → `400 不能降级或停用当前登录的管理员账号`；`DELETE` 自己 → `400 不能停用当前登录账号`。
- 删除是软停用（`status='disabled'`），不物理删行（保留历史记录的执行人信息）。

### 4.8 后台 · 记录查询与删除

| 方法   | 路径                                 | 权限                       | 说明                 |
|:------ |:------------------------------------ |:-------------------------- |:-------------------- |
| GET    | `/api/admin/submissions`             | admin / viewer / collector | 分页查询             |
| GET    | `/api/admin/submissions/:id`         | 同上（带限制）             | 详情（含已删除标记） |
| POST   | `/api/admin/submissions/delete`      | admin                      | 批量软删除           |
| POST   | `/api/admin/submissions/:id/restore` | admin                      | 恢复                 |
| DELETE | `/api/admin/submissions/:id/purge`   | admin                      | 彻底删除             |

**GET /api/admin/submissions** 查询参数：

| 参数                | 类型              | 说明                                                          |
|:------------------- |:----------------- |:------------------------------------------------------------- |
| `project_id`        | 必填              | 项目 id                                                       |
| `include_deleted`   | `1`               | 为 `1` 时包含 `status='deleted'`；默认只看 `uploaded`         |
| `executor_id`       | int               | 按执行人筛选；**collector 角色会强制覆盖为自己的 id**         |
| `from` / `to`       | string            | 上传时间范围（ISO 字符串比较）                                |
| `seq`               | int               | 按编号精确匹配                                                |
| `q`                 | string            | 关键字，匹配执行人姓名、编号、**全部字段值**                  |
| `field_filters`     | JSON 字符串或对象 | 字段级筛选，形如 `{"7":"关键字"}`，含义为"该字段值包含关键字" |
| `page` / `pageSize` | int               | 默认 1 / 20，`pageSize` ≤ 200                                 |

关键字与字段筛选均实现为 `LIKE '%kw%'`。**必须对 `%`、`_`、`\` 做转义并显式 `ESCAPE '\\'`**，否则 MySQL 会把 `\` 当转义符导致搜不到（SQLite 下无此问题，是换库后的已知陷阱）。

响应：

```json
{
  "total": 128, "page": 1, "pageSize": 20,
  "fields": [ … ],
  "project": { "id": 1, "name": "…", "status": "active" },
  "rows": [ { "id": 12, "seq_no": 5, "executor_name": "李收集", "uploaded_at": "…", "status": "uploaded", "values": {…}, "images": [ … ] } ]
}
```

排序：`ORDER BY seq_no DESC`。`rows` 通过批量水合（一次查全部 `submission_values` + `image_assets`，禁止 N+1）。

**POST /api/admin/submissions/delete**：`{ "ids": [1,2,3] }`。逐条执行 `UPDATE … SET status='deleted', deleted_at=?, deleted_by=? WHERE id=? AND status='uploaded'`（同一事务），累加实际影响行数。响应 `{ "ok": true, "deleted": 2 }`。**已删除的 id 再删不会报错，只是不计入 deleted**。

**POST /api/admin/submissions/:id/restore**：`status='uploaded'`，清空 `deleted_at` / `deleted_by`。不校验原状态。

**DELETE /api/admin/submissions/:id/purge**：必须先软删除，否则 `400 请先软删除后再彻底删除`。事务内删除图片文件（磁盘）、`image_assets`、`submission_values`、`submissions`。**不回收 `seq_no`**。

### 4.9 后台 · 导出

| 方法 | 路径                             | 权限                                  | 说明                                           |
|:---- |:-------------------------------- |:------------------------------------- |:---------------------------------------------- |
| POST | `/api/admin/export`              | admin / viewer（viewer 需 view 权限） | 创建导出任务                                   |
| GET  | `/api/admin/exports`             | 登录                                  | 最近 50 个任务（admin 看全部，其他人看自己的） |
| GET  | `/api/admin/export/:id`          | 任务所有者或 admin                    | 查任务状态                                     |
| GET  | `/api/admin/export/:id/download` | 任务所有者或 admin                    | 下载 XLSX                                      |

**POST /api/admin/export**

```json
{ "project_id": 1, "filters": { "executor_id": 3, "from": "2026-12-01", "to": "2026-12-31", "q": "水泵", "field_filters": {"7":"温度"} } }
```

流程：

1. 校验项目访问权限（viewer 必须是 `view`）。
2. 读配置 `export_max_records`（默认 500）、`export_max_images`（默认 2000）。
3. 用与列表**完全相同的查询构造器**统计 `records` 与 `images`。
4. `records === 0` → `400 当前筛选条件下没有可导出的记录`。
5. 超限 → `422`：

```json
{ "error": "本次导出 800 条记录 / 3200 张图片，超出上限（500 条 / 2000 张），请缩小筛选范围后分批导出",
  "code": "EXPORT_LIMIT", "record_count": 800, "image_count": 3200, "max_records": 500, "max_images": 2000 }
```

6. 插入 `export_tasks(status='pending')`，`expires_at = now + export_link_hours`。
7. `setImmediate` 异步启动 `runExportTask`（**不阻塞响应**），响应 `202 { "id": "uuid", "status": "pending", "record_count": 800, "image_count": 3200 }`。

**任务状态机**：`pending → running → done | failed`。前端每 1200ms 轮询一次 `GET /api/admin/export/:id`，直到 `done`/`failed`。

**任务对象**（对外）：

```json
{
  "id": "uuid", "project_id": 1, "username": "admin", "status": "done",
  "record_count": 42, "image_count": 88, "error": null,
  "created_at": "…", "finished_at": "…", "expires_at": "…",
  "expired": false,
  "download_url": "/api/admin/export/uuid/download"
}
```

`download_url` 仅在 `status='done'` 且未过期时非空。

**下载**：`status!=='done'` → `400 导出尚未完成`；已过期 → `410 下载链接已过期` 并写失败审计。文件名用 `Content-Disposition: attachment` 返回 `file_name`。

### 4.10 后台 · 配置、审计、统计

| 方法 | 路径                | 权限  | 说明               |
|:---- |:------------------- |:----- |:------------------ |
| GET  | `/api/admin/config` | admin | 读全部配置         |
| PUT  | `/api/admin/config` | admin | 改配置（部分更新） |
| GET  | `/api/admin/audit`  | admin | 审计日志分页       |
| GET  | `/api/admin/stats`  | 登录  | 概览统计           |
| GET  | `/api/health`       | 公开  | 健康检查           |

**PUT /api/admin/config** 只接受以下键，其它键**静默忽略**：

| 键                    | 取值约束                                                                                                                             | 默认 |
|:--------------------- |:------------------------------------------------------------------------------------------------------------------------------------ |:---- |
| `export_max_records`  | 整数 1–100000                                                                                                                        | 500  |
| `export_max_images`   | 整数 1–500000                                                                                                                        | 2000 |
| `export_link_hours`   | 整数 1–168                                                                                                                           | 24   |
| `upload_max_image_mb` | 整数 1–50                                                                                                                            | 10   |
| `watermark`           | 对象：`template` 非空 ≤300 字；`position` ∈ {`top-left`,`top-right`,`bottom-left`,`bottom-right`}；`opacity` 0.1–1；`fontSize` 10–80 | 见下 |

默认水印：

```json
{ "template": "{执行人} | {拍摄时间}", "position": "bottom-right", "opacity": 0.75, "fontSize": 28 }
```

**水印只保留人员与时间**（V3.2.1 起）。项目名、记录编号、字段名一律不写进默认模板 ——
水印的作用是证明"谁在什么时候拍的"，把业务信息印在照片上会随图片外泄。
模板变量机制仍保留（`项目名称`/`记录编号`/`字段名称` 仍可用），后台按需自行修改。

响应始终返回**合并后的全量配置** `{ "config": { … } }`。

**GET /api/admin/audit** 参数：`action` / `user` / `from` / `to` / `page` / `pageSize`（默认 30，≤200）。`user` 同时匹配 `username LIKE %x%` 或 `username = x`。响应 `{ total, page, pageSize, logs }`，按 `id DESC`。

**GET /api/admin/stats** 响应：

```json
{ "projects": 3, "active_projects": 2, "submissions": 128, "today_submissions": 6, "users": 5 }
```

`today_submissions` 的"今日"按 **UTC 日界**（`nowISO().slice(0,10) + 'T00:00:00.000Z'`）。若业务需要本地日界，按 5.8 修正。

**GET /api/health**：`{ "ok": true, "db": "up", "time": "…" }`；DB 不通返回 `503 { "ok": false, "db": "down", "error": "…" }`。

### 4.11 审计动作字典（必须全覆盖）

| action               | 触发点                     | target_type   |
|:-------------------- |:-------------------------- |:------------- |
| `login`              | 登录成功/失败              | user          |
| `upload`             | 记录上传成功               | submission    |
| `project_create`     | 创建项目                   | project       |
| `project_update`     | 更新项目/字段              | project       |
| `project_delete`     | 软删除项目                 | project       |
| `project_duplicate`  | 复制项目                   | project       |
| `permission_update`  | 覆盖项目授权               | project       |
| `user_create`        | 新建用户                   | user          |
| `user_update`        | 修改用户                   | user          |
| `user_disable`       | 停用用户                   | user          |
| `submission_delete`  | 批量软删除                 | submission    |
| `submission_restore` | 恢复记录                   | submission    |
| `submission_purge`   | 彻底删除                   | submission    |
| `export_create`      | 创建导出任务               | export_task   |
| `export_download`    | 下载导出文件（含过期失败） | export_task   |
| `config_update`      | 修改系统配置               | system_config |

审计写入**必须吞掉异常**（日志失败不能影响业务），仅打印错误。

---

## 5. 核心业务算法（必须逐条实现）

### 5.1 序号分配（最关键的一段）

要求：项目内从 1 开始、并发唯一、不跳号、回滚不占号、删除不回收。

```js
// 事务外：保证计数器行存在（单独自动提交，避免长事务里的间隙锁死锁）
await db.prepare('INSERT IGNORE INTO project_seq(project_id, last_no) VALUES(?, 0)').run(projectId);

// 事务内：单语句原子自增
const saved = await tx(async (t) => {
  const upd = await t.prepare(
    'UPDATE project_seq SET last_no = LAST_INSERT_ID(last_no + 1) WHERE project_id = ?'
  ).run(projectId);
  if (!upd.changes) throw new HttpError(500, '序号计数器缺失');

  // LAST_INSERT_ID() 是连接级函数，必须在同一事务连接上取值
  const { next_no } = await t.prepare('SELECT LAST_INSERT_ID() AS next_no').get();

  const info = await t.prepare(
    `INSERT INTO submissions(project_id, executor_id, executor_name, seq_no, status, schema_version, client_uuid, ip, uploaded_at)
     VALUES(?,?,?,?,'uploaded',?,?,?,?)`
  ).run(projectId, executorId, executorName, Number(next_no), project.schema_version, clientUuid, clientIp(req), uploadedAt);

  // 写全部字段值（seq 字段写序号本身，executor 字段写姓名）
  // 绑定图片：UPDATE image_assets SET submission_id=? WHERE id=?
  return { id: Number(info.lastInsertRowid), seq_no: Number(next_no) };
});
```

**禁止的写法**：`SELECT MAX(seq_no)+1`、`SELECT last_no ... FOR UPDATE` 后再 `UPDATE ... SET last_no = 计算值`（后者会因 InnoDB 锁升级产生死锁）。

**必须内置死锁重试**：捕获 `ER_LOCK_DEADLOCK` / `ER_LOCK_WAIT_TIMEOUT`，整个事务回滚后重试最多 4 次，退避 `20ms * attempt + random(0..40ms)`。

**为什么回滚不跳号**：`last_no` 的更新在同一事务里，事务回滚时自增一并回滚，`LAST_INSERT_ID()` 也是连接级状态，回滚后不会留下空洞。

### 5.2 幂等（`client_uuid`）

客户端每条草稿生成一个 UUID 并固定保存，重试上传时复用。

- 服务端在**分配序号之前**查询 `(project_id, client_uuid)`，命中则直接返回已有序号，`duplicate: true`，状态码 `200`。
- 库层 `UNIQUE KEY ux_sub_client (project_id, client_uuid)` 兜底；`NULL` 不受唯一约束（未传 uuid 的调用可重复提交）。
- 空字符串按 `null` 处理（`body.client_uuid ? ... : null`），避免第二次上传空串撞唯一键。

### 5.3 结构版本（`schema_version`）

- 项目创建时 = `1`。
- 字段集合的"结构快照"变化时 +1。快照为每个字段的 `{name, type, multi, required, sort, config}`，按 `sort` 再按 `name` 排序后 `JSON.stringify` 比对。
- 只改项目名、简介、状态、水印配置 → **不**递增。
- 采集端上传时携带本地缓存的结构版本；若 `本地版本 > 服务端版本` → `409 SCHEMA_OUTDATED`（说明服务端被回滚或客户端异常）。
- `本地版本 < 服务端版本` 不阻断上传：字段校验以**服务端当前字段**为准，缺必填会得到 422，前端提示"请同步最新字段"。

### 5.4 字段校验与清洗（`validateValues`）

对每个字段按类型处理，返回 `{ clean, assets, errors }`。`errors[i] = { field_id, field_name, message }`。**任何错误都不入库**。

| 类型          | 清洗与校验                                                                                                                                                                                                               |
|:------------- |:------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `seq`         | 忽略传入值，`clean = null`；写库时替换为分配到的 `seq_no`                                                                                                                                                                |
| `executor`    | 忽略传入值，`clean = null`；写库时替换为 `executor_name`                                                                                                                                                                 |
| `checkbox`    | 缺省或 `''` → 取 `config.default`；布尔直取；数字 `!== 0`；字符串在 `['true','1','是','yes','on']`（忽略大小写）中为 true。结果恒为 boolean                                                                              |
| `select` 单选 | 空 → `config.default`（无默认则 `null`）；非空转 string；**必须存在于 `config.options`**，否则 `选项不合法：X` 且置 null；`required && null` → `请选择一项`                                                              |
| `select` 多选 | 统一成数组、过滤空值、转 string；空且 `config.default` 存在 → 用默认；**每项都必须在 options 内**，非法项一次性报 `选项不合法：a、b`；`required && 空` → `请至少选择一项`；结果**去重**                                  |
| `text`        | 缺省 → `config.default ?? ''`；非 `multiline` 时把 `\r\n` 折叠为单空格；长度 > `config.maxLength` → `文字长度超过 N 字`；`required` 且去空白后为空 → `X为必填项`                                                         |
| `image`       | 统一成 assetId 字符串数组；长度 > `maxImages` → `最多上传 N 张图片`；`required && 空` → `请至少上传一张图片`；**数组内重复** → `图片重复提交`；每个 assetId 还会在路由层做归属校验                                       |
| `date`        | 空且 `config.defaultToday` → 设为**本地日期（UTC+8）**；空且必填 → `请选择日期`；非空必须匹配 `^\d{4}-\d{2}-\d{2}$` 且是合法日历日，否则 `日期格式应为 YYYY-MM-DD`；`min/max` 用字符串比较，越界报 `日期不能早于/晚于 X` |
| `time`        | 空且 `config.defaultNow` → **本地时间（UTC+8）** `HH:mm`；格式必须 `^([01]\d                                                                                                                                             |

**已知实现取舍**：`date/time` 的 `config.allowModify=false` 只约束前端可编辑性，服务端不拦截（管理员代填场景需要）。`config` 里 `min > max` 不做交叉校验。

### 5.5 权限判定顺序（每个接口必须一致）

```
1. requireAuth           → 无 token / 会话过期 / 账号停用 → 401 / 403
2. requireRole(...)      → 角色不符 → 403
3. projectAccess         → 返回 null → 403 未授权访问该项目
4. 角色附加约束：
   collector  → 强制 executor_id = 自己（查询）/ 拒绝查看他人记录（详情）
   viewer     → 只读，且导出需 access === 'view'
```

collector 的"强制自己"必须发生在**构造 SQL 参数阶段**，不能依赖前端传参。

### 5.6 软删除

| 对象 | 操作     | 效果                                                                                     |
|:---- |:-------- |:---------------------------------------------------------------------------------------- |
| 记录 | 软删除   | `status='deleted'`、`deleted_at`、`deleted_by`；默认查询不可见；`include_deleted=1` 可见 |
| 记录 | 恢复     | `status='uploaded'`，清空删除标记                                                        |
| 记录 | 彻底删除 | 先软删再物理删，同时删磁盘文件；序号不回收                                               |
| 项目 | 软删除   | `projects.deleted_at` + `status='disabled'`；所有列表消失；记录与图片保留                |
| 用户 | 软停用   | `status='disabled'` 并清空会话；行保留（记录里的执行人姓名仍有意义）                     |

### 5.7 导出上限

- 上限值**只由服务端配置决定**，前端不硬编码（前端可读配置做提示，但最终判定在服务端）。
- 统计口径必须与列表查询一致，避免"列表 499 条、导出报 501"。
- 超限不静默截断，明确报 `EXPORT_LIMIT` 并回传实际数量与上限，引导分批。

### 5.8 时区规则（统一按 UTC+8）

- 存库时间：UTC ISO。
- 字段默认值（`defaultToday` / `defaultNow`）：**UTC+8 的当日/当前时刻**，实现方式为 `new Date(Date.now() + 480*60000).toISOString().slice(...)`。
- 展示：前端把 UTC 转本地时间显示。
- 统计"今日"：现有实现用 UTC 日界，**新实现建议改为 UTC+8 日界**（`nowISO().slice(0,10)` 改为本地日期后再拼 `T00:00:00.000+08:00` 的等价 UTC 值）。

---

## 6. 字段类型规格

### 6.1 类型清单

| type       | 中文名     | `multi` 含义 | 存储值（`submission_values.value` 的 JSON） |
|:---------- |:---------- |:------------ |:------------------------------------------- |
| `seq`      | 编号列     | 恒 0         | `number`，如 `5`                            |
| `checkbox` | 勾选列     | 恒 0         | `boolean`                                   |
| `select`   | 选择列     | 1 = 多选     | 单选 `string \| null`；多选 `string[]`      |
| `text`     | 文字输入列 | 恒 0         | `string`                                    |
| `image`    | 图片列     | 恒 0         | `string[]`（assetId 数组，按拍摄顺序）      |
| `date`     | 日期列     | 恒 0         | `string`，`YYYY-MM-DD` 或 `''`              |
| `time`     | 时间列     | 恒 0         | `string`，`HH:mm` 或 `''`                   |
| `executor` | 执行人列   | 恒 0         | `string`（姓名）                            |
| `matrix`   | 矩阵列     | 恒 0         | `Array<{ row: string, cells: Record<string, any> }>`，见 6.4 |

### 6.2 配置项（`config` JSON）与默认值

| type       | 配置项           | 约束                                                                    | 默认          |
|:---------- |:---------------- |:----------------------------------------------------------------------- |:------------- |
| `seq`      | —                | 无配置（提交时强制清空）                                                | `{}`          |
| `checkbox` | `default`        | boolean                                                                 | `false`       |
| `select`   | `options`        | 字符串数组，去重，**至少 1 项**，否则 `400 选择列「X」至少需要一个选项` | `[]`          |
|            | `default`        | 单选：必须 ∈ options；多选：字符串数组，过滤掉非法项                    | `null` / `[]` |
| `text`     | `multiline`      | boolean                                                                 | `false`       |
|            | `maxLength`      | 整数 1–5000                                                             | `200`         |
|            | `placeholder`    | ≤100 字                                                                 | `''`          |
|            | `default`        | 截断到 maxLength                                                        | `''`          |
| `image`    | `maxImages`      | 整数 1–20                                                               | `1`           |
|            | `requireCamera`  | boolean，强制用相机（前端加 `capture`）                                 | `false`       |
|            | `allowAlbum`     | boolean，默认 true；**不能与 requireCamera 同时为 false**               | `true`        |
| `date`     | `defaultToday`   | boolean                                                                 | `true`        |
|            | `allowModify`    | boolean                                                                 | `true`        |
|            | `min` / `max`    | `YYYY-MM-DD` 或 `''`（非法值静默清空）                                  | `''`          |
| `time`     | `defaultNow`     | boolean                                                                 | `true`        |
|            | `allowModify`    | boolean                                                                 | `true`        |
|            | `min` / `max`    | `HH:mm` 或 `''`                                                         | `''`          |
| `executor` | `allowAdminPick` | boolean，允许管理员在采集端代选其他执行人                               | `false`       |
| `matrix`   | `rowLabel`       | 行维度名称，1–20 字（如"楼层"）                                         | `'行'`        |
|            | `rows`           | 固定行标签数组，去重、每个 ≤20 字、最多 50 项                           | `[]`          |
|            | `allowAddRow`    | boolean，采集端可追加非固定行；缺省按 `true` 处理（后台保存时总会显式落库） | `true`        |
|            | `minRows`        | 整数 1–50；`allowAddRow=false` 时必须 ≤ `rows.length`                   | `1`           |
|            | `maxRows`        | 整数 1–50，须 ≥ `minRows` 且 ≥ `rows.length`                            | `rows.length` 与 20 取较大者，上限 50 |
|            | `requireAllRows` | boolean，`true` 时固定行必须全部填写                                    | `false`       |
|            | `columns`        | 子列数组，1–12 个，见 6.4                                               | `[]`          |

### 6.3 字段编辑约束（后台）

- 名称 1–50 字，必填。
- `seq` 与 `executor` 各最多 1 个（项目内）。
- **类型不可改**；`select` 的 `multi` 不可改。违者 400，提示"新建字段并迁移数据"。
- 有数据的字段不可删除（400）。
- 排序用整数 `sort`，升序；相同 `sort` 再按 `id` 升序。
- 编号列的序号规则**固定**：项目内自增、无前缀、无位数配置、创建后不可配。
- `matrix` 子列的 `type` 创建后锁定（改则 400）；`key` 一旦生成不可变（旧数据按 key 存值）。

### 6.4 矩阵列（行 × 列）

**适用场景**：一次记录多行同构数据，例如一栋楼 5 个楼层，每层记录层高、面积、租户、联系人、电话。

**结构**

```jsonc
{
  "name": "楼层明细", "type": "matrix",
  "config": {
    "rowLabel": "楼层",
    "rows": ["1F", "2F", "3F", "4F", "5F"],
    "allowAddRow": true, "minRows": 1, "maxRows": 20, "requireAllRows": false,
    "columns": [
      { "key": "h",    "name": "层高", "type": "number", "required": true, "unit": "m",  "decimals": 2 },
      { "key": "area", "name": "面积", "type": "number", "required": true, "unit": "㎡" },
      { "key": "tenant", "name": "租户", "type": "text", "maxLength": 30 }
    ]
  }
}
```

**值**：`[{ "row": "1F", "cells": { "h": 4.2, "area": 860, "tenant": "甲公司" } }, …]`

**子列规格**

| 子列 `type` | 扩展配置 | 校验 / 取值 |
|:----------- |:-------- |:---- |
| `seq`       | —        | **服务端回填**行号（1 起），客户端值忽略，不参与必填 |
| `number`    | `unit`、`decimals`(0–6)、`min`、`max` | 非数字或越界报错，提示定位到「行 · 列」 |
| `text`      | `maxLength`(1–2000) | 超长截断前先报错 |
| `select`    | `options`(≥1) | 值必须在选项内 |
| `multiselect` | `options`(≥1) | 值为字符串数组，逐项校验选项合法性并去重 |
| `date`      | —        | `YYYY-MM-DD` |
| `image`     | `maxImages`(1–9)、`requireCamera`、`allowAlbum` | 值为 asset id 数组；上限内、不可重复、资产须属本人且未被占用 |
| `executor`  | —        | **服务端回填**本次提交的执行人姓名，客户端值忽略，不参与必填 |

`key` 必须匹配 `^[A-Za-z0-9_]{1,16}$` 且项目内唯一；不合法时后台自动分配 `c1..cN`。

**关键语义（前后端必须一致）**

1. **整行全空 = 该行未填**，直接跳过，不校验该行的必填列 —— 否则"先录 2 层、明天再补 3 层"永远无法提交。
2. `requireAllRows=true` 时，`rows` 里每个固定行都必须有值（按行标签判存在性）。
3. 行标签在同一记录内不可重复（400，提示重复的行）。
4. 有效行数（非空行）必须落在 `[minRows, maxRows]`。
5. 追加行（不在 `rows` 内）仅在 `allowAddRow=true` 时允许；行标签仍受 `rowLabel` 命名与 ≤20 字约束。
6. 一个格子只报第一条错误（格式错就不再叠加"必填"，避免同格两条提示）。
7. **空数组算"没填"**：`[]` 与 `null`/`''` 同等对待（否则空的多选/图片列会绕过必填）。
8. `seq` / `executor` 由 `POST /submissions` 在落库前回填，且**不作为"这一行有内容"的依据** —— 客户端伪造这两个值不会让空行变成有效行。
9. 矩阵图片上传走 `POST /uploads?field_id=<矩阵字段>&col=<子列 key>`；`col` 缺失或指向非图片子列一律 400。

---

## 7. 采集端 PWA 规格

### 7.1 页面与路由（hash 路由）

| 路由                         | 页面       | 说明                                            |
|:---------------------------- |:---------- |:----------------------------------------------- |
| `#/`                         | 项目列表   | 卡片式：名称、简介、字段数、待上传数、状态徽标  |
| `#/p/:pid`                   | 项目详情   | 项目信息 + 草稿列表 + 已上传记录列表 + 新增入口 |
| `#/p/:pid/new`               | 新建记录   | 动态表单                                        |
| `#/p/:pid/edit/:draftId`     | 编辑草稿   | 同一套表单                                      |
| `#/p/:pid/rec/:submissionId` | 已上传记录 | **只读**，显示编号、执行人、图片大图            |

`/pwa/` 为入口页（`start_url`）。顶部 appbar 有标题、返回、用户菜单（角色名/切换后台/退出）。

### 7.2 IndexedDB 模型

库名 `infogather-pwa`，版本 `1`。

| 对象仓库   | keyPath | 索引                   | 内容                                                                         |
|:---------- |:------- |:---------------------- |:---------------------------------------------------------------------------- |
| `projects` | `id`    | —                      | 服务端 `/api/projects` 的项目对象（含 `fields`、`schema_version`、`status`） |
| `drafts`   | `id`    | `project_id`、`status` | 本地草稿                                                                     |
| `uploaded` | `id`    | `project_id`           | 已上传记录的本地缓存（用于离线查看，含 `fields_snapshot`）                   |
| `meta`     | `key`   | —                      | 杂项键值（如最后同步时间）                                                   |

**草稿对象结构**：

```js
{
  id: "<uuid>",                     // 草稿主键
  client_uuid: "<uuid>",            // 上传幂等键，创建时固定，永不变
  project_id: 1,
  project_name: "设备巡检记录",
  schema_version: 3,                // 保存时的项目结构版本
  values: { "2": "水泵", "7": [ { blob: Blob, text: "水印文案", shotAt: "ISO", remoteId?: "assetId" } ] },
  status: "draft" | "queued" | "uploading" | "failed",
  error: "失败原因",                 // 仅 failed 时有值
  created_at: 1733900000000,        // 毫秒时间戳（注意：与库表不同，本地用 number）
  updated_at: 1733900000000,
  fields_snapshot: [ ... ],         // 保存时的完整字段定义，供离线渲染
}
```

**图片项结构**（`values[imageFieldId]` 的数组元素）：`{ blob, text, shotAt, remoteId? }`。`remoteId` 一旦拿到就持久化，失败重试时跳过重复上传——这是"重试不产生重复图片"的关键。

**写入必须等事务 `oncomplete` 再 resolve**，否则关闭/刷新会导致数据未落盘。

### 7.3 Service Worker

缓存名 `infogather-shell-v1`，预缓存清单：

```
/pwa/  /pwa/app.js  /pwa/app.css  /pwa/form.js  /pwa/idb.js  /pwa/watermark.js
/shared.css  /common.js  /manifest.webmanifest
/icons/icon-192.png  /icons/icon-512.png  /favicon.png
```

策略：

| 请求类型              | 策略                                                                                             |
|:--------------------- |:------------------------------------------------------------------------------------------------ |
| 非 GET                | 直接放行（不拦截）                                                                               |
| 跨域                  | 放行                                                                                             |
| `/api/*`              | **只走网络**；失败时返回 `503 {"error":"离线状态，接口不可用"}`，离线数据由页面从 IndexedDB 兜底 |
| `mode === 'navigate'` | 网络优先，失败回退缓存的 `/pwa/`                                                                 |
| 其它静态资源          | stale-while-revalidate（先返回缓存，后台更新）                                                   |

安装时 `skipWaiting()`，激活时清掉旧版本缓存并 `clients.claim()`。

### 7.4 图片处理（客户端，`watermark.js`）

```js
const MAX_EDGE = 1600;              // 长边上限
const TARGET_BYTES = 2 * 1024 * 1024; // 目标 ≤2MB
```

处理流程：

1. 解码原图，按 `min(1, 1600 / max(w,h))` 等比缩放。
2. 白底填充后绘制原图（避免透明 PNG 变黑）。
3. 渲染水印文案：模板变量替换 → 按 `|` 或换行切分为多行 → 绘到 canvas。
4. JPEG 压缩三级降质：`0.82 → 0.62 → 0.45`；仍超 2MB 则按 `sqrt(TARGET/size)` 再缩尺寸，质量 `0.7`。
5. 返回 `{ blob, width, height, text, shotAt }`。

**水印模板变量**（`{名称}` 形式）：`执行人`、`拍摄时间` 为默认模板使用的两项；`项目名称`、`记录编号`、`字段名称` 仍可用（模板机制保留），但**默认模板不含它们** —— 水印只保留人员与时间。模板中变量为空时该段被移除（并清理多余 `|`）。

**水印绘制**：

- 字号 `fontSize * max(width/1080, 0.55)`，下限 14px。
- 位置：`bottom-right`（默认）/ `bottom-left` / `top-left` / `top-right`，边距为宽高的 3.5% / 4.5%。
- 半透明深色圆角底 `rgba(10,14,26,0.62)`，文字白色带阴影。
- 透明度钳制在 `0.1–1`。
- **绝不含定位/GPS 信息**。

**采集方式**：图片字段两个入口——"拍照"用 `<input type="file" accept="image/*" capture="environment">`；"相册"用不带 `capture` 的同类 input。由字段配置 `requireCamera` / `allowAlbum` 决定显示哪个。

### 7.5 上传队列与状态机

草稿状态流转：

```
draft ──(点上传/加入队列)──> queued ──(开始)──> uploading ──成功──> 删除本地草稿，写入 uploaded 缓存
                                   ↑                    │
                                   └──(409 结构过期)────┤
                                                        └──失败──> failed ──(重试)──> queued
```

规则：

- **自动上传**：每 **45s** 检查一次，条件为 `navigator.onLine && !document.hidden && 存在 status==='queued'`。iOS Safari 不支持后台同步，必须靠这个前台定时器（这是设计要求，不是妥协）。
- **手动上传**：项目页"立即上传"、列表页"全部上传"。
- **批量中断**：连续失败 2 条就停止本轮，避免无意义刷请求。
- **离线**：`!navigator.onLine` 时上传请求直接置 `queued` 并提示"联网后会自动上传"。
- **401**：清会话并跳登录页，草稿保留。
- **409**：置回 `queued` 并提示"项目结构已更新，请先同步"。
- **其它错误**：`failed` + 记录 `error` 文案，用户可重试。
- **上传成功后**：从 `drafts` 删除，写入 `uploaded` 缓存（含 `fields_snapshot`），刷新路由显示服务器分配的正式编号。

**单条上传的原子步骤**（顺序不可调）：

1. 取项目当前 `fields`；离线则用 `draft.fields_snapshot`。
2. 逐图片字段：已有 `remoteId` 直接用；否则 `POST /api/uploads?field_id=N`（原始二进制），拿到 id 后**立即回写草稿**。
3. `POST /api/submissions`，body 含 `project_id / client_uuid / schema_version / values`。
4. 成功 → 迁移草稿到 `uploaded`；失败 → 按 7.5 状态机处理。

### 7.6 采集端交互规则

| 规则       | 要求                                                                                |
|:---------- |:----------------------------------------------------------------------------------- |
| 自动保存   | 表单变更后 **600ms 防抖**写入 IndexedDB；状态提示"自动保存/已保存 HH:mm"            |
| 关闭不丢   | 刷新、杀进程后重新打开，草稿仍在                                                    |
| 编号显示   | 离线/未上传时固定显示"待分配"；上传成功后显示真实序号                               |
| 已上传只读 | 无编辑、无删除入口；需更正由管理员在后台处理                                        |
| 草稿删除   | 二次确认；仅删本地数据                                                              |
| 待上传可见 | 页面顶部横幅"有 N 条草稿待上传 + 立即上传"                                          |
| 停用项目   | 卡片标"已停用"；项目页"新增记录"禁用；**已有草稿仍可编辑并上传**                    |
| 结构过期   | 编辑页顶部提示"项目结构已更新至 vN，请检查新增/变更的必填项后再上传"                |
| 离线提示   | 顶部网络条显示"离线"；项目卡片可见（来自缓存）                                      |
| 必填校验   | 提交前本地校验，未通过时滚动并高亮第一个错误字段，同时展示服务端 422 的字段定位信息 |
| 我的记录   | 仅当前用户的已上传记录，无他人入口                                                  |
| 弹层关闭   | 账号面板等弹层只能点面板内按钮关闭；**点遮罩不关闭**（见 8.0）                       |
| 401 处理   | 任意请求 401 → 清 localStorage、跳 `/`                                              |

---

## 8. 管理后台规格

### 8.0 弹层交互约定（前后台一致）

| 规则 | 要求 |
|:--- |:--- |
| 关闭入口 | 弹层**只能**由面板内的按钮（「保存」「取消」等）、右上角「关闭」、键盘 `Esc` 关闭 |
| 点遮罩 | **不关闭**，也不做"点击外部关闭"的提示；避免误触丢失已填内容 |
| 覆盖范围 | 后台「编辑项目」「记录详情」「编辑用户」、`confirmDialog` 二次确认；采集端「账号」面板 |
| 回归用例 | `e2e-ui.mjs`：点遮罩不会关闭抽屉 / 点遮罩不会关闭确认框 |

### 8.1 页面清单与角色可见性

左侧导航固定 6 项，按角色过滤；访问无权页面自动跳转（collector/viewer → 数据管理）。

| key         | 标题                | 可见角色                            |
|:----------- |:------------------- |:----------------------------------- |
| `dashboard` | 概览                | admin                               |
| `projects`  | 项目管理            | admin（可编辑）、viewer（只读浏览） |
| `data`      | 数据管理 / 我的记录 | 全部（collector 显示"我的记录"）    |
| `users`     | 用户与权限          | admin                               |
| `config`    | 系统设置            | admin                               |
| `audit`     | 审计日志            | admin                               |

### 8.2 各页功能

**概览（dashboard）**

- 统计卡：项目数、启用项目数、记录总数、今日记录、活跃用户数（`GET /admin/stats`）。
- 项目概览列表 + 最近审计动态。

**项目管理（projects）**

- 项目卡片/表格：名称、简介、字段数、记录数、成员数、状态、结构版本。
- 操作：新建、编辑（弹出字段编辑器）、复制、停用/启用（编辑面板内改状态）、软删除（二次确认）。
- **字段编辑器**（`admin-projects.js`）：
  - 可增删字段、拖/填排序、改名、改必填。
  - 按类型渲染不同的配置表单（选项列表增删、图片张数、文字最大长度、日期范围等）。
  - 已存在字段的"类型"和"单选/多选"锁定为只读。
  - 已有数据的字段"删除"按钮禁用并提示。
  - 保存时整包提交 `PUT /admin/projects/:id`（含完整 `fields` 数组）。

**数据管理（data）**

- 选择项目 → 列表（分页，默认 20 条/页）。
- 筛选：关键字、编号、执行人、上传起止日期、字段级筛选、是否包含已删除。
- 行内：编号、执行人、上传时间、各字段摘要、状态徽标。
- 点击行 → 详情抽屉/页：全部字段值 + 图片网格（点击看大图与水印）。
- admin：勾选批量软删除（二次确认）、恢复、彻底删除。
- admin/viewer：`⤓ 导出 XLSX`（携带当前全部筛选条件）。
- collector：无删除、无导出入口，列表强制只有自己。

**用户与权限（users）**

- 用户表：账号、姓名、角色、状态、创建时间。
- 新建用户、改姓名/角色、停用（软）、重置密码。
- 新建与编辑共用同一抽屉，由「是否传入用户对象」区分：**新建**时账号可输入、无状态项、密码为「初始密码（必填，≥6 位）」；**编辑**时账号只读（创建后不可改）、多出「状态」下拉、密码为「重置密码（留空不改）」。判断依据必须是「带合法 `id` 的用户对象」，不得以事件对象或其它 truthy 值判定，否则会出现「新建被当成编辑、保存报用户不存在」。
- 项目授权：选项目 → 勾选成员 → 勾 `view` / `collect` → 覆盖式保存。

**系统设置（config）**

- 单次导出最大记录数、最大图片数、下载链接有效期、单张图片大小上限。
- 水印默认值：模板文本、位置、透明度、字号。

**审计日志（audit）**

- 按动作类型、用户名、时间范围筛选，分页 30 条。
- 展示：时间、操作人、动作（中文标签）、对象、结果、IP、详情 JSON。
- 只读，不可删改。

### 8.3 登录页

- 账号 + 密码，回车提交。
- 登录成功按角色跳转：admin → `/admin/`，viewer → `/admin/#data`，collector → `/pwa/`。
- 失败提示"账号或密码错误"；账号停用提示"账号已停用"。

---

## 9. XLSX 导出实现规格

### 9.1 列结构

工作表名 `记录`。

**无矩阵列时**：单行表头，冻结首行（`ySplit: 1`），启用 `autoFilter`。

**含矩阵列时**：两级表头，冻结前两行（`ySplit: 2`），**不启用** `autoFilter`（两行表头会让筛选错位）。

- 第 1 行：矩阵字段名写在组首列，横向合并覆盖「行标签列 + 全部子列」；非矩阵字段纵向合并第 1–2 行。
- 第 2 行：矩阵组的第一个叶子列写 `rowLabel`（如"楼层"），其后按子列写 `名称(单位)`。
- 叶子列宽度：行标签列 12；编号子列 8；数字子列 11；执行人子列 12；多选子列 20；其它子列 13–18；图片子列按「该列最多张数」的排布反算（口径同 9.4）。

列顺序：

1. 若项目**没有** `seq` 字段 → 补一列"编号"（`meta:seq`，宽 12）。
2. 按字段 `sort` 升序输出全部字段列：
   - `seq` 字段的表头固定写"编号"，值取 `seq_no`；
   - `executor` 字段的表头固定写"执行人"，值取 `executor_name`；
   - `matrix` 字段展开成「行标签列 + N 个子列」；
   - 其它字段用字段名。
   - 列宽：图片列 44；多行文本 36；其它 18。
3. 若项目**没有** `executor` 字段 → 补一列"执行人"（宽 14）。
4. 最后一列"上传时间"（宽 21），格式 `YYYY-MM-DD HH:mm:ss`（由 ISO 字符串去 `T`、截 19 位）。

**矩阵行展开**：一条记录占 `span` 行，`span = max(该批记录中各矩阵的有效行数, 1)`。

- 每行填对应矩阵的第 i 行（`row` → 行标签列，`cells` → 各子列）；行数不足的留空。
- 矩阵子列取值：`seq` → `i+1`（数字）、`multiselect` → `、` 连接、`image` → 留空（图片嵌入）、`executor` → 单元格值，缺省回落到记录执行人。
- 非矩阵列（含编号、执行人、上传时间）在 `span` 行内**纵向合并**并只写一次值；图片列不合并（每行都要留出图片高度）。
- 矩阵图片子列**按展开后的行锚定**：第 i 行的图片嵌在第 `r0+i` 行，行高按该行图片实际排布单独计算，不影响其它展开行。

### 9.2 单元格值

| 字段类型      | 单元格文本                |
|:------------- |:------------------------- |
| `checkbox`    | `是` / `否`               |
| `select` 多选 | 用 `、` 连接              |
| `select` 单选 | 原值                      |
| `image`       | **留空**（图片本身嵌入）  |
| `matrix`      | 每个叶子列单独取值（行标签列写 `row`，子列写 `cells[key]`） |
| 其它          | 原值字符串；`null` → 空串 |

**上传时间列**必须放在最后一列（即使项目里有日期字段），因为它是元数据。

### 9.3 表头样式

- 字体：加粗 11px，白色 `FFFFFFFF`。
- 填充：纯色 `FF2F5AF3`（品牌蓝）。
- 对齐：水平居中、垂直居中；行高 26。

### 9.4 图片嵌入（核心难点）

**嵌入分辨率与显示尺寸解耦**：嵌入图长边上限 `1200px`（约为单张显示的 8 倍），显示边长由布局算法定（目标 `150px`），这样用户放大/打印时不会立刻看到马赛克。

归一化：`sharp` 读取 → `rotate()`（修正 EXIF 方向）→ `resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })` → `jpeg({ quality: 85, mozjpeg: true, chromaSubsampling: '4:4:4' })`。`withoutEnlargement` 防止把小图放大成假高分；`4:4:4` 让小图上的红/蓝色边不发糊。**统一转 JPEG** 再做嵌入，避免 PNG/WebP 体积失控；同一 asset 按 assetId 缓存，一条导出任务内只归一化一次。

若 `sharp` 不可用：JPEG/PNG 用原文件，**WebP 直接跳过**（宁缺不坏）。

布局算法（同一单元格多图横向/网格排列）：

```js
const IMG_PAD_PX = 6, IMG_GAP_PX = 6;
const IMG_TARGET_PX = 150;     // 单张期望显示边长
const IMG_MIN_PX = 64;         // 允许压到的下限，压不下就减列数
const IMG_MAX_COL_PX = 1400;   // 单列内容宽上限（Excel 列宽上限 255 字符 ≈ 1790px）
const IMG_MAX_ROW_PX = 520;    // 单行内容高上限（Excel 行高上限 409pt ≈ 545px）

// 枚举 perRow，取评分最高的排布（放大 size、少留白）
const size = Math.min(
  IMG_TARGET_PX,
  Math.floor((IMG_MAX_COL_PX - IMG_PAD_PX * 2 - IMG_GAP_PX * (perRow - 1)) / perRow / ratioW),
  Math.floor((IMG_MAX_ROW_PX - IMG_PAD_PX * 2 - IMG_GAP_PX * (rows - 1)) / rows),
);
if (size < IMG_MIN_PX) continue;   // 该排布不可行

// 每张图：tl 用小数偏移（像素 ÷ 列宽/行高），ext 定显示尺寸
ws.addImage(imageId, {
  tl: { col: colIdx + xPx / boxW, row: rowIdx + yPx / c.size },
  ext: { width: w, height: h },
  editAs: 'oneCell',                                  // 缩放/排序时跟随单元格
});
```

要点：

- `tl.col` / `tl.row` 支持小数，用像素偏移除以列宽/行高换算，才能让多图不重叠。
- `editAs: 'oneCell'` 必填，否则 Excel 里拖列宽图片会乱跑。
- 单元格本身设置水平/垂直居中，文本留空，只承载图片。
- 图片数量计入任务 `image_count`，用于上限校验与任务信息。

### 9.5 文件与生命周期

- 磁盘路径：`INFO_EXPORT_DIR/<taskId>.xlsx`。
- 下载文件名：`{项目名}_{YYYY-MM-DD}_{taskId前8位}.xlsx`（项目名需保持原始中文）。
- 有效期：`export_link_hours`（默认 24h），过期返回 410。
- 生成成功：写 `status='done'`、`record_count`、`image_count`、`finished_at`、`expires_at`，清空 `error`。
- 生成失败：`status='failed'` + `error`（截断到 1000 字符），**不抛给客户端**（任务已 202 返回）。
- 导出目录不做自动清理（运维层面定期清理，见 11.5）。

---

## 10. 非功能要求

| 类别     | 要求                                                                     |
|:-------- |:------------------------------------------------------------------------ |
| 兼容性   | Android Chrome、iOS Safari（15+）；PWA 可安装到主屏幕；竖屏优先          |
| 响应式   | 采集端单列布局，触控目标 ≥44px；后台最小 1280px 可用                     |
| 离线     | 应用壳可离线打开；项目结构与草稿离线可用；离线填写、联网自动上传         |
| 性能     | 项目列表首屏 < 2s（4G）；列表分页；图片客户端压缩后 ≤2MB                 |
| 并发     | 10 路并发上传不产生重号/死锁（内置重试）；连接池 10                      |
| 安全     | 全站 HTTPS（PWA 硬性要求）；接口一律鉴权；图片按权限读；密码 scrypt 加盐 |
| 数据     | 软删除保留可恢复；序号不回收；导出任务可追溯；审计全留痕                 |
| 可用性   | 上传失败有明确原因与重试；删除/停用/彻底删除均二次确认                   |
| 可维护性 | `migrate` 幂等；服务启动时自动建表；健康检查端点                         |
| 日志     | 关键路径 `console` 输出；审计入库；导出任务成败可查                      |

**并发与事务**：MySQL 隔离级别 `REPEATABLE-READ`。所有多语句写操作包在 `tx()` 里；死锁自动重试；**禁止在事务内做无索引的大范围扫描**。

**编码**：所有源文件 UTF-8；SQL 字符串用参数占位符 `?`，**禁止拼接**（`LIKE` 的值也要作为参数传，用 `CONCAT('%', ?, '%')` 或应用侧拼好后传参）。

---

## 11. 部署规格（Debian + nginx + systemd）

### 11.1 部署脚本交互项（`deploy/deploy.sh`）

脚本为交互式引导，同时支持环境变量注入（便于无人值守）。重复执行时从已有 `.env` 读回默认值。

| 提示                     | 变量                | 默认                  |
|:------------------------ |:------------------- |:--------------------- |
| 访问域名（无域名填 `_`） | `SERVER_NAME`       | `_`                   |
| 网站程序路径             | `APP_DIR`           | `/opt/infogather`     |
| 数据目录（导出/凭据）    | `INFO_DATA_DIR`     | `/var/lib/infogather` |
| 图片文件目录             | `INFO_UPLOAD_DIR`   | `<数据目录>/uploads`  |
| Node 监听端口            | `APP_PORT`          | `3000`                |
| 数据库主机               | `DB_HOST`           | `127.0.0.1`           |
| 数据库端口               | `DB_PORT`           | `3306`                |
| 数据库名                 | `DB_NAME`           | `infogather`          |
| 数据库用户               | `DB_USER`           | `infogather`          |
| 数据库密码               | `DB_PASSWORD`       | 留空自动生成          |
| MariaDB 管理员用户       | `DB_ADMIN_USER`     | `root`                |
| MariaDB 管理员密码       | `DB_ADMIN_PASSWORD` | 交互输入              |
| 管理员初始密码           | `ADMIN_PASSWORD`    | 留空自动生成          |
| 是否配置 Nginx           | `SETUP_NGINX`       | `1`                   |
| 是否申请 HTTPS 证书      | `ENABLE_TLS`        | 有域名时询问          |
| 是否创建测试库           | `CREATE_TEST_DB`    | `1`                   |

参数限制：密码字符集限 `[A-Za-z0-9._@%+!~-]`（避免 shell 引号与 SQL 转义问题）；`--check` 为试运行，只打印计划不落盘。

### 11.2 脚本执行步骤（顺序不可调）

1. 前置检查：root 权限、`node -v ≥ 20.6`、`nginx`/`mariadb` 是否存在、端口占用。
2. 创建系统用户 `infogather`（`--system --shell /usr/sbin/nologin`）。
3. 建目录：`APP_DIR`（属主应用用户）、`INFO_DATA_DIR`、`INFO_UPLOAD_DIR`、`INFO_EXPORT_DIR`，权限 `750`（数据目录 `700`）。
4. 复制代码（优先 `rsync`，无则 `tar`），排除 `node_modules/.git/data`。
5. `npm ci --omit=dev`（用官方 registry）。
6. 写 `.env`（`chmod 600`），含全部数据库与路径变量。
7. 用管理员账号建库、建用户、授权（`utf8mb4_unicode_ci`），可选建测试库并授权。
8. 执行迁移（`node scripts/migrate.mjs`），生成初始账号密码到 `INITIAL_ACCOUNTS.txt`（600）。
9. 写 systemd unit 并 `daemon-reload`、`enable`、`restart`。
10. 写 nginx site 并 `nginx -t` 校验、`reload`。
11. 健康检查：轮询 `http://127.0.0.1:PORT/api/health` 30 次（**用 Node fetch，不用 curl**，避免 curl 未安装）。
12. 可选 certbot 申请证书并改跳转。

### 11.3 systemd unit

```ini
[Unit]
Description=InfoGather 资料收集系统
After=network-online.target mariadb.service
Wants=network-online.target

[Service]
Type=simple
User=infogather
Group=infogather
WorkingDirectory=/opt/infogather
EnvironmentFile=/opt/infogather/.env
ExecStart=/usr/bin/node start.mjs
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

服务名用应用用户名命名（`infogather.service`），便于多实例并存。

### 11.4 nginx 站点配置（关键项，缺一不可）

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name example.com;

    client_max_body_size 16m;        # 默认 1m 会导致图片上传 413
    proxy_connect_timeout 10s;
    proxy_read_timeout 300s;         # 导出任务/大查询
    proxy_send_timeout 300s;

    # Service Worker 必须不缓存，否则升级后用户一直跑旧版
    location = /sw.js {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;   # 审计需要真实 IP
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

应用侧必须 `app.set('trust proxy', true)`，且 `clientIp()` 优先读 `X-Forwarded-For` 第一段。

### 11.5 运维要点

| 项           | 要求                                                                                                     |
|:------------ |:-------------------------------------------------------------------------------------------------------- |
| HTTPS        | **必须启用**。Service Worker、相机、PWA 安装都要求安全上下文；仅 `localhost` 例外                        |
| 备份         | `mysqldump --single-transaction` 备份库 + 打包 `INFO_UPLOAD_DIR`；两者必须同批次，否则记录与图片不一致   |
| 导出清理     | 定期删除 `INFO_EXPORT_DIR` 中超过 `export_link_hours` 的文件                                             |
| 日志         | `journalctl -u infogather -f`；审计日志在库内，用后台查看                                                |
| 升级         | 替换代码 → `npm ci --omit=dev` → `systemctl restart infogather`；schema 为幂等 DDL，新增列需手写 `ALTER` |
| 数据库字符集 | 库、表、列三级都必须是 `utf8mb4` + `utf8mb4_unicode_ci`                                                  |

---

## 12. 验收清单（必须可自动执行）

分两组：API 级 **34 项**（脚本自动跑）+ **2 项**补充（并发、幂等，建议合并进脚本）、浏览器级 **17 项**。全部通过才算交付。

### 12.1 API 验收（用独立测试库，禁止跑生产库）

脚本须自行：建临时数据目录、清空独立测试库（API 用 `infogather_test`，UI 用 `infogather_ui_test`，可用 `TEST_DB_NAME` 覆盖）、随机端口启动服务、轮询 `/api/health`、从 `INITIAL_ACCOUNTS.txt` 读取初始密码登录。**测试库名与生产库同名时必须直接报错退出**，防止误清生产数据。

| #   | 检查项                                       | 预期                                                       |
|:--- |:-------------------------------------------- |:---------------------------------------------------------- |
| 1   | admin / viewer / collector 三类角色登录      | 均 200，返回 token 与 role                                 |
| 2   | 管理员创建含 8 类字段的项目                  | 201                                                        |
| 3   | 收集员 `/api/projects` 能看到该项目          | 含该项目，`field_count` 正确                               |
| 4   | `/api/projects/:id/schema` 字段名与后台一致  | 名称、类型、`multi`、`required` 全一致                     |
| 5   | 选择列的 `multi` 标识正确                    | 单选 false、多选 true                                      |
| 6   | 必填字段缺失上传                             | 422 + `code=VALIDATION_FAILED` + `errors[0].field_id` 定位 |
| 7   | 正常上传                                     | 201，`seq_no=1`                                            |
| 8   | 同一图片 asset 被第二条记录复用              | 400                                                        |
| 9   | 第二条记录                                   | `seq_no=2`                                                 |
| 10  | 管理员软删除记录                             | `deleted=1`                                                |
| 11  | 删除后新建记录                               | `seq_no=3`（不回收）                                       |
| 12  | `include_deleted=1` 查询                     | 能看到已删除记录且 `status='deleted'`                      |
| 13  | viewer 查询被授权项目                        | 200                                                        |
| 14  | viewer 删除记录                              | 403                                                        |
| 15  | viewer 修改项目配置                          | 403                                                        |
| 16  | collector 查询记录列表                       | 只返回自己提交的                                           |
| 17  | collector 读他人记录详情                     | 403                                                        |
| 18  | 未授权项目在 `/api/projects` 中不可见        | 列表不含该项目                                             |
| 19  | 未授权直接调 `/api/projects/:id/schema`      | 403                                                        |
| 20  | 停用项目                                     | 200                                                        |
| 21  | 停用项目仍在采集端列表且 `status='disabled'` | 是                                                         |
| 22  | 停用后已有草稿上传                           | 201（不阻断）                                              |
| 23  | 停用项目后台查询                             | 正常                                                       |
| 24  | 字段变更后 `schema_version` 递增             | 从 1 到 2                                                  |
| 25  | 改字段类型                                   | 400                                                        |
| 26  | 创建导出任务                                 | 202 + `status='pending'`                                   |
| 27  | 轮询至任务完成                               | `status='done'`                                            |
| 28  | 下载 XLSX                                    | 200，`Content-Type` 为 xlsx                                |
| 29  | 表头含 编号/执行人/上传时间                  | 是                                                         |
| 30  | 图片以图片形式嵌入单元格                     | 解析 xlsx 后 `media` 数量与记录图片数一致                  |
| 31  | 行高适配图片                                 | 图片行高 > 24                                              |
| 32  | 超上限导出                                   | 422 + `code=EXPORT_LIMIT`                                  |
| 33  | 改导出上限配置后生效                         | 新上限被应用                                               |
| 34  | 审计日志覆盖 登录/配置/上传/删除/导出        | 对应 action 均存在                                         |
| 35  | 并发 10 路同时上传                           | 全部 201，`seq_no` 连续且唯一                              |
| 36  | 同一 `client_uuid` 重复上传                  | 第二次 200 + `duplicate=true` + 同 `seq_no`                |

### 12.2 浏览器验收（Puppeteer，移动端视口）

| #   | 检查项                    | 预期                         |
|:--- |:------------------------- |:---------------------------- |
| 1   | collector 登录采集端      | 看到被授权项目卡片           |
| 2   | 进入表单                  | 8 类字段全部渲染             |
| 3   | 离线填写                  | 编号显示"待分配"             |
| 4   | 水印文案含执行人          | 是                           |
| 5   | 水印文案含拍摄时间        | 是                           |
| 6   | 水印**不含**项目名/编号/字段名 | 均无对应字样             |
| 7   | 水印**不含**定位信息      | 无 GPS/经纬度字样            |
| 8   | 刷新/关闭重开             | 草稿仍在                     |
| 9   | 删除草稿                  | 有二次确认，确认后消失       |
| 10  | 上传成功                  | 界面显示服务器分配的正式编号 |
| 11  | 已上传记录                | 无编辑/删除入口（只读）      |
| 12  | 记录详情                  | 显示执行人                   |
| 13  | 项目停用                  | 卡片标"已停用"               |
| 14  | 停用后新增入口            | 禁用                         |
| 15  | 停用后仍可查看待上传/草稿 | 是                           |
| 16  | 全程控制台                | 无脚本错误                   |

### 12.3 手工抽查（不可自动化）

- 真机 iPhone Safari 添加到主屏幕后离线打开。
- 真机 Android Chrome 拍照 → 水印位置正确、方向正确。
- 用 Excel / WPS / Numbers 打开导出的 XLSX，图片不遮挡文字、列宽合理。
- nginx 反代后审计日志 IP 为真实客户端 IP（非 127.0.0.1）。

---

## 13. 明确不实现（禁止扩展）

| 项                       | 说明                                                            |
|:------------------------ |:--------------------------------------------------------------- |
| 外部业务单号             | 不用单独字段承载；需要就加一个 `text` 字段                      |
| 编号前缀/位数/自定义规则 | 序号固定项目内自增                                              |
| 草稿上云                 | 草稿只存在 IndexedDB，服务端不可见、不同步到其他设备            |
| 采集端编辑已上传记录     | 只读；更正走后台                                                |
| 记录字段值的修改（后台） | 后台只能删除/恢复/彻底删除，不能改值                            |
| 收集员导出               | 无入口、接口 403                                                |
| 图片 OCR / 人脸 / 定位   | 无。水印绝不含定位                                              |
| 多租户 / 组织架构        | 单实例单组织                                                    |
| 消息通知 / 邮件推送      | 导出完成靠前端轮询                                              |
| 字段类型动态扩展         | 固定 8 类                                                       |
| 记录版本历史             | 只有软删除标记，无历史快照                                      |
| 富文本 / 附件（非图片）  | 无                                                              |
| 前端框架 / 构建工具      | 原生 ESM，无 webpack/vite                                       |
| ORM                      | 原生 SQL + `mysql2`                                             |
| SQLite / MySQL 5.7       | 不支持，DDL 依赖 `utf8mb4_unicode_ci` 与 `LAST_INSERT_ID(expr)` |

**已知实现偏差（新实现应修正）**：

1. **`LIKE` 未转义**：搜索关键字含 `\` 时 MySQL 会当转义符，导致搜不到。修正：`WHERE x LIKE CONCAT('%', ?, '%') ESCAPE '\\'` 并在传参前把 `\`、`%`、`_` 转义。
2. **日期筛选 `to` 边界**：前端传 `YYYY-MM-DD` 时，`uploaded_at <= '2026-12-12'` 会漏掉当天全部记录（因为实际值是 `2026-12-12T...`）。修正：服务端把纯日期 `to` 补成 `T23:59:59.999Z`。
3. **`today_submissions` 按 UTC 日界**：北京时间 00:00–08:00 的记录会被算到前一天。修正：按 5.8 用 UTC+8 日界。
4. **`submissions.js` 顶部注释仍写 `SELECT ... FOR UPDATE`**：实现已改为 `LAST_INSERT_ID`，注释需同步。
5. **nginx 只生成 80 端口站点**：TLS 依赖 certbot 后置改写；离线环境需手工补 443 与证书。

---

## 附录 A：目录结构

```
infogather/
├── start.mjs
├── package.json
├── .env                          # 部署生成，600
├── server/
│   ├── index.js   db.js   schema.sql
│   ├── auth.js    fields.js   query.js
│   ├── export.js  audit.js    storage.js   util.js
│   └── routes/
│       ├── auth.js  projects.js  uploads.js  submissions.js  admin.js
├── public/
│   ├── index.html  login.js  common.js  shared.css  sw.js  manifest.webmanifest
│   ├── pwa/     index.html  app.js  app.css  form.js  idb.js  watermark.js
│   ├── admin/   index.html  admin.js  admin.css  admin-projects.js
│   └── icons/   icon-192.png  icon-512.png
├── scripts/
│   ├── migrate.mjs  gen-icons.mjs  smoke-test.mjs  e2e-ui.mjs
│   └── lib/testdb.mjs
├── deploy/deploy.sh
└── data/                         # 运行时：uploads/ exports/ INITIAL_ACCOUNTS.txt
```

## 附录 B：静态资源路由与前端约定

- `/` → 登录页 `public/index.html`
- `/pwa/` → 采集端；`/admin/` → 后台
- 静态资源 `express.static(PUBLIC, { extensions: ['html'] })`
- `sw.js`、`*.webmanifest`、`index.html` 响应头 `Cache-Control: no-cache`
- 安全响应头：`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`，禁用 `X-Powered-By`
- 请求体限制：JSON `4mb`；`/api/uploads` 用 `express.raw({ limit: '12mb' })`（大于 10MB 图片上限，留余量）
- token 存 `localStorage`，键名统一由 `common.js` 管理；`authQuery()` 返回 `token=…&ig_token=…` 供图片直链使用（兼容旧服务端与云网关）

## 附录 C：建议实施顺序（给 AI Agent）

1. `schema.sql` + `db.js`（池、门面、`tx`、迁移、种子）+ `/api/health`，先让服务能起、能连库。
2. 认证链路（`sessions` / `login` / `requireAuth` / `requireRole`）+ 登录页。
3. 项目与字段（`projects` / `fields` / `schema_version`）+ 后台字段编辑器。
4. 图片上传与存储（`uploads` / `storage.js` / 图片鉴权读）。
5. 记录上传（序号分配 + 校验 + 幂等）+ `my/submissions`。
6. 采集端 PWA（IndexedDB → 表单渲染 → 图片处理 → 上传队列 → Service Worker）。
7. 后台数据管理（查询构造器、水合、软删除/恢复/彻底删除）。
8. 导出（异步任务 + XLSX + 图片嵌入 + 上限）。
9. 审计、配置、统计。
10. `deploy.sh` + systemd + nginx + 两个验收脚本。

每完成一步跑对应验收项；第 5 步完成后必须补跑 10 路并发上传测试。

---

**文档结束**。本规格对应的实现已通过 API 34 项 + 2 项补充 + 浏览器 17 项验收。实现方如新增功能，须同步更新第 12 章验收清单与第 13 章边界说明；如发现规格与代码不一致，以"代码已验收通过的行为"为准并回写本文档。
