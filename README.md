# InfoGather · 资料收集系统

现场资料收集 PWA + 后台管理。收集员在手机浏览器打开即可填写表单、拍照（照片自动叠加水印、剔除定位信息）、离线暂存并自动补传；后台做项目管理、数据查询、批量导出（图片嵌入 Excel 单元格）。

数据库为 **MariaDB 10.6+ / 11.x**，前端无构建步骤（原生 ESM），可整站 install 到 PWA。

- 完整功能规格：`INFOGATHER-SPEC-v3.0.md`（13 章，含 DDL、API 契约、验收清单）
- 部署脚本：`deploy/deploy.sh`

## 技术栈

| 层 | 选型 |
| --- | --- |
| 运行时 | Node.js ≥ 20.6（实测 22.22.2） |
| Web 框架 | Express 4 |
| 数据库 | MariaDB 10.6+/11.x，`utf8mb4_unicode_ci`，InnoDB（不用 ORM，`mysql2/promise` 连接池） |
| 前端 | 原生 ESM + Service Worker + IndexedDB，无打包 |
| 导出 | ExcelJS（图片嵌入单元格）+ sharp（归一化方向，长边 1200px / JPEG q85 嵌入，显示 150px） |
| 测试 | 自研验收脚本 + Puppeteer（移动视口 390×844） |

## 目录结构

```
server/           后端
  schema.sql        12 张表的幂等 DDL
  db.js             连接池 / 语句门面 / 事务 / 迁移 / 种子
  auth.js           会话、登录、权限
  fields.js         字段定义解析与值校验（9 类字段，含矩阵列）
  query.js          列表与导出共用的查询构造器
  export.js         XLSX 生成（图片嵌入）
  routes/           auth / projects / submissions / uploads / admin
public/           前端
  pwa/              采集端（form.js 渲染表单，app.js 路由与上传队列，watermark.js 水印）
  admin/            后台（6 个页面）
  sw.js             Service Worker（api 只走网络、navigate 网络优先、静态 stale-while-revalidate）
scripts/          迁移、图标生成、验收脚本
deploy/deploy.sh  Debian 部署引导脚本
data/             运行时数据（uploads / exports / INITIAL_ACCOUNTS.txt），不入库
```

## 本地开发

```bash
npm install

# 1) 先建库（库与用户需自行创建，字符集必须 utf8mb4_unicode_ci）
# 2) 写入连接信息并建表 + 种子
DB_HOST=127.0.0.1 DB_PORT=3306 DB_NAME=infogather DB_USER=infogather DB_PASSWORD=你的密码 \
  ADMIN_PASSWORD='至少8位密码' node scripts/migrate.mjs

# 3) 启动（默认 3000 端口）
PORT=3000 npm start        # 等价 node start.mjs
```

首次运行会创建 4 个账号，密码取对应环境变量，未提供则随机生成并写入
`$INFO_DATA_DIR/INITIAL_ACCOUNTS.txt`（600）：

| 账号 | 角色 | 密码变量 |
| --- | --- | --- |
| admin | 管理员 | `ADMIN_PASSWORD` |
| viewer | 查看者 | `VIEWER_PASSWORD` |
| collector | 收集员 | `COLLECTOR_PASSWORD` |
| collector2 | 收集员 | `COLLECTOR2_PASSWORD` |

入口：采集端 `/pwa/`、后台 `/admin/`、健康检查 `/api/health`。
**相机与 PWA 安装需要 HTTPS**（`localhost` 除外）。

### 环境变量

参考 `.env.example`（`cp .env.example .env` 后按实际环境改；用部署脚本时无需手工创建，脚本会生成 `.env` 并设为 600）。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | 3000 / 0.0.0.0 | 监听端口与地址 |
| `DB_HOST` `DB_PORT` `DB_NAME` `DB_USER` `DB_PASSWORD` | 127.0.0.1 / 3306 / infogather | 数据库连接 |
| `DB_POOL` | 10 | 连接池上限（2–50） |
| `INFO_DATA_DIR` | `<项目>/data` | 数据目录（初始凭据、导出文件） |
| `INFO_UPLOAD_DIR` | `<数据目录>/uploads` | 图片目录，可挂到独立磁盘 |
| `INFO_EXPORT_DIR` | `<数据目录>/exports` | 导出文件目录 |

## 字段类型

| type | 说明 |
| --- | --- |
| `seq` | 编号（项目内自增，唯一） |
| `text` | 单行/多行文字 |
| `select` | 单选/多选 |
| `checkbox` | 勾选（是/否） |
| `image` | 拍照/相册（客户端水印 + 压缩） |
| `date` / `time` | 日期 / 时间 |
| `executor` | 执行人 |
| `matrix` | **矩阵列（行 × 列）**：一次录入多行同构数据，如 5 个楼层 × 层高/面积/租户/联系人/电话 |

矩阵列要点（详见规格 6.4）：

- 后台先定义**行维度名称 + 固定行标签**（如 楼层 / 1F…5F），再定义 1–12 个**子列**。
- 子列类型：`seq` 编号（自动行号）、`number` 数字、`text` 文字、`select` 单选、`multiselect` 多选、`date` 日期、`image` 图片、`executor` 执行人。
- `seq` 与 `executor` 是**服务端回填**的只读列：行号按清洗后的行顺序、执行人取本次提交人，客户端提交值一律忽略。
- 采集端渲染成一行一张卡片；`allowAddRow` 时可在固定行之外追加（如 6F）。
- **整行全空视为该行未填**，不触发必填校验 —— 支持"今天录 2 层、明天补 3 层"分次提交；要让固定行全填则打开 `requireAllRows`。
- 子列 `key` 生成后不可变、子列类型创建后锁定（旧值按 key 存）。
- 导出时展开成「行标签列 + N 子列」，两行表头 + 冻结前两行，非矩阵列纵向合并；图片子列按展开后的行锚定、行高自适应。

## 验收测试

```bash
# API 验收（103 项）：自带临时服务实例，使用独立测试库
DB_NAME=infogather DB_USER=... DB_PASSWORD=... TEST_DB_NAME=infogather_test npm run smoke

# 浏览器验收（60 项，需 Chrome；可用 CHROME_PATH 指定）
DB_NAME=infogather DB_USER=... DB_PASSWORD=... TEST_DB_NAME=infogather_ui_test npm run e2e

npm test        # 两套依次跑
```

测试库会被整体重建（先 `SET FOREIGN_KEY_CHECKS=0` 再 DROP），**测试库名不得与生产库同名**，脚本会直接拒绝。

## 生产部署（Debian + nginx + MariaDB）

```bash
sudo bash deploy/deploy.sh            # 交互式，9 步引导
sudo bash deploy/deploy.sh --check    # 试运行：只校验参数与产物，不改系统（非 root 也可）
bash deploy/deploy.sh --emit nginx    # 只输出 nginx 配置，供审阅/纳入自有自动化
```

`--emit` 支持 `db` / `nginx` / `unit` / `env`，产物打到 stdout、提示打到 stderr，可直接重定向成文件。

脚本会依次处理：环境检查 → 参数采集与校验 → 建系统用户与目录 → 同步代码 → 装生产依赖并写 `.env`(600) → 建库建用户（`localhost`/`127.0.0.1`/`%`）并跑迁移与种子 → systemd 单元 → nginx 站点（`client_max_body_size 16m`、`proxy_read_timeout 300s`、`/sw.js` 不缓存）→ 健康检查 → 可选 certbot。

注意事项：

- 需要 root；非交互终端（CI、`ssh host bash deploy.sh`）会自动采用环境变量与默认值。
- `APP_DIR` 与 `INFO_DATA_DIR` 必须不同，图片目录不能放在程序目录内（同步会覆盖）。
- 重跑脚本只更新代码与配置，不会删除数据库与图片（`data/.env` 受 rsync 排除保护）。
- 生产环境的 MariaDB 端口以实际为准（若用 Docker 发布到 3307，`DB_PORT` 需对应）。
- `deploy/deploy.sh` 的第 3–9 步需要真实 root 环境，作者环境无 root，仅验证到参数校验、产物（SQL 已在真实 MariaDB 执行、systemd 单元已过 `systemd-analyze verify`）层面。

## 已知取舍

- 序号分配在事务内用 `UPDATE project_seq SET last_no = LAST_INSERT_ID(last_no + 1)` 原子自增，并对死锁做 4 次退避重试；`(project_id, seq_no)` 唯一约束兜底。
- 幂等靠 `client_uuid`（`UNIQUE(project_id, client_uuid)`），重试时在字段校验**之前**先查，保证网络超时重放能拿回原序号。
- 时间统一以 `VARCHAR(32)` 存 UTC ISO 字符串，字典序即时间序。
- 水印为 Canvas 叠加，**只含执行人与拍摄时间**（默认 `{执行人} | {拍摄时间}`），最长边 1600、目标 2MB、三级降质，**不含任何定位信息**（EXIF 不保留）。项目名/编号/字段名不进画面，避免业务信息随照片外泄；模板变量仍在，后台可按需改。
- 导出图片：嵌入长边 1200px / JPEG q85 / 4:4:4，显示边长 150px（最小 64px）。分辨率与显示尺寸解耦，放大或打印时不会立刻糊；`withoutEnlargement` 保证小图不被假放大。
- 矩阵列每个格子只报第一条错误；整行全空跳过必填，是为了让"分次补录"能落地（`requireAllRows` 可收紧）。
