import { fetalTool } from './fetal.js';

const TOOLS = [fetalTool];

export async function handleToolsApi(request, env, userId, url) {
  for (const tool of TOOLS) {
    if (url.pathname.startsWith(tool.apiPrefix)) {
      return tool.handleApi(request, env, userId, url);
    }
  }
  return new Response(JSON.stringify({ error: 'Not Found' }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' }
  });
}

export function getAiToolsForUser(userId) {
  const list = [];
  for (const tool of TOOLS) {
    for (const t of (tool.aiTools || [])) {
      if (t.definition) list.push(t.definition);
    }
  }
  return list;
}

export async function runToolCall(name, args, env, userId) {
  for (const tool of TOOLS) {
    for (const t of (tool.aiTools || [])) {
      if (t.definition?.function?.name === name) {
        try {
          return await t.execute(args || {}, env, userId);
        } catch (e) {
          return '工具执行失败: ' + (e?.message || e);
        }
      }
    }
  }
  return null;
}

export function getToolPrompt() {
  return TOOLS.map(t => t.prompt || '').filter(Boolean).join('\n');
}
