import express from 'express';
import { db, verifyPassword, hashPassword } from '../db.js';
import { login, requireAuth, destroySession } from '../auth.js';
import { bad } from '../util.js';
import { audit } from '../audit.js';

const router = express.Router();

router.post('/login', async (req, res, next) => {
  try {
    const { username, password } = req.body || {};
    res.json(await login(username, password, req));
  } catch (err) { next(err); }
});

router.post('/logout', requireAuth, async (req, res, next) => {
  try {
    await destroySession(req.token);
    await audit(req, 'logout', 'user', req.user.id, null);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const row = await db.prepare('SELECT id, username, name, role, status FROM users WHERE id = ?').get(req.user.id);
    res.json(row);
  } catch (err) { next(err); }
});

router.post('/password', requireAuth, async (req, res, next) => {
  try {
    const { old_password, new_password } = req.body || {};
    const row = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!row || !verifyPassword(old_password, row.password_hash)) throw bad('原密码不正确');
    if (!new_password || String(new_password).length < 6) throw bad('新密码至少 6 位');
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(new_password), req.user.id);
    await audit(req, 'password_change', 'user', req.user.id, null);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

export default router;
