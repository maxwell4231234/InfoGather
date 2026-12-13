import crypto from 'node:crypto';
import { writeFileSync, existsSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { UPLOAD_DIR } from './db.js';

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** 按魔数识别图片类型，不信任客户端 Content-Type */
export function detectImageMime(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** 落盘：库里只存文件名，物理目录由 INFO_UPLOAD_DIR 决定，便于换盘迁移 */
export function saveImage(buffer, { ownerId, fieldId, watermark = null }) {
  const mime = detectImageMime(buffer);
  if (!mime) throw new Error('UNSUPPORTED_IMAGE');
  const id = crypto.randomUUID();
  const fileName = `${id}.${EXT[mime]}`;
  const filePath = path.join(UPLOAD_DIR, fileName);
  writeFileSync(filePath, buffer);
  return { id, mime, size: buffer.length, file_path: fileName, abs_path: filePath };
}

export function imageAbsPath(fileName) {
  const p = path.join(UPLOAD_DIR, path.basename(fileName));
  return existsSync(p) ? p : null;
}

export function imageExists(fileName) {
  return existsSync(path.join(UPLOAD_DIR, path.basename(fileName)));
}

export function removeImage(fileName) {
  try {
    const p = path.join(UPLOAD_DIR, path.basename(fileName));
    if (existsSync(p)) unlinkSync(p);
  } catch { /* ignore */ }
}

export function imageSize(fileName) {
  try { return statSync(path.join(UPLOAD_DIR, path.basename(fileName))).size; } catch { return 0; }
}
