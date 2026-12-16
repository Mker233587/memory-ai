// ========== 基础工具 ==========
async function createToken(userId, secret) {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({ userId, exp: Date.now() + 86400000 }));
  const signature = await hmacSha256(`${header}.${payload}`, secret);
  return `${header}.${payload}.${signature}`;
}

async function verifyToken(token, secret) {
  try {
    const [header, payload, sig] = token.split('.');
    const validSig = await hmacSha256(`${header}.${payload}`, secret);
    if (sig !== validSig) return null;
    const data = JSON.parse(atob(payload));
    if (data.exp < Date.now()) return null;
    return data.userId;
  } catch { return null; }
}

async function hmacSha256(data, key) {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function hashPassword(password) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

async function verifyPassword(password, hash) {
  return await hashPassword(password) === hash;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
}

// ========== GitHub 工具 ==========
function base64ToUtf8(b64) {
  const clean = b64.replace(/\n/g, '').replace(/\r/g, '');
  const bin = atob(clean);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function githubFetch(env, repo, path, branch) {
  const url = `https://api.github.com/repos/${repo}${path}${branch ? (path.includes('?') ? '&' : '?') + 'ref=' + encodeURIComponent(branch) : ''}`;
  const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'memory-ai-assistant' };
  if (env.GITHUB_TOKEN) headers['Authorization'] = `Bearer ${env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function listRepoFiles(env, dir = '', repoOverride, branchOverride) {
  const repo = repoOverride || env.GITHUB_REPO || 'Mker233587/memory-ai';
  const branch = branchOverride || env.GITHUB_BRANCH || 'main';
  const clean = (dir || '').replace(/^\/+|\/+$/g, '');
  const path = '/contents' + (clean ? '/' + clean.split('/').map(encodeURIComponent).join('/') : '');
  const data = await githubFetch(env, repo, path, branch);
  if (!Array.isArray(data)) return `文件：${data.path}（${data.size} 字节）。请用 read_repo_file 读取。`;
  return data.map(item => item.type === 'dir' ? `[目录] ${item.path}` : `[文件] ${item.path} (${item.size} 字节)`).join('\n') || '空目录';
}

async function readRepoFileRange(env, filePath, repoOverride, branchOverride, startLine, endLine) {
  const repo = repoOverride || env.GITHUB_REPO || 'Mker233587/memory-ai';
  const branch = branchOverride || env.GITHUB_BRANCH || 'main';
  const clean = (filePath || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return '错误：请提供文件路径';
  const data = await githubFetch(env, repo, '/contents/' + clean.split('/').map(encodeURIComponent).join('/'), branch);
  if (Array.isArray(data)) return `错误：${clean} 是目录`;
  const full = base64ToUtf8(data.content || '');
  const lines = full.split('\n');
  const total = lines.length;
  const s = Math.max(1, startLine || 1);
  const e = Math.min(total, endLine || total);
  const slice = lines.slice(s - 1, e).join('\n');
  const header = `=== ${data.path} (共 ${total} 行，当前显示第 ${s}-${e} 行) ===\n`;
  const MAX = 30000;
  if (slice.length > MAX) return header + slice.slice(0, MAX) + `\n...(本段过长已截断，请缩小 start_line/end_line 范围)`;
  return header + slice + (e < total ? `\n...(还有 ${total - e} 行未显示，可继续传 start_line=${e + 1})` : '');
}

async function githubApi(env, method, repo, path, body) {
  const url = `https://api.github.com/repos/${repo}${path}`;
  const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'memory-ai-assistant' };
  if (env.GITHUB_TOKEN) headers['Authorization'] = `Bearer ${env.GITHUB_TOKEN}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status}: ${text.slice(0, 300)}`);
  }
  if (res.status === 204) return {};
  return res.json();
}

function normalizeDraftBranch(branch) {
  if (!branch) return 'ai/draft-' + Date.now();
  let b = branch.trim();
  if (!b.startsWith('ai/')) b = 'ai/' + b;
  return b;
}

function draftPreviewUrl(branch) {
  const slug = branch.toLowerCase().replace(/\//g, '-').replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-');
  return `https://${slug}.memory-ai.pages.dev`;
}

async function ensureDraftBranch(env, repo, branch) {
  try {
    await githubApi(env, 'GET', repo, `/git/ref/heads/${branch}`);
    return;
  } catch (e) {}
  const mainRef = await githubApi(env, 'GET', repo, '/git/ref/heads/main');
  await githubApi(env, 'POST', repo, '/git/refs', {
    ref: 'refs/heads/' + branch,
    sha: mainRef.object.sha
  });
}

async function writeRepoFileRaw(env, repo, filePath, content, branch, message) {
  const b = normalizeDraftBranch(branch);
  await ensureDraftBranch(env, repo, b);
  const cleanPath = filePath.replace(/^\/+/, '');
  let existingSha = null;
  try {
    const existing = await githubApi(env, 'GET', repo, `/contents/${cleanPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(b)}`);
    if (existing && existing.sha) existingSha = existing.sha;
  } catch (e) {}
  const b64 = btoa(unescape(encodeURIComponent(content)));
  const body = { message: message || 'ai update ' + cleanPath, content: b64, branch: b };
  if (existingSha) body.sha = existingSha;
  await githubApi(env, 'PUT', repo, `/contents/${cleanPath.split('/').map(encodeURIComponent).join('/')}`, body);
  return { path: cleanPath, branch: b, previewUrl: draftPreviewUrl(b), previewNote: 'Cloudflare Pages 约 1 分钟后生成预览，若 404 请稍等再刷新' };
}

async function readRepoFileFull(env, repo, filePath, branch) {
  const cleanPath = filePath.replace(/^\/+/, '');
  const data = await githubApi(env, 'GET', repo, `/contents/${cleanPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch || 'main')}`);
  if (Array.isArray(data)) throw new Error(cleanPath + ' 是目录');
  if (!data.content) throw new Error('文件无内容');
  return { content: base64ToUtf8(data.content), sha: data.sha };
}

async function patchRepoFile(env, repo, filePath, oldStr, newStr, branch, message) {
  const b = normalizeDraftBranch(branch);
  await ensureDraftBranch(env, repo, b);
  let baseContent;
  try {
    const draftFile = await readRepoFileFull(env, repo, filePath, b);
    baseContent = draftFile.content;
  } catch (e) {
    const mainFile = await readRepoFileFull(env, repo, filePath, 'main');
    baseContent = mainFile.content;
  }
  const idx = baseContent.indexOf(oldStr);
  if (idx === -1) throw new Error('未找到 old_str，请先读取文件确认原文（注意空格/换行）');
  if (baseContent.indexOf(oldStr, idx + 1) !== -1) throw new Error('old_str 匹配到多处，请提供更长的上下文确保唯一');
  const updated = baseContent.slice(0, idx) + newStr + baseContent.slice(idx + oldStr.length);
  return await writeRepoFileRaw(env, repo, filePath, updated, b, message || 'ai patch ' + filePath);
}

async function deleteDraftBranch(env, repo, branch) {
  const b = normalizeDraftBranch(branch);
  await githubApi(env, 'DELETE', repo, `/git/refs/heads/${b}`);
  return { branch: b, deleted: true };
}

async function mergeDraftToMain(env, repo, branch, title, bodyText) {
  const b = normalizeDraftBranch(branch);
  let pr = null;
  try {
    pr = await githubApi(env, 'POST', repo, '/pulls', {
      title: title || ('AI 修改: ' + b),
      head: b,
      base: 'main',
      body: bodyText || '由 AI 在草稿分支修改，用户确认后合并。'
    });
  } catch (e) {
    const owner = repo.split('/')[0];
    const list = await githubApi(env, 'GET', repo, `/pulls?state=open&head=${encodeURIComponent(owner + ':' + b)}`);
    if (list && list.length > 0) pr = list[0];
    else throw e;
  }
  await githubApi(env, 'PUT', repo, `/pulls/${pr.number}/merge`, { merge_method: 'squash' });
  return { merged: true, pr: pr.number, branch: b, url: pr.html_url };
}

// ========== 代码索引：正则提函数名 ==========
function extractJsFunctions(code, out) {
  const cleaned = code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

  const patterns = [
    /(?:^|\s)(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)\s*\(/g,
    /(?:^|\s)(?:export\s+)?const\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g,
    /(?:^|\s)(?:export\s+)?const\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?[a-zA-Z_$][\w$]*\s*=>/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(cleaned)) !== null) out.push(m[1]);
  }
}

function extractFunctions(filePath, content) {
  const funcs = [];
  const ext = ((filePath.match(/\.([^.]+)$/) || [])[1] || '').toLowerCase();

  if (ext === 'html' || ext === 'htm') {
    const scriptRe = /<script[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = scriptRe.exec(content)) !== null) extractJsFunctions(match[1], funcs);
  } else if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue'].includes(ext)) {
    extractJsFunctions(content, funcs);
  } else if (ext === 'py') {
    const re = /^\s*(?:async\s+)?def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/gm;
    let m;
    while ((m = re.exec(content)) !== null) funcs.push(m[1]);
  }
  return [...new Set(funcs)];
}

function extractFunctionBody(content, functionName) {
  const escaped = functionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${escaped}\\s*\\([^)]*\\)\\s*\\{`, 'g'),
    new RegExp(`(?:export\\s+)?const\\s+${escaped}\\s*=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>\\s*\\{`, 'g'),
    new RegExp(`(?:export\\s+)?const\\s+${escaped}\\s*=\\s*(?:async\\s*)?[a-zA-Z_$][\\w$]*\\s*=>\\s*\\{`, 'g'),
  ];

  for (const re of patterns) {
    re.lastIndex = 0;
    const match = re.exec(content);
    if (!match) continue;
    const startIdx = match.index;
    const braceIdx = content.indexOf('{', match.index + match[0].length - 1);
    if (braceIdx < 0) continue;
    let depth = 0, i = braceIdx, inStr = null, inLineComment = false, inBlockComment = false;
    for (; i < content.length; i++) {
      const c = content[i], next = content[i + 1];
      if (inLineComment) { if (c === '\n') inLineComment = false; continue; }
      if (inBlockComment) { if (c === '*' && next === '/') { inBlockComment = false; i++; } continue; }
      if (inStr) { if (c === '\\') { i++; continue; } if (c === inStr) inStr = null; continue; }
      if (c === '/' && next === '/') { inLineComment = true; i++; continue; }
      if (c === '/' && next === '*') { inBlockComment = true; i++; continue; }
      if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) return content.slice(startIdx, i + 1); }
    }
  }
  return null;
}

// ========== 同步代码索引 ==========
const CODE_EXTS = ['html', 'htm', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'py', 'css', 'scss', 'md'];

async function syncProjectCodeIndex(env, userId, projectId) {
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

      // 先快照旧摘要：文件级用 '__file__'，函数级用函数名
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

      // 文件级：回填旧摘要（如果有）
      await env.DB.prepare(
        'INSERT INTO code_index (user_id, project_id, file_path, function_name, brief, tags, file_sha, updated_at) VALUES (?, ?, ?, NULL, ?, NULL, ?, CURRENT_TIMESTAMP)'
      ).bind(userId, projectId, fileData.path, briefMap.get('__file__') ?? null, sha).run();

      // 函数级：回填旧摘要（按函数名匹配）
      const funcs = extractFunctions(fileData.path, content);
      for (const fn of funcs) {
        await env.DB.prepare(
          'INSERT INTO code_index (user_id, project_id, file_path, function_name, brief, tags, file_sha, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, CURRENT_TIMESTAMP)'
        ).bind(userId, projectId, fileData.path, fn, briefMap.get(fn) ?? null, sha).run();
      }

      if (existing) updated++; else added++;
    } catch(e) { errors.push(`${blob.path}: ${e.message}`); }
  }

  await env.DB.prepare('UPDATE projects SET last_synced_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?')
    .bind(projectId, userId).run();

  return { total_code_files: codeBlobs.length, synced: toSync.length, added, updated, skipped, truncated: codeBlobs.length > MAX_FILES, errors };
}

async function summarizeCodeIndex(env, userId, codeIndexId) {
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

async function summarizeBatch(env, userId, projectId, filePath, limit = 5) {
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

// ========== 记忆存储 ==========
async function upsertRelation(env, userId, aId, bId, relation, reverseRelation, notes, action, source) {
  const existing = await env.DB.prepare(
    `SELECT id, relation, reverse_relation, person_a_id, person_b_id FROM person_relations 
     WHERE user_id = ? AND status = 'active' 
     AND ((person_a_id = ? AND person_b_id = ?) OR (person_a_id = ? AND person_b_id = ?)) LIMIT 1`
  ).bind(userId, aId, bId, bId, aId).first();

  if (action === 'remove') {
    if (existing) await env.DB.prepare(`UPDATE person_relations SET status='inactive', ended_at=CURRENT_TIMESTAMP WHERE id=?`).bind(existing.id).run();
    return;
  }

  let needInactive = false;
  if (existing) {
    const sameDir = existing.person_a_id === aId && existing.person_b_id === bId;
    const relMatches = sameDir
      ? (existing.relation === relation || existing.reverse_relation === reverseRelation)
      : (existing.reverse_relation === relation || existing.relation === reverseRelation);
    if (relMatches && action !== 'update') return;
    needInactive = true;
  }
  if (needInactive && existing) {
    await env.DB.prepare(`UPDATE person_relations SET status='inactive', ended_at=CURRENT_TIMESTAMP WHERE id=?`).bind(existing.id).run();
  }
  await env.DB.prepare(
    `INSERT INTO person_relations (user_id, person_a_id, person_b_id, relation, reverse_relation, notes, status, source) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`
  ).bind(userId, aId, bId, relation || null, reverseRelation || null, notes || null, source || 'user').run();
}

async function createFactVectors(env, userId, facts) {
  if (!facts || facts.length === 0) return;
  try {
    const emb = await env.AI.run('@cf/baai/bge-m3', { text: facts.map(f => f.text) });
    const vectors = facts.map((f, i) => ({
      id: `fact-${f.table}-${f.recordId}`,
      values: emb.data[i],
      metadata: { text: f.text, table: f.table, record_id: f.recordId, user_id: userId }
    }));
    await env.VECTOR_INDEX.upsert(vectors);
  } catch(e) { console.error('批量向量生成失败:', e.message); }
}

async function buildKnownRelationsText(env, userId) {
  const relations = await env.DB.prepare(
    `SELECT r.relation, r.reverse_relation, a.name AS a_name, b.name AS b_name FROM person_relations r
     LEFT JOIN persons a ON a.id = r.person_a_id LEFT JOIN persons b ON b.id = r.person_b_id
     WHERE r.user_id = ? AND r.status = 'active' LIMIT 50`
  ).bind(userId).all();
  if (relations.results.length === 0) return '';
  let text = '已知关系（供参考，请判断本次提取的关系是否是演变）：\n';
  relations.results.forEach(r => {
    if (r.a_name && r.b_name && r.relation) {
      text += `- ${r.a_name} 是 ${r.b_name} 的${r.relation}`;
      if (r.reverse_relation) text += `（反过来：${r.b_name} 是 ${r.a_name} 的${r.reverse_relation}）`;
      text += '\n';
    }
  });
  return text;
}

async function buildBugAskText(env, userId) {
  try {
    const cnt = await env.DB.prepare(`SELECT COUNT(*) AS n FROM project_bug_logs WHERE user_id = ? AND result = '待验证'`).bind(userId).first();
    if (!cnt || cnt.n < 15) return '';
    const bugs = await env.DB.prepare(
      `SELECT b.id, b.file_path, b.function_name, b.issue, b.created_at, p.name AS project_name
       FROM project_bug_logs b LEFT JOIN projects p ON p.id = b.project_id
       WHERE b.user_id = ? AND b.result = '待验证'
       ORDER BY b.created_at ASC LIMIT 10`
    ).bind(userId).all();
    if (bugs.results.length === 0) return '';
    let text = `\n\n【待验证修改记录】目前共有 ${cnt.n} 条待验证的修改记录，这里只列出最早的 10 条。请你在本次回复的末尾主动询问用户：这些之前改过的问题现在解决了没有（用户可能忘了告诉你结果）：\n`;
    bugs.results.forEach(b => {
      text += `- #${b.id} [${b.project_name || '未关联项目'}] ${b.file_path || ''}${b.function_name ? ':' + b.function_name : ''} — ${b.issue}\n`;
    });
    text += `请用简洁自然的语气询问，让用户可以回复"某某好了"或"某某还有问题"，你会通过 bug_updates 更新状态。`;
    return text;
  } catch(e) { console.error('buildBugAskText error:', e.message); return ''; }
}

async function storeExtractedMemory(env, userId, sessionId, parsed, fullText) {
  const facts = [];

  for (const p of (parsed.persons || [])) {
    if (!p.name) continue;
    const isSelf = ['用户本人', '本人', '我', '自己'].includes(p.relation_to_me || '');
    if (isSelf) {
      const existingSelf = await env.DB.prepare('SELECT id FROM persons WHERE user_id = ? AND is_self = 1 LIMIT 1').bind(userId).first();
      let pid;
      if (existingSelf) {
        await env.DB.prepare('UPDATE persons SET name=?, nickname=COALESCE(?,nickname), gender=COALESCE(?,gender), birthday=COALESCE(?,birthday), notes=COALESCE(?,notes) WHERE id=?')
          .bind(p.name, p.nickname||null, p.gender||null, p.birthday||null, p.notes||null, existingSelf.id).run();
        pid = existingSelf.id;
      } else {
        const ins = await env.DB.prepare('INSERT INTO persons (user_id, name, nickname, gender, birthday, notes, is_self) VALUES (?,?,?,?,?,?,1)')
          .bind(userId, p.name, p.nickname||null, p.gender||null, p.birthday||null, p.notes||null).run();
        pid = ins.meta.last_row_id;
      }
      facts.push({ table: 'persons', recordId: pid, text: `用户本人是${p.name}${p.gender?','+p.gender:''}${p.birthday?',生日'+p.birthday:''}${p.notes?','+p.notes:''}` });
    } else {
      let person = await env.DB.prepare('SELECT id FROM persons WHERE user_id = ? AND name = ?').bind(userId, p.name).first();
      let pid;
      if (!person) {
        const ins = await env.DB.prepare('INSERT INTO persons (user_id, name, nickname, gender, birthday, notes) VALUES (?,?,?,?,?,?)')
          .bind(userId, p.name, p.nickname||null, p.gender||null, p.birthday||null, p.notes||null).run();
        pid = ins.meta.last_row_id;
      } else pid = person.id;
      facts.push({ table: 'persons', recordId: pid, text: `人物${p.name}${p.gender?','+p.gender:''}${p.birthday?',生日'+p.birthday:''}${p.notes?','+p.notes:''}` });
    }
  }

  for (const rel of (parsed.person_relations || [])) {
    if (!rel.person_a_name || !rel.person_b_name) continue;
    let a = await env.DB.prepare('SELECT id FROM persons WHERE user_id = ? AND name = ?').bind(userId, rel.person_a_name).first();
    let b = await env.DB.prepare('SELECT id FROM persons WHERE user_id = ? AND name = ?').bind(userId, rel.person_b_name).first();
    if (!a) { const ins = await env.DB.prepare('INSERT INTO persons (user_id, name) VALUES (?, ?)').bind(userId, rel.person_a_name).run(); a = { id: ins.meta.last_row_id }; }
    if (!b) { const ins = await env.DB.prepare('INSERT INTO persons (user_id, name) VALUES (?, ?)').bind(userId, rel.person_b_name).run(); b = { id: ins.meta.last_row_id }; }
    const action = rel.action || 'add';
    const source = rel.source || 'user';
    await upsertRelation(env, userId, a.id, b.id, rel.relation || null, rel.reverse_relation || null, rel.notes || null, action, source);
    if (action !== 'remove' && rel.relation) {
      facts.push({ table: 'relations', recordId: `${a.id}-${b.id}-${Date.now()}`, text: `关系：${rel.person_a_name} 是 ${rel.person_b_name} 的${rel.relation}${rel.reverse_relation?'（反过来：'+rel.person_b_name+' 是 '+rel.person_a_name+' 的'+rel.reverse_relation+'）':''}` });
    }
  }

  for (const attr of (parsed.person_attributes || [])) {
    if (!attr.person_name || !attr.attr_name) continue;
    let person = await env.DB.prepare('SELECT id FROM persons WHERE user_id = ? AND name = ?').bind(userId, attr.person_name).first();
    if (!person) { const ins = await env.DB.prepare('INSERT INTO persons (user_id, name) VALUES (?, ?)').bind(userId, attr.person_name).run(); person = { id: ins.meta.last_row_id }; }
    const dup = await env.DB.prepare('SELECT id FROM person_attributes WHERE user_id=? AND person_id=? AND attr_name=? AND COALESCE(attr_value,"")=COALESCE(?,"")').bind(userId, person.id, attr.attr_name, attr.attr_value||null).first();
    if (dup) continue;
    const ins = await env.DB.prepare('INSERT INTO person_attributes (user_id, person_id, attr_name, attr_value, notes) VALUES (?,?,?,?,?)')
      .bind(userId, person.id, attr.attr_name, attr.attr_value||null, attr.notes||null).run();
    facts.push({ table: 'person_attributes', recordId: ins.meta.last_row_id, text: `属性：${attr.person_name} 的${attr.attr_name}是${attr.attr_value||''}${attr.notes?','+attr.notes:''}` });
  }

  for (const e of (parsed.events || [])) {
    if (!e.title) continue;
    let relatedPersonId = null;
    if (e.related_person_name) {
      const p = await env.DB.prepare('SELECT id FROM persons WHERE user_id = ? AND name = ?').bind(userId, e.related_person_name).first();
      if (p) relatedPersonId = p.id;
    }
    const dup = await env.DB.prepare('SELECT id FROM events WHERE user_id=? AND title=? AND COALESCE(event_date,"")=COALESCE(?,"")').bind(userId, e.title, e.event_date||null).first();
    if (dup) continue;
    const ins = await env.DB.prepare('INSERT INTO events (user_id, title, event_date, type, related_person_id, reminder, notes) VALUES (?,?,?,?,?,?,?)')
      .bind(userId, e.title, e.event_date||null, e.type||null, relatedPersonId, e.reminder||'否', e.notes||null).run();
    facts.push({ table: 'events', recordId: ins.meta.last_row_id, text: `事件：${e.title}${e.event_date?'（'+e.event_date+'）':''}${e.type?','+e.type:''}${e.notes?','+e.notes:''}` });
  }

  for (const p of (parsed.preferences || [])) {
    if (!p.attr_name) continue;
    const dup = await env.DB.prepare('SELECT id FROM preferences WHERE user_id=? AND COALESCE(category,"")=COALESCE(?,"") AND attr_name=? AND COALESCE(attr_value,"")=COALESCE(?,"")').bind(userId, p.category||null, p.attr_name, p.attr_value||null).first();
    if (dup) continue;
    const ins = await env.DB.prepare('INSERT INTO preferences (user_id, category, attr_name, attr_value, notes) VALUES (?,?,?,?,?)')
      .bind(userId, p.category||null, p.attr_name, p.attr_value||null, p.notes||null).run();
    facts.push({ table: 'preferences', recordId: ins.meta.last_row_id, text: `偏好：${p.category?p.category+' - ':''}${p.attr_name} = ${p.attr_value||''}` });
  }

  for (const a of (parsed.assets || [])) {
    if (!a.name) continue;
    const dup = await env.DB.prepare('SELECT id FROM assets WHERE user_id=? AND name=? AND COALESCE(type,"")=COALESCE(?,"")').bind(userId, a.name, a.type||null).first();
    if (dup) continue;
    const ins = await env.DB.prepare('INSERT INTO assets (user_id, name, type, detail, notes) VALUES (?,?,?,?,?)')
      .bind(userId, a.name, a.type||null, a.detail||null, a.notes||null).run();
    facts.push({ table: 'assets', recordId: ins.meta.last_row_id, text: `资产：${a.name}${a.type?'（'+a.type+'）':''}${a.detail?' - '+a.detail:''}` });
  }

  for (const k of (parsed.knowledge || [])) {
    if (!k.topic && !k.content) continue;
    const dup = await env.DB.prepare('SELECT id FROM knowledge WHERE user_id=? AND COALESCE(topic,"")=COALESCE(?,"") AND COALESCE(content,"")=COALESCE(?,"")').bind(userId, k.topic||null, k.content||null).first();
    if (dup) continue;
    const ins = await env.DB.prepare('INSERT INTO knowledge (user_id, topic, content, source, tags) VALUES (?,?,?,?,?)')
      .bind(userId, k.topic||null, k.content||null, k.source||null, k.tags||null).run();
    facts.push({ table: 'knowledge', recordId: ins.meta.last_row_id, text: `知识：${k.topic||''} - ${k.content||''}` });
  }

  for (const d of (parsed.decisions || [])) {
    if (!d.title) continue;
    const dup = await env.DB.prepare('SELECT id FROM decisions WHERE user_id=? AND title=?').bind(userId, d.title).first();
    if (dup) continue;
    const ins = await env.DB.prepare('INSERT INTO decisions (user_id, title, reason, date, notes) VALUES (?,?,?,?,?)')
      .bind(userId, d.title, d.reason||null, d.date||null, d.notes||null).run();
    facts.push({ table: 'decisions', recordId: ins.meta.last_row_id, text: `决策：${d.title}${d.reason?' - 因为'+d.reason:''}` });
  }

  for (const c of (parsed.code_changes || [])) {
    if (!c.issue) continue;
    let projectId = null;
    if (c.project_name) {
      const proj = await env.DB.prepare('SELECT id FROM projects WHERE user_id = ? AND (name = ? OR instr(COALESCE(aliases, ""), ?) > 0) LIMIT 1')
        .bind(userId, c.project_name, c.project_name).first();
      if (proj) projectId = proj.id;
    }
    const ins = await env.DB.prepare(
      'INSERT INTO project_bug_logs (user_id, project_id, file_path, function_name, issue, cause, solution, result, related_bug_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(userId, projectId, c.file_path || null, c.function_name || null, c.issue, c.cause || null, c.solution || null, c.result || '待验证', c.related_bug_id || null).run();
    facts.push({ table: 'project_bug_logs', recordId: ins.meta.last_row_id, text: `修改记录：#${ins.meta.last_row_id} ${c.file_path || ''}${c.function_name ? ':' + c.function_name : ''} — 问题：${c.issue}；方案：${c.solution || '无'}；结果：${c.result || '待验证'}` });
  }

  for (const u of (parsed.bug_updates || [])) {
    if (!u.id || !u.result) continue;
    await env.DB.prepare('UPDATE project_bug_logs SET result = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').bind(u.result, u.id, userId).run();
  }

  const summary = parsed.summary || '对话摘要';
  const result = await env.DB.prepare('INSERT INTO conversations (user_id, session_id, raw_text, summary) VALUES (?,?,?,?)').bind(userId, sessionId, fullText, summary).run();
  facts.push({ table: 'conversations', recordId: result.meta.last_row_id, text: summary });
  await createFactVectors(env, userId, facts);
}

// ========== Pages Functions 入口 ==========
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

  if (!isApi && !isChatPost) {
    return context.next();
  }

  if (url.pathname === '/api/auth' && request.method === 'POST') {
    const body = await request.json();
    const { action, username, password } = body;
    if (!username || !password) return json({ error: '缺少用户名或密码' }, 400);
    if (action === 'register') {
      const exist = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
      if (exist) return json({ error: '用户名已存在' }, 400);
      const hash = await hashPassword(password);
      const result = await env.DB.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').bind(username, hash).run();
      return json({ token: await createToken(result.meta.last_row_id, env.JWT_SECRET) });
    } else if (action === 'login') {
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

  if (url.pathname === '/api/admin' && request.method === 'GET') {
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
    for (const t of tables) result[t.name] = (await env.DB.prepare(t.query).bind(userId).all()).results;
    return json(result);
  }

  if (url.pathname === '/api/admin/clear' && request.method === 'POST') {
    const tables = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','chat_history','conversations','system_logs','project_bug_logs'];
    try {
      for (const t of tables) await env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(userId).run();
      return json({ success: true });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/admin/update' && request.method === 'POST') {
    const body = await request.json();
    const { table, id, data } = body;
    if (!table || !id || !data) return json({ error: '缺少参数' }, 400);
    const allowedTables = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','project_bug_logs'];
    if (!allowedTables.includes(table)) return json({ error: '不允许操作该表' }, 403);
    const fields = Object.keys(data).filter(k => k !== 'id' && k !== 'user_id');
    if (fields.length === 0) return json({ error: '没有要更新的字段' }, 400);
    const setClause = fields.map(f => `${f} = ?`).join(', ');
    const values = fields.map(f => data[f]);
    try {
      const result = await env.DB.prepare(`UPDATE ${table} SET ${setClause} WHERE id = ? AND user_id = ?`).bind(...values, id, userId).run();
      return json({ success: true, changes: result.changes });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/admin/delete' && request.method === 'POST') {
    const body = await request.json();
    const { table, id } = body;
    if (!table || !id) return json({ error: '缺少参数' }, 400);
    const allowedTables = ['persons','person_relations','person_attributes','events','preferences','projects','code_index','knowledge','decisions','assets','ai_personality','chat_history','conversations','system_logs','project_bug_logs'];
    if (!allowedTables.includes(table)) return json({ error: '不允许操作该表' }, 403);
    try {
      const result = await env.DB.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).bind(id, userId).run();
      return json({ success: true, changes: result.changes });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/projects/save' && request.method === 'POST') {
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
    const body = await request.json();
    const { project_id } = body;
    if (!project_id) return json({ error: '缺少 project_id' }, 400);
    try { return json({ success: true, ...(await syncProjectCodeIndex(env, userId, project_id)) }); }
    catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/code-index/summarize' && request.method === 'POST') {
    const body = await request.json();
    const { id } = body;
    if (!id) return json({ error: '缺少 id' }, 400);
    try { return json({ success: true, ...(await summarizeCodeIndex(env, userId, id)) }); }
    catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/code-index/summarize-batch' && request.method === 'POST') {
    const body = await request.json();
    const { project_id, file_path, limit } = body;
    try { return json({ success: true, ...(await summarizeBatch(env, userId, project_id, file_path, Math.min(limit || 5, 10))) }); }
    catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/api/bug-logs/save' && request.method === 'POST') {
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
    const body = await request.json();
    const { id } = body;
    if (!id) return json({ error: '缺少 id' }, 400);
    try {
      await env.DB.prepare('DELETE FROM project_bug_logs WHERE id = ? AND user_id = ?').bind(id, userId).run();
      return json({ success: true });
    } catch(e) { return json({ success: false, error: e.message }, 500); }
  }

  if (url.pathname === '/chat' && request.method === 'POST') {
    const body = await request.json();
    const { message, conversationId, sessionId } = body;
    if (!message) return json({ error: '缺少 message' }, 400);

    const sid = sessionId || Date.now().toString();
    await env.DB.prepare('INSERT INTO chat_history (user_id, session_id, role, content) VALUES (?,?,?,?)').bind(userId, sid, 'user', message).run();

    const ftsQuery = async (table, query) => {
      try {
        const { results } = await env.DB.prepare(`SELECT rowid FROM ${table}_fts WHERE ${table}_fts MATCH ? LIMIT 5`).bind(query).all();
        return results ? results.map(r => r.rowid) : [];
      } catch (e) { return []; }
    };
    let ids;
    try {
      ids = {
        persons: await ftsQuery('persons', message),
        person_attributes: await ftsQuery('person_attributes', message),
        events: await ftsQuery('events', message),
        preferences: await ftsQuery('preferences', message),
        projects: await ftsQuery('projects', message),
        code_index: await ftsQuery('code_index', message),
        knowledge: await ftsQuery('knowledge', message),
        decisions: await ftsQuery('decisions', message),
        assets: await ftsQuery('assets', message)
      };
    } catch(e) { ids = {}; }

    const queryTable = async (table, columns, whereClause, bindValues) => {
      try {
        if (ids[table]?.length) {
          const placeholders = ids[table].map(() => '?').join(',');
          return await env.DB.prepare(`SELECT ${columns} FROM ${table} WHERE user_id = ? AND id IN (${placeholders}) LIMIT 5`).bind(userId, ...ids[table]).all();
        } else {
          return await env.DB.prepare(`SELECT ${columns} FROM ${table} WHERE user_id = ? AND ${whereClause} LIMIT 5`).bind(userId, ...bindValues).all();
        }
      } catch(e) { console.error('queryTable error:', table, e.message); return { results: [] }; }
    };

    const personsData = await queryTable('persons', 'name,gender,birthday,notes', 'instr(name, ?) > 0 OR instr(notes, ?) > 0', [message, message]);
    const attrsData = await queryTable('person_attributes', 'attr_name,attr_value,notes', 'instr(attr_name, ?) > 0 OR instr(attr_value, ?) > 0 OR instr(notes, ?) > 0', [message, message, message]);
    const eventsData = await queryTable('events', 'title,event_date,type,notes', 'instr(title, ?) > 0 OR instr(notes, ?) > 0', [message, message]);
    const prefsData = await queryTable('preferences', 'category,attr_name,attr_value', 'instr(attr_name, ?) > 0 OR instr(attr_value, ?) > 0', [message, message]);
    const knowledgeData = await queryTable('knowledge', 'topic,content', 'instr(topic, ?) > 0 OR instr(content, ?) > 0', [message, message]);
    const projectsData = await queryTable('projects', 'name,aliases,repo_full_name,description,status', 'instr(name, ?) > 0 OR instr(aliases, ?) > 0 OR instr(description, ?) > 0', [message, message, message]);
    const decisionsData = await queryTable('decisions', 'title,reason', 'instr(title, ?) > 0 OR instr(reason, ?) > 0', [message, message]);
    const assetsData = await queryTable('assets', 'name,type,detail', 'instr(name, ?) > 0 OR instr(detail, ?) > 0', [message, message]);
    const codeData = await queryTable('code_index', 'project_id,file_path,function_name,brief,tags', 'instr(file_path, ?) > 0 OR instr(function_name, ?) > 0 OR instr(brief, ?) > 0 OR instr(tags, ?) > 0', [message, message, message, message]);

    let relationsData = { results: [] };
    try {
      relationsData = await env.DB.prepare(
        `SELECT r.id, r.relation, r.reverse_relation, r.notes, a.name AS a_name, b.name AS b_name FROM person_relations r LEFT JOIN persons a ON a.id = r.person_a_id LEFT JOIN persons b ON b.id = r.person_b_id WHERE r.user_id = ? AND r.status = 'active' AND (instr(a.name, ?) > 0 OR instr(b.name, ?) > 0 OR instr(r.relation, ?) > 0 OR instr(r.reverse_relation, ?) > 0) LIMIT 5`
      ).bind(userId, message, message, message, message).all();
    } catch(e) { console.error('relationsData error:', e.message); }

    let factsText = '';
    personsData.results.forEach(r => factsText += `[人物] ${r.name}(${r.gender||''}), 备注:${r.notes||''}\n`);
    attrsData.results.forEach(r => factsText += `[属性] ${r.attr_name}: ${r.attr_value} (${r.notes||''})\n`);
    eventsData.results.forEach(r => factsText += `[事件] ${r.title}, 日期:${r.event_date}, 类型:${r.type}\n`);
    prefsData.results.forEach(r => factsText += `[偏好] ${r.category||''} - ${r.attr_name}: ${r.attr_value}\n`);
    knowledgeData.results.forEach(r => factsText += `[知识] ${r.topic}: ${r.content}\n`);
    projectsData.results.forEach(r => factsText += `[项目] ${r.name}${r.aliases?'（别名:'+r.aliases+'）':''} 仓库:${r.repo_full_name||'—'} ${r.status||''} — ${r.description||''}\n`);
    decisionsData.results.forEach(r => factsText += `[决策] ${r.title}: ${r.reason||''}\n`);
    assetsData.results.forEach(r => factsText += `[资产] ${r.name} (${r.type||''}), ${r.detail||''}\n`);
    codeData.results.forEach(r => factsText += `[代码] ${r.file_path||''}${r.function_name?' '+r.function_name:''}: ${r.brief||''}${r.tags?' (标签:'+r.tags+')':''}\n`);
    relationsData.results.forEach(r => {
      if (r.a_name && r.b_name && r.relation) factsText += `[关系] ${r.a_name} 是 ${r.b_name} 的${r.relation}\n`;
      if (r.a_name && r.b_name && r.reverse_relation) factsText += `[关系] ${r.b_name} 是 ${r.a_name} 的${r.reverse_relation}\n`;
    });

    const recent = await env.DB.prepare('SELECT role, content FROM chat_history WHERE user_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT 10').bind(userId, sid).all();
    let shortTerm = '';
    recent.results.reverse().forEach(r => shortTerm += `${r.role === 'user' ? '用户' : '助手'}: ${r.content}\n`);

    let snippetsText = '';
    try {
      const emb = await env.AI.run('@cf/baai/bge-m3', { text: [message] });
      const vecResults = await env.VECTOR_INDEX.query(emb.data[0], { topK: 5, returnMetadata: 'all', filter: { user_id: { $eq: userId } } });
      snippetsText = vecResults.matches.map(m => m.metadata?.text || '').filter(t => t).join('\n---\n');
    } catch(e) { console.error('向量检索失败:', e.message || e); }

    const personalityRows = await env.DB.prepare('SELECT * FROM ai_personality WHERE user_id = ?').bind(userId).all();
    let personalityText = '';
    if (personalityRows.results.length > 0) {
      personalityText = '\n你应遵循以下个性化要求：\n';
      personalityRows.results.forEach(r => { personalityText += `- ${r.rule_content}` + (r.trigger_keywords ? `（当涉及：${r.trigger_keywords}时）` : '') + '\n'; });
    }

    const projectRows = await env.DB.prepare('SELECT name, aliases, repo_full_name, repo_branch, description, status FROM projects WHERE user_id = ? ORDER BY id').bind(userId).all();
    let projectsListText = '';
    if (projectRows.results.length > 0) {
      projectsListText = '\n已知项目列表（用户提到项目时按此匹配 name / aliases；若匹配不上，请列出列表让用户确认，不要自己新建项目）：\n';
      projectRows.results.forEach(p => {
        projectsListText += `- ${p.name}`;
        if (p.aliases) projectsListText += `（别名：${p.aliases}）`;
        if (p.repo_full_name) projectsListText += ` 仓库：${p.repo_full_name}（分支 ${p.repo_branch||'main'}）`;
        if (p.description) projectsListText += ` — ${p.description}`;
        projectsListText += '\n';
      });
    }

    const bugAskText = await buildBugAskText(env, userId);
    const repo = env.GITHUB_REPO || 'Mker233587/memory-ai';

    const systemPrompt = `你是用户的私人 AI 助理。以下是用户的长时记忆：
${factsText || '暂无'}

相关历史记忆（语义检索）：
${snippetsText || '暂无'}

最近对话（短时记忆）：
${shortTerm || '暂无'}
${projectsListText}${personalityText}${bugAskText}
你还可以使用工具实时读取用户的 GitHub 代码仓库（默认 ${repo}）。若已知项目列表里给了具体仓库，优先读对应项目。当用户询问项目代码、文件内容、某个功能/函数的实现，或让你分析/改进代码时，请先用 list_repo_files 查看文件结构，再用 read_repo_file 读取相关文件，不要凭空猜测代码。若与代码无关，不要调用工具。
写入规则（严格遵守）：
1. 修改代码只能在以 ai/ 开头的草稿分支上进行，绝不直接修改 main。
2. 大文件（>30KB）不要用 write_repo_file 全量覆盖；先 read_repo_file 按行查看，再用 patch_repo_file 局部替换。
3. 改完后把草稿分支名和预览地址（https://<分支名斜杠换横杠>.memory-ai.pages.dev）告诉用户，提醒等约 1 分钟；让用户打开预览验证，不要自动合并。
4. 只有用户明确说"合并/可以了/发布"才调用 merge_draft_branch；用户说"回退/取消/不要了"则调用 delete_draft_branch。

请基于以上所有记忆和个性化要求回答用户问题。`;

    const tools = [
      { type: 'function', function: { name: 'list_repo_files', description: '列出 GitHub 仓库指定目录下的文件和文件夹', parameters: { type: 'object', properties: { path: { type: 'string', description: '目录路径，留空表示根目录' }, repo: { type: 'string', description: '仓库全名（可选）' }, branch: { type: 'string', description: '分支（可选，默认 main）' } } } } },
      { type: 'function', function: { name: 'read_repo_file', description: '读取 GitHub 仓库中指定文件的内容。大文件可传 start_line/end_line 按行读取。', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件路径' }, repo: { type: 'string', description: '仓库全名（可选）' }, branch: { type: 'string', description: '分支（可选，默认 main）' }, start_line: { type: 'number', description: '起始行号（从 1 开始，可选）' }, end_line: { type: 'number', description: '结束行号（可选）' } }, required: ['path'] } } },
      { type: 'function', function: { name: 'patch_repo_file', description: '在草稿分支上局部修改文件（推荐：只替换需要改的一段，避免写坏大文件）。自动创建 ai/ 开头的草稿分支。', parameters: { type: 'object', properties: { path: { type: 'string' }, old_str: { type: 'string' }, new_str: { type: 'string' }, branch: { type: 'string' }, message: { type: 'string' }, repo: { type: 'string' } }, required: ['path', 'old_str', 'new_str'] } } },
      { type: 'function', function: { name: 'write_repo_file', description: '把完整内容写入草稿分支的文件（适合新建文件或小文件；大文件请用 patch_repo_file）。', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, branch: { type: 'string' }, message: { type: 'string' }, repo: { type: 'string' } }, required: ['path', 'content'] } } },
      { type: 'function', function: { name: 'merge_draft_branch', description: '用户明确同意合并后，将草稿分支通过 PR 合并到 main。', parameters: { type: 'object', properties: { branch: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' }, repo: { type: 'string' } }, required: ['branch'] } } },
      { type: 'function', function: { name: 'delete_draft_branch', description: '用户要求回退/放弃时，删除草稿分支（不影响 main）。', parameters: { type: 'object', properties: { branch: { type: 'string' }, repo: { type: 'string' } }, required: ['branch'] } } }
    ];

    const messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: message }];
      let reply = '抱歉，我无法回复。';
      try {
        for (let i = 0; i < 6; i++) {
          const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
            body: JSON.stringify({ model: 'deepseek-chat', messages, temperature: 0.7, max_tokens: 2000, tools, tool_choice: 'auto' })
          });
          const data = await res.json();
          if (!res.ok || data.error) {
            console.error('DeepSeek HTTP 异常:', res.status, JSON.stringify(data.error || data).slice(0, 500));
            reply = '调用 AI 失败：' + (data.error?.message || ('HTTP ' + res.status));
            break;
          }
          const msg = data.choices?.[0]?.message;
          if (!msg) {
            console.error('DeepSeek 无 choices:', JSON.stringify(data).slice(0, 500));
            break;
          }
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          messages.push({ role: 'assistant', content: msg.content || null, tool_calls: msg.tool_calls });
          for (const tc of msg.tool_calls) {
            let args = {};
            try { args = JSON.parse(tc.function.arguments || '{}'); } catch(e) {}
            let toolResult = '';
            try {
              const repoName = args.repo || env.GITHUB_REPO || 'Mker233587/memory-ai';
                if (tc.function.name === 'list_repo_files') toolResult = await listRepoFiles(env, args.path || '', args.repo, args.branch);
                else if (tc.function.name === 'read_repo_file') toolResult = await readRepoFileRange(env, args.path || '', args.repo, args.branch, args.start_line, args.end_line);
                else if (tc.function.name === 'patch_repo_file') toolResult = JSON.stringify(await patchRepoFile(env, repoName, args.path, args.old_str, args.new_str, args.branch, args.message));
                else if (tc.function.name === 'write_repo_file') toolResult = JSON.stringify(await writeRepoFileRaw(env, repoName, args.path, args.content, args.branch, args.message));
                else if (tc.function.name === 'merge_draft_branch') toolResult = JSON.stringify(await mergeDraftToMain(env, repoName, args.branch, args.title, args.body));
                else if (tc.function.name === 'delete_draft_branch') toolResult = JSON.stringify(await deleteDraftBranch(env, repoName, args.branch));
                else toolResult = '未知工具: ' + tc.function.name;
            } catch(e) { toolResult = '工具执行失败: ' + (e.message || e); }
            messages.push({ role: 'tool', tool_call_id: tc.id, content: toolResult });
          }
        } else { reply = msg.content || reply; break; }
      }
    } catch(e) { console.error('DeepSeek调用失败:', e.message); }

    await env.DB.prepare('INSERT INTO chat_history (user_id, session_id, role, content) VALUES (?,?,?,?)').bind(userId, sid, 'assistant', reply).run();

    waitUntil((async () => {
      const fullText = `用户: ${message}\n助手: ${reply}`;
      const knownRelationsText = await buildKnownRelationsText(env, userId);

      let knownBugsText = '';
      try {
        const bugRows = await env.DB.prepare(
          `SELECT b.id, b.file_path, b.function_name, b.issue, b.result, p.name AS project_name
           FROM project_bug_logs b LEFT JOIN projects p ON p.id = b.project_id
           WHERE b.user_id = ? AND b.result = '待验证'
           ORDER BY b.created_at ASC LIMIT 20`
        ).bind(userId).all();
        if (bugRows.results.length > 0) {
          knownBugsText = '待验证的修改记录（用户本轮可能在回复这些是否已解决，如果用户明确说了某条的结果，把它填进 bug_updates；没说就别瞎更新）：\n';
          bugRows.results.forEach(b => { knownBugsText += `- #${b.id} [${b.project_name || '未关联'}] ${b.file_path || ''}${b.function_name ? ':' + b.function_name : ''} — ${b.issue}\n`; });
        }
      } catch(e) {}

      const memoryPrompt = `分析以下对话，提取值得长期记住的信息。
${knownRelationsText ? '\n' + knownRelationsText + '\n' : ''}
${knownBugsText ? '\n' + knownBugsText + '\n' : ''}
返回JSON格式（不要代码块）：
{
  "persons": [{"name":"","nickname":"","gender":"","birthday":"","notes":"","relation_to_me":"仅当此人是用户本人时填'用户本人'，否则留空"}],
  "person_relations": [{"person_a_name":"","person_b_name":"","relation":"","reverse_relation":"","notes":"","action":"add|update|remove","source":"user|inferred"}],
  "person_attributes": [{"person_name":"","attr_name":"","attr_value":"","notes":""}],
  "events": [{"title":"","event_date":"","type":"","related_person_name":"","reminder":"否","notes":""}],
  "preferences": [{"category":"","attr_name":"","attr_value":"","notes":""}],
  "assets": [{"name":"","type":"","detail":"","notes":""}],
  "knowledge": [{"topic":"","content":"","source":"","tags":""}],
  "decisions": [{"title":"","reason":"","date":"","related_project_name":"","notes":""}],
  "code_changes": [{"project_name":"","file_path":"","function_name":"","issue":"","cause":"","solution":"","result":"待验证","related_bug_id":null}],
  "bug_updates": [{"id":3,"result":"成功|失败|待验证","note":""}],
  "summary":"一两句话总结核心要点"
}
如果没有对应信息，数组留空。只提取明确事实，不要猜测。不要提取临时对话状态或未完成请求，也不要提取助手单方面提出的建议或邀请；只记录关于用户本人、用户身边人物或用户项目的稳定长期事实。不要提取 projects 或 code_index 信息（项目和代码索引由后台单独管理）。

关于 code_changes：仅当本轮 AI 给出新的代码修改方案时提取；复发时把旧 id 填 related_bug_id；纯讨论/查看不填。

关于 bug_updates：仅当用户明确说了某条待验证记录的结果时更新；没说就不动。

内容：
${fullText}`;

      const personalityPrompt = `从以下对话中提取用户对AI助手行为的偏好要求。返回JSON格式：
{
  "ai_rules": [{ "rule_type": "tone/length/style/trigger", "rule_content": "具体规则", "trigger_keywords": "可选触发词" }]
}
如果没有，数组留空。
内容：
${fullText}`;

      try {
        const [memRes, persRes] = await Promise.all([
          fetch('https://api.deepseek.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` }, body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'system', content: '你擅长提取结构化信息。' }, { role: 'user', content: memoryPrompt }], temperature: 0.1, max_tokens: 2000 }) }),
          fetch('https://api.deepseek.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` }, body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'system', content: '你擅长提取AI行为规则。' }, { role: 'user', content: personalityPrompt }], temperature: 0.1, max_tokens: 500 }) })
        ]);
        const [memData, persData] = await Promise.all([memRes.json(), persRes.json()]);
        const rawMem = memData.choices?.[0]?.message?.content;
        const rawPers = persData.choices?.[0]?.message?.content;

        if (rawMem) {
          const parsed = JSON.parse(rawMem.replace(/```json|```/g, '').trim());
          await storeExtractedMemory(env, userId, sid, parsed, fullText);
        }
        if (rawPers) {
          const persParsed = JSON.parse(rawPers.replace(/```json|```/g, '').trim());
          for (const rule of (persParsed.ai_rules || [])) {
            if (!rule.rule_content) continue;
            const dup = await env.DB.prepare('SELECT id FROM ai_personality WHERE user_id = ? AND rule_content = ?').bind(userId, rule.rule_content).first();
            if (dup) continue;
            await env.DB.prepare('INSERT INTO ai_personality (user_id, rule_type, rule_content, trigger_keywords, source) VALUES (?,?,?,?,?)')
              .bind(userId, rule.rule_type||null, rule.rule_content, rule.trigger_keywords||null, 'extracted').run();
          }
        }
      } catch(e) { console.error('提炼失败:', e.message || e); }
    })());

    return json({ reply, conversationId: conversationId || sid });
  }

  return new Response('Not Found', { status: 404 });
}
