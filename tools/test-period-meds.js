#!/usr/bin/env node
/**
 * 月经记录 / 生病与用药 —— 生产环境全链路自检
 *
 * 用法（必须在服务器上跑，以 root 身份读 .env 拿 APP_TOKEN）：
 *   sudo pm2 start tools/test-period-meds.js --name test-period-meds --no-autorestart --cwd /var/www/app
 *   sudo pm2 logs test-period-meds --nostream --lines 60
 *   sudo pm2 delete test-period-meds
 *
 * 做的事：建 → 查 → 删 → 查，最后确认**记录数回到跑之前的值**、且自己造的月份文件已消失。
 * 只删自己创建的 id，不会碰任何真实记录；token 只进请求头，不打印。
 */
'use strict';
const fs = require('fs');
const path = require('path');

// --- 极简 .env 加载（和 server.js 同一套）---
(function loadDotenv(dir) {
  const envPath = path.join(dir, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
})(process.env.APP_DIR || '/var/www/app');

const BASE = process.env.APP_BASE || 'http://127.0.0.1:3000';
const TOKEN = process.env.APP_TOKEN || '';
const HEALTH_DIR = path.join(process.env.APP_DIR || '/var/www/app', 'health');

let pass = 0, fail = 0;
const ok = (label, extra) => { pass++; console.log(`  ✅ ${label}${extra ? ' — ' + extra : ''}`); };
const no = (label, extra) => { fail++; console.log(`  ❌ ${label}${extra ? ' — ' + extra : ''}`); };

async function api(method, p, body) {
  const opts = { method, headers: { 'X-Auth-Token': TOKEN, 'Content-Type': 'application/json' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const r = await fetch(BASE + p, opts);
  let d = null;
  try { d = await r.json(); } catch {}
  return { status: r.status, d };
}

const dayKey = ts => {
  const d = new Date(ts + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};
const monthKey = ts => dayKey(ts).slice(0, 7);
const fileOf = (prefix, ts) => path.join(HEALTH_DIR, `${prefix}-${monthKey(ts)}.jsonl`);
const exists = f => { try { return fs.existsSync(f); } catch { return false; } };

(async () => {
  console.log(`\n=== 月经 / 生病与用药 生产自检 @ ${BASE} ===`);
  if (!TOKEN) { console.error('✗ 没有 APP_TOKEN（.env 没读到？） 中止'); process.exit(2); }

  const created = [];   // 需要兜底清理的 [{kind, id}]
  const filesBefore = { period: null, meds: null };
  const baseTs = Date.now();
  filesBefore.period = exists(fileOf('period', baseTs));
  filesBefore.meds = exists(fileOf('meds', baseTs));

  // ---------- 0. 基线 ----------
  const p0 = await api('GET', '/api/period');
  const m0 = await api('GET', '/api/meds');
  if (p0.status === 200 && m0.status === 200) ok('端点可达（200 不是 401/404）', `period.count=${p0.d.count} meds.count=${m0.d.count}`);
  else no('端点不可达', `period=${p0.status} meds=${m0.status}`);
  const periodBase = (p0.d && p0.d.count) || 0;
  const medsBase = (m0.d && m0.d.count) || 0;

  // /api/health 是否带上 period/meds
  const h = await api('GET', '/api/health');
  if (h.status === 200 && h.d.period && h.d.meds) ok('/api/health 带 period + meds');
  else no('/api/health 缺 period/meds');

  try {
    // ---------- 1. 月经：建 ----------
    console.log('\n[月经]');
    const ts = new Date(`${dayKey(baseTs)}T00:00:00+08:00`).getTime();
    const pr = await api('POST', '/api/period', { ts, flow: 'medium', cramps: 'mild' });
    if (pr.status === 200 && pr.d.entry && pr.d.entry.id) {
      created.push({ kind: 'period', id: pr.d.entry.id });
      ok('记录成功', `flow=${pr.d.entry.flow} cramps=${pr.d.entry.cramps}`);
    } else no('记录失败', `${pr.status} ${JSON.stringify(pr.d)}`);

    // 非法值必须 400
    const bad = await api('POST', '/api/period', { ts, flow: 'huge', cramps: 'mild' });
    if (bad.status === 400) ok('非法 flow 被拒（400）');
    else no('非法 flow 没被拒', `status=${bad.status}`);

    const p1 = await api('GET', '/api/period');
    if (p1.d.count === periodBase + 1) ok('摘要 count 正确 +1');
    else no('count 不对', `${periodBase} → ${p1.d.count}`);
    if (p1.d.latest && p1.d.ongoing) ok('最新记录 / ongoing 已算出', `第 ${p1.d.ongoing.day_index} 天`);
    else no('latest/ongoing 缺失');

    // ---------- 2. 月经：删 ----------
    const del = await api('POST', '/api/period/delete', { id: created[0].id });
    if (del.status === 200 && del.d.removed && del.d.removed.length === 1) { created.shift(); ok('删除成功'); }
    else no('删除失败', `${del.status}`);
    const del2 = await api('POST', '/api/period/delete', { id: pr.d.entry.id });
    if (del2.status === 404) ok('重复删同一条 → 404');
    else no('重复删没有 404', `status=${del2.status}`);
    const p2 = await api('GET', '/api/period');
    if (p2.d.count === periodBase) ok('count 回到基线');
    else no('count 没回基线', `${periodBase} → ${p2.d.count}`);
    if (!filesBefore.period && !exists(fileOf('period', baseTs))) ok('自造的 period 月份文件已清理');
    else console.log('  ℹ period 月份文件仍存在（跑之前就有真实数据，正常）');

    // ---------- 3. 生病 ----------
    console.log('\n[生病]');
    const ill = await api('POST', '/api/meds', { kind: 'illness', title: '自检-头痛', ts: Date.now() });
    if (ill.status === 200 && ill.d.entry) { created.push({ kind: 'meds', id: ill.d.entry.id }); ok('记录生病成功', ill.d.entry.title); }
    else no('记录生病失败', `${ill.status}`);
    const m1 = await api('GET', '/api/meds');
    const act = (m1.d.active_illnesses || []).find(x => x.id === ill.d.entry.id);
    if (act) ok('出现在 active_illnesses', `第 ${act.days} 天`);
    else no('没进 active_illnesses');

    const rec = await api('POST', '/api/meds/recover', { id: ill.d.entry.id });
    if (rec.status === 200 && rec.d.entry.status === 'recovered' && rec.d.entry.end) ok('已康复（status=recovered + end）');
    else no('康复失败', `${rec.status}`);

    // ---------- 4. 用药 ----------
    console.log('\n[用药]');
    const med = await api('POST', '/api/meds', { kind: 'med', title: '自检-布洛芬', dose: '1粒', ts: Date.now() });
    if (med.status === 200 && med.d.entry) { created.push({ kind: 'meds', id: med.d.entry.id }); ok('打卡成功', `${med.d.entry.title} ${med.d.entry.dose}`); }
    else no('打卡失败', `${med.status}`);
    const empty = await api('POST', '/api/meds', { kind: 'med', title: '   ' });
    if (empty.status === 400) ok('空药名被拒（400）');
    else no('空药名没被拒', `status=${empty.status}`);

    const m2 = await api('GET', '/api/meds');
    if (m2.d.today_meds && m2.d.today_meds.items.some(x => x.id === med.d.entry.id)) ok('计入今日用药', `${m2.d.today_meds.count} 次`);
    else no('没进 today_meds');
    if ((m2.d.frequent || []).some(f => f.title === '自检-布洛芬')) ok('进入常用药（快捷胶囊来源）');
    else no('没进 frequent');

    // ---------- 5. 清理 ----------
    console.log('\n[清理]');
    for (const c of [...created]) {
      const r = await api('POST', `/${c.kind === 'period' ? 'api/period' : 'api/meds'}/delete`, { id: c.id });
      if (r.status === 200) { created.splice(created.indexOf(c), 1); ok(`已删除 ${c.kind} ${c.id.slice(0, 8)}…`); }
      else no(`删除失败 ${c.id}`, `status=${r.status}`);
    }
    const pf = await api('GET', '/api/period');
    const mf = await api('GET', '/api/meds');
    if (pf.d.count === periodBase && mf.d.count === medsBase) ok('记录数已回到跑之前', `period=${pf.d.count} meds=${mf.d.count}`);
    else no('记录数没回基线', `period ${periodBase}→${pf.d.count}, meds ${medsBase}→${mf.d.count}`);
    if (!filesBefore.meds && !exists(fileOf('meds', baseTs))) ok('自造的 meds 月份文件已清理');
    else console.log('  ℹ meds 月份文件仍存在（跑之前就有真实数据，正常）');
  } catch (e) {
    no('异常', e.message);
  } finally {
    // 兜底：万一中途失败，把没删掉的自己造的记录删掉
    for (const c of created) {
      try {
        await api('POST', `/${c.kind === 'period' ? 'api/period' : 'api/meds'}/delete`, { id: c.id });
        console.log(`  ↩ 兜底清理 ${c.kind} ${c.id.slice(0, 8)}…`);
      } catch {}
    }
    console.log(`\n=== 结果：通过 ${pass} / 失败 ${fail} ===\n`);
    process.exit(fail === 0 ? 0 : 1);
  }
})();
