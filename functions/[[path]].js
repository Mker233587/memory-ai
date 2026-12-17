import { json, createToken, verifyToken, hashPassword, verifyPassword } from './_lib/auth.js';
import { syncProjectCodeIndex, summarizeCodeIndex, summarizeBatch } from './_lib/code-index.js';
import { handleChat } from './_lib/chat.js';
import { handleManage } from './_lib/manage.js';
import { handleMedia } from './_lib/media.js';
import { handleToolsApi } from './_lib/tools/registry.js';
import { handleGrowthApi } from './_lib/growth.js';

export async function onRequest(context) {
  const { request, env, waitUntil } = context;

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization'
      }
    });
  }

  const url = new URL(request.url);
  const isApi = url.pathname.startsWith('/api/');
  const isChatPost = url.pathname === '/chat' && request.method === 'POST';
  if (!isApi && !isChatPost) return context.next();

  if (url.pathname === '/api/auth' && request.method === 'POST') {
    const body = await request.json();
    const { action, username, password, inviteToken } = body;
    if (!username || !password) return json({ error: '缺少用户名或密码' }, 400);

    if (action === 'register') {
      const inv = String(inviteToken || '').trim();
      if (!inv) return json({ error: '需要通过有效邀请链接注册' }, 403);

      const invite = await env.DB.prepare('SELECT * FROM invite_tokens WHERE token = ? LIMIT 1').bind(inv).first();
      if (!invite) return json({ error: '邀请链接无效' }, 403);
      if (invite.status !== 'active' || invite.used_at) return json({ error: '邀请链接已使用或已撤销' }, 403);
      if (new Date(invite.expires_at).getTime() < Date.now()) return json({ error: '邀请链接已过期' }, 403);

      const exist = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
      if (exist) return json({ error: '用户名已存在' }, 400);

      const hash = await hashPassword(password);
      const result = await env.DB.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').bind(username, hash).run();
      const newUserId = result.meta.last_row_id;

      await env.DB.prepare(
        "UPDATE invite_tokens SET status = 'used', used_at = CURRENT_TIMESTAMP, used_by_user_id = ? WHERE id = ?"
      ).bind(newUserId, invite.id).run();

      if (invite.note) {
        try {
          await env.DB.prepare(
            "INSERT INTO family_profiles (user_id, relation, display_name, ai_call_name, is_shared) VALUES (?,?,?,?,1)"
          ).bind(newUserId, invite.note, username, username).run();
        } catch (e) {}
      }

      return json({ token: await createToken(newUserId, env.JWT_SECRET) });
    }

    if (action === 'login') {
      const user = await env.DB.prepare('SELECT id, password_hash FROM users WHERE username = ?').bind(username).first();
      if (!user || !(await verifyPassword(password, user.password_hash))) return json({ error: '用户名或密码错误' }, 401);
      return json({ token: await createToken(user.id, env.JWT_SECRET) });
    }

    return json({ error: '无效操作' }, 400);
  }

  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) return new Response('Unauthorized', { status: 401 });
  const userId = await verifyToken(authHeader.replace('Bearer ', ''), env.JWT_SECRET);
  if (!userId) return new Response('Unauthorized', { status: 401 });

  const isOwner = Number(userId) === 1;

  if (url.pathname === '/api/style/sample' ||
      url.pathname.startsWith('/api/manage/family') ||
      url.pathname.startsWith('/api/manage/style')) {
    return handleGrowthApi(request, env, userId, url);
  }

  if (url.pathname.startsWith('/api/manage/')) {
    return handleManage(request, env, userId);
  }

  if (url.pathname.startsWith('/api/tools/')) {
    return handleToolsApi(request, env, userId, url);
  }

  if ((url.pathname === '/api/asr' || url.pathname === '/api/attachment/parse') && request.method === 'POST') {
    return handleMedia(request, env, userId);
  }

  if (url.pathname === '/api/chat/history' && request.method === 'GET') {
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '10', 10) || 10, 50);
    const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
    const rows = (await env.DB.prepare(
      'SELECT id, role, content, created_at FROM chat_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?'
    ).bind(userId, limit + 1, offset).all()).results || [];
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit).reverse();
    return json({ messages, hasMore }, 200);
  }

  if (url.pathname === '/api/admin' && request.method === 'GET') {
    const requested = Number(url.searchParams.get('user_id'));
    const targetUserId = (isOwner && requested) ? requested : userId;

    const tables = [
      { name: 'persons', query: 'SELECT * FROM persons WHERE user_id = ?' },
      { name: 'person_attributes', query: 'SELECT * FROM person_attributes WHERE user_id = ?' },
      { name: 'person_relations', query: 'SELECT * FROM person_relations WHERE user_id = ?' },
      { name: 'events', query: 'SELECT * FROM events WHERE user_id = ?' },
      { name: 'preferences', query: 'SELECT * FROM preferences WHERE user_id = ?' },
      { name: 'projects', query: 'SELECT * FROM projects WHERE user_id = ?' },
      { name: 'code_index', query: 'SELECT * FROM code_index WHERE user_id = ?' },
      { name: 'knowledge', query: 'SELECT * FROM knowledge WHERE user_id = ?' },
      { name: 'decisions', query: 'SELECT * FROM decisions WHERE user_id = ?' },
      { name: 'assets', query: 'SELECT * FROM assets WHERE user_id = ?' },
      { name: 'ai_personality', query: 'SELECT * FROM ai_personality WHERE user_id = ?' },
      { name: 'chat_history', query: 'SELECT * FROM chat_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 500' },
      { name: 'conversations', query: 'SELECT * FROM conversations WHERE user_id = ? ORDER BY created_at DESC LIMIT 200' },
      { name: 'project_bug_logs', query: 'SELECT * FROM project_bug_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 500' }
    ];
    const result = {};
    for (const t of tables) result[t.name] = (await env.DB.prepare(t.query).bind(targetUserId).all()).results;
    return json(result);
  }

  if (url.pathname === '/api/admin/clear' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const requested = Number(body.target_user_id);
    const targetUserId = (isOwner && requested) ? requested : userId;
    const tables = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','chat_history','conversations','system_logs','project_bug_logs'];
    try {
      for (const t of tables) await env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(targetUserId).run();
      return json({ success: true });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/admin/update' && request.method === 'POST') {
    const body = await request.json();
    const { table, id, data, target_user_id } = body;
    if (!table || !id || !data) return json({ error: '缺少参数' }, 400);
    const allowedTables = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','project_bug_logs'];
    if (!allowedTables.includes(table)) return json({ error: '不允许操作该表' }, 403);
    const fields = Object.keys(data).filter(k => k !== 'id' && k !== 'user_id');
    if (fields.length === 0) return json({ error: '没有要更新的字段' }, 400);
    const setClause = fields.map(f => `${f} = ?`).join(', ');
    const values = fields.map(f => data[f]);
    const requested = Number(target_user_id);
    const targetUserId = (isOwner && requested) ? requested : userId;
    try {
      const result = await env.DB.prepare(`UPDATE ${table} SET ${setClause} WHERE id = ? AND user_id = ?`)
        .bind(...values, id, targetUserId).run();
      return json({ success: true, changes: result.changes });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/admin/delete' && request.method === 'POST') {
    const body = await request.json();
    const { table, id, target_user_id } = body;
    if (!table || !id) return json({ error: '缺少参数' }, 400);
    const allowedTables = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','chat_history','conversations','system_logs','project_bug_logs'];
    if (!allowedTables.includes(table)) return json({ error: '不允许操作该表' }, 403);
    const requested = Number(target_user_id);
    const targetUserId = (isOwner && requested) ? requested : userId;
    try {
      const result = await env.DB.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).bind(id, targetUserId).run();
      return json({ success: true, changes: result.changes });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/projects/save' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { id, name, aliases, repo_full_name, repo_branch, root_path, description, tech_stack, status, notes } = body;
    if (!name) return json({ error: '缺少 name' }, 400);
    try {
      if (id) {
        await env.DB.prepare('UPDATE projects SET name=?, aliases=?, repo_full_name=?, repo_branch=?, root_path=?, description=?, tech_stack=?, status=?, notes=? WHERE id=? AND user_id=?')
          .bind(name, aliases||null, repo_full_name||null, repo_branch||'main', root_path||null, description||null, tech_stack||null, status||'进行中', notes||null, id, userId).run();
        return json({ success: true, id });
      } else {
        const r = await env.DB.prepare('INSERT INTO projects (user_id, name, aliases, repo_full_name, repo_branch, root_path, description, tech_stack, status, notes) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .bind(userId, name, aliases||null, repo_full_name||null, repo_branch||'main', root_path||null, description||null, tech_stack||null, status||'进行中', notes||null).run();
        return json({ success: true, id: r.meta.last_row_id });
      }
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/projects/delete' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { id } = body;
    if (!id) return json({ error: '缺少 id' }, 400);
    try {
      await env.DB.prepare('DELETE FROM code_index WHERE project_id = ? AND user_id = ?').bind(id, userId).run();
      await env.DB.prepare('DELETE FROM project_bug_logs WHERE project_id = ? AND user_id = ?').bind(id, userId).run();
      await env.DB.prepare('DELETE FROM projects WHERE id = ? AND user_id = ?').bind(id, userId).run();
      return json({ success: true });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/projects/sync' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { project_id } = body;
    if (!project_id) return json({ error: '缺少 project_id' }, 400);
    try { return json({ success: true, ...(await syncProjectCodeIndex(env, userId, project_id)) }); }
    catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/code-index/summarize' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { id } = body;
    if (!id) return json({ error: '缺少 id' }, 400);
    try { return json({ success: true, ...(await summarizeCodeIndex(env, userId, id)) }); }
    catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/code-index/summarize-batch' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { project_id, file_path, limit } = body;
    try { return json({ success: true, ...(await summarizeBatch(env, userId, project_id, file_path, Math.min(limit || 5, 10))) }); }
    catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/bug-logs/save' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { id, project_id, file_path, function_name, issue, cause, solution, result, commit_ref, tags, related_bug_id } = body;
    if (!issue) return json({ error: '缺少 issue' }, 400);
    try {
      if (id) {
        await env.DB.prepare('UPDATE project_bug_logs SET project_id=?, file_path=?, function_name=?, issue=?, cause=?, solution=?, result=?, commit_ref=?, tags=?, related_bug_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?')
          .bind(project_id||null, file_path||null, function_name||null, issue, cause||null, solution||null, result||'待验证', commit_ref||null, tags||null, related_bug_id||null, id, userId).run();
        return json({ success: true, id });
      } else {
        const r = await env.DB.prepare('INSERT INTO project_bug_logs (user_id, project_id, file_path, function_name, issue, cause, solution, result, commit_ref, tags, related_bug_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .bind(userId, project_id||null, file_path||null, function_name||null, issue, cause||null, solution||null, result||'待验证', commit_ref||null, tags||null, related_bug_id||null).run();
        return json({ success: true, id: r.meta.last_row_id });
      }
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/bug-logs/delete' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { id } = body;
    if (!id) return json({ error: '缺少 id' }, 400);
    try {
      await env.DB.prepare('DELETE FROM project_bug_logs WHERE id = ? AND user_id = ?').bind(id, userId).run();
      return json({ success: true });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/chat' && request.method === 'POST') {
    return handleChat(request, env, userId, waitUntil);
  }

  return new Response('Not Found', { status: 404 });
}
