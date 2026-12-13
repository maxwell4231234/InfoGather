/**
 * API 验收脚本：独立临时数据目录 + 独立测试库 + 独立端口启动服务，逐条验证验收标准。
 * 运行：node scripts/smoke-test.mjs
 * 覆盖 spec 第 12.1 节全部检查项。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { testDbName, resetTestDb } from './lib/testdb.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.TEST_PORT || 3111);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'infogather-test-'));
const TEST_DB = testDbName('infogather_test');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name} ${extra}`); }
}
const section = (t) => console.log(`\n▌ ${t}`);

function parseCreds(dir) {
  const txt = readFileSync(path.join(dir, 'INITIAL_ACCOUNTS.txt'), 'utf8');
  const out = {};
  for (const line of txt.trim().split('\n').slice(1)) {
    const [, username, password] = line.split('\t');
    if (username) out[username] = password;
  }
  return out;
}

async function req(pathname, { method = 'GET', token, body, raw = false, contentType } = {}) {
  const headers = {};
  if (token) headers['X-IG-Token'] = token;
  let payload;
  if (body instanceof Uint8Array) { payload = body; headers['Content-Type'] = contentType || 'image/jpeg'; }
  else if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(BASE + (pathname.startsWith('/api') ? pathname : `/api${pathname}`), { method, headers, body: payload });
  if (raw) return res;
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, body: data };
}

async function waitReady(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/** 生成一张真实 JPEG，用于图片上传与导出校验 */
async function makeJpeg(w = 640, h = 480) {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: 40, g: 110, b: 220 } } })
    .jpeg({ quality: 80 }).toBuffer();
}

/**
 * 检查导出表内图片的排布：是否越出所在单元格、同格多张是否重叠。
 * 曾因列宽写死 + 偏移用 tl.col 小数（ExcelJS 按 width*10000 缩放，与像素差 6.75 倍），
 * 导致 7 张以上照片整体挤在单元格左侧、看起来只剩一张。
 */
function auditImageLayout(ws) {
  const EMU_PX = 9525;
  const colPxOf = (idx1) => Math.round((ws.getColumn(idx1).width || 8.43) * 7 + 5);
  const rowPxOf = (r1) => (ws.getRow(r1).height || 15) / 0.75;
  const boxes = (typeof ws.getImages === 'function' ? ws.getImages() : []).map((im) => {
    const rng = im.range || {};
    const tl = rng.tl || {};
    const ext = rng.ext || {};
    const col = tl.nativeCol ?? Math.floor(tl.col ?? 0);
    const row = tl.nativeRow ?? Math.floor(tl.row ?? 0);
    return {
      col, row,
      x: (tl.nativeColOff || 0) / EMU_PX, y: (tl.nativeRowOff || 0) / EMU_PX,
      w: ext.width || 0, h: ext.height || 0,
      cw: colPxOf(col + 1), rh: rowPxOf(row + 1),
    };
  });
  let outside = 0;
  let overlap = 0;
  for (let i = 0; i < boxes.length; i += 1) {
    const a = boxes[i];
    if (a.x + a.w > a.cw + 1 || a.y + a.h > a.rh + 1) outside += 1;
    for (let j = i + 1; j < boxes.length; j += 1) {
      const b = boxes[j];
      if (a.col !== b.col || a.row !== b.row) continue;
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > 1 && oy > 1) overlap += 1;
    }
  }
  return { total: boxes.length, outside, overlap };
}

/**
 * 检查嵌入图的像素分辨率相对显示尺寸的倍数（清晰度回归）。
 * 曾按「显示尺寸 ×2」重采样，150px 的格子只嵌 240px 的图，
 * Excel 里放大/打印全是马赛克；现在应按长边上限 1200px 保留细节。
 */
async function auditImageResolution(ws, wb) {
  const out = [];
  for (const im of (typeof ws.getImages === 'function' ? ws.getImages() : [])) {
    const media = wb.getImage(Number(im.imageId));
    if (!media?.buffer) continue;
    let meta;
    try { meta = await sharp(media.buffer).metadata(); } catch { continue; }
    const ext = (im.range && im.range.ext) || {};
    if (!meta.width || !meta.height || !ext.width) continue;
    out.push({
      pxW: meta.width, pxH: meta.height,
      dispW: ext.width, dispH: ext.height,
      zoom: Math.min(meta.width / Math.max(1, ext.width), meta.height / Math.max(1, ext.height)),
    });
  }
  return out;
}

async function main() {
  console.log(`测试数据目录：${DATA_DIR}`);
  console.log(`测试数据库：${TEST_DB}（运行前清空）`);
  await resetTestDb(TEST_DB);

  const child = spawn(process.execPath, ['--no-warnings', 'server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_NAME: TEST_DB,
      INFO_DATA_DIR: DATA_DIR,
      ADMIN_PASSWORD: 'AdminTest123',
      VIEWER_PASSWORD: 'ViewerTest123',
      COLLECTOR_PASSWORD: 'CollectorTest123',
      COLLECTOR2_PASSWORD: 'Collector2Test123',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));

  const ready = await waitReady();
  if (!ready) {
    console.error('服务启动失败，日志：\n' + logs.join(''));
    child.kill('SIGKILL');
    process.exit(1);
  }

  const creds = parseCreds(DATA_DIR);

  try {
    /* ─────────── 1. 登录与角色 ─────────── */
    section('验收 1：登录与角色');
    const tokens = {};
    for (const u of ['admin', 'viewer', 'collector']) {
      const r = await req('/auth/login', { method: 'POST', body: { username: u, password: creds[u] } });
      tokens[u] = r.body.token;
      check(`${u} 登录成功`, r.status === 200 && !!r.body.token && r.body.user.role === u);
    }
    const badLogin = await req('/auth/login', { method: 'POST', body: { username: 'admin', password: 'wrong' } });
    check('错误密码返回 401', badLogin.status === 401);

    /* ─────────── 2. 项目与字段 ─────────── */
    section('验收 1：项目字段配置与同步');
    const createRes = await req('/admin/projects', {
      method: 'POST', token: tokens.admin,
      body: {
        name: '验收项目',
        description: 'smoke test',
        fields: [
          { name: '编号', type: 'seq', sort: 0 },
          { name: '勾选项', type: 'checkbox', sort: 1, config: { default: true } },
          { name: '单选列', type: 'select', multi: false, sort: 2, config: { options: ['甲', '乙'], default: '甲' } },
          { name: '多选列', type: 'select', multi: true, required: true, sort: 3, config: { options: ['A', 'B', 'C'], default: [] } },
          { name: '文字列', type: 'text', required: true, sort: 4, config: { multiline: false, maxLength: 40, default: '' } },
          { name: '图片列', type: 'image', required: true, sort: 5, config: { maxImages: 2, requireCamera: false, allowAlbum: true } },
          { name: '日期列', type: 'date', sort: 6, config: { defaultToday: true } },
          { name: '时间列', type: 'time', sort: 7, config: { defaultNow: true } },
          { name: '执行人', type: 'executor', sort: 8 },
        ],
      },
    });
    check('管理员创建含 8 类字段的项目', createRes.status === 201 && !!createRes.body.id);
    const pid = createRes.body.id;

    // 新项目默认无授权，先给收集员分配 collect/view
    const colId = (await req('/auth/me', { token: tokens.collector })).body.id;
    const viewId = (await req('/auth/me', { token: tokens.viewer })).body.id;
    const grant = await req(`/admin/projects/${pid}/permissions`, {
      method: 'PUT', token: tokens.admin,
      body: { members: [{ user_id: colId, perms: ['collect', 'view'] }, { user_id: viewId, perms: ['view'] }] },
    });
    check('项目授权成功', grant.status === 200);

    const list = await req('/projects', { token: tokens.collector });
    const proj = list.body.projects.find((p) => p.id === pid);
    check('收集员登录后同步看到项目', !!proj);
    check('字段数量与配置一致', proj && proj.fields.length === 9);

    const schema = await req(`/projects/${pid}/schema`, { token: tokens.collector });
    const byName = Object.fromEntries(schema.body.fields.map((f) => [f.name, f]));
    check('字段名称与后台配置一致', schema.body.fields.map((f) => f.name).join(',') === '编号,勾选项,单选列,多选列,文字列,图片列,日期列,时间列,执行人');
    check('选择列单选/多选标识正确', byName['单选列'].multi === false && byName['多选列'].multi === true);

    /* ─────────── 3. 校验与序号 ─────────── */
    section('验收 2/3：必填校验与序号分配');
    const missing = await req('/submissions', { method: 'POST', token: tokens.collector, body: { project_id: pid, values: {} } });
    check('必填缺失返回 422', missing.status === 422 && missing.body.code === 'VALIDATION_FAILED');
    check('422 能定位到具体字段', Array.isArray(missing.body.errors) && missing.body.errors.every((e) => typeof e.field_id === 'number'));

    const jpg = await makeJpeg();
    const up1 = await req(`/uploads?field_id=${byName['图片列'].id}`, {
      method: 'POST', token: tokens.collector, body: jpg, contentType: 'image/jpeg',
    });
    check('图片上传成功', up1.status === 201 && !!up1.body.id);

    const sub1 = await req('/submissions', {
      method: 'POST', token: tokens.collector,
      body: {
        project_id: pid, client_uuid: 'uuid-smoke-1',
        values: {
          [byName['多选列'].id]: ['A', 'B'],
          [byName['文字列'].id]: '第一条',
          [byName['图片列'].id]: [up1.body.id],
        },
      },
    });
    check('上传成功且序号为 1', sub1.status === 201 && Number(sub1.body.seq_no) === 1);

    const reuse = await req('/submissions', {
      method: 'POST', token: tokens.collector,
      body: {
        project_id: pid,
        values: {
          [byName['多选列'].id]: ['A'],
          [byName['文字列'].id]: '复用图片',
          [byName['图片列'].id]: [up1.body.id],
        },
      },
    });
    check('同一图片不得被第二条记录复用', reuse.status === 400);

    const dup = await req('/submissions', {
      method: 'POST', token: tokens.collector,
      body: {
        project_id: pid, client_uuid: 'uuid-smoke-1',
        values: { [byName['多选列'].id]: ['A'], [byName['文字列'].id]: '重复提交' },
      },
    });
    check('同一 client_uuid 幂等返回原序号', dup.status === 200 && dup.body.duplicate === true && Number(dup.body.seq_no) === 1);

    const jpg2 = await makeJpeg(400, 300);
    const up2 = await req(`/uploads?field_id=${byName['图片列'].id}`, {
      method: 'POST', token: tokens.collector, body: jpg2, contentType: 'image/jpeg',
    });
    const sub2 = await req('/submissions', {
      method: 'POST', token: tokens.collector,
      body: {
        project_id: pid, client_uuid: 'uuid-smoke-2',
        values: {
          [byName['多选列'].id]: ['C'],
          [byName['文字列'].id]: '第二条',
          [byName['图片列'].id]: [up2.body.id],
        },
      },
    });
    check('第二条记录序号为 2', Number(sub2.body.seq_no) === 2);

    /* ─────────── 4. 删除与序号不回收 ─────────── */
    section('验收 3：删除后序号不回收');
    const del = await req('/admin/submissions/delete', { method: 'POST', token: tokens.admin, body: { ids: [sub1.body.id] } });
    check('管理员软删除记录', del.status === 200 && del.body.deleted === 1);

    const jpg3 = await makeJpeg(320, 240);
    const up3 = await req(`/uploads?field_id=${byName['图片列'].id}`, {
      method: 'POST', token: tokens.collector, body: jpg3, contentType: 'image/jpeg',
    });
    const sub3 = await req('/submissions', {
      method: 'POST', token: tokens.collector,
      body: {
        project_id: pid, client_uuid: 'uuid-smoke-3',
        values: {
          [byName['多选列'].id]: ['B'],
          [byName['文字列'].id]: '第三条',
          [byName['图片列'].id]: [up3.body.id],
        },
      },
    });
    check('删除后新建序号继续为 3（不回收）', Number(sub3.body.seq_no) === 3);

    const withDeleted = await req(`/admin/submissions?project_id=${pid}&include_deleted=1`, { token: tokens.admin });
    const deletedRow = withDeleted.body.rows.find((r) => r.id === sub1.body.id);
    check('后台可查看已删除记录并标记状态', !!deletedRow && deletedRow.status === 'deleted');

    /* ─────────── 5. 权限隔离 ─────────── */
    section('验收 5/7：权限隔离');
    const viewerRows = await req(`/admin/submissions?project_id=${pid}`, { token: tokens.viewer });
    check('查看者可查询被授权项目记录', viewerRows.status === 200 && viewerRows.body.total >= 1);

    const viewerProjects = await req('/admin/projects', { token: tokens.viewer });
    check('查看者项目列表含被授权项目', viewerProjects.body.projects.some((p) => p.id === pid));

    const viewerDel = await req('/admin/submissions/delete', { method: 'POST', token: tokens.viewer, body: { ids: [sub2.body.id] } });
    check('查看者无删除权限（403）', viewerDel.status === 403);

    const viewerCfg = await req(`/admin/projects/${pid}`, { method: 'PUT', token: tokens.viewer, body: { name: '改名' } });
    check('查看者无配置权限（403）', viewerCfg.status === 403);

    const colList = await req(`/admin/submissions?project_id=${pid}`, { token: tokens.collector });
    const allMine = colList.body.rows.every((r) => r.executor_name === '李收集');
    check('收集员查询被强制限定为本人记录', colList.status === 200 && allMine);

    const rec1 = await req(`/submissions/${sub2.body.id}`, { token: tokens.collector });
    check('收集员读取本人记录成功', rec1.status === 200);

    const c2Login = await req('/auth/login', { method: 'POST', body: { username: 'collector2', password: creds.collector2 } });
    const otherRead = await req(`/submissions/${sub2.body.id}`, { token: c2Login.body.token });
    check('收集员读取他人记录被拒绝（403）', otherRead.status === 403);

    const unauthorized = await req(`/admin/submissions?project_id=${pid}`, { token: c2Login.body.token });
    check('未授权项目查询返回 403', unauthorized.status === 403);

    const c2Projects = await req('/projects', { token: c2Login.body.token });
    check('未授权项目在采集端不可见', !c2Projects.body.projects.some((p) => p.id === pid));

    const c2Schema = await req(`/projects/${pid}/schema`, { token: c2Login.body.token });
    check('未授权直接调用 schema 接口返回 403', c2Schema.status === 403);

    const badProject = await req('/projects/999999/schema', { token: tokens.collector });
    check('不存在的项目返回 404', badProject.status === 404);

    const noAuth = await req('/projects');
    check('未登录访问受保护接口返回 401', noAuth.status === 401);

    /* ─────────── 6. 停用项目 ─────────── */
    section('验收 8：停用项目');
    const disable = await req(`/admin/projects/${pid}`, { method: 'PUT', token: tokens.admin, body: { status: 'disabled' } });
    check('项目停用成功', disable.status === 200 && disable.body.status === 'disabled');

    const afterDisable = await req('/projects', { token: tokens.collector });
    const disabledProj = afterDisable.body.projects.find((p) => p.id === pid);
    check('停用项目仍出现在收集端并标记状态', !!disabledProj && disabledProj.status === 'disabled');

    const jpg4 = await makeJpeg(300, 300);
    const up4 = await req(`/uploads?field_id=${byName['图片列'].id}`, {
      method: 'POST', token: tokens.collector, body: jpg4, contentType: 'image/jpeg',
    });
    const sub4 = await req('/submissions', {
      method: 'POST', token: tokens.collector,
      body: {
        project_id: pid, client_uuid: 'uuid-smoke-4',
        values: {
          [byName['多选列'].id]: ['A'],
          [byName['文字列'].id]: '停用后上传',
          [byName['图片列'].id]: [up4.body.id],
        },
      },
    });
    check('停用后已有草稿仍可上传', sub4.status === 201 && Number(sub4.body.seq_no) === 4);

    const adminQuery = await req(`/admin/submissions?project_id=${pid}`, { token: tokens.admin });
    check('停用项目后台查询不受影响', adminQuery.status === 200 && adminQuery.body.total >= 3);

    /* ─────────── 7. 结构版本 ─────────── */
    section('项目结构版本');
    const pidFields = (await req(`/admin/projects/${pid}`, { token: tokens.admin })).body.fields;
    const snapshot = pidFields.map((f) => ({
      id: f.id, name: f.name, type: f.type, multi: f.multi, required: f.required, sort: f.sort, config: f.config,
    }));
    // 改名触发结构变化（不破坏已有数据）
    const renamed = snapshot.map((f) => (f.name === '文字列' ? { ...f, name: '文字列-改' } : f));
    const upd = await req(`/admin/projects/${pid}`, { method: 'PUT', token: tokens.admin, body: { fields: renamed } });
    check('字段变更后结构版本递增', upd.status === 200 && Number(upd.body.schema_version) === 2, JSON.stringify(upd.body).slice(0, 200));

    const changeType = await req(`/admin/projects/${pid}`, {
      method: 'PUT', token: tokens.admin,
      body: { fields: renamed.map((f) => (f.name === '文字列-改' ? { ...f, type: 'checkbox' } : f)) },
    });
    check('字段类型创建后不可修改（400）', changeType.status === 400);

    const delUsed = await req(`/admin/projects/${pid}`, {
      method: 'PUT', token: tokens.admin,
      body: { fields: renamed.filter((f) => f.name !== '文字列-改') },
    });
    check('已有数据的字段不可删除（400）', delUsed.status === 400);

    /* ─────────── 8. 导出 ─────────── */
    section('验收 6：XLSX 导出');
    const exp = await req('/admin/export', { method: 'POST', token: tokens.admin, body: { project_id: pid } });
    check('创建导出任务返回 202', exp.status === 202 && exp.body.status === 'pending');

    let task = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      const t = await req(`/admin/export/${exp.body.id}`, { token: tokens.admin });
      if (t.body.status === 'done' || t.body.status === 'failed') { task = t.body; break; }
    }
    check('导出任务完成', !!task && task.status === 'done', task ? task.error : 'timeout');

    const dl = await req(`/admin/export/${exp.body.id}/download`, { token: tokens.admin, raw: true });
    check('下载 XLSX 成功', dl.status === 200);

    const buf = Buffer.from(await dl.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('记录');
    const header = ws.getRow(1).values.slice(1).map(String);
    check('导出表头包含 编号/执行人/上传时间', header.includes('编号') && header.includes('执行人') && header.includes('上传时间'));
    check('导出图片以图片形式嵌入', Object.keys(ws._media || {}).length > 0 || wb.model.media.length > 0);
    const imgRowHeight = Math.max(...Array.from({ length: ws.rowCount - 1 }, (_, i) => ws.getRow(i + 2).height || 0));
    check('行高已适配图片', imgRowHeight > 24);

    // 回归：图片必须落在自己单元格内、同格多图不能重叠
    const layout = auditImageLayout(ws);
    check('每张导出图片都在所在单元格内', layout.total > 0 && layout.outside === 0,
      `${layout.outside}/${layout.total} 张越界`);
    check('同格多张图片互不重叠', layout.overlap === 0, `${layout.overlap} 组重叠`);

    const over = await req('/admin/config', {
      method: 'PUT', token: tokens.admin, body: { config: { export_max_records: 1 } },
    });
    check('导出上限可在后台调整', over.status === 200 && over.body.config.export_max_records === 1);
    const limited = await req('/admin/export', { method: 'POST', token: tokens.admin, body: { project_id: pid } });
    check('超上限提示分批导出（422 EXPORT_LIMIT）', limited.status === 422 && limited.body.code === 'EXPORT_LIMIT');
    await req('/admin/config', { method: 'PUT', token: tokens.admin, body: { config: { export_max_records: 500 } } });

    /* ─────────── 8b. 多图导出排布 ─────────── */
    section('验收 6b：多图导出排布（防重叠回归）');
    const mpRes = await req('/admin/projects', {
      method: 'POST', token: tokens.admin,
      body: {
        name: '多图导出验收', description: '',
        fields: [{ name: '照片', type: 'image', sort: 0, config: { maxImages: 9, requireCamera: false, allowAlbum: true } }],
      },
    });
    check('创建多图验收项目', mpRes.status === 201 && !!mpRes.body.id);
    const mpid = mpRes.body.id;
    const mSchema = await req(`/projects/${mpid}/schema`, { token: tokens.admin });
    const mImgField = mSchema.body.fields.find((f) => f.type === 'image');
    check('多图字段上限为 9', Number(mImgField?.config?.maxImages) === 9);

    // 其中一张用 1600×1200 的高分辨率原图：用来验证导出没有把图压成 240px 小图
    const shapes = [[640, 480], [480, 640], [600, 600], [720, 405], [405, 720], [1600, 1200], [480, 640], [600, 600], [720, 405]];
    const assetIds = [];
    for (const [w, h] of shapes) {
      const up = await req(`/uploads?field_id=${mImgField.id}`, {
        method: 'POST', token: tokens.admin, body: await makeJpeg(w, h), contentType: 'image/jpeg',
      });
      if (up.body?.id) assetIds.push(up.body.id);
    }
    check('上传 9 张不同比例照片', assetIds.length === 9, `实际 ${assetIds.length} 张`);

    const msub = await req('/submissions', {
      method: 'POST', token: tokens.admin,
      body: { project_id: mpid, client_uuid: 'uuid-multi-img-1', values: { [mImgField.id]: assetIds } },
    });
    check('一条记录写入 9 张照片', msub.status === 201 || msub.status === 200, `HTTP ${msub.status}`);

    const mexp = await req('/admin/export', { method: 'POST', token: tokens.admin, body: { project_id: mpid } });
    let mtask = null;
    for (let i = 0; i < 50; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      const t = await req(`/admin/export/${mexp.body.id}`, { token: tokens.admin });
      if (t.body.status === 'done' || t.body.status === 'failed') { mtask = t.body; break; }
    }
    check('多图导出任务完成', mtask?.status === 'done', mtask?.error || 'timeout');
    check('多图导出含 9 张图片', Number(mtask?.image_count) === 9, `实际 ${mtask?.image_count}`);

    const mdl = await req(`/admin/export/${mexp.body.id}/download`, { token: tokens.admin, raw: true });
    const mwb = new ExcelJS.Workbook();
    await mwb.xlsx.load(Buffer.from(await mdl.arrayBuffer()));
    const mlayout = auditImageLayout(mwb.getWorksheet('记录'));
    check('9 张照片全部嵌在单元格内', mlayout.total === 9 && mlayout.outside === 0,
      `${mlayout.outside}/${mlayout.total} 张越界`);
    check('9 张照片互不重叠', mlayout.overlap === 0, `${mlayout.overlap} 组重叠`);

    // 清晰度回归：嵌入图必须保留原图细节，不能被压到"显示尺寸×2"
    const mres = await auditImageResolution(mwb.getWorksheet('记录'), mwb);
    const maxPx = Math.max(...mres.map((r) => Math.max(r.pxW, r.pxH)));
    const minZoom = Math.min(...mres.map((r) => r.zoom));
    check('高分辨率原图未被压缩（长边 ≥ 1000px）', maxPx >= 1000, `实际最长边 ${maxPx}px`);
    check('嵌入图分辨率至少为显示尺寸 4 倍', minZoom >= 4,
      `最小仅 ${minZoom.toFixed(1)}x（${mres.map((r) => `${r.pxW}x${r.pxH}→${Math.round(r.dispW)}x${Math.round(r.dispH)}`).join(' ')}`);

    /* ─────────── 8c. 矩阵列 ─────────── */
    section('验收 6c：矩阵列（行 × 列同时定义）');
    const mxRes = await req('/admin/projects', {
      method: 'POST', token: tokens.admin,
      body: {
        name: '矩阵列验收', description: '',
        fields: [
          { name: '编号', type: 'seq', sort: 0 },
          { name: '楼栋', type: 'text', required: true, sort: 1, config: { maxLength: 40 } },
          {
            name: '楼层明细', type: 'matrix', required: true, sort: 2,
            config: {
              rowLabel: '楼层', rows: ['1F', '2F', '3F', '4F', '5F'], allowAddRow: true,
              maxRows: 10, minRows: 1, requireAllRows: false,
              columns: [
                { key: 'h', name: '层高', type: 'number', required: true, unit: 'm', decimals: 2 },
                { key: 'area', name: '面积', type: 'number', required: true, unit: '㎡', decimals: 1 },
                { key: 'people', name: '人数', type: 'number', unit: '人' },
                { key: 'tenant', name: '租户', type: 'text', maxLength: 60 },
                { key: 'contact', name: '联系人', type: 'text', maxLength: 30 },
                { key: 'phone', name: '电话', type: 'text', maxLength: 20 },
              ],
            },
          },
        ],
      },
    });
    check('创建含矩阵列的项目', mxRes.status === 201 && !!mxRes.body.id);
    const mxPid = mxRes.body.id;
    const mxFields = (await req(`/projects/${mxPid}/schema`, { token: tokens.admin })).body.fields;
    const mxField = mxFields.find((f) => f.type === 'matrix');
    const bldField = mxFields.find((f) => f.name === '楼栋');
    check('矩阵列配置持久化（5 行 × 6 列）',
      mxField?.config?.rows?.length === 5 && mxField?.config?.columns?.length === 6,
      JSON.stringify(mxField?.config || {}).slice(0, 120));
    check('矩阵子列 key 稳定', mxField?.config?.columns?.map((c) => c.key).join(',') === 'h,area,people,tenant,contact,phone');

    const mxVals = (rows, building = 'A 栋') => ({ [bldField.id]: building, [mxField.id]: rows });
    const fiveRows = ['1F', '2F', '3F', '4F', '5F'].map((r, i) => ({
      row: r,
      cells: {
        h: Number((4.2 - i * 0.1).toFixed(2)), area: 860 - i * 40, people: 120 - i * 10,
        tenant: `租户${i + 1}`, contact: `联系人${i + 1}`, phone: `1380000000${i}`,
      },
    }));

    const mxPost = await req('/submissions', {
      method: 'POST', token: tokens.admin,
      body: { project_id: mxPid, client_uuid: 'uuid-matrix-1', values: mxVals(fiveRows) },
    });
    check('矩阵记录提交成功（5 层一次录完）', mxPost.status === 201 || mxPost.status === 200,
      `HTTP ${mxPost.status} ${JSON.stringify(mxPost.body).slice(0, 160)}`);

    const dupRow = await req('/submissions', {
      method: 'POST', token: tokens.admin,
      body: { project_id: mxPid, values: mxVals([{ row: '1F', cells: { h: 1, area: 1 } }, { row: '1F', cells: { h: 2, area: 2 } }]) },
    });
    check('重复行标签被拦截', dupRow.status === 422 && /重复/.test(JSON.stringify(dupRow.body)),
      JSON.stringify(dupRow.body).slice(0, 120));

    const missCell = await req('/submissions', {
      method: 'POST', token: tokens.admin,
      body: { project_id: mxPid, values: mxVals([{ row: '1F', cells: { area: 860 } }]) },
    });
    check('矩阵必填子列为空被拦截（定位到行与列）',
      missCell.status === 422 && /1F 的「层高」/.test(JSON.stringify(missCell.body)),
      JSON.stringify(missCell.body).slice(0, 160));

    const badNum = await req('/submissions', {
      method: 'POST', token: tokens.admin,
      body: { project_id: mxPid, values: mxVals([{ row: '1F', cells: { h: 'abc', area: 1 } }]) },
    });
    check('矩阵数字列格式错误被拦截', badNum.status === 422 && /必须是数字/.test(JSON.stringify(badNum.body)));

    const manyRows = Array.from({ length: 11 }, (_, i) => ({ row: `R${i + 1}`, cells: { h: 3, area: 100 } }));
    const tooMany = await req('/submissions', {
      method: 'POST', token: tokens.admin, body: { project_id: mxPid, values: mxVals(manyRows) },
    });
    check('超过最大行数被拦截', tooMany.status === 422 && /最多 10 行/.test(JSON.stringify(tooMany.body)));

    // 分次补录：只填两层也能提交（minRows=1），并允许追加 6F 这种非固定行
    const partial = await req('/submissions', {
      method: 'POST', token: tokens.admin,
      body: {
        project_id: mxPid, client_uuid: 'uuid-matrix-partial',
        values: mxVals([{ row: '1F', cells: { h: 4.2, area: 860 } }, { row: '6F', cells: { h: 3.6, area: 420 } }]),
      },
    });
    check('允许只填部分楼层分批提交', partial.status === 201 || partial.status === 200, `HTTP ${partial.status}`);
    check('允许追加非固定行（6F）', partial.status === 201 || partial.status === 200);

    const mxExp = await req('/admin/export', { method: 'POST', token: tokens.admin, body: { project_id: mxPid } });
    let mxTask = null;
    for (let i = 0; i < 50; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      const t = await req(`/admin/export/${mxExp.body.id}`, { token: tokens.admin });
      if (t.body.status === 'done' || t.body.status === 'failed') { mxTask = t.body; break; }
    }
    check('矩阵项目导出完成', mxTask?.status === 'done', mxTask?.error || 'timeout');

    const mxDl = await req(`/admin/export/${mxExp.body.id}/download`, { token: tokens.admin, raw: true });
    const mxWb = new ExcelJS.Workbook();
    await mxWb.xlsx.load(Buffer.from(await mxDl.arrayBuffer()));
    const mws = mxWb.getWorksheet('记录');

    check('矩阵字段占据两级表头（组标题）', String(mws.getCell(1, 3).value) === '楼层明细',
      String(mws.getCell(1, 3).value));
    check('第二行是子列名（含单位）',
      String(mws.getCell(2, 3).value) === '楼层' && String(mws.getCell(2, 4).value) === '层高(m)',
      `${mws.getCell(2, 3).value} / ${mws.getCell(2, 4).value}`);

    const floorCol = [];
    for (let r = 3; r <= mws.rowCount; r += 1) {
      const v = mws.getCell(r, 3).value;
      if (v) floorCol.push(String(v));
    }
    check('5 层记录展开成 5 行', ['1F', '2F', '3F', '4F', '5F'].every((x) => floorCol.includes(x)), floorCol.join(','));
    check('分次补录的记录按自身行数展开', floorCol.includes('6F'));
    check('矩阵单元格为数字类型（Excel 可求和）',
      typeof mws.getCell(3, 5).value === 'number', `${typeof mws.getCell(3, 5).value} ${mws.getCell(3, 5).value}`);
    check('非矩阵列在展开行中纵向合并',
      mws.getCell(3, 1).isMerged === true && mws.getCell(7, 1).isMerged === true);
    // 两条记录：5 层 + 2 层，表头 2 行 ⇒ 共 9 行；每条记录的公共列各自合并
    check('展开后的总行数 = 表头 + 记录行数', mws.rowCount === 9, `实际 ${mws.rowCount} 行`);
    check('每条记录的公共列各自合并',
      mws.getCell(7, 1).isMerged === true && mws.getCell(9, 1).isMerged === true
      && String(mws.getCell(8, 1).value) === '2',
      `7 行合并=${mws.getCell(7, 1).isMerged} 8 行编号=${mws.getCell(8, 1).value}`);

    /* ─────────── 8d. 矩阵新子列类型 ─────────── */
    section('验收 6d：矩阵新子列类型（编号 / 图片 / 单选 / 多选 / 执行人）');
    const mx2Res = await req('/admin/projects', {
      method: 'POST', token: tokens.admin,
      body: {
        name: '矩阵子列类型验收', description: '',
        fields: [
          { name: '编号', type: 'seq', sort: 0 },
          {
            name: '楼层明细', type: 'matrix', required: true, sort: 1,
            config: {
              rowLabel: '楼层', rows: ['2F', '3F'], allowAddRow: true, maxRows: 10, minRows: 1,
              columns: [
                { key: 'seq', name: '序号', type: 'seq' },
                { key: 'h', name: '层高', type: 'number', unit: 'm', decimals: 2 },
                { key: 'items', name: '巡检项', type: 'multiselect', required: true, options: ['温度', '压力', '振动'] },
                { key: 'status', name: '状态', type: 'select', options: ['正常', '异常'] },
                { key: 'photo', name: '照片', type: 'image', maxImages: 2, allowAlbum: true },
                { key: 'owner', name: '执行人', type: 'executor' },
              ],
            },
          },
        ],
      },
    });
    check('创建含新子列类型的矩阵项目', mx2Res.status === 201 && !!mx2Res.body.id);
    const mx2Pid = mx2Res.body.id;
    const mx2Fields = (await req(`/projects/${mx2Pid}/schema`, { token: tokens.admin })).body.fields;
    const mx2Field = mx2Fields.find((f) => f.type === 'matrix');
    const cols2 = mx2Field?.config?.columns || [];
    check('子列类型按配置持久化',
      cols2.map((c) => c.type).join(',') === 'seq,number,multiselect,select,image,executor',
      cols2.map((c) => `${c.key}:${c.type}`).join(','));
    check('图片子列保留张数与相册配置',
      cols2.find((c) => c.key === 'photo')?.maxImages === 2
      && cols2.find((c) => c.key === 'photo')?.allowAlbum === true,
      JSON.stringify(cols2.find((c) => c.key === 'photo') || {}));
    check('多选子列保留选项',
      (cols2.find((c) => c.key === 'items')?.options || []).join(',') === '温度,压力,振动');

    const wrongCol = await req(`/uploads?field_id=${mx2Field.id}&col=h`, {
      method: 'POST', token: tokens.admin, body: await makeJpeg(80, 80), contentType: 'image/jpeg',
    });
    check('矩阵非图片子列拒绝图片上传', wrongCol.status === 400, `HTTP ${wrongCol.status}`);

    const photoIds = [];
    for (let i = 0; i < 3; i += 1) {
      const up = await req(`/uploads?field_id=${mx2Field.id}&col=photo`, {
        method: 'POST', token: tokens.admin, body: await makeJpeg(320, 240), contentType: 'image/jpeg',
      });
      if (up.body?.id) photoIds.push(up.body.id);
    }
    check('矩阵图片子列可上传（带 col 参数）', photoIds.length === 3, `实际 ${photoIds.length} 张`);

    const overImgs = await req('/submissions', {
      method: 'POST', token: tokens.admin,
      body: {
        project_id: mx2Pid,
        values: { [mx2Field.id]: [{ row: '2F', cells: { h: 3.6, items: ['温度'], photo: photoIds } }] },
      },
    });
    check('矩阵图片超过子列上限被拦截',
      overImgs.status === 422 && /最多上传 2 张/.test(JSON.stringify(overImgs.body)),
      JSON.stringify(overImgs.body).slice(0, 140));

    const mx2Post = await req('/submissions', {
      method: 'POST', token: tokens.admin,
      body: {
        project_id: mx2Pid, client_uuid: 'uuid-matrix-2',
        values: {
          [mx2Field.id]: [
            {
              row: '2F',
              cells: {
                seq: 99, h: 3.6, items: ['温度', '压力'], status: '正常',
                photo: [photoIds[0]], owner: '伪造执行人',
              },
            },
            { row: '3F', cells: { h: 3.2, items: ['振动'], status: '异常', photo: [photoIds[1]] } },
          ],
        },
      },
    });
    check('含图片/多选的矩阵记录提交成功', mx2Post.status === 201 || mx2Post.status === 200,
      `HTTP ${mx2Post.status} ${JSON.stringify(mx2Post.body).slice(0, 160)}`);

    const mx2Detail = await req(`/submissions/${mx2Post.body.id}`, { token: tokens.admin });
    const rows2 = mx2Detail.body.values?.[mx2Field.id] || [];
    check('编号子列由服务端回填行号',
      rows2.map((r) => r.cells.seq).join(',') === '1,2',
      JSON.stringify(rows2.map((r) => r.cells.seq)));
    check('执行人子列由服务端回填为提交人（忽略客户端伪造值）',
      rows2.length === 2 && rows2.every((r) => r.cells.owner === '系统管理员'),
      JSON.stringify(rows2.map((r) => r.cells.owner)));
    check('多选子列以数组存储',
      Array.isArray(rows2[0]?.cells?.items) && rows2[0].cells.items.join('、') === '温度、压力',
      JSON.stringify(rows2[0]?.cells?.items));
    check('图片子列存 asset id 数组',
      Array.isArray(rows2[0]?.cells?.photo) && rows2[0].cells.photo.length === 1);
    check('矩阵图片已绑定到该记录', (mx2Detail.body.images || []).length === 2,
      `实际 ${(mx2Detail.body.images || []).length} 张`);

    const mx2Exp = await req('/admin/export', { method: 'POST', token: tokens.admin, body: { project_id: mx2Pid } });
    let mx2Task = null;
    for (let i = 0; i < 50; i += 1) {
      await new Promise((r) => setTimeout(r, 300));
      const t = await req(`/admin/export/${mx2Exp.body.id}`, { token: tokens.admin });
      if (t.body.status === 'done' || t.body.status === 'failed') { mx2Task = t.body; break; }
    }
    check('矩阵新子列导出完成', mx2Task?.status === 'done', mx2Task?.error || 'timeout');

    const mx2Dl = await req(`/admin/export/${mx2Exp.body.id}/download`, { token: tokens.admin, raw: true });
    const mx2Wb = new ExcelJS.Workbook();
    await mx2Wb.xlsx.load(Buffer.from(await mx2Dl.arrayBuffer()));
    const m2 = mx2Wb.getWorksheet('记录');

    check('导出：编号子列为数字行号',
      m2.getCell(3, 3).value === 1 && m2.getCell(4, 3).value === 2,
      `${m2.getCell(3, 3).value} / ${m2.getCell(4, 3).value}`);
    check('导出：多选子列用顿号连接', String(m2.getCell(3, 5).value) === '温度、压力',
      String(m2.getCell(3, 5).value));
    check('导出：执行人子列写提交人', String(m2.getCell(3, 8).value) === '系统管理员',
      String(m2.getCell(3, 8).value));
    check('导出：矩阵图片按行嵌入', m2.getImages().length >= 2, `实际 ${m2.getImages().length} 张`);
    check('导出：含图行行高被撑开', Number(m2.getRow(3).height) > 24, `行高 ${m2.getRow(3).height}`);
    check('导出：矩阵图片列不再留空占位文本',
      m2.getCell(3, 7).value === null || m2.getCell(3, 7).value === '',
      String(m2.getCell(3, 7).value));

    /* ─────────── 9. 审计 ─────────── */
    section('审计日志');
    const audit = await req('/admin/audit?pageSize=100', { token: tokens.admin });
    const actions = new Set(audit.body.logs.map((l) => l.action));
    check('登录/配置/上传/删除/导出均有审计记录',
      ['login', 'config_update', 'upload', 'submission_delete', 'export_create'].every((a) => actions.has(a)));

    /* ─────────── 10. 并发与幂等 ─────────── */
    section('并发与序号唯一性');
    const up5 = await req(`/uploads?field_id=${byName['图片列'].id}`, {
      method: 'POST', token: tokens.collector, body: await makeJpeg(200, 200), contentType: 'image/jpeg',
    });
    // 并发记录不能共用同一张图片（会因图片占用而失败），因此并发用例不带图片字段值
    const fieldsNoImg = (await req(`/projects/${pid}/schema`, { token: tokens.collector })).body.fields
      .filter((f) => f.type !== 'image');
    check('并发前置：字段结构可读', fieldsNoImg.length > 0);

    // 为并发测试新建一个"无必填图片"的项目
    const concProj = await req('/admin/projects', {
      method: 'POST', token: tokens.admin,
      body: {
        name: '并发项目',
        fields: [
          { name: '编号', type: 'seq', sort: 0 },
          { name: '内容', type: 'text', required: true, sort: 1, config: { maxLength: 50 } },
        ],
      },
    });
    const cpid = concProj.body.id;
    await req(`/admin/projects/${cpid}/permissions`, {
      method: 'PUT', token: tokens.admin,
      body: { members: [{ user_id: (await req('/auth/me', { token: tokens.collector })).body.id, perms: ['collect'] }] },
    });
    const cfields = (await req(`/projects/${cpid}/schema`, { token: tokens.collector })).body.fields;
    const textField = cfields.find((f) => f.type === 'text');

    const parallel = await Promise.all(Array.from({ length: 10 }, (_, i) => req('/submissions', {
      method: 'POST', token: tokens.collector,
      body: { project_id: cpid, client_uuid: `conc-${i}`, values: { [textField.id]: `并发-${i}` } },
    })));
    check('并发 10 路全部成功', parallel.every((r) => r.status === 201), JSON.stringify(parallel.map((r) => r.status)));
    const seqs = parallel.map((r) => Number(r.body.seq_no)).sort((a, b) => a - b);
    const uniq = new Set(seqs);
    check('并发序号连续且唯一', uniq.size === 10 && seqs[0] === 1 && seqs[9] === 10, JSON.stringify(seqs));

    /* ─────────── 11. 健康检查 ─────────── */
    section('健康检查');
    const health = await req('/health');
    check('健康检查返回 ok', health.status === 200 && health.body.ok === true && health.body.db === 'up');
  } finally {
    child.kill('SIGKILL');
  }

  console.log(`\n${'─'.repeat(46)}`);
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  if (failed) {
    console.log('失败项：\n - ' + failures.join('\n - '));
    process.exit(1);
  }
  console.log('全部验收项通过 ✔');
}

main().catch((err) => {
  console.error('测试异常：', err);
  process.exit(1);
});
