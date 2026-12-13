/**
 * 生产环境复验：矩阵列全链路（建项目 → 采集端 UI 录入 → 详情表格 → 导出解析 → 清理）。
 * 凭据从 /tmp/.ig-creds（600）读取，不回显。
 */
import puppeteer from 'puppeteer-core';
import ExcelJS from 'exceljs';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = 'https://infogather.4231234.xyz';
const CREDS = Object.fromEntries(readFileSync('/tmp/.ig-creds', 'utf8').trim().split('\n').slice(1)
  .map((l) => { const p = l.split('\t'); return [p[1], p[2]]; }));
const ADMIN_PW = CREDS.admin;
const COL_PW = CREDS.collector2;
const COL_USER = 'collector2';
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const TMP = mkdtempSync(path.join(os.tmpdir(), 'ig-prod-'));

let pass = 0; const fails = [];
const check = (n, c, e = '') => { if (c) { pass += 1; console.log(`  ✓ ${n}`); } else { fails.push(n); console.log(`  ✗ ${n} ${e}`); } };
const sec = (t) => console.log(`\n▌ ${t}`);

async function req(p, { method = 'GET', token, body, raw = false } = {}) {
  const headers = {};
  if (token) headers['X-IG-Token'] = token;
  let payload;
  if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(BASE + (p.startsWith('/api') ? p : `/api${p}`), { method, headers, body: payload });
  if (raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, body: data };
}

const login = async (u, p) => (await req('/auth/login', { method: 'POST', body: { username: u, password: p } })).body;

async function main() {
  console.log(`目标：${BASE}`);
  const admin = await login('admin', ADMIN_PW);
  check('生产 admin 登录成功', !!admin.token);
  const AT = admin.token;

  // 清理历史中断留下的临时项目
  const list = (await req('/admin/projects', { token: AT })).body;
  const rows = Array.isArray(list) ? list : (list.items || []);
  for (const p of rows) {
    if (String(p.name || '').startsWith('矩阵生产复验-')) {
      await req(`/admin/projects/${p.id}`, { method: 'DELETE', token: AT });
      console.log(`  · 清理遗留临时项目 #${p.id} ${p.name}`);
    }
  }

  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 12);
  const pname = `矩阵生产复验-${stamp}`;
  const created = await req('/admin/projects', {
    method: 'POST', token: AT,
    body: {
      name: pname, description: '上线复验用，验完即清理',
      fields: [
        { name: '编号', type: 'seq', sort: 0 },
        { name: '楼栋', type: 'text', sort: 1, config: { maxLength: 40 } },
        {
          name: '楼层明细', type: 'matrix', sort: 2,
          config: {
            rowLabel: '楼层', rows: ['1F', '2F', '3F'], allowAddRow: true, maxRows: 10, minRows: 1,
            requireAllRows: false,
            columns: [
              { key: 'h', name: '层高', type: 'number', required: true, unit: 'm' },
              { key: 'area', name: '面积', type: 'number', required: true, unit: '㎡' },
              { key: 'tenant', name: '租户', type: 'text', maxLength: 30 },
            ],
          },
        },
      ],
    },
  });
  const pid = created.body.id;
  check('生产 API 接受矩阵字段并建项目', created.status === 201 && !!pid, `${created.status} ${JSON.stringify(created.body).slice(0, 160)}`);
  if (!pid) throw new Error('建项目失败，终止');

  const detail = (await req(`/admin/projects/${pid}`, { token: AT })).body;
  const mf = (detail.fields || []).find((f) => f.type === 'matrix');
  check('矩阵配置持久化（3 固定行 / 3 子列）',
    !!mf && mf.config.rows.join(',') === '1F,2F,3F' && mf.config.columns.length === 3,
    JSON.stringify(mf?.config || {}).slice(0, 160));

  const colMe = (await req('/auth/me', { token: (await login(COL_USER, COL_PW)).token })).body;
  await req(`/admin/projects/${pid}/permissions`, {
    method: 'PUT', token: AT, body: { members: [{ user_id: colMe.id, perms: ['collect', 'view'] }] },
  });

  /* 浏览器：采集端完整录入 */
  sec('生产浏览器：采集端录入矩阵');
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
  await page.type('#username', COL_USER);
  await page.type('#password', COL_PW);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2' }).catch(() => {}),
    page.click('button[type="submit"], #loginBtn'),
  ]);
  await new Promise((r) => setTimeout(r, 800));
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('.proj-card', { timeout: 20000 });
  await page.evaluate((n) => {
    const c = [...document.querySelectorAll('.proj-card')].find((x) => x.textContent.includes(n));
    if (!c) throw new Error('未找到复验项目卡片');
    c.click();
  }, pname);
  await page.waitForSelector('#newBtn', { timeout: 20000 });
  await page.click('#newBtn');
  await page.waitForSelector('.mx-row', { timeout: 20000 });

  const cards = await page.$$eval('.mx-row', (e) => e.length);
  const inputs = await page.$$eval('.mx-row .mx-cells .input', (e) => e.length);
  const labels = await page.$$eval('.mx-row .mx-row-name', (e) => e.map((x) => x.textContent.trim()));
  check('采集端渲染 3 张行卡片', cards === 3, `实际 ${cards}`);
  check('每行 3 个子列输入', inputs === 9, `实际 ${inputs}`);
  check('行标签来自后台配置', labels.join(',') === '1F,2F,3F', labels.join(','));

  // 填 3 层 + 楼栋
  await page.evaluate(() => {
    const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    const data = [['4.2', '860', '甲公司'], ['3.9', '780', '乙公司'], ['3.6', '420', '丙公司']];
    document.querySelectorAll('.mx-row').forEach((row, i) => {
      const f = row.querySelectorAll('.mx-cells .input');
      data[i].forEach((v, j) => set(f[j], v));
    });
    const b = [...document.querySelectorAll('.ff')].find((r) => r.textContent.includes('楼栋'))?.querySelector('input,textarea');
    if (b) set(b, 'A 栋');
  });
  await page.click('#submitBtn');
  await page.waitForFunction((p) => location.hash === `#/p/${p}`, { timeout: 30000 }, pid).catch(() => {});
  const hash = await page.evaluate(() => location.hash);
  const toast = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
  check('UI 一次提交矩阵记录成功', hash === `#/p/${pid}`, `${hash} ${toast}`);
  await page.screenshot({ path: path.join(TMP, 'prod-matrix.png') });

  await page.waitForSelector('[data-rec]', { timeout: 20000 });
  await page.click('[data-rec]');
  await page.waitForSelector('.mx-table', { timeout: 20000 });
  const detailRows = await page.$$eval('.mx-table tbody tr', (e) => e.length);
  const text = await page.$eval('.mx-table', (e) => e.textContent);
  check('详情把矩阵渲染成表格（3 行）', detailRows === 3, `实际 ${detailRows}`);
  check('详情含子列数值与租户', text.includes('4.2') && text.includes('丙公司'), text.slice(0, 80));
  check('生产采集端无前端错误', errs.length === 0, errs.slice(0, 2).join(' ; '));
  await ctx.close();

  /* 导出并解析 */
  sec('生产导出与 XLSX 结构');
  const exp = await req('/admin/export', { method: 'POST', token: AT, body: { project_id: pid } });
  let job = exp.body;
  for (let i = 0; i < 60 && job.status !== 'done' && job.status !== 'failed'; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    job = (await req(`/admin/export/${exp.body.id}`, { token: AT })).body;
  }
  check('导出任务完成', job.status === 'done', `${job.status} ${job.error || ''}`);
  const dl = await req(`/admin/export/${exp.body.id}/download`, { token: AT, raw: true });
  check('下载 xlsx 成功', dl.status === 200 && dl.buf.length > 4000, `${dl.status} ${dl.buf.length}B`);
  const xlsx = path.join(TMP, 'prod.xlsx');
  writeFileSync(xlsx, dl.buf);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(xlsx);
  const ws = wb.getWorksheet('记录') || wb.worksheets[0];
  const r1 = ws.getRow(1).values.slice(1).map((v) => (v == null ? '' : String(v)));
  const r2 = ws.getRow(2).values.slice(1).map((v) => (v == null ? '' : String(v)));
  check('第 1 行是组标题（含“楼层明细”）', r1.includes('楼层明细'), r1.join('|'));
  check('第 2 行是子列名含单位', r2.some((v) => v.includes('层高(m)')) && r2.includes('楼层'), r2.join('|'));
  const dataRows = ws.rowCount - 2;
  check('3 行记录展开后行数正确', dataRows === 3, `实际 ${dataRows}`);
  const colOf = (name) => r2.findIndex((v) => v === name) + 1;
  const hCol = colOf('层高(m)');
  check('矩阵单元格为数字类型', typeof ws.getRow(3).getCell(hCol).value === 'number', String(ws.getRow(3).getCell(hCol).value));
  check('冻结前两行', (ws.views?.[0]?.ySplit || 0) === 2, String(ws.views?.[0]?.ySplit));

  /* 清理 */
  sec('清理复验数据');
  const subs = (await req(`/admin/submissions?project_id=${pid}`, { token: AT })).body;
  const listSubs = Array.isArray(subs) ? subs : (subs.items || []);
  for (const s of listSubs) await req(`/admin/submissions/${s.id}/purge`, { method: 'DELETE', token: AT });
  const del = await req(`/admin/projects/${pid}`, { method: 'DELETE', token: AT });
  check('复验记录与项目已清理', del.status === 200 && del.body.ok === true, `${del.status} 记录 ${listSubs.length} 条`);

  await browser.close();
  console.log(`\n${'─'.repeat(46)}`);
  console.log(`通过 ${pass} 项，失败 ${fails.length} 项`);
  if (fails.length) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exit(1); }
  console.log(`全部生产复验项通过 ✔  截图：${TMP}`);
}

main().catch((e) => { console.error('复验异常：', e.message); process.exit(1); });
