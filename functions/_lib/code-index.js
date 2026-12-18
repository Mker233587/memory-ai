import { githubFetch, base64ToUtf8, listGithubRepos } from './github.js';
import { CODE_EXTS, extractFunctions, extractFunctionBody } from './code-parse.js';

export async function syncProjectCodeIndex(env, userId, projectId) {
  const project = await env.DB.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?').bind(projectId, userId).first();
  if (!project) throw new Error('项目不存在');
  if (!project.repo_full_name) throw new Error('项目未配置 repo_full_name');

  const repo = project.repo_full_name;
  const branch = project.repo_branch || 'main';
  const rootPath = (project.root_path || '').replace(/^\/+|\/+$/g, '');

  const treeData = await githubFetch(env, repo, `/git/trees/${encodeURIComponent(branch)}?recursive=1`);
  const allBlobs = (treeData.tree || []).filter(item => item.type === 'blob');
  const codeBlobs = allBlobs.filter(item => {
    if (rootPath && !item.path.startsWith(rootPath + '/') && item.path !== rootPath) return false;
    const ext = ((item.path.match(/\.([^.]+)$/) || [])[1] || '').toLowerCase();
    return CODE_EXTS.includes(ext);
  });

  const MAX_FILES = 30;
  const toSync = codeBlobs.slice(0, MAX_FILES);
  let added = 0, updated = 0, skipped = 0;
  const errors = [];

  for (const blob of toSync) {
    try {
      const fileData = await githubFetch(env, repo, '/contents/' + blob.path.split('/').map(encodeURIComponent).join('/'), branch);
      const sha = fileData.sha;

      const existing = await env.DB.prepare(
        'SELECT id, file_sha FROM code_index WHERE user_id = ? AND project_id = ? AND file_path = ? AND function_name IS NULL LIMIT 1'
      ).bind(userId, projectId, fileData.path).first();

      if (existing && existing.file_sha === sha) { skipped++; continue; }

      // 快照旧摘要，避免同步覆盖导致 brief 丢失
      const oldRows = await env.DB.prepare(
        'SELECT function_name, brief FROM code_index WHERE user_id = ? AND project_id = ? AND file_path = ?'
      ).bind(userId, projectId, fileData.path).all();
      const briefMap = new Map();
      for (const r of (oldRows.results || [])) {
        if (r.brief) briefMap.set(r.function_name ?? '__file__', r.brief);
      }

      const content = base64ToUtf8(fileData.content || '');
      await env.DB.prepare('DELETE FROM code_index WHERE user_id = ? AND project_id = ? AND file_path = ?')
        .bind(userId, projectId, fileData.path).run();

      await env.DB.prepare(
        'INSERT INTO code_index (user_id, project_id, file_path, function_name, brief, tags, file_sha, updated_at) VALUES (?, ?, ?, NULL, ?, NULL, ?, CURRENT_TIMESTAMP)'
      ).bind(userId, projectId, fileData.path, briefMap.get('__file__') ?? null, sha).run();

      const funcs = extractFunctions(fileData.path, content);
      for (const f of funcs) {
        await env.DB.prepare(
          'INSERT INTO code_index (user_id, project_id, file_path, function_name, brief, tags, file_sha, start_line, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, CURRENT_TIMESTAMP)'
        ).bind(userId, projectId, fileData.path, f.name, briefMap.get(f.name) ?? null, sha, f.startLine).run();
      }

      if (existing) updated++; else added++;
    } catch(e) { errors.push(`${blob.path}: ${e.message}`); }
  }

  await env.DB.prepare('UPDATE projects SET last_synced_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?')
    .bind(projectId, userId).run();

  return { total_code_files: codeBlobs.length, synced: toSync.length, added, updated, skipped, truncated: codeBlobs.length > MAX_FILES, errors };
}

export async function summarizeCodeIndex(env, userId, codeIndexId) {
  const row = await env.DB.prepare(
    'SELECT ci.*, p.repo_full_name, p.repo_branch FROM code_index ci LEFT JOIN projects p ON p.id = ci.project_id WHERE ci.id = ? AND ci.user_id = ?'
  ).bind(codeIndexId, userId).first();
  if (!row) throw new Error('索引不存在');
  if (!row.repo_full_name) throw new Error('关联项目未配置 repo_full_name');

  const fileData = await githubFetch(env, row.repo_full_name, '/contents/' + row.file_path.split('/').map(encodeURIComponent).join('/'), row.repo_branch || 'main');
  const fullContent = base64ToUtf8(fileData.content || '');
  let snippet = fullContent;
  if (row.function_name) { const body = extractFunctionBody(fullContent, row.function_name); if (body) snippet = body; }
  const MAX_LEN = 12000;
  if (snippet.length > MAX_LEN) snippet = snippet.slice(0, MAX_LEN) + '\n...(截断)';

  const prompt = row.function_name
    ? `请用一句话（不超过 60 字，中文）概括这个函数/方法的作用，直接输出描述，不要前缀：\n\n文件：${row.file_path}\n函数：${row.function_name}\n\n代码：\n${snippet}`
    : `请用一句话（不超过 60 字，中文）概括这个文件的作用，直接输出描述，不要前缀：\n\n文件：${row.file_path}\n\n内容：\n${snippet}`;

  const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: prompt }], temperature: 0.1, max_tokens: 120 })
  });
  const data = await res.json();
  const brief = (data.choices?.[0]?.message?.content || '').trim().replace(/^["「『]|["」』]$/g, '');
  await env.DB.prepare('UPDATE code_index SET brief = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').bind(brief, codeIndexId, userId).run();
  return { id: codeIndexId, brief };
}

export async function summarizeBatch(env, userId, projectId, filePath, limit = 5) {
  let sql = 'SELECT ci.id FROM code_index ci JOIN projects p ON p.id = ci.project_id WHERE ci.user_id = ? AND p.repo_full_name IS NOT NULL';
  const bindings = [userId];
  if (projectId) { sql += ' AND ci.project_id = ?'; bindings.push(projectId); }
  if (filePath) { sql += ' AND ci.file_path = ?'; bindings.push(filePath); }
  sql += ' AND (ci.brief IS NULL OR ci.brief = "") ORDER BY ci.id LIMIT ?';
  bindings.push(limit);
  const { results } = await env.DB.prepare(sql).bind(...bindings).all();
  const done = [], failed = [];
  for (const r of results) { try { done.push(await summarizeCodeIndex(env, userId, r.id)); } catch(e) { failed.push({ id: r.id, error: e.message }); } }
  let countSql = 'SELECT COUNT(*) AS n FROM code_index ci JOIN projects p ON p.id = ci.project_id WHERE ci.user_id = ? AND p.repo_full_name IS NOT NULL';
  const countBindings = [userId];
  if (projectId) { countSql += ' AND ci.project_id = ?'; countBindings.push(projectId); }
  if (filePath) { countSql += ' AND ci.file_path = ?'; countBindings.push(filePath); }
  countSql += ' AND (ci.brief IS NULL OR ci.brief = "")';
  const remain = await env.DB.prepare(countSql).bind(...countBindings).first();
  return { processed: done.length, failed: failed.length, done, failed, remaining: remain?.n || 0 };
}

export async function syncAllProjectsFromGithub(env, userId, owner) {
  const repos = await listGithubRepos(env, owner);
  const created = [], synced = [], errors = [];

  for (const repo of repos) {
    try {
      const existing = await env.DB.prepare(
        'SELECT id FROM projects WHERE user_id = ? AND (repo_full_name = ? OR name = ?) LIMIT 1'
      ).bind(userId, repo.full_name, repo.name).first();

      let projectId;
      if (existing) {
        projectId = existing.id;
        // 只补分支，不动 name / 摘要
        await env.DB.prepare(
          'UPDATE projects SET repo_branch = COALESCE(repo_branch, ?) WHERE id = ? AND user_id = ?'
        ).bind(repo.default_branch, projectId, userId).run();
      } else {
        const r = await env.DB.prepare(
          'INSERT INTO projects (user_id, name, repo_full_name, repo_branch, status) VALUES (?,?,?,?,?)'
        ).bind(userId, repo.name, repo.full_name, repo.default_branch || 'main', '进行中').run();
        projectId = r.meta.last_row_id;
        created.push({ id: projectId, name: repo.name });
      }

      // 复用既有同步：内部有 brief 快照，不覆盖已有摘要
      const stat = await syncProjectCodeIndex(env, userId, projectId);
      synced.push({ id: projectId, name: repo.name, ...stat });
    } catch (e) {
      errors.push({ repo: repo.full_name, error: e.message });
    }
  }

  return { total_repos: repos.length, created, synced, errors };
}
