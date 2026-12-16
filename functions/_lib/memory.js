export async function upsertRelation(env, userId, aId, bId, relation, reverseRelation, notes, action, source) {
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

export async function createFactVectors(env, userId, facts) {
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

export async function buildKnownRelationsText(env, userId) {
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

export async function buildBugAskText(env, userId) {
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

export async function storeExtractedMemory(env, userId, sessionId, parsed, fullText) {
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
