/**
 * 生产环境验证：照片水印只保留「执行人 + 拍摄时间」。
 * 只读操作 —— 不提交记录，草稿只存在于无痕浏览器上下文里，服务端零写入。
 */
import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';

const BASE = 'https://infogather.4231234.xyz';
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

const CREDS = Object.fromEntries(
  readFileSync('/tmp/.ig-creds', 'utf8').trim().split('\n').slice(1)
    .map((l) => { const p = l.split('\t'); return [p[1], p[2]]; }),
);

let pass = 0; let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}  ${extra}`); }
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

try {
  const ctx = browser.createBrowserContext ? await browser.createBrowserContext() : browser.defaultBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });

  console.log('\n▌ 生产：水印口径验证');

  // 登录
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('#username', { timeout: 20000 });
  await page.type('#username', 'admin');
  await page.type('#password', CREDS.admin);
  await page.click('button[type=submit]');
  await page.waitForFunction(() => !!localStorage.getItem('ig_token'), { timeout: 20000 });

  // 采集端
  await page.goto(`${BASE}/pwa/`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('.proj-card', { timeout: 20000 });

  const userName = await page.evaluate(() => {
    try { return (JSON.parse(localStorage.getItem('ig_user') || 'null') || {}).name || ''; }
    catch { return ''; }
  });

  // 直接进含图片字段的项目（#8 楼层信息记录表），避免同名副本干扰
  await page.evaluate(() => { location.hash = '#/p/8/new'; });
  await page.waitForSelector('.ff', { timeout: 20000 });
  check('打开新增记录表单', true);

  const formDiag = await page.evaluate(() => ({
    hash: location.hash,
    fields: [...document.querySelectorAll('.ff')].map((r) => r.querySelector('.ff-name')?.textContent || '?'),
    actions: [...document.querySelectorAll('.img-actions')].map((a) => a.innerText.replace(/\s+/g, ' ')),
    btns: [...document.querySelectorAll('button')].map((b) => b.textContent.trim()).slice(0, 20),
  }));
  console.log('  · 表单诊断:', JSON.stringify(formDiag));

  // 给图片字段加一张图（走真实 filechooser + Canvas 水印链路）
  const [chooser] = await Promise.all([
    page.waitForFileChooser({ timeout: 10000 }),
    page.evaluate(() => {
      const btns = [...document.querySelectorAll('.img-actions button')];
      (btns.find((b) => b.textContent.includes('拍照')) || btns[0])?.click();
    }),
  ]);
  await chooser.accept(['/tmp/wm-test.jpg']);
  await page.waitForSelector('.img-cell img', { timeout: 20000 });
  check('图片已加水印并生成缩略图', true);

  // 等自动保存（600ms 防抖）
  await new Promise((r) => setTimeout(r, 1500));

  const texts = await page.evaluate(async () => {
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

  const wm = texts.join(' | ');
  console.log(`  · 实际水印文案：${JSON.stringify(wm)}`);

  check('水印包含执行人', !userName || wm.includes(userName), `期望含 ${userName}`);
  check('水印包含拍摄时间', /\d{4}\/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2}/.test(wm), wm);
  check('水印不含项目名', !/楼层信息记录表/.test(wm), wm);
  check('水印不含记录编号', !/编号|待分配/.test(wm), wm);
  check('水印不含字段名', !/设备名称|照片|执行人:/.test(wm), wm);
  check('水印不含定位信息', !/GPS|经纬度|latitude|longitude|定位/i.test(wm), wm);
  check('水印只两段（人员 + 时间）', wm.split('|').length === 2, `${wm.split('|').length} 段`);

  await ctx.close();
} finally {
  await browser.close();
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
