/**
 * 客户端图片处理：等比缩放 → 叠加水印 → JPEG 压缩。
 * 水印仅含业务信息，绝不含定位/GPS。
 */

const MAX_EDGE = 1600;
const TARGET_BYTES = 2 * 1024 * 1024;

/**
 * 默认水印：**只保留人员与时间**。
 * 业务上水印只用来证明"谁在什么时候拍的"，项目名/记录编号/字段名都不进画面，
 * 避免把业务信息带到照片上外泄。模板变量仍在（后台可改），但默认只留这两项。
 */
export const DEFAULT_WATERMARK = {
  template: '{执行人} | {拍摄时间}',
  position: 'bottom-right',
  opacity: 0.75,
  fontSize: 28,
};

/** 模板变量替换；变量为空时连同分隔符一起清理 */
export function renderTemplate(template, vars) {
  return String(template || DEFAULT_WATERMARK.template)
    .replace(/\{([^}]+)\}/g, (m, key) => {
      const v = vars[key.trim()];
      return v === undefined || v === null || v === '' ? '' : String(v);
    })
    .replace(/\s*\|\s*(?=\||$)/g, '')
    .trim();
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片格式不支持，请使用相机拍摄或选择 JPG/PNG 图片'));
    };
    img.src = url;
  });
}

function canvasToBlob(canvas, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((b) => resolve(b), 'image/jpeg', quality);
  });
}

function drawWatermark(ctx, lines, { width, height, position, opacity, fontSize }) {
  const scale = width / 1080;
  const fs = Math.max(14, Math.round(fontSize * Math.max(scale, 0.55)));
  ctx.font = `600 ${fs}px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.textBaseline = 'middle';

  const pad = Math.round(fs * 0.62);
  const lineH = Math.round(fs * 1.4);
  const widths = lines.map((l) => ctx.measureText(l).width);
  const boxW = Math.max(...widths) + pad * 2;
  const boxH = lineH * lines.length + pad * 1.1;

  let x = width - boxW - Math.round(width * 0.035);
  let y = height - boxH - Math.round(height * 0.045);
  if (position === 'bottom-left') x = Math.round(width * 0.035);
  if (position === 'top-left') { x = Math.round(width * 0.035); y = Math.round(height * 0.035); }
  if (position === 'top-right') y = Math.round(height * 0.035);

  ctx.save();
  ctx.globalAlpha = Math.min(Math.max(opacity, 0.1), 1);
  ctx.fillStyle = 'rgba(10,14,26,0.62)';
  const r = Math.round(fs * 0.35);
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, boxW, boxH, r);
  else ctx.rect(x, y, boxW, boxH);
  ctx.fill();

  ctx.globalAlpha = 1;
  ctx.fillStyle = '#ffffff';
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = Math.round(fs * 0.18);
  lines.forEach((line, i) => {
    ctx.fillText(line, x + pad, y + pad * 0.55 + lineH * (i + 0.5));
  });
  ctx.restore();
}

/**
 * 处理一张图片。
 * @returns {Promise<{blob: Blob, width:number, height:number, text:string, shotAt:string}>}
 */
export async function processImage(file, { watermark = DEFAULT_WATERMARK, vars = {} } = {}) {
  const img = await loadImage(file);
  const w0 = img.naturalWidth || img.width;
  const h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) throw new Error('无法读取图片尺寸');

  const ratio = Math.min(1, MAX_EDGE / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * ratio));
  const h = Math.max(1, Math.round(h0 * ratio));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  const text = renderTemplate(watermark.template, vars);
  const lines = text.split(/\s*\|\s*|\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length) {
    drawWatermark(ctx, lines, {
      width: w,
      height: h,
      position: watermark.position || 'bottom-right',
      opacity: Number(watermark.opacity) || 0.75,
      fontSize: Number(watermark.fontSize) || 28,
    });
  }

  let blob = await canvasToBlob(canvas, 0.82);
  if (!blob) throw new Error('图片压缩失败');
  if (blob.size > TARGET_BYTES) blob = await canvasToBlob(canvas, 0.62);
  if (blob && blob.size > TARGET_BYTES) blob = await canvasToBlob(canvas, 0.45);
  if (blob && blob.size > TARGET_BYTES) {
    const scale = Math.sqrt(TARGET_BYTES / blob.size);
    const c2 = document.createElement('canvas');
    c2.width = Math.round(w * scale);
    c2.height = Math.round(h * scale);
    c2.getContext('2d').drawImage(canvas, 0, 0, c2.width, c2.height);
    blob = await canvasToBlob(c2, 0.7);
  }

  return { blob, width: w, height: h, text, shotAt: new Date().toISOString() };
}

export function blobUrl(blob) {
  return URL.createObjectURL(blob);
}
