/**
 * 生产环境复验（3.2.0）：矩阵新子列类型（编号 / 多选 / 单选 / 图片 / 执行人）。
 * 只跑真实站点，跑完自动删除临时项目。用法：node .prod-verify-mx2.mjs
 */
import { readFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import ExcelJS from 'exceljs';
import sharp from 'sharp';

const BASE = 'https://infogather.4231234.xyz';
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const CREDS = Object.fromEntries(
  readFileSync('/tmp/.ig-creds', 'utf8').trim().split('\n').slice(1)
    .map((l) => { const p = l.split('\t'); return [p[1], p[2]]; }),
);
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const PNAME = `矩阵子列生产复验-${STAMP}`;

let pass = 0;
let fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); } else { fail += 1; console.log(`  ✗ ${name} ${extra}`); }
};

async function api(pathname, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers['X-IG-Token'] = token;
  let payload;
  if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(BASE + (pathname.startsWith('/api') ? pathname : `/api${pathname}`), { method, headers, body: payload });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, body: data };
}

async function main() {
  const login = await api('/auth/login', { method: 'POST', body: { username: 'admin', password: CREDS.admin } });
  if (!login.body.token) throw new Error(`登录失败：HTTP ${login.status}`);
  const AT = login.body.token;

  // 清理历史遗留
  const existing = await api('/admin/projects?include_deleted=1', { token: AT });
  const rows = Array.isArray(existing.body) ? existing.body : (existing.body.projects || []);
  for (const p of rows) {
    if (String(p.name || '').startsWith('矩阵子列生产复验-') && !p.deleted_at) {
      await api(`/admin/projects/${p.id}`, { method: 'DELETE', token: AT });
      console.log(`  · 清理遗留项目 #${p.id} ${p.name}`);
    }
  }

  const proj = await api('/admin/projects', {
    method: 'POST', token: AT,
    body: {
      name: PNAME, description: '3.2.0 矩阵子列生产复验（自动创建，请勿保留）',
      fields: [
        { name: '编号', type: 'seq', sort: 0 },
        {
          name: '楼层明细', type: 'matrix', required: true, sort: 1,
          config: {
            rowLabel: '楼层', rows: ['1F', '2F'], allowAddRow: true, maxRows: 10, minRows: 1,
            columns: [
              { key: 'seq', name: '序号', type: 'seq' },
              { key: 'items', name: '巡检项', type: 'multiselect', required: true, options: ['温度', '压力', '振动'] },
              { key: 'status', name: '状态', type: 'select', options: ['正常', '异常'] },
              { key: 'photo', name: '照片', type: 'image', maxImages: 1, allowAlbum: true },
              { key: 'owner', name: '执行人', type: 'executor' },
            ],
          },
        },
      ],
    },
  });
  if (!proj.body.id) throw new Error(`建项目失败：${JSON.stringify(proj.body).slice(0, 200)}`);
  const pid = proj.body.id;
  const schema = await api(`/projects/${pid}/schema`, { token: AT });
  const mf = schema.body.fields.find((f) => f.type === 'matrix');
  check('生产：项目与矩阵字段创建成功', !!mf, JSON.stringify(schema.body).slice(0, 160));

  const shot = '/tmp/prod-mx2.jpg';
  await sharp({ create: { width: 900, height: 700, channels: 3, background: { r: 40, g: 120, b: 200 } } })
    .jpeg({ quality: 88 }).toFile(shot);

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  try {
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await page.type('#username', 'admin');
    await page.type('#password', CREDS.admin);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2' }).catch(() => {}),
      page.click('button[type="submit"], #loginBtn'),
    ]);
    // 管理员登录后会跳到 /admin/，采集端在 /pwa/，必须显式进入
    await page.goto(`${BASE}/pwa/`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('.proj-card', { timeout: 20000 });
    await page.evaluate((n) => {
      const c = [...document.querySelectorAll('.proj-card')].find((x) => x.textContent.includes(n));
      if (!c) throw new Error('未找到复验项目卡片');
      c.click();
    }, PNAME);
    await page.waitForSelector('#newBtn', { timeout: 20000 });
    await page.click('#newBtn');
    await page.waitForSelector('.mx-row', { timeout: 20000 });

    const ro = await page.$$eval('.mx-row .mx-ro', (els) => els.map((e) => e.textContent.trim()));
    check('生产：编号列显示 1、2', ro.filter((t) => t === '1' || t === '2').length === 2, ro.join(','));
    check('生产：执行人列显示当前用户', ro.filter((t) => t === '系统管理员').length === 2, ro.join(','));
    const chips = await page.$$eval('.mx-row .chips .chip', (els) => els.length);
    check('生产：多选子列渲染选项', chips === 6, `实际 ${chips}`);

    await page.evaluate(() => {
      const first = document.querySelectorAll('.mx-row')[0];
      const cs = [...first.querySelectorAll('.chips .chip')];
      cs.find((c) => c.textContent.trim() === '温度')?.click();
      cs.find((c) => c.textContent.trim() === '压力')?.click();
      const sel = first.querySelector('select');
      if (sel) { sel.value = '正常'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    });

    const [chooser] = await Promise.all([
      page.waitForFileChooser({ timeout: 8000 }),
      page.evaluate(() => document.querySelectorAll('.mx-row')[0].querySelector('.mx-img-add').click()),
    ]);
    await chooser.accept([shot]);
    await page.waitForSelector('.mx-row .mx-img-cell img', { timeout: 15000 });
    check('生产：图片子列上传并生成缩略图', true);

    await page.click('#submitBtn');
    await page.waitForFunction((p) => location.hash === `#/p/${p}`, { timeout: 40000 }, pid).catch(() => {});
    const hash = await page.evaluate(() => location.hash);
    const err = await page.evaluate(() => [...document.querySelectorAll('.ff-err')].map((e) => e.textContent).filter(Boolean).join(' | '));
    check('生产：含新子列的矩阵记录提交成功', hash === `#/p/${pid}`, `${hash} ${err}`);

    await page.waitForSelector('[data-rec]', { timeout: 20000 });
    await page.click('[data-rec]');
    await page.waitForSelector('.mx-table', { timeout: 20000 });
    const thumbs = await page.$$eval('.mx-table img.mx-thumb', (els) => els.length);
    const text = await page.$eval('.mx-table tbody', (el) => el.textContent);
    check('生产：详情表格含缩略图', thumbs === 1, `实际 ${thumbs}`);
    check('生产：详情表格有序号与多选拼接', text.includes('温度、压力'), text.slice(0, 80));
    check('生产：录入无前端错误', errs.length === 0, errs.slice(0, 2).join(' ; '));

    // 导出校验（走 API）
    const exp = await api('/admin/export', { method: 'POST', token: AT, body: { project_id: pid } });
    let task = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 400));
      const t = await api(`/admin/export/${exp.body.id}`, { token: AT });
      if (t.body.status === 'done' || t.body.status === 'failed') { task = t.body; break; }
    }
    check('生产：导出完成', task?.status === 'done', task?.error || 'timeout');

    const dl = await fetch(`${BASE}/api/admin/export/${exp.body.id}/download`, { headers: { 'X-IG-Token': AT } });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await dl.arrayBuffer()));
    const ws = wb.getWorksheet('记录');
    check('生产：导出序号子列为数字', ws.getCell(3, 3).value === 1, String(ws.getCell(3, 3).value));
    check('生产：导出多选顿号连接', String(ws.getCell(3, 4).value) === '温度、压力', String(ws.getCell(3, 4).value));
    check('生产：导出单选原值', String(ws.getCell(3, 5).value) === '正常', String(ws.getCell(3, 5).value));
    check('生产：导出图片子列留空（图在单元格里）',
      ws.getCell(3, 6).value === null || ws.getCell(3, 6).value === '', String(ws.getCell(3, 6).value));
    check('生产：导出执行人为提交人', String(ws.getCell(3, 7).value) === '系统管理员', String(ws.getCell(3, 7).value));
    check('生产：导出内嵌矩阵图片', ws.getImages().length >= 1, `实际 ${ws.getImages().length} 张`);
  } finally {
    await browser.close().catch(() => {});
    await api(`/admin/projects/${pid}`, { method: 'DELETE', token: AT });
    console.log(`  · 已删除临时项目 #${pid}`);
  }

  console.log(`\n生产复验：通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) process.exit(1);
}

main().catch((e) => { console.error('复验异常：', e.message); process.exit(1); });
