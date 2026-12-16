export const CODE_EXTS = ['html', 'htm', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'py', 'css', 'scss', 'md'];

export function extractJsFunctions(code, out, lineOffset = 0) {
  // 注释替换为等长空格（保留换行），保证 cleaned 与原文行号一致
  const cleaned = code
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, (m, p1) => p1 + m.slice(p1.length).replace(/[^\n]/g, ' '));

  const patterns = [
    /(?:^|\s)(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)\s*\(/g,
    /(?:^|\s)(?:export\s+)?const\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g,
    /(?:^|\s)(?:export\s+)?const\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?[a-zA-Z_$][\w$]*\s*=>/g,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const name = m[1];
      const relLine = cleaned.slice(0, m.index).split('\n').length;
      out.push({ name, startLine: lineOffset + relLine });
    }
  }
}

export function extractFunctions(filePath, content) {
  const funcs = [];
  const ext = ((filePath.match(/\.([^.]+)$/) || [])[1] || '').toLowerCase();

  if (ext === 'html' || ext === 'htm') {
    const scriptRe = /<script[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = scriptRe.exec(content)) !== null) {
      const scriptContent = match[1];
      const contentStartIdx = match.index + match[0].indexOf('>') + 1;
      const lineOffset = content.slice(0, contentStartIdx).split('\n').length - 1;
      extractJsFunctions(scriptContent, funcs, lineOffset);
    }
  } else if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue'].includes(ext)) {
    extractJsFunctions(content, funcs, 0);
  } else if (ext === 'py') {
    const re = /^\s*(?:async\s+)?def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/gm;
    let m;
    while ((m = re.exec(content)) !== null) {
      const line = content.slice(0, m.index).split('\n').length;
      funcs.push({ name: m[1], startLine: line });
    }
  }
  const seen = new Set();
  return funcs.filter(f => {
    if (seen.has(f.name)) return false;
    seen.add(f.name);
    return true;
  });
}

export function extractFunctionBody(content, functionName) {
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
