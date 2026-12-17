import { extractFunctionBody, CODE_EXTS } from './code-parse.js';

export function base64ToUtf8(b64) {
  const clean = b64.replace(/\n/g, '').replace(/\r/g, '');
  const bin = atob(clean);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export async function githubFetch(env, repo, path, branch) {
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

export async function githubApi(env, method, repo, path, body) {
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

export async function listRepoFiles(env, dir = '', repoOverride, branchOverride) {
  const repo = repoOverride || env.GITHUB_REPO || 'Mker233587/memory-ai';
  const branch = branchOverride || env.GITHUB_BRANCH || 'main';
  const clean = (dir || '').replace(/^\/+|\/+$/g, '');
  const path = '/contents' + (clean ? '/' + clean.split('/').map(encodeURIComponent).join('/') : '');
  const data = await githubFetch(env, repo, path, branch);
  if (!Array.isArray(data)) return `文件：${data.path}（${data.size} 字节）。请用 read_repo_file 读取。`;
  return data.map(item => item.type === 'dir' ? `[目录] ${item.path}` : `[文件] ${item.path} (${item.size} 字节)`).join('\n') || '空目录';
}

export async function readRepoFileRange(env, filePath, repoOverride, branchOverride, startLine, endLine) {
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

export async function readRepoFunction(env, filePath, functionName, repoOverride, branchOverride) {
  const repo = repoOverride || env.GITHUB_REPO || 'Mker233587/memory-ai';
  const branch = branchOverride || env.GITHUB_BRANCH || 'main';
  const clean = (filePath || '').replace(/^\/+|\/+$/g, '');
  if (!clean) return '错误：请提供文件路径';
  if (!functionName) return '错误：请提供函数名';
  const data = await githubFetch(env, repo, '/contents/' + clean.split('/').map(encodeURIComponent).join('/'), branch);
  if (Array.isArray(data)) return `错误：${clean} 是目录`;
  const full = base64ToUtf8(data.content || '');
  const body = extractFunctionBody(full, functionName);
  if (body) {
    const idx = full.indexOf(body);
    const startLine = idx >= 0 ? full.slice(0, idx).split('\n').length : 0;
    return `=== ${data.path} :: ${functionName} (约第 ${startLine} 行起) ===\n${body}`;
  }
  try {
    const row = await env.DB.prepare(
      'SELECT start_line FROM code_index WHERE file_path = ? AND function_name = ? ORDER BY id DESC LIMIT 1'
    ).bind(clean, functionName).first();
    if (row && row.start_line) {
      const lines = full.split('\n');
      const s = Math.max(1, row.start_line - 2);
      const e = Math.min(lines.length, row.start_line + 60);
      return `=== ${data.path} :: ${functionName} (未用括号匹配定位，按行号读第 ${s}-${e} 行) ===\n` + lines.slice(s - 1, e).join('\n');
    }
  } catch (e) {}
  return `未在 ${clean} 中找到函数 ${functionName}。请用 read_repo_file 按行查看，或用 search_repo_code 定位。`;
}

export async function searchRepoCode(env, query, repoOverride, branchOverride) {
  const repo = repoOverride || env.GITHUB_REPO || 'Mker233587/memory-ai';
  const branch = branchOverride || env.GITHUB_BRANCH || 'main';
  if (!query) return '错误：请提供搜索词';

  let candidateFiles = [];
  try {
    const rows = await env.DB.prepare(
      `SELECT DISTINCT file_path FROM code_index WHERE file_path LIKE ? OR function_name LIKE ? OR brief LIKE ? LIMIT 20`
    ).bind(`%${query}%`, `%${query}%`, `%${query}%`).all();
    candidateFiles = (rows.results || []).map(r => r.file_path);
  } catch (e) {}

  if (candidateFiles.length === 0) {
    try {
      const treeData = await githubFetch(env, repo, `/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      const allBlobs = (treeData.tree || []).filter(item => item.type === 'blob');
      candidateFiles = allBlobs.filter(item => {
        const ext = ((item.path.match(/\.([^.]+)$/) || [])[1] || '').toLowerCase();
        return CODE_EXTS.includes(ext);
      }).slice(0, 15).map(item => item.path);
    } catch (e) {}
  }

  const results = [];
  const q = query.toLowerCase();
  for (const fp of candidateFiles.slice(0, 3)) {
    try {
      const data = await githubFetch(env, repo, '/contents/' + fp.split('/').map(encodeURIComponent).join('/'), branch);
      if (Array.isArray(data)) continue;
      const content = base64ToUtf8(data.content || '');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(q)) {
          results.push(`${fp}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          if (results.length >= 30) break;
        }
      }
      if (results.length >= 30) break;
    } catch (e) {}
  }
  if (results.length === 0) return `未找到包含 "${query}" 的代码。`;
  return `搜索 "${query}" 命中 ${results.length} 处（文件:行号: 内容）：\n` + results.join('\n');
}

export function normalizeDraftBranch(branch) {
  if (!branch) return 'ai/draft-' + Date.now();
  let b = branch.trim();
  if (!b.startsWith('ai/')) b = 'ai/' + b;
  return b;
}

export function draftPreviewUrl(branch) {
  const slug = branch.toLowerCase().replace(/\//g, '-').replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-');
  return `https://${slug}.memory-ai.pages.dev`;
}

export async function ensureDraftBranch(env, repo, branch) {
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

export async function writeRepoFileRaw(env, repo, filePath, content, branch, message) {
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

export async function readRepoFileFull(env, repo, filePath, branch) {
  const cleanPath = filePath.replace(/^\/+/, '');
  const data = await githubApi(env, 'GET', repo, `/contents/${cleanPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(branch || 'main')}`);
  if (Array.isArray(data)) throw new Error(cleanPath + ' 是目录');
  if (!data.content) throw new Error('文件无内容');
  return { content: base64ToUtf8(data.content), sha: data.sha };
}

export async function patchRepoFile(env, repo, filePath, oldStr, newStr, branch, message) {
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

export async function deleteDraftBranch(env, repo, branch) {
  const b = normalizeDraftBranch(branch);
  await githubApi(env, 'DELETE', repo, `/git/refs/heads/${b}`);
  return { branch: b, deleted: true };
}

export async function mergeDraftToMain(env, repo, branch, title, bodyText) {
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
