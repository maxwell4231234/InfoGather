/**
 * 生产环境验证（3.2.2）：弹层只能靠按钮 / Esc 关闭，点遮罩不退出。
 * 只读操作：不新建、不修改、不删除任何数据。
 * 用法：node .prod-verify-mask.mjs
 */
import puppeteer from 'puppeteer-core';

const BASE = 'https://infogather.4231234.xyz';
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const ADMIN = {
  username: process.env.IG_USER || 'admin',
  password: process.env.IG_PW || process.env.IG_ADMIN_PW || '',
};

let pass = 0;
let fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`); } else { fail += 1; console.log(`  ✗ ${name} ${extra}`); }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const login = await (await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(ADMIN),
})).json();
if (!login.token) { console.error('登录失败'); process.exit(1); }

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900 });
await page.evaluateOnNewDocument((t, u) => {
  localStorage.setItem('ig_token', t);
  localStorage.setItem('ig_user', u);
}, login.token, JSON.stringify(login.user));

const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

const canAdmin = login.user?.role === 'admin';
if (!canAdmin) console.log('\n▌ 后台抽屉：当前账号非 admin，跳过（仅验证采集端面板）');
if (canAdmin) {
console.log('\n▌ 后台抽屉（编辑项目）');
await page.goto(`${BASE}/admin/`, { waitUntil: 'networkidle2' });
await page.evaluate(() => { location.hash = '#projects'; });
await page.waitForSelector('tr[data-pid] [data-act="edit"]', { timeout: 15000 });
await page.evaluate(() => document.querySelector('tr[data-pid] [data-act="edit"]').click());
await page.waitForSelector('.drawer-mask', { timeout: 8000 });
await wait(400);
check('抽屉已打开', (await page.$$('.drawer-mask')).length === 1);

await page.mouse.click(20, 300); // 抽屉外的遮罩
await wait(400);
const afterMask = (await page.$$('.drawer-mask')).length;
check('点遮罩不关闭抽屉', afterMask === 1, `剩余 ${afterMask}`);

await page.mouse.click(20, 860); // 再点底部空白
await wait(300);
check('再点其它位置仍不关闭', (await page.$$('.drawer-mask')).length === 1);

await page.keyboard.press('Escape');
await wait(400);
check('Esc 仍可关闭', (await page.$$('.drawer-mask')).length === 0);

await page.evaluate(() => document.querySelector('tr[data-pid] [data-act="edit"]').click());
await page.waitForSelector('.drawer-mask', { timeout: 8000 });
await wait(300);
await page.evaluate(() => document.querySelector('.drawer-head [data-act="close"]').click());
await wait(300);
check('点「关闭」可退出', (await page.$$('.drawer-mask')).length === 0);
}

console.log('\n▌ 采集端账号面板');
await page.goto(`${BASE}/pwa/`, { waitUntil: 'networkidle2' });
await page.waitForSelector('#userBtn', { timeout: 15000 });
await page.click('#userBtn');
await page.waitForSelector('.modal-mask', { timeout: 8000 });
await wait(300);
await page.mouse.click(15, 15);
await wait(400);
const pwaMask = (await page.$$('.modal-mask')).length;
check('点遮罩不关闭账号面板', pwaMask === 1, `剩余 ${pwaMask}`);
await page.evaluate(() => document.querySelector('.modal-mask [data-act="close"]').click());
await wait(300);
check('点「关闭」可退出账号面板', (await page.$$('.modal-mask')).length === 0);

console.log('\n▌ Service Worker 版本');
const sw = await (await fetch(`${BASE}/sw.js`)).text();
const ver = (sw.match(/CACHE = '([^']+)'/) || [])[1];
check('线上 SW 已升到 v7', ver === 'infogather-shell-v7', `实际 ${ver}`);

check('全程无前端脚本错误', errors.length === 0, errors.join(' | '));

await browser.close();
console.log(`\n──────────────────────────\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
