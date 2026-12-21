import { json, createToken, verifyToken, hashPassword, verifyPassword } from './_lib/auth.js';
import { syncProjectCodeIndex, summarizeCodeIndex, summarizeBatch, syncAllProjectsFromGithub } from './_lib/code-index.js';
import { handleChat } from './_lib/chat.js';
import { handleManage } from './_lib/manage.js';
import { handleMedia } from './_lib/media.js';
import { handleToolsApi } from './_lib/tools/registry.js';
import { handleGrowthApi } from './_lib/growth.js';

export async function onRequest(context) {
  const { request, env, waitUntil } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' } });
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

      await env.DB.prepare("UPDATE invite_tokens SET status = 'used', used_at = CURRENT_TIMESTAMP, used_by_user_id = ? WHERE id = ?").bind(newUserId, invite.id).run();

      // 邀请注册联动：匹配/新建人物 + 直接 verified=1 + 补关系称谓
      try {
        const note = String(invite.note || '').trim();
        let targetPerson = await env.DB.prepare(
          'SELECT id, name FROM persons WHERE (linked_user_id IS NULL OR linked_user_id = ?) AND (name = ? OR nickname = ?) LIMIT 1'
        ).bind(newUserId, username, username).first();
        if (!targetPerson && note) {
          targetPerson = await env.DB.prepare(
            'SELECT id, name FROM persons WHERE linked_user_id IS NULL AND (name = ? OR nickname = ?) LIMIT 1'
          ).bind(note, note).first();
        }
        let personId;
        if (targetPerson) {
          personId = targetPerson.id;
          await env.DB.prepare('UPDATE persons SET linked_user_id = ?, verified = 1 WHERE id = ?').bind(newUserId, personId).run();
        } else {
          const ins = await env.DB.prepare(
            'INSERT INTO persons (user_id, name, linked_user_id, verified) VALUES (?, ?, ?, 1)'
          ).bind(invite.created_by || 1, username, newUserId).run();
          personId = ins.meta.last_row_id;
        }
        if (note && invite.created_by) {
          const creatorPerson = await env.DB.prepare(
            'SELECT id FROM persons WHERE linked_user_id = ? AND verified = 1 LIMIT 1'
          ).bind(invite.created_by).first();
          if (creatorPerson && creatorPerson.id !== personId) {
            const aId = creatorPerson.id, bId = personId;
            const existingRel = await env.DB.prepare(
              `SELECT id, a_to_b_labels, b_to_a_labels FROM person_relations WHERE user_id = ? AND status='active' AND person_a_id = ? AND person_b_id = ? LIMIT 1`
            ).bind(invite.created_by, aId, bId).first();
            if (existingRel) {
              const oldA = JSON.parse(existingRel.a_to_b_labels || '[]') || [];
              const oldB = JSON.parse(existingRel.b_to_a_labels || '[]') || [];
              await env.DB.prepare('UPDATE person_relations SET a_to_b_labels = ?, b_to_a_labels = ? WHERE id = ?')
                .bind(JSON.stringify([...new Set([...oldA, note])]), JSON.stringify([...new Set([...oldB, '老公'])]) /* 等对方自称后再补 */, existingRel.id).run();
            } else {
              await env.DB.prepare(
                `INSERT INTO person_relations (user_id, person_a_id, person_b_id, a_to_b_labels, b_to_a_labels, status, source) VALUES (?,?,?,?,?,'active','invite')`
              ).bind(invite.created_by, aId, bId, JSON.stringify([note]), JSON.stringify([])).run();
            }
          }
        }
        if (note) {
          await env.DB.prepare(
            "INSERT INTO family_profiles (user_id, relation, display_name, ai_call_name, is_shared) VALUES (?,?,?,?,1)"
          ).bind(newUserId, note, username, username).run();
        }
      } catch (e) { console.error('invite bind error:', e.message || e); }

      return json({ token: await createToken(newUserId, env.JWT_SECRET) });
    }

    if (action === 'login') {
      const user = await env.DB.prepare('SELECT id, password_hash FROM users WHERE username = ?').bind(username).first();
      if (!user || !(await verifyPassword(password, user.password_hash))) return json({ error: '用户名或密码错误' }, 401);
      return json({ token: await createToken(user.id, env.JWT_SECRET) });
    }
    return json({ error: '无效操作' }, 400);
  }

    // ===== APK 下载（不需要登录） =====
  if (url.pathname === '/api/apk/list' && request.method === 'GET') {
    const repos = (env.APK_REPOS || 'Mker233587/memory-ai-app')
      .split(',').map(s => s.trim()).filter(Boolean);
    const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'memory-ai-assistant' };
    if (env.GITHUB_TOKEN) headers['Authorization'] = `Bearer ${env.GITHUB_TOKEN}`;
    const apks = [];
    const errors = [];
    for (const repo of repos) {
      try {
        const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=10`, { headers });
        if (!res.ok) { errors.push({ repo, status: res.status }); continue; }
        const releases = await res.json();
        for (const rel of releases) {
          for (const asset of (rel.assets || [])) {
            if (asset.name.toLowerCase().endsWith('.apk')) {
              apks.push({
                repo,
                release_tag: rel.tag_name,
                release_name: rel.name || rel.tag_name,
                published_at: rel.published_at,
                asset_name: asset.name,
                size: asset.size,
                notes: (rel.body || '').slice(0, 500),
                download_url: `/api/apk/download?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(rel.tag_name)}&name=${encodeURIComponent(asset.name)}`
              });
            }
          }
        }
      } catch (e) { errors.push({ repo, error: e.message || String(e) }); }
    }
    apks.sort((a, b) => (b.published_at || '').localeCompare(a.published_at || ''));
    return json({ apks, errors, count: apks.length, repos });
  }

  if (url.pathname === '/api/apk/download' && request.method === 'GET') {
    const repo = url.searchParams.get('repo') || env.APK_REPOS || 'Mker233587/memory-ai-app';
    const tag = url.searchParams.get('tag');
    const name = url.searchParams.get('name');
    if (!tag || !name) return new Response('missing tag or name', { status: 400 });
    const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'memory-ai-assistant' };
    if (env.GITHUB_TOKEN) headers['Authorization'] = `Bearer ${env.GITHUB_TOKEN}`;
    try {
      const relRes = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { headers });
      if (!relRes.ok) return new Response('release not found', { status: 404 });
      const rel = await relRes.json();
      const asset = (rel.assets || []).find(a => a.name === name);
      if (!asset) return new Response('asset not found', { status: 404 });
      const dlHeaders = { 'Accept': 'application/octet-stream', 'User-Agent': 'memory-ai-assistant' };
      if (env.GITHUB_TOKEN) dlHeaders['Authorization'] = `Bearer ${env.GITHUB_TOKEN}`;
      const dlRes = await fetch(asset.url, { headers: dlHeaders, redirect: 'follow' });
      if (!dlRes.ok) return new Response('download failed: ' + dlRes.status, { status: 502 });
      const respHeaders = {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(asset.name)}"`,
        'Cache-Control': 'public, max-age=3600'
      };
      if (asset.size) respHeaders['Content-Length'] = String(asset.size);
      return new Response(dlRes.body, { headers: respHeaders });
    } catch (e) {
      return new Response('download error: ' + (e.message || e), { status: 502 });
    }
  }

  // ===== CI 构建状态（GET 公开，POST 用 DEBUG_TOKEN 鉴权） =====
  if (url.pathname === '/api/ci-status') {
    if (request.method === 'GET') {
      const row = await env.DB.prepare(
        'SELECT status, run_number, apk_url, updated_at FROM ci_status WHERE id = 1'
      ).first();
      return json(row || { status: 'unknown', run_number: null, apk_url: null, updated_at: null });
    }
    if (request.method === 'POST') {
      const ah = request.headers.get('Authorization') || '';
      if (!env.DEBUG_TOKEN || ah !== 'Bearer ' + env.DEBUG_TOKEN) {
        return json({ error: '无权限' }, 401);
      }
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const status = String(body.status || '').trim();
      if (!['building', 'success', 'failure'].includes(status)) {
        return json({ error: '无效 status' }, 400);
      }
      const runNumber = body.run_number ? Number(body.run_number) : null;
      const apkUrl = body.apk_url ? String(body.apk_url) : null;
      await env.DB.prepare(
        'INSERT OR REPLACE INTO ci_status (id, status, run_number, apk_url, updated_at) VALUES (1, ?, ?, ?, ?)'
      ).bind(status, runNumber, apkUrl, Date.now()).run();
      return json({ success: true });
    }
    return json({ error: 'Method Not Allowed' }, 405);
  }

  // ===== 构建状态 reconcile（管理员 JWT，防止 workflow 失败没写状态） =====
  if (url.pathname === '/api/ci-status/reconcile' && request.method === 'POST') {
    const ah = request.headers.get('Authorization') || '';
    if (!ah.startsWith('Bearer ')) return json({ error: '无权限' }, 401);
    const uid = await verifyToken(ah.replace('Bearer ', ''), env.JWT_SECRET);
    if (!uid || Number(uid) !== 1) return json({ error: '无权限' }, 403);

    const repo = env.APK_REPOS
      ? env.APK_REPOS.split(',').map(s => s.trim()).filter(Boolean)[0]
      : 'Mker233587/memory-ai-app';
    const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'memory-ai-assistant' };
    if (env.GITHUB_TOKEN) headers['Authorization'] = `Bearer ${env.GITHUB_TOKEN}`;

    let ghRun = null;
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/actions/runs?per_page=1`, { headers });
      if (res.ok) {
        const d = await res.json();
        ghRun = (d.workflow_runs || [])[0] || null;
      }
    } catch (e) {}

    if (!ghRun) return json({ success: true, reconciled: false, reason: 'github_run_not_found' });

    const ghRunNumber = Number(ghRun.run_number) || 0;
    const ghConclusion = String(ghRun.conclusion || '').toLowerCase();
    const ghStatus = String(ghRun.status || '').toLowerCase();

    let mapped = 'building';
    if (ghStatus === 'completed') {
      if (ghConclusion === 'success') mapped = 'success';
      else mapped = 'failure';
    } else if (ghStatus === 'in_progress' || ghStatus === 'queued' || ghStatus === 'waiting' || ghStatus === 'requested' || ghStatus === 'pending') {
      mapped = 'building';
    } else {
      mapped = 'failure';
    }

    const row = await env.DB.prepare(
      'SELECT status, run_number, apk_url, updated_at FROM ci_status WHERE id = 1'
    ).first();
    const dbRun = Number(row?.run_number) || 0;
    const dbStatus = row?.status || 'unknown';

    let needWrite = false;
    if (ghRunNumber > dbRun) needWrite = true;
    else if (ghRunNumber === dbRun && mapped !== dbStatus) needWrite = true;

    if (!needWrite) {
      return json({ success: true, reconciled: false, status: dbStatus, run_number: dbRun, gh_run_number: ghRunNumber, gh_conclusion: ghConclusion });
    }

    const updatedAt = ghRun.updated_at ? Date.parse(ghRun.updated_at) || Date.now() : Date.now();
    const apkUrl = mapped === 'success'
      ? `https://github.com/${repo}/releases/download/build-${ghRunNumber}/bentley.apk`
      : null;

    await env.DB.prepare(
      'INSERT OR REPLACE INTO ci_status (id, status, run_number, apk_url, updated_at) VALUES (1, ?, ?, ?, ?)'
    ).bind(mapped, ghRunNumber, apkUrl, updatedAt).run();

    try {
      const detail = JSON.stringify({
        repo,
        gh_run_number: ghRunNumber,
        gh_run_id: ghRun.id,
        gh_status: ghStatus,
        gh_conclusion: ghConclusion,
        gh_head_sha: ghRun.head_sha,
        gh_html_url: ghRun.html_url,
        db_run_number_before: dbRun,
        db_status_before: dbStatus,
        db_status_after: mapped
      });
      await env.DB.prepare(
        'INSERT INTO debug_logs (kind, content, tag) VALUES (?,?,?)'
      ).bind('text', detail, mapped === 'failure' ? 'ci-reconcile-failure' : 'ci-reconcile').run();
    } catch (e) {}

    return json({ success: true, reconciled: true, status: mapped, run_number: ghRunNumber, gh_conclusion: ghConclusion });
  }

    // ===== 交互暂存（双鉴权：管理员 JWT 或 DEBUG_TOKEN） =====
  if (url.pathname.startsWith('/api/debug-')) {
    let authorized = false;
    const dtoken = url.searchParams.get('token') || '';
    if (env.DEBUG_TOKEN && dtoken === env.DEBUG_TOKEN) {
      authorized = true;
    }
    if (!authorized) {
      const ah = request.headers.get('Authorization');
      if (ah && ah.startsWith('Bearer ')) {
        try {
          const uid = await verifyToken(ah.replace('Bearer ', ''), env.JWT_SECRET);
          if (uid && Number(uid) === 1) authorized = true;
        } catch (e) {}
      }
    }
    if (!authorized) return json({ error: '无权限' }, 401);
    
    if (url.pathname === '/api/debug-log' && request.method === 'POST') {
      const text = await request.text();
      if (!text || text.length > 500000) return json({ error: '内容为空或过大' }, 400);
      const tag = url.searchParams.get('tag') || '';
      await env.DB.prepare('INSERT INTO debug_logs (kind, content, tag) VALUES (?,?,?)').bind('text', text, tag).run();
      return json({ success: true });
    }

    if (url.pathname === '/api/debug-image' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const dataUrl = String(body.dataUrl || '');
      if (!dataUrl.startsWith('data:image/')) return json({ error: '不是图片 dataUrl' }, 400);
      if (dataUrl.length > 900000) return json({ error: '图片过大，压缩后重试' }, 413);
      const tag = body.tag || '';
      await env.DB.prepare('INSERT INTO debug_logs (kind, content, tag) VALUES (?,?,?)').bind('image', dataUrl, tag).run();
      return json({ success: true });
    }

    if (url.pathname === '/api/debug-logs' && request.method === 'GET') {
      const rows = (await env.DB.prepare(
        "SELECT id, kind, CASE WHEN kind = 'image' THEN '' ELSE content END AS content, tag, created_at FROM debug_logs ORDER BY id DESC LIMIT 30"
      ).all()).results || [];
      return json({ logs: rows });
    }

    const delMatch = url.pathname.match(/^\/api\/debug-log\/(\d+)$/);
    if (delMatch && request.method === 'DELETE') {
      const id = Number(delMatch[1]);
      if (!id) return json({ error: '缺少 id' }, 400);
      await env.DB.prepare('DELETE FROM debug_logs WHERE id = ?').bind(id).run();
      return json({ success: true });
    }

    const imgMatch = url.pathname.match(/^\/api\/debug-image\/(\d+)$/);
    if (imgMatch && request.method === 'GET') {
      const id = Number(imgMatch[1]);
      if (!id) return json({ error: '缺少 id' }, 400);
      const row = await env.DB.prepare(
        "SELECT content FROM debug_logs WHERE id = ? AND kind = 'image' LIMIT 1"
      ).bind(id).first();
      if (!row) return json({ error: '图片不存在' }, 404);
      return json({ content: row.content });
    }
    
    return json({ error: 'Not Found' }, 404);
  }
  
  const authHeader = request.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) return new Response('Unauthorized', { status: 401 });
  const userId = await verifyToken(authHeader.replace('Bearer ', ''), env.JWT_SECRET);
  if (!userId) return new Response('Unauthorized', { status: 401 });

  const isOwner = Number(userId) === 1;

  if (url.pathname === '/api/style/sample' || url.pathname.startsWith('/api/manage/family') || url.pathname.startsWith('/api/manage/style')) {
    return handleGrowthApi(request, env, userId, url);
  }
  if (url.pathname.startsWith('/api/manage/')) return handleManage(request, env, userId);
  if (url.pathname.startsWith('/api/tools/')) return handleToolsApi(request, env, userId, url);
  if ((url.pathname === '/api/asr' || url.pathname === '/api/attachment/parse') && request.method === 'POST') return handleMedia(request, env, userId);

  if (url.pathname === '/api/chat/history' && request.method === 'GET') {
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '10', 10) || 10, 50);
    const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
    const rows = (await env.DB.prepare(
      'SELECT id, role, content, created_at FROM chat_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?'
    ).bind(userId, limit + 1, offset).all()).results || [];
    const hasMore = rows.length > limit;
    return json({ messages: rows.slice(0, limit).reverse(), hasMore }, 200);
  }

  // 管理后台：仅管理员，全量数据
  if (url.pathname === '/api/admin' && request.method === 'GET') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const tables = [
      { name: 'persons', query: 'SELECT * FROM persons ORDER BY id DESC LIMIT 500' },
      { name: 'person_attributes', query: 'SELECT * FROM person_attributes ORDER BY id DESC LIMIT 500' },
      { name: 'person_relations', query: 'SELECT * FROM person_relations ORDER BY id DESC LIMIT 500' },
      { name: 'events', query: 'SELECT * FROM events ORDER BY id DESC LIMIT 500' },
      { name: 'preferences', query: 'SELECT * FROM preferences ORDER BY id DESC LIMIT 500' },
      { name: 'projects', query: 'SELECT * FROM projects ORDER BY id DESC LIMIT 200' },
      { name: 'code_index', query: 'SELECT * FROM code_index ORDER BY id DESC LIMIT 500' },
      { name: 'knowledge', query: 'SELECT * FROM knowledge ORDER BY id DESC LIMIT 500' },
      { name: 'decisions', query: 'SELECT * FROM decisions ORDER BY id DESC LIMIT 500' },
      { name: 'assets', query: 'SELECT * FROM assets ORDER BY id DESC LIMIT 500' },
      { name: 'ai_personality', query: 'SELECT * FROM ai_personality ORDER BY id DESC LIMIT 500' },
      { name: 'conversations', query: 'SELECT * FROM conversations ORDER BY id DESC LIMIT 200' },
      { name: 'project_bug_logs', query: 'SELECT * FROM project_bug_logs ORDER BY id DESC LIMIT 500' }
    ];
    const result = {};
    for (const t of tables) result[t.name] = (await env.DB.prepare(t.query).all()).results;
    result._users = (await env.DB.prepare('SELECT id, username, created_at FROM users ORDER BY id').all()).results || [];
    return json(result);
  }

  if (url.pathname === '/api/admin/chat-history' && request.method === 'GET') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const targetUserId = Number(url.searchParams.get('user_id')) || userId;
    const rows = (await env.DB.prepare(
      'SELECT * FROM chat_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 500'
    ).bind(targetUserId).all()).results || [];
    return json({ chat_history: rows, user_id: targetUserId });
  }

  if (url.pathname === '/api/admin/person-bind' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { person_id, verified, linked_user_id } = body;
    if (!person_id) return json({ error: '缺少 person_id' }, 400);
    const sets = [], vals = [];
    if (verified !== undefined) { sets.push('verified = ?'); vals.push(verified ? 1 : 0); }
    if (linked_user_id !== undefined) { sets.push('linked_user_id = ?'); vals.push(linked_user_id ? Number(linked_user_id) : null); }
    if (sets.length === 0) return json({ error: '没有字段' }, 400);
    await env.DB.prepare(`UPDATE persons SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, Number(person_id)).run();
    return json({ success: true });
  }

  if (url.pathname === '/api/admin/clear' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    let body = {}; try { body = await request.json(); } catch (e) {}
    const targetUserId = Number(body.target_user_id) || userId;
    const tables = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','chat_history','conversations','system_logs','project_bug_logs'];
    for (const t of tables) await env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(targetUserId).run();
    return json({ success: true });
  }

  if (url.pathname === '/api/admin/update' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const { table, id, data } = await request.json();
    if (!table || !id || !data) return json({ error: '缺少参数' }, 400);
    const allowed = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','project_bug_logs','chat_history'];
    if (!allowed.includes(table)) return json({ error: '不允许' }, 403);
    const fields = Object.keys(data).filter(k => k !== 'id');
    if (!fields.length) return json({ error: '没有字段' }, 400);
    await env.DB.prepare(`UPDATE ${table} SET ${fields.map(f => `${f} = ?`).join(', ')} WHERE id = ?`).bind(...fields.map(f => data[f]), Number(id)).run();
    return json({ success: true });
  }

  if (url.pathname === '/api/admin/delete' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const { table, id } = await request.json();
    if (!table || !id) return json({ error: '缺少参数' }, 400);
    const allowed = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','chat_history','conversations','system_logs','project_bug_logs'];
    if (!allowed.includes(table)) return json({ error: '不允许' }, 403);
    await env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(Number(id)).run();
    return json({ success: true });
  }

  // 项目/代码/ bug 接口：仅 owner
  if (url.pathname === '/api/projects/save' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const body = await request.json();
    const { id, name, aliases, repo_full_name, repo_branch, root_path, description, tech_stack, status, notes } = body;
    if (!name) return json({ error: '缺少 name' }, 400);
    if (id) {
      await env.DB.prepare('UPDATE projects SET name=?, aliases=?, repo_full_name=?, repo_branch=?, root_path=?, description=?, tech_stack=?, status=?, notes=? WHERE id=? AND user_id=?')
        .bind(name, aliases||null, repo_full_name||null, repo_branch||'main', root_path||null, description||null, tech_stack||null, status||'进行中', notes||null, id, userId).run();
      return json({ success: true, id });
    }
    const r = await env.DB.prepare('INSERT INTO projects (user_id, name, aliases, repo_full_name, repo_branch, root_path, description, tech_stack, status, notes) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .bind(userId, name, aliases||null, repo_full_name||null, repo_branch||'main', root_path||null, description||null, tech_stack||null, status||'进行中', notes||null).run();
    return json({ success: true, id: r.meta.last_row_id });
  }
  if (url.pathname === '/api/projects/delete' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const { id } = await request.json();
    await env.DB.prepare('DELETE FROM code_index WHERE project_id = ? AND user_id = ?').bind(id, userId).run();
    await env.DB.prepare('DELETE FROM project_bug_logs WHERE project_id = ? AND user_id = ?').bind(id, userId).run();
    await env.DB.prepare('DELETE FROM projects WHERE id = ? AND user_id = ?').bind(id, userId).run();
    return json({ success: true });
  }
  if (url.pathname === '/api/projects/sync' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const { project_id } = await request.json();
    return json({ success: true, ...(await syncProjectCodeIndex(env, userId, project_id)) });
  }
  if (url.pathname === '/api/projects/sync-all' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    let body = {}; try { body = await request.json(); } catch (e) {}
    const owner = body.owner || 'Mker233587';
    return json({ success: true, ...(await syncAllProjectsFromGithub(env, userId, owner)) });
  }
  if (url.pathname === '/api/code-index/summarize' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const { id } = await request.json();
    return json({ success: true, ...(await summarizeCodeIndex(env, userId, id)) });
  }
  if (url.pathname === '/api/code-index/summarize-batch' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const { project_id, file_path, limit } = await request.json();
    return json({ success: true, ...(await summarizeBatch(env, userId, project_id, file_path, Math.min(limit || 5, 10))) });
  }
  if (url.pathname === '/api/bug-logs/save' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const { id, project_id, file_path, function_name, issue, cause, solution, result, commit_ref, tags, related_bug_id } = await request.json();
    if (!issue) return json({ error: '缺少 issue' }, 400);
    if (id) {
      await env.DB.prepare('UPDATE project_bug_logs SET project_id=?, file_path=?, function_name=?, issue=?, cause=?, solution=?, result=?, commit_ref=?, tags=?, related_bug_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?')
        .bind(project_id||null, file_path||null, function_name||null, issue, cause||null, solution||null, result||'待验证', commit_ref||null, tags||null, related_bug_id||null, id, userId).run();
      return json({ success: true, id });
    }
    const r = await env.DB.prepare('INSERT INTO project_bug_logs (user_id, project_id, file_path, function_name, issue, cause, solution, result, commit_ref, tags, related_bug_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .bind(userId, project_id||null, file_path||null, function_name||null, issue, cause||null, solution||null, result||'待验证', commit_ref||null, tags||null, related_bug_id||null).run();
    return json({ success: true, id: r.meta.last_row_id });
  }
  if (url.pathname === '/api/bug-logs/delete' && request.method === 'POST') {
    if (!isOwner) return json({ error: '无权限' }, 403);
    const { id } = await request.json();
    await env.DB.prepare('DELETE FROM project_bug_logs WHERE id = ? AND user_id = ?').bind(id, userId).run();
    return json({ success: true });
  }

  if (url.pathname === '/chat' && request.method === 'POST') return handleChat(request, env, userId, waitUntil);
  return new Response('Not Found', { status: 404 });
}
