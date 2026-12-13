/**
 * 生成 PWA 图标：品牌蓝渐变 + 白色相机轮廓。
 * 纯几何图形，不依赖中文字体，避免服务器渲染出豆腐块。
 * 用法：node scripts/gen-icons.mjs
 */
import sharp from 'sharp';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ICON_DIR = path.join(ROOT, 'public', 'icons');
mkdirSync(ICON_DIR, { recursive: true });

const svg = `<svg width="512" height="512" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2563eb"/>
      <stop offset="1" stop-color="#4f46e5"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#g)"/>
  <rect x="120" y="182" width="272" height="180" rx="36" fill="#ffffff" opacity="0.96"/>
  <path d="M192 182 l20 -32 h88 l20 32 z" fill="#ffffff" opacity="0.96"/>
  <circle cx="256" cy="272" r="56" fill="#2563eb"/>
  <circle cx="256" cy="272" r="28" fill="#ffffff"/>
  <circle cx="352" cy="216" r="10" fill="#93c5fd"/>
</svg>`;

const targets = [
  { file: path.join(ICON_DIR, 'icon-192.png'), size: 192 },
  { file: path.join(ICON_DIR, 'icon-512.png'), size: 512 },
  { file: path.join(ROOT, 'public', 'favicon.png'), size: 64 },
];

for (const t of targets) {
  await sharp(Buffer.from(svg)).resize(t.size, t.size).png({ compressionLevel: 9 }).toFile(t.file);
  console.log(`[icons] ${path.relative(ROOT, t.file)}  ${t.size}×${t.size}`);
}
