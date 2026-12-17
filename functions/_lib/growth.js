import { json } from './auth.js';

const OWNER_USER_ID = 1;

function str(v, max = 500) {
  return v == null ? null : String(v).slice(0, max);
}

async function analyzePending(env, userId) {
  const rows = (await env.DB.prepare(
    "SELECT * FROM style_samples WHERE user_id = ? AND status = 'pending' ORDER BY id ASC LIMIT 20"
  ).bind(userId).all()).results || [];

  if (rows.length === 0) return { success: true, processed: 0, created: 0, candidates: [] };

  const text = rows.map(s => {
    return `[${s.type}] 场景:${s.scene || ''}\n用户:${s.user_input || ''}\nAI:${s.ai_reply || ''}\n用户改写/反馈:${s.user_reply || s.note || ''}`;
  }).join('\n---\n').slice(0, 8000);

  const prompt = `分析以下用户对 AI 回复的改写、点赞/点踩和显式要求，提炼值得长期遵守的规则。
只提炼重复出现或明确表达的稳定习惯，不要凭单次孤例下结论。
返回 JSON（不要代码块）：
{
  "rules": [{"rule_type":"tone|length|style|format|trigger","rule_content":"具体规则","trigger_keywords":"触发词，可选","scope":"family|personal"}],
  "examples": [{"text":"值得参考的表达样例","scene":"场景"}]
}
没有就返回 {"rules":[],"examples":[]}。
内容：
${text}`;

  const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [{ role: 'system', content: '你擅长从反馈中提炼稳定的沟通规则。' }, { role: 'user', content: prompt }],
      temperature: 0.1,
      max_tokens: 1500
    })
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error?.message || ('HTTP ' + res.status));
  const raw = data.choices?.[0]?.message?.content || '';
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
  } catch (e) {
    throw new Error('分析结果不是有效 JSON：' + raw.slice(0, 200));
  }

  const rules = Array.isArray(parsed.rules) ? parsed.rules : [];
  const ids = rows.map(r => r.id);
  const evidence = ids.join(',').slice(0, 500);

  for (const r of rules) {
    if (!r.rule_content) continue;
    const dup = await env.DB.prepare(
      "SELECT id FROM ai_personality WHERE user_id = ? AND rule_content = ? LIMIT 1"
    ).bind(userId, r.rule_content).first();
    if (dup) continue;
    await env.DB.prepare(
      "INSERT INTO ai_personality (user_id, rule_type, rule_content, trigger_keywords, source, status, scope, evidence, updated_at) VALUES (?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)"
    ).bind(
      userId,
      r.rule_type || 'style',
      String(r.rule_content).slice(0, 500),
      r.trigger_keywords || null,
      'style_analysis',
      'candidate',
      r.scope === 'personal' ? 'personal' : 'family',
      evidence
    ).run();
  }

  if (ids.length > 0) {
    const ph = ids.map(() => '?').join(',');
    await env.DB.prepare(`UPDATE style_samples SET status = 'analyzed' WHERE user_id = ? AND id IN (${ph})`)
      .bind(userId, ...ids).run();
  }

  return { success: true, processed: rows.length, created: rules.length, candidates: rules };
}

export async function getGrowthPrompt(env, userId) {
  let out = '';
  try {
    const fam = (await env.DB.prepare(
      "SELECT relation, display_name, ai_call_name, comm_style, preferences, taboos, notes FROM family_profiles WHERE is_shared = 1 OR user_id = ? ORDER BY id LIMIT 20"
    ).bind(userId).all()).results || [];
    if (fam.length) {
      out += '\n家庭成员档案（供称呼与沟通参考）：\n';
      for (const f of fam) {
        out += `- ${f.display_name || ''}（${f.relation || '家人'}）称呼:${f.ai_call_name || f.display_name || ''}`;
        if (f.comm_style) out += `；沟通习惯:${f.comm_style}`;
        if (f.preferences) out += `；偏好:${f.preferences}`;
        if (f.taboos) out += `；禁忌:${f.taboos}`;
        if (f.notes) out += `；备注:${f.notes}`;
        out += '\n';
      }
    }

    const rules = (await env.DB.prepare(
      "SELECT rule_content, trigger_keywords FROM ai_personality WHERE user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 15"
    ).bind(userId).all()).results || [];
    if (rules.length) {
      out += '\n长期风格与习惯规则：\n';
      for (const r of rules) {
        out += `- ${r.rule_content}`;
        if (r.trigger_keywords) out += `（触发：${r.trigger_keywords}）`;
        out += '\n';
      }
    }

    const ex = (await env.DB.prepare(
      "SELECT type, scene, user_reply, note FROM style_samples WHERE user_id = ? AND status = 'analyzed' AND type IN ('edit','good','explicit') ORDER BY id DESC LIMIT 2"
    ).bind(userId).all()).results || [];
    if (ex.length) {
      out += '\n可参考的表达样例（不必照抄）：\n';
      for (const e of ex) {
        const t = e.user_reply || e.note || '';
        if (t) out += `- ${t}\n`;
      }
    }
  } catch (e) {
    console.error('growth prompt error:', e.message);
  }
  return out;
}

export async function handleGrowthApi(request, env, userId, url) {
  const path = url.pathname;
  const isOwner = Number(userId) === OWNER_USER_ID;

  try {
    if (path === '/api/style/sample' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const type = ['edit', 'good', 'bad', 'explicit'].includes(b.type) ? b.type : 'good';
      await env.DB.prepare(
        "INSERT INTO style_samples (user_id, type, scene, user_input, ai_reply, user_reply, note, status) VALUES (?,?,?,?,?,?,?,'pending')"
      ).bind(
        userId,
        type,
        str(b.scene, 100),
        str(b.user_input, 2000),
        str(b.ai_reply, 4000),
        str(b.user_reply, 4000),
        str(b.note, 500)
      ).run();
      return json({ success: true });
    }

    if (!isOwner) return json({ error: '无权限' }, 403);

    if (path === '/api/manage/family' && request.method === 'GET') {
      const rows = (await env.DB.prepare('SELECT * FROM family_profiles ORDER BY id DESC LIMIT 100').all()).results || [];
      return json({ profiles: rows });
    }

    if (path === '/api/manage/family/save' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      if (!b.display_name && !b.relation) return json({ error: '请填写称呼或关系' }, 400);
      const vals = [
        b.user_id ? Number(b.user_id) : null,
        str(b.relation, 100),
        str(b.display_name, 100),
        str(b.ai_call_name, 100),
        str(b.birthday, 50),
        str(b.gender, 20),
        str(b.comm_style, 500),
        str(b.preferences, 1000),
        str(b.taboos, 1000),
        str(b.notes, 1000),
        b.is_shared === 0 || b.is_shared === false ? 0 : 1
      ];
      if (b.id) {
        await env.DB.prepare(
          "UPDATE family_profiles SET user_id=?, relation=?, display_name=?, ai_call_name=?, birthday=?, gender=?, comm_style=?, preferences=?, taboos=?, notes=?, is_shared=?, updated_at=CURRENT_TIMESTAMP WHERE id=?"
        ).bind(...vals, Number(b.id)).run();
        return json({ success: true, id: Number(b.id) });
      }
      const r = await env.DB.prepare(
        "INSERT INTO family_profiles (user_id, relation, display_name, ai_call_name, birthday, gender, comm_style, preferences, taboos, notes, is_shared) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
      ).bind(...vals).run();
      return json({ success: true, id: r.meta.last_row_id });
    }

    if (path === '/api/manage/family/delete' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      if (!b.id) return json({ error: '缺少 id' }, 400);
      await env.DB.prepare('DELETE FROM family_profiles WHERE id = ?').bind(Number(b.id)).run();
      return json({ success: true });
    }

    if (path === '/api/manage/style/stats' && request.method === 'GET') {
      const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM style_samples WHERE status = 'pending'").first();
      const candidates = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM ai_personality WHERE user_id = ? AND status = 'candidate'"
      ).bind(userId).first();
      return json({ pending: pending?.n || 0, candidates: candidates?.n || 0 });
    }

    if (path === '/api/manage/style/samples' && request.method === 'GET') {
      const rows = (await env.DB.prepare('SELECT * FROM style_samples ORDER BY id DESC LIMIT 100').all()).results || [];
      return json({ samples: rows });
    }

    if (path === '/api/manage/style/samples/save' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const type = ['edit', 'good', 'bad', 'explicit'].includes(b.type) ? b.type : 'good';
      if (!b.user_reply && !b.ai_reply && !b.note) return json({ error: '内容为空' }, 400);
      await env.DB.prepare(
        "INSERT INTO style_samples (user_id, type, scene, user_input, ai_reply, user_reply, note, status) VALUES (?,?,?,?,?,?,?,'pending')"
      ).bind(
        userId,
        type,
        str(b.scene, 100),
        str(b.user_input, 2000),
        str(b.ai_reply, 4000),
        str(b.user_reply, 4000),
        str(b.note, 500)
      ).run();
      return json({ success: true });
    }

    if (path === '/api/manage/style/analyze' && request.method === 'POST') {
      return json(await analyzePending(env, userId));
    }

    if (path === '/api/manage/style/rules' && request.method === 'GET') {
      const rows = (await env.DB.prepare(
        'SELECT id, rule_type, rule_content, trigger_keywords, scope, status, evidence, source FROM ai_personality WHERE user_id = ? ORDER BY id DESC LIMIT 100'
      ).bind(userId).all()).results || [];
      return json({ rules: rows });
    }

    if (path === '/api/manage/style/rules/update' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      if (!b.id) return json({ error: '缺少 id' }, 400);
      const sets = [];
      const vals = [];
      if (b.status) { sets.push('status = ?'); vals.push(String(b.status)); }
      if (b.rule_content != null) { sets.push('rule_content = ?'); vals.push(String(b.rule_content).slice(0, 500)); }
      if (b.trigger_keywords != null) { sets.push('trigger_keywords = ?'); vals.push(String(b.trigger_keywords).slice(0, 200)); }
      if (b.scope) { sets.push('scope = ?'); vals.push(String(b.scope)); }
      if (sets.length === 0) return json({ error: '没有更新字段' }, 400);
      sets.push('updated_at = CURRENT_TIMESTAMP');
      await env.DB.prepare(`UPDATE ai_personality SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`)
        .bind(...vals, Number(b.id), userId).run();
      return json({ success: true });
    }

    if (path === '/api/manage/style/rules/delete' && request.method === 'POST') {
      const b = await request.json().catch(() => ({}));
      if (!b.id) return json({ error: '缺少 id' }, 400);
      await env.DB.prepare('DELETE FROM ai_personality WHERE id = ? AND user_id = ?').bind(Number(b.id), userId).run();
      return json({ success: true });
    }

    return json({ error: 'Not Found' }, 404);
  } catch (e) {
    console.error('growth api error:', e.message || e);
    return json({ error: e.message || '处理失败' }, 500);
  }
}
