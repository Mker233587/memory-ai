import { json, hashPassword } from './auth.js';

const OWNER_USER_ID = 1;
const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

export async function handleManage(request, env, userId) {
  if (Number(userId) !== OWNER_USER_ID) return json({ error: '无权限' }, 403);

  const url = new URL(request.url);
  const path = url.pathname;

  if (path === '/api/manage/invites' && request.method === 'GET') {
    const rows = (await env.DB.prepare(
      'SELECT id, token, status, created_by, created_at, expires_at, used_at, used_by_user_id, note FROM invite_tokens ORDER BY id DESC LIMIT 100'
    ).all()).results || [];
    return json({ invites: rows });
  }

  if (path === '/api/manage/invites' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const note = String(body.note || '').trim().slice(0, 100);
    const token = 'inv_' + crypto.randomUUID().replace(/-/g, '');
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
    await env.DB.prepare(
      'INSERT INTO invite_tokens (token, status, created_by, expires_at, note) VALUES (?, ?, ?, ?, ?)'
    ).bind(token, 'active', userId, expiresAt, note || null).run();
    return json({ success: true, token, expiresAt });
  }

  if (path === '/api/manage/invites/revoke' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const id = Number(body.id);
    if (!id) return json({ error: '缺少 id' }, 400);
    await env.DB.prepare(
      "UPDATE invite_tokens SET status = 'revoked' WHERE id = ? AND status = 'active' AND used_at IS NULL"
    ).bind(id).run();
    return json({ success: true });
  }

  if (path === '/api/manage/users' && request.method === 'GET') {
    const rows = (await env.DB.prepare(
      'SELECT id, username, created_at FROM users ORDER BY id'
    ).all()).results || [];
    return json({ users: rows });
  }

  if (path === '/api/manage/users/reset-password' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const targetId = Number(body.user_id);
    if (!targetId) return json({ error: '缺少 user_id' }, 400);
    if (targetId === OWNER_USER_ID) return json({ error: '不能重置管理员密码' }, 400);
    const hash = await hashPassword('111');
    const res = await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, targetId).run();
    if (!res.meta || res.meta.changes === 0) return json({ error: '用户不存在' }, 404);
    return json({ success: true });
  }

  return json({ error: 'Not Found' }, 404);
}
