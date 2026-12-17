const MERGE_WINDOW = 5 * 60 * 1000;

function parseLabels(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return arr.map(String).filter(Boolean);
  } catch (e) {}
  return String(raw).split(/[,，、]/).map(s => s.trim()).filter(Boolean);
}

function stringifyLabels(arr) {
  const clean = [...new Set((arr || []).map(s => String(s || '').trim()).filter(Boolean))];
  return JSON.stringify(clean);
}

export async function getCurrentPerson(env, userId) {
  try {
    const byLinked = await env.DB.prepare(
      'SELECT * FROM persons WHERE linked_user_id = ? AND verified = 1 LIMIT 1'
    ).bind(userId).first();
    if (byLinked) return byLinked;
  } catch (e) {}
  try {
    const bySelf = await env.DB.prepare(
      'SELECT * FROM persons WHERE user_id = ? AND is_self = 1 LIMIT 1'
    ).bind(userId).first();
    if (bySelf) return bySelf;
  } catch (e) {}
  return null;
}

function normalize(str) {
  return String(str || '').trim().toLowerCase();
}

export async function recallPeople(env, userId, message) {
  const msg = String(message || '');
  const lowerMsg = normalize(msg);
  const current = await getCurrentPerson(env, userId);

  const hitPersons = new Map();

  // 1) 按姓名/昵称直接匹配
  const allPersons = (await env.DB.prepare(
    'SELECT id, user_id, name, nickname, gender, birthday, notes, is_self, linked_user_id, verified FROM persons LIMIT 300'
  ).all()).results || [];

  for (const p of allPersons) {
    const names = [p.name, p.nickname].filter(Boolean).map(normalize);
    if (names.some(n => n && lowerMsg.includes(n))) {
      hitPersons.set(p.id, p);
    }
  }

  // 2) 按关系称谓匹配（A/B 双向、多个称谓）
  let relationHits = [];
  try {
    const relRows = (await env.DB.prepare(
      `SELECT * FROM person_relations WHERE status = 'active' LIMIT 500`
    ).all()).results || [];

    for (const r of relRows) {
      const aLabels = parseLabels(r.a_to_b_labels);
      const bLabels = parseLabels(r.b_to_a_labels);
      const legacyA = r.relation ? [r.relation] : [];
      const legacyB = r.reverse_relation ? [r.reverse_relation] : [];

      const allA = [...aLabels, ...legacyA].map(normalize);
      const allB = [...bLabels, ...legacyB].map(normalize);

      const aMatched = allA.some(l => l && lowerMsg.includes(l));
      const bMatched = allB.some(l => l && lowerMsg.includes(l));

      if (aMatched || bMatched) {
        relationHits.push({ rel: r, aMatched, bMatched });
      }
    }
  } catch (e) {}

  // 根据关系命中补全人物
  const relatedIds = new Set();
  for (const h of relationHits) {
    const r = h.rel;
    // 如果当前用户是 A，用户说 A 对 B 的称谓，则 B 是目标
    // 如果当前用户是 B，用户说 B 对 A 的称谓，则 A 是目标
    const currentIsA = current && r.person_a_id === current.id;
    const currentIsB = current && r.person_b_id === current.id;
    if (h.aMatched) {
      if (!currentIsA) relatedIds.add(r.person_b_id);
      else relatedIds.add(r.person_b_id);
    }
    if (h.bMatched) {
      relatedIds.add(r.person_a_id);
    }
  }

  for (const id of relatedIds) {
    if (!hitPersons.has(id)) {
      const p = allPersons.find(x => x.id === id);
      if (p) hitPersons.set(p.id, p);
    }
  }

  const hitArr = [...hitPersons.values()].slice(0, 5);
  const hitIds = hitArr.map(p => p.id);

  // 属性：只取当前用户可见的
  let attrs = [];
  if (hitIds.length > 0) {
    try {
      const ph = hitIds.map(() => '?').join(',');
      attrs = (await env.DB.prepare(
        `SELECT person_id, attr_name, attr_value, notes, is_private FROM person_attributes
         WHERE person_id IN (${ph})
         AND (is_private = 0 OR user_id = ?)
         LIMIT 30`
      ).bind(...hitIds, userId).all()).results || [];
    } catch (e) {}
  }

  // 相关关系：当前用户视角 + 命中人物的 1-hop
  let relations = [];
  if (hitIds.length > 0 || current) {
    try {
      const ph = hitIds.length ? hitIds.map(() => '?').join(',') : 'NULL';
      relations = (await env.DB.prepare(
        `SELECT * FROM person_relations
         WHERE status = 'active'
         AND (user_id = ? OR person_a_id IN (${ph}) OR person_b_id IN (${ph}))
         LIMIT 40`
      ).bind(userId, ...hitIds, ...hitIds).all()).results || [];
    } catch (e) {}
  }

  return { current, persons: hitArr, attrs, relations };
}

export function formatPeopleFacts(recall) {
  const { current, persons, attrs, relations } = recall;
  let out = '';

  if (current) {
    out += `[当前用户对应人物] ${current.name}`;
    if (current.nickname) out += `（昵称：${current.nickname}）`;
    if (current.gender) out += `，${current.gender}`;
    if (current.birthday) out += `，生日 ${current.birthday}`;
    out += '\n';
  }

  if (persons.length) {
    out += '\n[本轮相关人物]\n';
    for (const p of persons) {
      out += `- ${p.name}`;
      if (p.nickname) out += `（${p.nickname}）`;
      if (p.gender) out += `，${p.gender}`;
      if (p.birthday) out += `，生日 ${p.birthday}`;
      if (p.verified === 0 && p.linked_user_id) out += '（账号绑定未审核，不确认身份）';
      out += '\n';
    }
  }

  if (attrs.length) {
    out += '\n[相关属性]\n';
    for (const a of attrs) {
      const who = persons.find(p => p.id === a.person_id);
      out += `- ${who ? who.name : '人物#' + a.person_id} ${a.attr_name}: ${a.attr_value}`;
      if (a.notes) out += `（${a.notes}）`;
      out += '\n';
    }
  }

  if (relations.length) {
    out += '\n[相关关系]\n';
    const nameOf = id => {
      const p = persons.find(x => x.id === id);
      return p ? p.name : ('人物#' + id);
    };
    for (const r of relations) {
      const a = nameOf(r.person_a_id);
      const b = nameOf(r.person_b_id);
      const aLabels = parseLabels(r.a_to_b_labels);
      const bLabels = parseLabels(r.b_to_a_labels);
      const type = r.relation_type || r.relation || '';
      out += `- ${a} ↔ ${b}`;
      if (type) out += ` [${type}]`;
      if (aLabels.length) out += `；${a}称${b}：${aLabels.join('/')}`;
      if (bLabels.length) out += `；${b}称${a}：${bLabels.join('/')}`;
      if (r.user_id && r.user_id !== (current?.linked_user_id || 0)) out += `（视角归属 user_id=${r.user_id}）`;
      out += '\n';
    }
  }

  return out;
}

export async function bindSelfPerson(env, userId, name) {
  const cleanName = String(name || '').trim();
  if (!cleanName) return JSON.stringify({ success: false, error: '请提供姓名' });

  const current = await env.DB.prepare(
    'SELECT id, name, linked_user_id, verified FROM persons WHERE linked_user_id = ? LIMIT 1'
  ).bind(userId).first();

  if (current && current.verified === 1) {
    return JSON.stringify({ success: false, error: '当前账号已锁定绑定，不能改绑', person: current.name });
  }

  const lower = cleanName.toLowerCase();
  const rows = (await env.DB.prepare(
    'SELECT id, name, nickname, linked_user_id, verified FROM persons LIMIT 300'
  ).all()).results || [];

  const matched = rows.filter(p => {
    const n = String(p.name || '').trim().toLowerCase();
    const nick = String(p.nickname || '').trim().toLowerCase();
    return n === lower || nick === lower;
  });

  if (matched.length === 0) {
    return JSON.stringify({ success: false, error: `未在人物池找到「${cleanName}」，请管理员先创建人物或改用邀请链接注册` });
  }
  if (matched.length > 1) {
    return JSON.stringify({ success: false, error: `「${cleanName}」匹配到多个人物，暂不自动绑定，请管理员处理` });
  }

  const target = matched[0];
  if (target.linked_user_id && target.linked_user_id !== userId) {
    return JSON.stringify({ success: false, error: '该人物已被其他账号绑定，不能覆盖' });
  }
  if (target.verified === 1 && target.linked_user_id !== userId) {
    return JSON.stringify({ success: false, error: '该人物已锁定，不能覆盖' });
  }

  await env.DB.prepare(
    'UPDATE persons SET linked_user_id = ?, verified = 0 WHERE id = ?'
  ).bind(userId, target.id).run();

  return JSON.stringify({
    success: true,
    person_id: target.id,
    name: target.name,
    verified: false,
    message: `已将当前账号暂绑定为「${target.name}」（未审核）。涉及隐私资料暂不确认。`
  });
}
