import { json } from '../auth.js';

const MERGE_WINDOW_MS = 5 * 60 * 1000;
const TEST_DURATION_MS = 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const NINETY_MIN_MS = 90 * 60 * 1000;
const SUPPRESS_MS = 10 * 60 * 1000;
const SUPPRESS_COUNT = 10;

function beijingDateKey(ts = Date.now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function beijingMonthKey(ts = Date.now()) {
  return beijingDateKey(ts).slice(0, 7);
}

function fmtTime(ts) {
  const bj = new Date(ts + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}`;
}

function fmtTimeSec(ts) {
  const bj = new Date(ts + 8 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}

function isValidDateKey(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
}

function isValidMonthKey(s) {
  return /^\d{4}-\d{2}$/.test(String(s || ''));
}

function aggregateClicks(clicks) {
  const events = [];
  for (const c of clicks) {
    const ts = Number(c.clicked_at);
    if (!Number.isFinite(ts)) continue;
    const last = events[events.length - 1];
    if (last && ts - last.lastTs <= MERGE_WINDOW_MS) {
      last.lastTs = ts;
      last.rawClicks += 1;
      if (c.source) last.source = c.source;
    } else {
      events.push({ firstTs: ts, lastTs: ts, rawClicks: 1, source: c.source || 'manual' });
    }
  }
  return events;
}

function buildBuckets(events) {
  const buckets = new Array(12).fill(0);
  for (const ev of events) {
    const bj = new Date(ev.lastTs + 8 * 3600 * 1000);
    const idx = Math.min(11, Math.floor(bj.getUTCHours() / 2));
    buckets[idx] += 1;
  }
  return buckets;
}

function max2HourWindow(events) {
  if (events.length === 0) return 0;
  let max = 0;
  for (let i = 0; i < events.length; i++) {
    const end = events[i].lastTs;
    const start = end - TWO_HOURS_MS;
    let count = 0;
    for (let j = 0; j < events.length; j++) {
      if (events[j].lastTs > start && events[j].lastTs <= end) count++;
    }
    if (count > max) max = count;
  }
  return max;
}

function sessionCountFromClicks(clicks) {
  return aggregateClicks(clicks).length;
}

function pickOne(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

async function getClicksForDate(env, userId, dateKey) {
  const rows = await env.DB.prepare(
    'SELECT id, clicked_at, source, session_id FROM tool_fetal_clicks WHERE user_id = ? AND local_date = ? ORDER BY clicked_at ASC, id ASC'
  ).bind(userId, dateKey).all();
  return rows.results || [];
}

async function getSessionsForDate(env, userId, dateKey) {
  const rows = await env.DB.prepare(
    'SELECT id, start_at, end_at, status, local_date, count, backfilled FROM tool_fetal_sessions WHERE user_id = ? AND local_date = ? ORDER BY start_at ASC, id ASC'
  ).bind(userId, dateKey).all();
  return rows.results || [];
}

async function expireRunningSessions(env, userId, now = Date.now()) {
  const running = (await env.DB.prepare(
    "SELECT id, start_at, local_date FROM tool_fetal_sessions WHERE user_id = ? AND status = 'running' ORDER BY start_at ASC"
  ).bind(userId).all()).results || [];

  for (const s of running) {
    const endAt = Number(s.start_at) + TEST_DURATION_MS;
    if (now >= endAt) {
      const clicks = (await env.DB.prepare(
        'SELECT clicked_at FROM tool_fetal_clicks WHERE user_id = ? AND session_id = ? ORDER BY clicked_at ASC, id ASC'
      ).bind(userId, s.id).all()).results || [];
      const cnt = sessionCountFromClicks(clicks);
      await env.DB.prepare(
        "UPDATE tool_fetal_sessions SET status = 'complete', end_at = ?, count = ? WHERE id = ?"
      ).bind(endAt, cnt, s.id).run();
    }
  }
}

async function getPrefs(env, userId) {
  const row = await env.DB.prepare(
    'SELECT suppress_until, unattached_since_ask FROM tool_fetal_prefs WHERE user_id = ?'
  ).bind(userId).first();
  return row || { suppress_until: 0, unattached_since_ask: 0 };
}

async function savePrefs(env, userId, suppressUntil, unattachedSinceAsk) {
  await env.DB.prepare(
    `INSERT INTO tool_fetal_prefs (user_id, suppress_until, unattached_since_ask)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET suppress_until = excluded.suppress_until, unattached_since_ask = excluded.unattached_since_ask`
  ).bind(userId, suppressUntil, unattachedSinceAsk).run();
}

async function getRunningSession(env, userId) {
  return await env.DB.prepare(
    "SELECT id, start_at, end_at, status, local_date, count, backfilled FROM tool_fetal_sessions WHERE user_id = ? AND status = 'running' ORDER BY start_at DESC LIMIT 1"
  ).bind(userId).first();
}

function levelOfTest(count) {
  if (count >= 3) return 'ok';
  if (count === 2) return 'near';
  return 'far';
}

function analyzeDayFromSessions(sessions, clicks, now, dateKey) {
  const complete = sessions.filter(s => s.status === 'complete');
  const stopped = sessions.filter(s => s.status === 'stopped');
  const running = sessions.filter(s => s.status === 'running');
  const totalValid = complete.length;
  let normal = 0, near = 0, far = 0;
  const completeDetails = complete.map(s => {
    const lv = levelOfTest(Number(s.count) || 0);
    if (lv === 'ok') normal++;
    else if (lv === 'near') near++;
    else far++;
    return { id: s.id, start: fmtTime(s.start_at), count: Number(s.count) || 0, level: lv };
  });

  let calLevel = 'none';
  if (totalValid > 0) {
    if (normal === totalValid) calLevel = 'ok';
    else if (far > 0) calLevel = 'low';
    else calLevel = 'mid';
  }

  const events = aggregateClicks(clicks);
  const max2h = max2HourWindow(events);
  const totalClicks = clicks.length;

  let currentSessionValidCount = 0;
  if (running.length > 0) {
    const runClicks = clicks.filter(c => c.session_id === running[0].id);
    currentSessionValidCount = aggregateClicks(runClicks).length;
  }

  return {
    completeCount: totalValid,
    normalCount: normal,
    nearCount: near,
    farCount: far,
    stoppedCount: stopped.length,
    runningCount: running.length,
    completeDetails,
    calLevel,
    max2h,
    totalClicks,
    totalValidClicks: events.length,
    currentSessionValidCount
  };
}

function buildAnalysisText(stat) {
  const { completeCount, normalCount, nearCount, farCount, stoppedCount, completeDetails } = stat;
  const parts = [];

  if (completeCount === 0) {
    parts.push(pickOne([
      '今天还没有完成一次完整测试。胎动是宝宝状态的重要信号，建议现在就开始一次 1 小时测试。',
      '今天完整测试次数为 0。先别说累，找个安静位置开始记一小时吧。',
      '还没有完整测试记录。今天至少完成一次，心里有数。'
    ]));
  } else {
    parts.push(`今天完成完整测试 ${completeCount} 次，达标 ${normalCount} 次` + (nearCount || farCount ? `（接近 ${nearCount} 次，偏低 ${farCount} 次）` : '') + '。');
    if (stoppedCount > 0) parts.push(`另有 ${stoppedCount} 次中途停止，未计入完整测试。`);

    const lines = completeDetails.map((d, i) => `第${i + 1}次 ${d.start} 开始，${d.count} 次`).join('；');
    parts.push(`分别是：${lines}。`);

    if (normalCount === completeCount) {
      parts.push(pickOne([
        '每次都在参考线以上，保持这个节奏。',
        '这次测的几次都达标，状态不错。',
        '每次都达参考线，继续按日常规律记录。'
      ]));
    } else if (nearCount > 0 && farCount === 0) {
      parts.push(pickOne([
        '有几次差一点到 3 次参考线，先观察，不用紧张。',
        '接近参考线，可能是宝宝在睡，隔一会儿可以再测一次。',
        '差一点达标，休息后复测一下更稳妥。'
      ]));
    } else if (farCount > 0) {
      parts.push(pickOne([
        '有几次明显低于 3 次/小时参考线，建议左侧卧休息后再测；若持续偏少或明显减少，请及时联系产科医生。',
        '有测试离参考线较远，别硬扛，先休息复测，必要时问医生。',
        '偏低的那次需要留意，隔 20~40 分钟再测一次，持续异常要就医。'
      ]));
    }

    if (completeCount < 3) {
      parts.push(pickOne([
        `一天完整测试 ${completeCount} 次，建议尽量测满 3 次不同时段，参考价值更高。`,
        '次数还不到 3 次，今天找空档再补一两次完整测试。',
        '一天 3 次完整测试会更稳，现在还差一点。'
      ]));
    } else {
      parts.push(pickOne([
        '一天完整测试次数够了，继续保持。',
        '今天测满了 3 次以上，做得很到位。',
        '次数达标，记录节奏很好。'
      ]));
    }
  }

  const level = completeCount === 0 ? 'warn' : (normalCount === completeCount && completeCount >= 3 ? 'ok' : (farCount > 0 ? 'warn' : 'watch'));
  const title = completeCount === 0
    ? '⚠️ 今天还没有完整测试'
    : (normalCount === completeCount && completeCount >= 3
      ? '✅ 今日完整测试全部达标'
      : (farCount > 0 ? '⚠️ 有测试明显偏低' : '👀 测试已记录，继续观察'));

  return { level, title, text: parts.join('') };
}

async function buildDayData(env, userId, dateKey, now = Date.now()) {
  await expireRunningSessions(env, userId, now);
  const [clicks, sessions] = await Promise.all([
    getClicksForDate(env, userId, dateKey),
    getSessionsForDate(env, userId, dateKey)
  ]);
  const events = aggregateClicks(clicks);
  const stat = analyzeDayFromSessions(sessions, clicks, now, dateKey);
  const analysis = buildAnalysisText(stat);
  return { dateKey, clicks, sessions, events, stat, analysis, now };
}

function todaySummaryPayload(day) {
  const { dateKey, stat, analysis, clicks } = day;
  const completeDetails = stat.completeDetails;
  return {
    date: dateKey,
    completeCount: stat.completeCount,
    normalCount: stat.normalCount,
    completeCounts: completeDetails.map(d => d.count),
    completeDetails,
    stoppedCount: stat.stoppedCount,
    max2h: stat.max2h,
    todayClicksCount: (clicks || []).length,
    todayValidCount: stat.totalValidClicks ?? aggregateClicks(clicks || []).length,
    currentSessionValidCount: stat.currentSessionValidCount || 0,
    status: {
      level: analysis.level,
      title: analysis.title,
      text: analysis.text
    },
    calLevel: stat.calLevel
  };
}

async function recordClick(env, userId, source = 'manual', now = Date.now()) {
  const dateKey = beijingDateKey(now);
  await expireRunningSessions(env, userId, now);
  const running = await getRunningSession(env, userId);
  const sessionId = running ? running.id : null;

  await env.DB.prepare(
    'INSERT INTO tool_fetal_clicks (user_id, clicked_at, local_date, source, session_id) VALUES (?, ?, ?, ?, ?)'
  ).bind(userId, now, dateKey, source === 'ai' ? 'ai' : 'manual', sessionId).run();

  if (!sessionId) {
    const pref = await getPrefs(env, userId);
    await savePrefs(env, userId, pref.suppress_until || 0, (Number(pref.unattached_since_ask) || 0) + 1);
  }

  const day = await buildDayData(env, userId, dateKey, now);
  return { merged: false, day, inSession: !!sessionId, sessionId };
}

async function startSession(env, userId, { backfill = false, backfillFromTs = null } = {}, now = Date.now()) {
  await expireRunningSessions(env, userId, now);
  const running = await getRunningSession(env, userId);
  if (running) return { error: '已有测试正在进行，先停止或等它结束', code: 409 };

  const dateKey = beijingDateKey(now);
  let startAt = now;
  let candidates = [];

  if (backfill) {
    if (!backfillFromTs) {
      candidates = (await env.DB.prepare(
        'SELECT clicked_at FROM tool_fetal_clicks WHERE user_id = ? AND local_date = ? AND session_id IS NULL AND clicked_at >= ? ORDER BY clicked_at ASC, id ASC'
      ).bind(userId, dateKey, now - TEST_DURATION_MS).all()).results || [];
      if (candidates.length >= 2) {
        return {
          need_pick: true,
          candidates: candidates.map(c => ({ clicked_at: c.clicked_at, time: fmtTimeSec(c.clicked_at) }))
        };
      }
      if (candidates.length === 1) {
        startAt = Number(candidates[0].clicked_at);
      }
    } else {
      startAt = Number(backfillFromTs);
      if (!Number.isFinite(startAt) || now - startAt > TEST_DURATION_MS) {
        return { error: '补开起点无效或已超过 1 小时', code: 400 };
      }
    }
  }

  const endAt = startAt + TEST_DURATION_MS;

  const overlap = await env.DB.prepare(
    "SELECT id FROM tool_fetal_sessions WHERE user_id = ? AND status IN ('running','complete') AND NOT (end_at <= ? OR start_at >= ?) LIMIT 1"
  ).bind(userId, startAt, endAt).first();
  if (overlap) return { error: '与已有测试时间重叠，无法开始', code: 409 };

  const res = await env.DB.prepare(
    'INSERT INTO tool_fetal_sessions (user_id, start_at, end_at, status, local_date, count, backfilled) VALUES (?, ?, ?, ?, ?, 0, ?)'
  ).bind(userId, startAt, endAt, 'running', dateKey, backfill ? 1 : 0).run();
  const sessionId = res.meta.last_row_id;

  if (backfill) {
    await env.DB.prepare(
      'UPDATE tool_fetal_clicks SET session_id = ? WHERE user_id = ? AND session_id IS NULL AND clicked_at >= ? AND clicked_at <= ?'
    ).bind(sessionId, userId, startAt, now).run();
  }

  await savePrefs(env, userId, 0, 0);
  const day = await buildDayData(env, userId, dateKey, now);
  return { sessionId, startAt, endAt, day };
}

async function stopSession(env, userId, now = Date.now()) {
  await expireRunningSessions(env, userId, now);
  const running = await getRunningSession(env, userId);
  if (!running) return { error: '当前没有进行中的测试', code: 404 };

  const clicks = (await env.DB.prepare(
    'SELECT clicked_at FROM tool_fetal_clicks WHERE user_id = ? AND session_id = ? ORDER BY clicked_at ASC, id ASC'
  ).bind(userId, running.id).all()).results || [];
  const cnt = sessionCountFromClicks(clicks);
  await env.DB.prepare(
    "UPDATE tool_fetal_sessions SET status = 'stopped', end_at = ?, count = ? WHERE id = ?"
  ).bind(now, cnt, running.id).run();
  const dateKey = running.local_date || beijingDateKey(now);
  const day = await buildDayData(env, userId, dateKey, now);
  return { stopped: true, sessionId: running.id, count: cnt, day };
}

async function getCalendar(env, userId, monthKey, now = Date.now()) {
  await expireRunningSessions(env, userId, now);
  const clickRows = await env.DB.prepare(
    'SELECT local_date, clicked_at, source FROM tool_fetal_clicks WHERE user_id = ? AND local_date LIKE ? ORDER BY local_date ASC, clicked_at ASC, id ASC'
  ).bind(userId, monthKey + '-%').all();
  const sessRows = await env.DB.prepare(
    'SELECT local_date, start_at, status, count FROM tool_fetal_sessions WHERE user_id = ? AND local_date LIKE ?'
  ).bind(userId, monthKey + '-%').all();

  const clicksByDate = {};
  for (const r of (clickRows.results || [])) {
    if (!clicksByDate[r.local_date]) clicksByDate[r.local_date] = [];
    clicksByDate[r.local_date].push(r);
  }
  const sessByDate = {};
  for (const s of (sessRows.results || [])) {
    if (!sessByDate[s.local_date]) sessByDate[s.local_date] = [];
    sessByDate[s.local_date].push(s);
  }

  const days = {};
  const allDates = new Set([...Object.keys(clicksByDate), ...Object.keys(sessByDate)]);
  for (const dateKey of allDates) {
    const clicks = clicksByDate[dateKey] || [];
    const sessions = sessByDate[dateKey] || [];
    const events = aggregateClicks(clicks);
    const totalClicks = events.length;
    const max2h = max2HourWindow(events);

    const complete = sessions.filter(s => s.status === 'complete');
    const normal = complete.filter(s => levelOfTest(Number(s.count) || 0) === 'ok').length;
    const far = complete.filter(s => levelOfTest(Number(s.count) || 0) === 'far').length;
    const near = complete.filter(s => levelOfTest(Number(s.count) || 0) === 'near').length;

    let completeLevel = 'none';
    if (complete.length > 0) {
      if (complete.length >= 3) completeLevel = 'ok';
      else completeLevel = 'mid';
    }

    let normalLevel = 'none';
    if (complete.length > 0) {
      if (normal === complete.length) normalLevel = 'ok';
      else if (far > 0) normalLevel = 'low';
      else normalLevel = 'mid';
    }

    days[dateKey] = {
      total: totalClicks,
      max2h,
      complete: complete.length,
      normal,
      near,
      far,
      completeLevel,
      normalLevel
    };
  }

  return { month: monthKey, days };
}

async function getDayDetail(env, userId, dateKey, now = Date.now()) {
  const day = await buildDayData(env, userId, dateKey, now);
  const { events, stat } = day;

  return {
    date: dateKey,
    completeCount: stat.completeCount,
    normalCount: stat.normalCount,
    completeDetails: stat.completeDetails,
    stoppedCount: stat.stoppedCount,
    max2h: stat.max2h,
    totalClicks: day.clicks.length,
    clicks: day.clicks.map(c => ({ clicked_at: c.clicked_at, source: c.source, session_id: c.session_id })),
    buckets: buildBuckets(events),
    events: events.map(ev => ({
      time: fmtTime(ev.lastTs),
      rawClicks: ev.rawClicks,
      source: ev.source,
      lastTs: ev.lastTs
    })),
    analysis: {
      level: day.analysis.level,
      title: day.analysis.title,
      text: day.analysis.text
    }
  };
}

export async function handleFetalApi(request, env, userId, url) {
  const path = url.pathname;
  try {
    if (path === '/api/tools/fetal/today' && request.method === 'GET') {
      const now = Date.now();
      const dateKey = beijingDateKey(now);
      const day = await buildDayData(env, userId, dateKey, now);
      const running = await getRunningSession(env, userId);
      return json({
        success: true,
        today: todaySummaryPayload(day),
        running: running ? {
          id: running.id,
          start_at: running.start_at,
          end_at: running.end_at,
          remaining_ms: Math.max(0, Number(running.end_at) - now)
        } : null
      });
    }

    if (path === '/api/tools/fetal/tap' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const source = body && body.source === 'ai' ? 'ai' : 'manual';
      const res = await recordClick(env, userId, source);
      return json({
        success: true,
        inSession: res.inSession,
        sessionId: res.sessionId,
        today: todaySummaryPayload(res.day)
      });
    }

    if (path === '/api/tools/fetal/session/start' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const backfill = !!body.backfill;
      const backfillFromTs = body.backfill_from_ts ? Number(body.backfill_from_ts) : null;
      const res = await startSession(env, userId, { backfill, backfillFromTs });
      if (res.error) return json({ success: false, error: res.error }, res.code || 400);
      if (res.need_pick) return json({ success: true, need_pick: true, candidates: res.candidates });
      return json({
        success: true,
        sessionId: res.sessionId,
        start_at: res.startAt,
        end_at: res.endAt,
        today: todaySummaryPayload(res.day)
      });
    }

    if (path === '/api/tools/fetal/session/stop' && request.method === 'POST') {
      const res = await stopSession(env, userId);
      if (res.error) return json({ success: false, error: res.error }, res.code || 400);
      return json({
        success: true,
        stopped: true,
        count: res.count,
        today: todaySummaryPayload(res.day)
      });
    }

    if (path === '/api/tools/fetal/session/current' && request.method === 'GET') {
      const now = Date.now();
      await expireRunningSessions(env, userId, now);
      const running = await getRunningSession(env, userId);
      return json({
        success: true,
        running: running ? {
          id: running.id,
          start_at: running.start_at,
          end_at: running.end_at,
          remaining_ms: Math.max(0, Number(running.end_at) - now)
        } : null
      });
    }

    if (path === '/api/tools/fetal/calendar' && request.method === 'GET') {
      const monthParam = url.searchParams.get('month');
      const now = Date.now();
      const monthKey = isValidMonthKey(monthParam) ? monthParam : beijingMonthKey(now);
      const cal = await getCalendar(env, userId, monthKey, now);
      return json({ success: true, ...cal });
    }

    if (path === '/api/tools/fetal/day' && request.method === 'GET') {
      const dateParam = url.searchParams.get('date');
      const now = Date.now();
      const dateKey = isValidDateKey(dateParam) ? dateParam : beijingDateKey(now);
      const detail = await getDayDetail(env, userId, dateKey, now);
      return json({ success: true, ...detail });
    }

    return json({ error: 'Not Found' }, 404);
  } catch (e) {
    console.error('fetal api error:', e?.message || e);
    return json({ error: '胎动工具处理失败：' + (e?.message || '未知错误') }, 500);
  }
}

async function executeLogFetalMove(args, env, userId) {
  const now = Date.now();
  const res = await recordClick(env, userId, 'ai', now);
  const day = res.day;
  const today = todaySummaryPayload(day);
  const running = await getRunningSession(env, userId);
  const pref = await getPrefs(env, userId);

  const affirm = pickOne([
    '记下了。',
    '好的，这次胎动记上了。',
    '收到，已帮你记下。',
    '嗯，记好了。'
  ]);
  const care = pickOne([
    '今天完整测试还没满 3 次的话，找空档补一次更稳。',
    '数胎动时尽量左侧卧或安静坐着，会更准。',
    '宝宝动得挺有规律，保持观察就好。',
    '别太累，记录只是参考，持续异常再找医生。'
  ]);

  let ask = '';
  if (!running) {
    const canAsk = now >= (pref.suppress_until || 0) || (Number(pref.unattached_since_ask) || 0) >= SUPPRESS_COUNT;
    if (canAsk) {
      ask = '要顺便开个 1 小时测试吗？刚才这段时间也可以一起算进去。';
      await savePrefs(env, userId, now + SUPPRESS_MS, 0);
    }
  }

  return JSON.stringify({
    success: true,
    in_session: res.inSession,
    date: today.date,
    complete_count: today.completeCount,
    normal_count: today.normalCount,
    message: [affirm, care, ask].filter(Boolean).join(' ')
  });
}

async function executeStartFetalTest(args, env, userId) {
  const backfill = !!(args && args.backfill);
  const backfillFromTs = args && args.backfill_from_ts ? Number(args.backfill_from_ts) : null;
  const res = await startSession(env, userId, { backfill, backfillFromTs });
  if (res.error) return JSON.stringify({ success: false, error: res.error });
  if (res.need_pick) {
    return JSON.stringify({
      success: true,
      need_pick: true,
      candidates: res.candidates,
      message: '刚才有几条未归属点击，请告诉我要从哪一条开始算（按时间列出）。'
    });
  }
  return JSON.stringify({
    success: true,
    session_id: res.sessionId,
    start_at: res.startAt,
    end_at: res.endAt,
    message: '1 小时测试已开始，期间你说胎动我都会记到这次测试里。'
  });
}

async function executeStopFetalTest(args, env, userId) {
  const res = await stopSession(env, userId);
  if (res.error) return JSON.stringify({ success: false, error: res.error });
  return JSON.stringify({
    success: true,
    count: res.count,
    message: `测试已停止，这次记录了 ${res.count} 次有效胎动，不计入完整测试。`
  });
}

async function executeGetFetalSummary(args, env, userId) {
  const now = Date.now();
  const dateParam = args && args.date;
  const dateKey = isValidDateKey(dateParam) ? dateParam : beijingDateKey(now);
  const detail = await getDayDetail(env, userId, dateKey, now);

  return JSON.stringify({
    success: true,
    date: dateKey,
    is_today: dateKey === beijingDateKey(now),
    complete_count: detail.completeCount,
    normal_count: detail.normalCount,
    complete_details: detail.completeDetails,
    stopped_count: detail.stoppedCount,
    max2h: detail.max2h,
    analysis: detail.analysis
  });
}

async function executeSuppressTestAsk(args, env, userId) {
  const now = Date.now();
  await savePrefs(env, userId, now + SUPPRESS_MS, 0);
  return JSON.stringify({ success: true, message: '好，接下来 10 分钟内或者再记 10 次前，我先不追问开测试的事。' });
}

export const fetalTool = {
  id: 'fetal',
  name: '胎动计数器',
  apiPrefix: '/api/tools/fetal/',
  page: '/tools/fetal.html',
  handleApi: handleFetalApi,
  aiTools: [
    {
      definition: {
        type: 'function',
        function: {
          name: 'log_fetal_move',
          description: '记录一次当前胎动。当用户说“宝宝动了”“宝宝踢我了”“胎动了一下”“刚动了一下”“又动了”等明确表示此刻发生胎动时调用。不要用于讨论、询问或假设。',
          parameters: { type: 'object', properties: {} }
        }
      },
      execute: executeLogFetalMove
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'start_fetal_test',
          description: '开始一次 1 小时完整胎动测试。用户说“开始测胎动”“做个胎动测试”“把刚才的也算上”时调用。backfill=true 表示把刚才未归属的点击也纳入，若候选多于一条会返回 need_pick 让用户选起点。',
          parameters: {
            type: 'object',
            properties: {
              backfill: { type: 'boolean', description: '是否把刚才未归属的点击也算进这次测试' },
              backfill_from_ts: { type: 'number', description: '可选，补开测试的起点毫秒时间戳，通常来自用户从候选列表里选的那条 clicked_at' }
            }
          }
        }
      },
      execute: executeStartFetalTest
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'stop_fetal_test',
          description: '停止当前进行中的胎动测试。用户说“停止测试”“不测了”“先停一下”时调用。',
          parameters: { type: 'object', properties: {} }
        }
      },
      execute: executeStopFetalTest
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'get_fetal_summary',
          description: '查询胎动记录与程序分析。当用户询问今天胎动几次、完整测试几次、胎动正常吗、某天胎动情况时调用。',
          parameters: {
            type: 'object',
            properties: {
              date: { type: 'string', description: '可选，YYYY-MM-DD（北京时间）；不传默认今天' }
            }
          }
        }
      },
      execute: executeGetFetalSummary
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'suppress_fetal_test_ask',
          description: '用户说“只记录，别老问要不要开测试”时调用，10 分钟内不再追问开测试。',
          parameters: { type: 'object', properties: {} }
        }
      },
      execute: executeSuppressTestAsk
    }
  ],
  prompt: `家庭小工具【胎动计数器】：
- 当用户说“宝宝动了”“宝宝踢我了”“胎动了一下”“刚动了一下”“又动了”等明确表示此刻发生胎动时，调用 log_fetal_move 记录一次；如果用户只是讨论、询问或假设，不要调用记录。
- 记录后不要报时间戳，用自然的话告诉用户已记下，并给一句简短关心或提醒；若当前没有进行中的测试且未处于抑制期，可顺便问要不要开 1 小时测试，刚才的也可以一起算。
- 用户要开始测试时说 start_fetal_test；若他说“把刚才的也算上”传 backfill=true。返回 need_pick 时，把候选时间列给用户，让他选从哪条开始算，再带 backfill_from_ts 重新调用（若工具定义暂未暴露该参数，可先让用户确认）。
- 用户说停止测试时说 stop_fetal_test。
- 用户说只记录、别老问测试时，调 suppress_fetal_test_ask。
- 用户问胎动情况时说 get_fetal_summary（可传 date）。
- 分析只做参考，不能替代医生诊断；胎动明显减少、突然剧烈后停止或长时间无胎动，要提醒及时联系产科医生。
- 若用户想查看日历和曲线图，告诉他打开 /tools/fetal.html。`
};
