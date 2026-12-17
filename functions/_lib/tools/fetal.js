import { json } from '../auth.js';

const MERGE_WINDOW_MS = 5 * 60 * 1000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const NINETY_MIN_MS = 90 * 60 * 1000;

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

function amplitudeFromClicks(raw) {
  if (raw <= 1) return 1;
  if (raw <= 3) return 2;
  if (raw <= 5) return 3;
  return 4;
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

function analyzeDay(dateKey, events, now) {
  const todayKey = beijingDateKey(now);
  const isToday = dateKey === todayKey;
  const total = events.length;
  const max2h = max2HourWindow(events);
  const lastTs = events.length ? events[events.length - 1].lastTs : null;
  const gapSinceLast = (lastTs && isToday) ? now - lastTs : 0;
  const recent2hCount = isToday
    ? events.filter(e => e.lastTs >= now - TWO_HOURS_MS && e.lastTs <= now).length
    : 0;

  let level = 'watch';
  let title = '记录中';
  let text = '';

  if (total === 0) {
    level = 'watch';
    title = '暂无胎动记录';
    text = '当天还没有记录到有效胎动。可以点击圆球记录，或对 AI 说“宝宝动了”。';
  } else if (isToday && gapSinceLast > NINETY_MIN_MS) {
    level = 'warn';
    title = '⚠️ 超过 90 分钟无有效胎动';
    text = `当天已记录 ${total} 次有效胎动，但距离上一次已超过 90 分钟。胎儿可能有 20~40 分钟睡眠周期，可先休息后复测；若持续无胎动或明显减少，请及时联系产科医生。`;
  } else if (total >= 10 && max2h >= 10) {
    level = 'ok';
    title = '✅ 当日胎动规律，达到常见参考标准';
    text = `当天共 ${total} 次有效胎动，滑动 2 小时窗口最高 ${max2h} 次（≥10 次为常见参考达标线）。分布整体平稳，继续按日常规律记录即可。`;
  } else {
    level = 'watch';
    title = '👀 胎动偏少 / 尚未达 2 小时 10 次参考线';
    text = `当天有效胎动共 ${total} 次，滑动 2 小时最高 ${max2h} 次（参考线 ≥10 次）。如果平时明显比这个多、或持续偏少，建议继续观察并咨询产科医生。`;
  }

  return { level, title, text, total, max2h, lastTs, gapSinceLast, recent2hCount };
}

async function getClicksForDate(env, userId, dateKey) {
  const rows = await env.DB.prepare(
    'SELECT id, clicked_at, source FROM tool_fetal_clicks WHERE user_id = ? AND local_date = ? ORDER BY clicked_at ASC, id ASC'
  ).bind(userId, dateKey).all();
  return rows.results || [];
}

async function buildDayData(env, userId, dateKey, now = Date.now()) {
  const clicks = await getClicksForDate(env, userId, dateKey);
  const events = aggregateClicks(clicks);
  const analysis = analyzeDay(dateKey, events, now);
  return { dateKey, clicks, events, analysis, now };
}

async function recordClick(env, userId, source = 'manual', now = Date.now()) {
  const dateKey = beijingDateKey(now);
  const lastRow = await env.DB.prepare(
    'SELECT clicked_at FROM tool_fetal_clicks WHERE user_id = ? AND local_date = ? ORDER BY clicked_at DESC, id DESC LIMIT 1'
  ).bind(userId, dateKey).first();

  const merged = !!(lastRow && now - Number(lastRow.clicked_at) <= MERGE_WINDOW_MS);

  await env.DB.prepare(
    'INSERT INTO tool_fetal_clicks (user_id, clicked_at, local_date, source) VALUES (?, ?, ?, ?)'
  ).bind(userId, now, dateKey, source === 'ai' ? 'ai' : 'manual').run();

  const day = await buildDayData(env, userId, dateKey, now);
  return { merged, day };
}

function todaySummaryPayload(day) {
  const { dateKey, analysis } = day;
  return {
    date: dateKey,
    total: analysis.total,
    max2h: analysis.max2h,
    recent2hCount: analysis.recent2hCount,
    lastTs: analysis.lastTs,
    lastTime: analysis.lastTs ? fmtTime(analysis.lastTs) : null,
    status: {
      level: analysis.level,
      title: analysis.title,
      text: analysis.text
    }
  };
}

async function getCalendar(env, userId, monthKey, now = Date.now()) {
  const rows = await env.DB.prepare(
    "SELECT local_date, clicked_at, source FROM tool_fetal_clicks WHERE user_id = ? AND local_date LIKE ? ORDER BY local_date ASC, clicked_at ASC, id ASC"
  ).bind(userId, monthKey + '-%').all();

  const byDate = {};
  for (const r of (rows.results || [])) {
    if (!byDate[r.local_date]) byDate[r.local_date] = [];
    byDate[r.local_date].push(r);
  }

  const days = {};
  for (const [dateKey, clicks] of Object.entries(byDate)) {
    const events = aggregateClicks(clicks);
    const total = events.length;
    const max2h = max2HourWindow(events);
    let level = 'mid';
    if (total === 0) level = 'none';
    else if (total >= 10 && max2h >= 10) level = 'ok';
    else if (total <= 6) level = 'low';
    else level = 'mid';
    days[dateKey] = { total, max2h, level };
  }

  return { month: monthKey, days };
}

async function getDayDetail(env, userId, dateKey, now = Date.now()) {
  const day = await buildDayData(env, userId, dateKey, now);
  const { events, analysis } = day;

  return {
    date: dateKey,
    total: analysis.total,
    max2h: analysis.max2h,
    lastTs: analysis.lastTs,
    lastTime: analysis.lastTs ? fmtTime(analysis.lastTs) : null,
    buckets: buildBuckets(events),
    events: events.map(ev => {
      const bj = new Date(ev.lastTs + 8 * 3600 * 1000);
      const hourFloat = bj.getUTCHours() + bj.getUTCMinutes() / 60;
      return {
        time: fmtTime(ev.lastTs),
        hourFloat: Math.round(hourFloat * 100) / 100,
        amplitude: amplitudeFromClicks(ev.rawClicks),
        rawClicks: ev.rawClicks,
        source: ev.source,
        lastTs: ev.lastTs
      };
    }),
    analysis: {
      level: analysis.level,
      title: analysis.title,
      text: analysis.text,
      recent2hCount: analysis.recent2hCount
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
      return json({ success: true, today: todaySummaryPayload(day) });
    }

    if (path === '/api/tools/fetal/tap' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const source = body && body.source === 'ai' ? 'ai' : 'manual';
      const res = await recordClick(env, userId, source);
      return json({
        success: true,
        merged: res.merged,
        today: todaySummaryPayload(res.day)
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
  const today = todaySummaryPayload(res.day);
  const msg = res.merged
    ? `距上一次不到 5 分钟，已合并到同一次连续胎动（幅度增加，有效次数不变）。今日有效胎动共 ${today.total} 次。`
    : `已记录 1 次有效胎动，今日有效胎动共 ${today.total} 次。`;

  return JSON.stringify({
    success: true,
    merged: res.merged,
    date: today.date,
    today_total: today.total,
    last_time: today.lastTime,
    status_level: today.status.level,
    status_title: today.status.title,
    message: msg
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
    total: detail.total,
    max2h: detail.max2h,
    last_time: detail.lastTime,
    analysis: detail.analysis,
    recent_events: detail.events.slice(-8).map(e => ({
      time: e.time,
      amplitude: e.amplitude,
      source: e.source
    }))
  });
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
          parameters: {
            type: 'object',
            properties: {}
          }
        }
      },
      execute: executeLogFetalMove
    },
    {
      definition: {
        type: 'function',
        function: {
          name: 'get_fetal_summary',
          description: '查询胎动记录与程序分析。当用户询问今天胎动几次、胎动正常吗、某天胎动情况时调用。',
          parameters: {
            type: 'object',
            properties: {
              date: {
                type: 'string',
                description: '可选，YYYY-MM-DD（北京时间）；不传默认今天'
              }
            }
          }
        }
      },
      execute: executeGetFetalSummary
    }
  ],
  prompt: `家庭小工具【胎动计数器】：
- 当用户说“宝宝动了”“宝宝踢我了”“胎动了一下”“刚动了一下”“又动了”等明确表示此刻发生胎动时，调用 log_fetal_move 记录一次；如果用户只是讨论、询问或假设，不要调用记录。
- 当用户询问今天胎动几次、胎动情况、是否正常，或查看某天胎动时，调用 get_fetal_summary（可传 date，格式 YYYY-MM-DD，北京时间）。
- 调用记录工具后，用简短自然的话告诉用户是否已记录、是否合并到 5 分钟内连续动作、今日有效次数；不要编造次数。
- 若用户想查看日历和曲线图，可以告诉他打开 /tools/fetal.html。
- 胎动分析仅为记录参考，不能替代医生诊断。`
};
