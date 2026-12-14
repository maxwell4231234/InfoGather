/**
 * 浏览器验收脚本（移动端视口）：验证采集端离线、水印、草稿、只读、停用等交互。
 * 运行：node scripts/e2e-ui.mjs
 * 需要本机有 Chrome/Chromium（可用 CHROME_PATH 指定）。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import sharp from 'sharp';
import { testDbName, resetTestDb } from './lib/testdb.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.UI_TEST_PORT || 3112);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'infogather-ui-'));
const TEST_DB = testDbName('infogather_ui_test');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name} ${extra}`); }
}
const section = (t) => console.log(`\n▌ ${t}`);

async function req(pathname, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers['X-IG-Token'] = token;
  let payload;
  if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  const res = await fetch(BASE + (pathname.startsWith('/api') ? pathname : `/api${pathname}`), { method, headers, body: payload });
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

function parseCreds(dir) {
  const txt = readFileSync(path.join(dir, 'INITIAL_ACCOUNTS.txt'), 'utf8');
  const out = {};
  for (const line of txt.trim().split('\n').slice(1)) {
    const [, username, password] = line.split('\t');
    if (username) out[username] = password;
  }
  return out;
}

const PROJECT_FIELDS = [
  { name: '编号', type: 'seq', sort: 0 },
  { name: '设备名称', type: 'text', required: true, sort: 1, config: { multiline: false, maxLength: 60, default: '' } },
  { name: '设备类型', type: 'select', multi: false, sort: 2, config: { options: ['水泵', '风机'], default: '水泵' } },
  { name: '巡检项目', type: 'select', multi: true, required: true, sort: 3, config: { options: ['温度', '压力'], default: [] } },
  { name: '是否正常', type: 'checkbox', sort: 4, config: { default: true } },
  { name: '巡检说明', type: 'text', sort: 5, config: { multiline: true, maxLength: 500, default: '' } },
  { name: '巡检照片', type: 'image', required: true, sort: 6, config: { maxImages: 3, requireCamera: true, allowAlbum: true } },
  { name: '巡检日期', type: 'date', sort: 7, config: { defaultToday: true } },
  { name: '巡检时间', type: 'time', sort: 8, config: { defaultNow: true } },
  { name: '执行人', type: 'executor', sort: 9 },
];

async function main() {
  console.log(`测试数据库：${TEST_DB}（运行前清空）`);
  await resetTestDb(TEST_DB);

  const child = spawn(process.execPath, ['--no-warnings', 'server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_NAME: TEST_DB,
      INFO_DATA_DIR: DATA_DIR,
      ADMIN_PASSWORD: 'AdminUi123',
      COLLECTOR_PASSWORD: 'CollectorUi123',
      VIEWER_PASSWORD: 'ViewerUi123',
      COLLECTOR2_PASSWORD: 'Collector2Ui123',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));

  if (!(await waitReady())) {
    console.error('服务启动失败：\n' + logs.join(''));
    child.kill('SIGKILL');
    process.exit(1);
  }

  const creds = parseCreds(DATA_DIR);

  // 准备一张真实图片供上传
  const imgPath = path.join(DATA_DIR, 'shot.jpg');
  await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 80, b: 40 } } })
    .jpeg({ quality: 85 }).toFile(imgPath);

  // 用 API 准备项目与授权
  const adminToken = (await req('/auth/login', { method: 'POST', body: { username: 'admin', password: creds.admin } })).body.token;
  const colMe = await req('/auth/me', { token: (await req('/auth/login', { method: 'POST', body: { username: 'collector', password: creds.collector } })).body.token });
  const colId = colMe.body.id;

  const created = await req('/admin/projects', {
    method: 'POST', token: adminToken,
    body: { name: '验收项目', description: 'UI 验收用', fields: PROJECT_FIELDS },
  });
  const pid = created.body.id;
  await req(`/admin/projects/${pid}/permissions`, {
    method: 'PUT', token: adminToken,
    body: { members: [{ user_id: colId, perms: ['collect', 'view'] }] },
  });

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  const shot = async (name) => { try { await page.screenshot({ path: path.join(DATA_DIR, `${name}.png`) }); } catch { /* ignore */ } };

  try {
    /* ─────────── 登录与项目同步 ─────────── */
    section('验收 2：登录与项目同步');
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await page.type('#username', 'collector');
    await page.type('#password', creds.collector);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2' }),
      page.click('#loginBtn'),
    ]);
    check('登录后进入采集端', page.url().includes('/pwa/'));
    await page.waitForSelector('.proj-card', { timeout: 10000 });
    const cardsText = await page.$$eval('.proj-card', (els) => els.map((e) => e.textContent).join(' | '));
    check('收集端显示被授权项目', cardsText.includes('验收项目'), cardsText.slice(0, 100));
    await shot('01-list');

    /** 按项目名点击卡片，避免依赖列表顺序 */
    const openProject = async (name) => {
      await page.waitForSelector('.proj-card', { timeout: 10000 });
      await page.evaluate((n) => {
        const card = [...document.querySelectorAll('.proj-card')].find((c) => c.textContent.includes(n));
        if (!card) throw new Error(`未找到项目卡片：${n}`);
        card.click();
      }, name);
      await page.waitForSelector('.hero, #newBtn', { timeout: 10000 });
    };

    /* ─────────── 表单渲染 ─────────── */
    section('验收 1：表单字段渲染');
    await openProject('验收项目');
    await page.waitForSelector('#newBtn', { timeout: 8000 });
    await page.click('#newBtn');
    await page.waitForSelector('#formHost .ff', { timeout: 8000 });
    const fieldCount = await page.$$eval('#formHost .ff', (els) => els.length);
    check('表单渲染全部 10 个字段', fieldCount === 10, `实际 ${fieldCount}`);

    const seqText = await page.$eval('.seq-pill', (el) => el.textContent);
    check('离线/未上传时编号显示「待分配」', seqText.includes('待分配'));

    /* ─────────── 填写 + 图片水印 ─────────── */
    section('验收 2：离线填写与图片水印');
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('.ff')].find((r) => r.querySelector('.ff-name')?.textContent.includes('设备名称'));
      const el = row.querySelector('input.input');
      el.value = '一号水泵';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('.ff')].find((r) => r.querySelector('.ff-name')?.textContent.includes('巡检项目'));
      [...row.querySelectorAll('.chip')].find((c) => c.textContent === '温度')?.click();
    });
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('.ff')].find((r) => r.querySelector('.ff-name')?.textContent.includes('巡检说明'));
      const el = row.querySelector('textarea.input');
      el.value = '运行正常，无异常噪音';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const [chooser] = await Promise.all([
      page.waitForFileChooser({ timeout: 8000 }),
      page.evaluate(() => {
        const btns = [...document.querySelectorAll('.img-actions button')];
        (btns.find((b) => b.textContent.includes('拍照')) || btns[0])?.click();
      }),
    ]);
    await chooser.accept([imgPath]);
    await page.waitForSelector('.img-cell img', { timeout: 15000 });
    check('图片可拍照添加并显示缩略图', true);
    await shot('02-form');

    // 读取 IndexedDB 中的水印文案（客户端生成，存于草稿图片项 text）
    const watermarkTexts = () => page.evaluate(async () => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('infogather-pwa', 1);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const drafts = await new Promise((res) => {
        const r = db.transaction('drafts', 'readonly').objectStore('drafts').getAll();
        r.onsuccess = () => res(r.result);
      });
      return drafts.flatMap((d) => Object.values(d.values || {}))
        .filter((v) => Array.isArray(v))
        .flatMap((arr) => arr.filter((x) => x && typeof x.text === 'string').map((x) => x.text));
    });

    // 等自动保存（600ms 防抖）
    await new Promise((r) => setTimeout(r, 1200));
    const texts = await watermarkTexts();
    const wm = texts.join(' | ');
    check('水印包含执行人', wm.includes('李收集'), wm);
    check('水印包含拍摄时间', /\d{4}\/\d{1,2}\/\d{1,2}|\d{1,2}:\d{2}/.test(wm), wm);
    // 水印只保留人员与时间：项目名 / 记录编号 / 字段名都不该出现在画面上
    check('水印不含项目名', !wm.includes('验收项目'), wm);
    check('水印不含记录编号', !/编号|待分配/.test(wm), wm);
    check('水印不含字段名', !/巡检说明|设备名称/.test(wm), wm);
    check('水印不含定位信息', !/GPS|经纬度|latitude|longitude|定位/i.test(wm), wm);

    /* ─────────── 离线写入 + 刷新持久化 ─────────── */
    section('验收 2：离线草稿持久化');
    await page.setOfflineMode(true);
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('.ff')].find((r) => r.querySelector('.ff-name')?.textContent.includes('巡检说明'));
      const el = row.querySelector('textarea.input');
      el.value = '离线修改后的说明';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 1200));
    const offlineSaved = await page.evaluate(async () => {
      const db = await new Promise((res) => {
        const r = indexedDB.open('infogather-pwa', 1);
        r.onsuccess = () => res(r.result);
      });
      const drafts = await new Promise((res) => {
        const r = db.transaction('drafts', 'readonly').objectStore('drafts').getAll();
        r.onsuccess = () => res(r.result);
      });
      return drafts.some((d) => Object.values(d.values || {}).includes('离线修改后的说明'));
    });
    check('离线状态下修改可写入 IndexedDB', offlineSaved);

    await page.setOfflineMode(false);
    await page.reload({ waitUntil: 'networkidle2' });
    await page.waitForSelector('#formHost .ff', { timeout: 12000 });
    const restored = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.ff')].find((r) => r.querySelector('.ff-name')?.textContent.includes('巡检说明'));
      return row?.querySelector('textarea.input')?.value || '';
    });
    check('关闭/刷新应用后草稿仍在', restored === '离线修改后的说明', restored);
    await shot('03-restored');

    /* ─────────── 上传 ─────────── */
    section('验收 3：上传与编号回填');
    await page.click('#submitBtn');
    await page.waitForFunction(() => /编号\s*1/.test(document.body.textContent) || document.querySelector('[data-rec]'), { timeout: 25000 });
    const afterUpload = await page.evaluate(() => document.body.textContent);
    check('上传成功后显示服务器分配的正式编号', /编号\s*1/.test(afterUpload), afterUpload.slice(0, 120));
    await shot('04-uploaded');

    /* ─────────── 已上传只读 ─────────── */
    section('验收 4：已上传记录只读');
    await page.waitForSelector('[data-rec]', { timeout: 10000 });
    await page.click('[data-rec]');
    await page.waitForSelector('.rec-head', { timeout: 10000 });
    const recText = await page.evaluate(() => document.querySelector('.rec-head')?.textContent || '');
    check('记录详情为只读', recText.includes('只读'));
    const hasEditEntry = await page.evaluate(() => {
      // 只检查可点击控件，避免把"不可编辑或删除"的提示文案误判为入口
      const nodes = [...document.querySelectorAll('button, .link, [data-del-draft], [data-rec] [data-act]')];
      return nodes.some((n) => /编辑|删除/.test(n.textContent || ''));
    });
    check('已上传记录无编辑/删除入口', !hasEditEntry);
    const recMeta = await page.evaluate(() => document.querySelector('.rec-meta')?.textContent || '');
    check('记录详情显示执行人', recMeta.includes('李收集'), recMeta);
    await shot('05-record');

    /* ─────────── 草稿删除 ─────────── */
    section('验收 4：草稿删除与二次确认');
    // 新建一条草稿后返回项目页
    await page.evaluate(() => { location.hash = '#/'; });
    await page.waitForSelector('.proj-card', { timeout: 8000 });
    await openProject('验收项目');
    await page.waitForSelector('#newBtn', { timeout: 8000 });
    await page.click('#newBtn');
    await page.waitForSelector('#formHost .ff', { timeout: 8000 });
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('.ff')].find((r) => r.querySelector('.ff-name')?.textContent.includes('设备名称'));
      const el = row.querySelector('input.input');
      el.value = '待删草稿';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 1000));
    await page.click('#saveDraft');
    await new Promise((r) => setTimeout(r, 600));
    await page.evaluate((pid) => { location.hash = `/p/${pid}`; }, pid);
    await page.waitForSelector('[data-del-draft]', { timeout: 10000 });

    // 取消删除
    await page.click('[data-del-draft]');
    await page.waitForSelector('.modal-mask [data-act="cancel"]', { timeout: 5000 });
    check('删除草稿弹出二次确认', true);
    await page.mouse.click(8, 8); // 点遮罩空白处
    await new Promise((r) => setTimeout(r, 300));
    const maskStill = await page.$$eval('.modal-mask', (els) => els.length);
    check('点遮罩不会关闭确认框', maskStill === 1, `剩余 ${maskStill}`);
    await page.click('.modal-mask [data-act="cancel"]');
    await new Promise((r) => setTimeout(r, 400));
    const stillThere = await page.$$eval('[data-del-draft]', (els) => els.length);
    check('取消后草稿仍在', stillThere >= 1);

    // 确认删除
    await page.click('[data-del-draft]');
    await page.waitForSelector('.modal-mask [data-act="ok"]', { timeout: 5000 });
    await page.click('.modal-mask [data-act="ok"]');
    await new Promise((r) => setTimeout(r, 800));
    const remainDrafts = await page.$$eval('[data-draft]', (els) => els.length);
    check('确认后草稿被删除', remainDrafts === 0, `剩余 ${remainDrafts}`);

    /* ─────────── 停用项目 ─────────── */
    section('验收 8：停用项目');
    await req(`/admin/projects/${pid}`, { method: 'PUT', token: adminToken, body: { status: 'disabled' } });
    // 先切到列表路由再整页刷新，确保 init 里的同步拿到最新状态
    await page.evaluate(() => { location.hash = '#/'; });
    await page.reload({ waitUntil: 'networkidle2' });
    await page.waitForSelector('.proj-card', { timeout: 12000 });
    await page.waitForFunction(() => {
      const card = document.querySelector('.proj-card');
      return card && /已停用/.test(card.textContent);
    }, { timeout: 12000 }).catch(() => {});
    const listText = await page.evaluate(() => document.body.textContent);
    check('项目停用后标记「已停用」', listText.includes('已停用'), listText.slice(0, 120));

    await openProject('验收项目');
    await page.waitForSelector('.hero', { timeout: 8000 });
    const disabledBtn = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('button')];
      const b = btns.find((x) => x.textContent.includes('新增'));
      return { text: b?.textContent || '', disabled: !!b?.disabled };
    });
    check('项目停用后新增记录入口不可用', disabledBtn.disabled === true, JSON.stringify(disabledBtn));

    const canStillSee = await page.evaluate(() => !!document.querySelector('[data-rec]'));
    check('停用后仍可查看已上传记录', canStillSee);
    await shot('06-disabled');

    /* ─────────── 后台字段编辑器 ─────────── */
    section('验收 9：后台字段编辑器（选择列选项）');
    const adminPage = await browser.newPage();
    await adminPage.setViewport({ width: 1280, height: 900 });
    const adminErrors = [];
    adminPage.on('pageerror', (e) => adminErrors.push(e.message));
    await adminPage.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    const me = (await req('/auth/me', { token: adminToken })).body;
    await adminPage.evaluate(([t, u]) => {
      localStorage.setItem('ig_token', t);
      localStorage.setItem('ig_user', JSON.stringify(u));
    }, [adminToken, me]);
    await adminPage.goto(`${BASE}/admin/#projects`, { waitUntil: 'networkidle2' });
    await adminPage.waitForSelector('tr[data-pid]', { timeout: 10000 });
    await adminPage.evaluate(() => {
      const row = [...document.querySelectorAll('tr[data-pid]')].find((r) => r.textContent.includes('验收项目'));
      if (!row) throw new Error('未找到验收项目的编辑入口');
      row.querySelector('[data-act="edit"]').click();
    });
    await adminPage.waitForSelector('.field-row', { timeout: 10000 });

    const rowIndexOf = (fieldName) => adminPage.evaluate((n) => [...document.querySelectorAll('.field-row')]
      .findIndex((r) => r.querySelector('[data-k="name"]')?.value === n), fieldName);

    // 单选列：输入后回车
    const iSingle = await rowIndexOf('设备类型');
    const optInput = await adminPage.$(`[data-i="${iSingle}"] [data-newopt]`);
    await optInput.click({ clickCount: 3 });
    await optInput.type('阀门');
    await adminPage.keyboard.press('Enter');
    await new Promise((r) => setTimeout(r, 250));
    const singleTags = await adminPage.$$eval(`[data-i="${iSingle}"] .opt-tag`, (els) => els.map((e) => e.textContent.replace('×', '').trim()));
    check('选择列输入后回车可新增选项', singleTags.includes('阀门'), singleTags.join(','));
    const defOpts = await adminPage.$$eval(`[data-i="${iSingle}"] [data-cfg="default"] option`, (els) => els.map((e) => e.value));
    check('单选默认值下拉随选项同步', defOpts.includes('阀门'), defOpts.join('|'));

    // 多选列：「+ 添加」按钮 + 默认值勾选
    const iMulti = await rowIndexOf('巡检项目');
    await adminPage.evaluate((i) => {
      const inp = document.querySelector(`[data-i="${i}"] [data-newopt]`);
      inp.value = '流量';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector(`[data-i="${i}"] [data-addopt]`).click();
    }, iMulti);
    await new Promise((r) => setTimeout(r, 250));
    const multiTags = await adminPage.$$eval(`[data-i="${iMulti}"] .opt-tag`, (els) => els.map((e) => e.textContent.replace('×', '').trim()));
    check('「+ 添加」按钮可新增选项', multiTags.includes('流量'), multiTags.join(','));
    const multiDefs = await adminPage.$$eval(`[data-i="${iMulti}"] [data-cfgdef]`, (els) => els.length);
    check('多选默认值渲染为可勾选项', multiDefs === multiTags.length, `勾选项 ${multiDefs} / 选项 ${multiTags.length}`);

    try { await adminPage.screenshot({ path: path.join(DATA_DIR, '07-admin-options.png') }); } catch { /* ignore */ }

    // 不保存，直接关闭抽屉
    await adminPage.evaluate(() => document.querySelector('.drawer [data-act="close"]').click());
    await new Promise((r) => setTimeout(r, 300));
    check('后台字段编辑器无前端错误', adminErrors.length === 0, adminErrors.slice(0, 2).join(' ; '));

    /* ─────────── 10. 抽屉只开一层 ─────────── */
    section('验收 10：编辑抽屉不会被重复打开');
    // 反复在「用户与权限 / 项目管理」间切换。修复前 #body 上的 click 监听每次渲染都累加，
    // 点一次「编辑」会同时弹出 N 个一模一样的抽屉，看起来像"关闭要点好几次才退得出去"。
    for (const h of ['#users', '#projects', '#users', '#projects']) {
      await adminPage.evaluate((x) => { location.hash = x; }, h);
      await new Promise((r) => setTimeout(r, 350));
    }
    await adminPage.waitForSelector('tr[data-pid]', { timeout: 10000 });
    const maskCount = () => adminPage.evaluate(() => document.querySelectorAll('.drawer-mask').length);

    await adminPage.evaluate(() => document.querySelector('tr[data-pid] [data-act="edit"]').click());
    await adminPage.waitForSelector('.drawer-mask', { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 250));
    const opened = await maskCount();
    check('点一次「编辑」只打开一个抽屉', opened === 1, `实际 ${opened} 个`);

    await adminPage.mouse.click(20, 300); // 点抽屉外的遮罩空白处
    await new Promise((r) => setTimeout(r, 250));
    const outsideClick = await maskCount();
    check('点遮罩不会关闭抽屉', outsideClick === 1, `剩余 ${outsideClick} 个`);

    await adminPage.evaluate(() => document.querySelector('.drawer-head [data-act="close"]').click());
    await new Promise((r) => setTimeout(r, 250));
    const afterClose = await maskCount();
    check('点一次「关闭」即退出抽屉', afterClose === 0, `剩余 ${afterClose} 个`);

    await adminPage.evaluate(() => document.querySelector('tr[data-pid] [data-act="edit"]').click());
    await adminPage.waitForSelector('.drawer-mask', { timeout: 8000 });
    await adminPage.keyboard.press('Escape');
    await new Promise((r) => setTimeout(r, 250));
    check('Esc 可关闭抽屉', (await maskCount()) === 0);

    // 跨页监听残留：用户页点「编辑」只应弹「编辑用户」，不应触发项目抽屉
    await adminPage.evaluate(() => { location.hash = '#users'; });
    await adminPage.waitForSelector('tr[data-uid]', { timeout: 10000 });
    await adminPage.evaluate(() => document.querySelector('tr[data-uid] [data-act="edit"]').click());
    await adminPage.waitForSelector('.drawer-mask', { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 250));
    const uDrawers = await maskCount();
    const uTitle = await adminPage.$eval('.drawer-head h3', (el) => el.textContent.trim());
    check('用户页点「编辑」只弹「编辑用户」抽屉', uDrawers === 1 && uTitle === '编辑用户', `${uDrawers} 个 / ${uTitle}`);
    await adminPage.evaluate(() => document.querySelector('.drawer-head [data-close]').click());
    await new Promise((r) => setTimeout(r, 200));

    /* ─────────── 10b. 新建用户（回归：新建被误判成编辑） ─────────── */
    section('验收 10b：新建用户可输入账号并保存');
    // 修复前「+ 新建用户」直接把 openUserEditor 当回调，MouseEvent 被当成用户对象 →
    // 标题变「编辑用户」、账号框禁用，保存走 PUT /admin/users/undefined → 提示「用户不存在」
    await adminPage.evaluate(() => document.getElementById('newUser').click());
    await adminPage.waitForSelector('.drawer-mask #uName', { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 200));
    const newTitle = await adminPage.$eval('.drawer-head h3', (el) => el.textContent.trim());
    const accState = await adminPage.$eval('#uName', (el) => ({ disabled: el.disabled, value: el.value }));
    check('点「新建用户」弹出「新建用户」抽屉', newTitle === '新建用户', newTitle);
    check('账号输入框可编辑且为空', accState.disabled === false && accState.value === '', JSON.stringify(accState));

    const newAccount = `ui${Date.now().toString(36).slice(-6)}`;
    await adminPage.type('#uName', newAccount);
    await adminPage.type('#uReal', 'UI 新建');
    await adminPage.type('#uPwd', 'abc123');
    await adminPage.evaluate(() => document.getElementById('saveUser').click());
    await new Promise((r) => setTimeout(r, 900));
    const afterSave = await adminPage.evaluate((acc) => ({
      drawers: document.querySelectorAll('.drawer-mask').length,
      hit: [...document.querySelectorAll('tr[data-uid] b')].some((b) => b.textContent.trim() === acc),
    }), newAccount);
    check('保存后抽屉关闭', afterSave.drawers === 0, `剩余 ${afterSave.drawers} 个`);
    check('新账号出现在列表中', afterSave.hit, newAccount);

    /* ─────────── 11. 矩阵列录入 ─────────── */
    section('验收 11：矩阵列录入（行 × 列）');
    const mxProject = await req('/admin/projects', {
      method: 'POST', token: adminToken,
      body: {
        name: '矩阵 UI 验收', description: '',
        fields: [
          { name: '编号', type: 'seq', sort: 0 },
          { name: '楼栋', type: 'text', required: true, sort: 1, config: { maxLength: 40 } },
          {
            name: '楼层明细', type: 'matrix', required: true, sort: 2,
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
    const mxPidUi = mxProject.body.id;
    await req(`/admin/projects/${mxPidUi}/permissions`, {
      method: 'PUT', token: adminToken,
      body: { members: [{ user_id: colId, perms: ['collect', 'view'] }] },
    });

    // 用独立上下文：同源页面共享 localStorage，复用会拿到前面 adminPage 写入的 admin token
    const mxCtx = browser.createBrowserContext
      ? await browser.createBrowserContext()
      : await browser.createIncognitoBrowserContext();
    const mxPage = await mxCtx.newPage();
    await mxPage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const mxErrors = [];
    mxPage.on('pageerror', (e) => mxErrors.push(e.message));
    await mxPage.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await mxPage.type('#username', 'collector');
    await mxPage.type('#password', creds.collector);
    await Promise.all([
      mxPage.waitForNavigation({ waitUntil: 'networkidle2' }).catch(() => {}),
      mxPage.click('button[type="submit"], #loginBtn'),
    ]);
    await new Promise((r) => setTimeout(r, 800));
    // 走正常入口：首页 → 项目卡片 → 新增记录（直接跳 hash 会赶在项目列表加载前，路由拿不到项目）
    await mxPage.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await mxPage.waitForSelector('.proj-card', { timeout: 15000 });
    await mxPage.evaluate(() => {
      const card = [...document.querySelectorAll('.proj-card')].find((c) => c.textContent.includes('矩阵 UI 验收'));
      if (!card) throw new Error('未找到矩阵验收项目卡片');
      card.click();
    });
    await mxPage.waitForSelector('#newBtn', { timeout: 15000 });
    await mxPage.click('#newBtn');
    await mxPage.waitForSelector('.mx-row', { timeout: 15000 });

    const mxCards = await mxPage.$$eval('.mx-row', (els) => els.length);
    check('矩阵列按 3 个固定行渲染成 3 张行卡片', mxCards === 3, `实际 ${mxCards}`);
    const mxInputs = await mxPage.$$eval('.mx-row .mx-cells .input', (els) => els.length);
    check('每张行卡片包含 3 个子列输入', mxInputs === 9, `实际 ${mxInputs}`);
    const mxRowNames = await mxPage.$$eval('.mx-row .mx-row-name', (els) => els.map((e) => e.textContent.trim()));
    check('固定行标签来自后台配置', mxRowNames.join(',') === '1F,2F,3F', mxRowNames.join(','));

    await mxPage.evaluate(() => {
      const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const first = document.querySelectorAll('.mx-row')[0];
      const f = first.querySelectorAll('.mx-cells .input');
      set(f[0], '4.2'); set(f[1], '860'); set(f[2], '甲公司');
      const second = document.querySelectorAll('.mx-row')[1];
      const g = second.querySelectorAll('.mx-cells .input');
      set(g[0], '3.9'); set(g[1], '780'); set(g[2], '乙公司');
    });

    await mxPage.click('.mx-add');
    await new Promise((r) => setTimeout(r, 250));
    const afterAdd = await mxPage.$$eval('.mx-row', (els) => els.length);
    check('「+ 添加楼层」可追加一行', afterAdd === 4, `实际 ${afterAdd}`);
    await mxPage.evaluate(() => {
      const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
      const cards = document.querySelectorAll('.mx-row');
      const last = cards[cards.length - 1];
      const label = last.querySelector('.mx-row-input');
      set(label, '6F');
      const inp = last.querySelectorAll('.mx-cells .input');
      set(inp[0], '3.6'); set(inp[1], '420'); set(inp[2], '丙公司');
    });

    // 楼栋必填，先补上再提交
    await mxPage.evaluate(() => {
      const el = [...document.querySelectorAll('.ff')].find((r) => r.textContent.includes('楼栋'))?.querySelector('input,textarea');
      if (el) { el.value = 'A 栋'; el.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    const btnState = await mxPage.evaluate(() => {
      const b = document.getElementById('submitBtn');
      return b ? { disabled: b.disabled, text: b.textContent.trim() } : null;
    });
    check('提交按钮在矩阵填完后可用', !!btnState && !btnState.disabled, JSON.stringify(btnState));
    await mxPage.click('#submitBtn');
    // 表单页本身就有"编号 待分配"，不能用"页面含编号"判断成功，必须看是否跳回项目页
    await mxPage.waitForFunction(
      (pid) => location.hash === `#/p/${pid}`, { timeout: 25000 }, mxPidUi,
    ).catch(() => {});
    const mxHash = await mxPage.evaluate(() => location.hash);
    const mxToast = await mxPage.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
    const mxFfErr = await mxPage.evaluate(() => [...document.querySelectorAll('.ff-err')].map((e) => e.textContent).filter(Boolean).join(' | '));
    check('矩阵记录可一次提交成功', mxHash === `#/p/${mxPidUi}`, `${mxHash} 提示:${mxToast}${mxFfErr ? ` 错误:${mxFfErr}` : ''}`);
    try { await mxPage.screenshot({ path: path.join(DATA_DIR, '08-matrix-form.png') }); } catch { /* ignore */ }

    await mxPage.waitForSelector('[data-rec]', { timeout: 15000 });
    await mxPage.click('[data-rec]');
    await mxPage.waitForSelector('.mx-table', { timeout: 15000 });
    const mxTableCells = await mxPage.$$eval('.mx-table tbody tr', (els) => els.length);
    check('记录详情把矩阵渲染成表格（3 行）', mxTableCells === 3, `实际 ${mxTableCells}`);
    const mxTableText = await mxPage.$eval('.mx-table', (el) => el.textContent);
    check('详情表格含追加行与数值', mxTableText.includes('6F') && mxTableText.includes('4.2'), mxTableText.slice(0, 80));
    check('矩阵录入无前端错误', mxErrors.length === 0, mxErrors.slice(0, 2).join(' ; '));

    /* ─────────── 13. 矩阵新子列类型 ─────────── */
    section('验收 13：矩阵新子列类型（编号 / 多选 / 单选 / 图片 / 执行人）');
    const mx2Project = await req('/admin/projects', {
      method: 'POST', token: adminToken,
      body: {
        name: '矩阵子列 UI 验收', description: '',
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
    const mx2PidUi = mx2Project.body.id;
    await req(`/admin/projects/${mx2PidUi}/permissions`, {
      method: 'PUT', token: adminToken,
      body: { members: [{ user_id: colId, perms: ['collect', 'view'] }] },
    });

    await mxPage.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await mxPage.waitForSelector('.proj-card', { timeout: 15000 });
    await mxPage.evaluate(() => {
      const card = [...document.querySelectorAll('.proj-card')].find((c) => c.textContent.includes('矩阵子列 UI 验收'));
      if (!card) throw new Error('未找到矩阵子列验收项目卡片');
      card.click();
    });
    await mxPage.waitForSelector('#newBtn', { timeout: 15000 });
    await mxPage.click('#newBtn');
    await mxPage.waitForSelector('.mx-row', { timeout: 15000 });

    const roTexts = await mxPage.$$eval('.mx-row .mx-ro', (els) => els.map((e) => e.textContent.trim()));
    check('编号列按行渲染 1、2', roTexts.filter((t) => t === '1' || t === '2').length === 2, roTexts.join(','));
    check('执行人列显示当前登录人', roTexts.filter((t) => t === '李收集').length === 2, roTexts.join(','));
    const chipCount = await mxPage.$$eval('.mx-row .chips .chip', (els) => els.length);
    check('多选子列渲染成选项按钮', chipCount === 6, `实际 ${chipCount}`);
    const selCount = await mxPage.$$eval('.mx-row .mx-cells select', (els) => els.length);
    check('单选子列渲染成下拉', selCount === 2, `实际 ${selCount}`);
    const addBtns = await mxPage.$$eval('.mx-row .mx-img-add', (els) => els.length);
    check('图片子列每行一个添加入口', addBtns === 2, `实际 ${addBtns}`);

    // 点选多选：第一行选「温度」「压力」
    await mxPage.evaluate(() => {
      const first = document.querySelectorAll('.mx-row')[0];
      const chips = [...first.querySelectorAll('.chips .chip')];
      chips.find((c) => c.textContent.trim() === '温度')?.click();
      chips.find((c) => c.textContent.trim() === '压力')?.click();
    });
    const onChips = await mxPage.$$eval('.mx-row .chips .chip.on', (els) => els.map((e) => e.textContent.trim()));
    check('多选子列可勾选多项', onChips.join(',') === '温度,压力', onChips.join(','));

    // 通过文件选择器给第一行图片子列加一张图（走真实上传前的水印处理链路）
    let imgAdded = false;
    try {
      const [chooser] = await Promise.all([
        mxPage.waitForFileChooser({ timeout: 6000 }),
        mxPage.evaluate(() => document.querySelectorAll('.mx-row')[0].querySelector('.mx-img-add').click()),
      ]);
      await chooser.accept([imgPath]);
      await mxPage.waitForSelector('.mx-row .mx-img-cell img', { timeout: 10000 });
      imgAdded = true;
    } catch (err) {
      imgAdded = false;
    }
    check('图片子列可选择图片并生成缩略图', imgAdded);

    await mxPage.click('#submitBtn');
    await mxPage.waitForFunction(
      (pid) => location.hash === `#/p/${pid}`, { timeout: 25000 }, mx2PidUi,
    ).catch(() => {});
    const mx2AfterHash = await mxPage.evaluate(() => location.hash);
    const mx2Err = await mxPage.evaluate(() => [...document.querySelectorAll('.ff-err')]
      .map((e) => e.textContent).filter(Boolean).join(' | '));
    check('含新子列的矩阵记录可提交', mx2AfterHash === `#/p/${mx2PidUi}`, `${mx2AfterHash} ${mx2Err}`);

    await mxPage.waitForSelector('[data-rec]', { timeout: 15000 });
    await mxPage.click('[data-rec]');
    await mxPage.waitForSelector('.mx-table', { timeout: 15000 });
    const mx2DetailRows = await mxPage.$$eval('.mx-table tbody tr', (els) => els.length);
    check('详情表格只显示已填行', mx2DetailRows === 1, `实际 ${mx2DetailRows}`);
    const mx2Thumbs = await mxPage.$$eval('.mx-table img.mx-thumb', (els) => els.length);
    check('详情表格把图片列渲染成缩略图', mx2Thumbs === 1, `实际 ${mx2Thumbs}`);
    const mx2Text = await mxPage.$eval('.mx-table tbody', (el) => el.textContent);
    check('详情表格含序号与多选拼接',
      mx2Text.includes('1') && mx2Text.includes('温度、压力'), mx2Text.slice(0, 90));
    check('矩阵新子列录入无前端错误', mxErrors.length === 0, mxErrors.slice(0, 2).join(' ; '));

    /* ─────────── 12. 后台矩阵配置器 ─────────── */
    section('验收 12：后台矩阵字段配置器');
    await adminPage.bringToFront();
    await adminPage.goto(`${BASE}/admin/#projects`, { waitUntil: 'networkidle2' });
    await adminPage.waitForSelector('#newProject', { timeout: 10000 });
    await adminPage.click('#newProject');
    await adminPage.waitForSelector('.field-row', { timeout: 10000 });
    await adminPage.evaluate(() => {
      document.querySelector('#addField').click();
    });
    await new Promise((r) => setTimeout(r, 200));
    await adminPage.evaluate(() => {
      const rows = document.querySelectorAll('.field-row');
      const last = rows[rows.length - 1];
      const sel = last.querySelector('[data-k="type"]');
      sel.value = 'matrix';
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await adminPage.waitForSelector('.mx-cfg', { timeout: 8000 });
    check('选择「矩阵列」后出现行列配置区', true);

    await adminPage.evaluate(() => {
      const input = document.querySelector('.mx-cfg [data-mxrow-new]');
      input.value = '1F';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 250));
    const rowTags = await adminPage.$$eval('.mx-cfg .opt-tag', (els) => els.map((e) => e.textContent.replace('×', '').trim()));
    check('回车可添加固定行标签', rowTags.includes('1F'), rowTags.join(','));

    await adminPage.evaluate(() => { document.querySelector('.mx-cfg [data-mxcol-add]').click(); });
    await new Promise((r) => setTimeout(r, 250));
    const colRows = await adminPage.$$eval('.mx-cfg .mx-cfg-col', (els) => els.length);
    check('「+ 添加子列」可新增子列', colRows === 1, `实际 ${colRows}`);

    const colTypeOptions = await adminPage.$$eval('.mx-cfg-col select[data-mxcol$=".type"] option', (els) => els.map((e) => e.value));
    check('子列类型含编号/图片/单选/多选/执行人',
      ['seq', 'image', 'select', 'multiselect', 'executor'].every((t) => colTypeOptions.includes(t)),
      colTypeOptions.join(','));

    await adminPage.evaluate(() => {
      const sel = document.querySelector('.mx-cfg-col select[data-mxcol$=".type"]');
      sel.value = 'image';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 300));
    const hasMaxImages = await adminPage.evaluate(
      () => !!document.querySelector('.mx-cfg-col input[data-mxcol$=".maxImages"]'));
    check('子列选「图片」后出现张数/拍照配置', hasMaxImages);

    await adminPage.evaluate(() => {
      const sel = document.querySelector('.mx-cfg-col select[data-mxcol$=".type"]');
      sel.value = 'multiselect';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await new Promise((r) => setTimeout(r, 300));
    const hasOptions = await adminPage.evaluate(
      () => !!document.querySelector('.mx-cfg-col input[data-mxcol$=".options"]'));
    check('子列选「多选」后出现选项输入', hasOptions);
    try { await adminPage.screenshot({ path: path.join(DATA_DIR, '09-admin-matrix.png') }); } catch { /* ignore */ }
    await adminPage.evaluate(() => document.querySelector('.drawer-head [data-act="close"]').click());
    await mxCtx.close();
    await adminPage.close();

    /* ─────────── 脚本错误 ─────────── */
    section('前端健康');
    const realErrors = errors.filter((e) => !/favicon|ResizeObserver|ERR_INTERNET_DISCONNECTED|Failed to fetch|net::ERR/i.test(e));
    check('全程无前端脚本错误', realErrors.length === 0, realErrors.slice(0, 3).join(' ; '));
  } catch (err) {
    console.error('\n[测试异常]', err.message);
    await shot('99-error');
    failed += 1;
    failures.push(`异常中断：${err.message}`);
  } finally {
    await browser.close().catch(() => {});
    child.kill('SIGKILL');
  }

  console.log(`\n${'─'.repeat(46)}`);
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  if (failed) {
    console.log('失败项：\n - ' + failures.join('\n - '));
    process.exit(1);
  }
  console.log('全部 UI 验收项通过 ✔');
}

main().catch((err) => {
  console.error('测试异常：', err);
  process.exit(1);
});
