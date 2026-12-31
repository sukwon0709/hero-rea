// Zero-dependency Live 640x480 Real Game UI + LLM Commander Spectator Server.
// Streams the exact 4-bit indexed VGA framebuffer (`p.game.screen`) from headless
// `Playthrough` + `BattleScene` alongside real-time Gemini 4 Neon/Helium thinking,
// Battle Master Plan, 5-seed Rust WASM verification, and 1599 Master Table progress.

import { createServer } from 'node:http';

const WIDTH = 640;
const HEIGHT = 480;
const PACKED_BYTES = 48 + (WIDTH * HEIGHT) / 2; // 48B RGB8 palette + 153,600B packed 4-bit pixels

const TARGET_1599 = [
  { idx: 1, name: '사수관', exp1599: 506, rust97: 444 },
  { idx: 2, name: '호로관', exp1599: 348, rust97: 327 },
  { idx: 3, name: '신도', exp1599: 677, rust97: 477 },
  { idx: 4, name: '거록', exp1599: 1145, rust97: 284 },
  { idx: 5, name: '계교', exp1599: 1457, rust97: 1009 },
];

function vga4to8(v) {
  const v6 = ((v << 2) | (v >> 2)) & 0x3f;
  return ((v6 << 2) | (v6 >> 4)) & 0xff;
}

const HTML_PAGE = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>삼국지 영걸전 — Live LLM 지휘관</title>
<style>
  :root {
    --bg: #0f1116;
    --panel: #171a22;
    --card: #1e2330;
    --border: #2c3345;
    --text: #e8edf7;
    --muted: #93a0b8;
    --gold: #f4c152;
    --neon: #a855f7;
    --helium: #38bdf8;
    --green: #34d399;
    --red: #f87171;
    --amber: #fbbf24;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans KR", sans-serif;
    font-size: 13px; height: 100vh; display: flex; flex-direction: column; overflow: hidden;
  }
  header {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 8px 14px; background: var(--panel); border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .title-grp { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .title-grp h1 { font-size: 15px; margin: 0; color: var(--gold); white-space: nowrap; }
  .status-pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
    border-radius: 999px; font-size: 12px; font-weight: 600; background: #262c3d;
    border: 1px solid var(--border); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 48vw;
  }
  .status-pill.neon { background: rgba(168,85,247,.18); border-color: rgba(168,85,247,.55); color: #e9d5ff; }
  .status-pill.helium { background: rgba(56,189,248,.16); border-color: rgba(56,189,248,.5); color: #bae6fd; }
  .status-pill.exec { background: rgba(52,211,153,.16); border-color: rgba(52,211,153,.5); color: #a7f3d0; }
  .status-pill.done { background: rgba(244,193,82,.2); border-color: rgba(244,193,82,.6); color: #fde68a; }
  .pulse { width: 8px; height: 8px; border-radius: 50%; background: currentColor; animation: blink 1.1s infinite; flex-shrink: 0; }
  @keyframes blink { 0%,100% { opacity: 1; } 50% { opacity: .25; } }
  .controls { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  button {
    background: var(--card); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; font-weight: 600;
  }
  button:hover { border-color: var(--gold); }
  button.active { background: rgba(244,193,82,.18); border-color: var(--gold); color: var(--gold); }
  .main { display: flex; flex: 1; min-height: 0; overflow: hidden; }
  .stage-col {
    flex: 1; display: flex; flex-direction: column; min-width: 0; background: #07080b;
    padding: 10px; gap: 8px; overflow: hidden;
  }
  .canvas-wrap {
    flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center;
    background: #000; border: 1px solid var(--border); border-radius: 8px; position: relative; overflow: hidden;
  }
  canvas#game {
    max-width: 100%; max-height: 100%; aspect-ratio: 4 / 3;
    image-rendering: pixelated; image-rendering: crisp-edges; background: #000;
  }
  .action-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 7px 12px; background: var(--panel); border: 1px solid var(--border); border-radius: 8px;
    font-size: 12px; min-height: 34px;
  }
  .action-bar .act-text { color: var(--gold); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .action-bar .meta { color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
  .roster-strip {
    display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px; flex-shrink: 0;
  }
  .unit-chip {
    background: var(--panel); border: 1px solid var(--border); border-radius: 7px;
    padding: 5px 8px; min-width: 130px; flex-shrink: 0;
  }
  .unit-chip.vip { border-color: rgba(244,193,82,.65); }
  .unit-chip .u-top { display: flex; justify-content: space-between; font-weight: 700; font-size: 12px; }
  .unit-chip .u-lv { color: var(--gold); font-variant-numeric: tabular-nums; }
  .hp-bar { height: 5px; background: #2b3244; border-radius: 3px; overflow: hidden; margin: 4px 0 3px; }
  .hp-fill { height: 100%; background: var(--green); transition: width .2s; }
  .hp-fill.mid { background: var(--amber); }
  .hp-fill.low { background: var(--red); }
  .unit-chip .u-sub { color: var(--muted); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .side-col {
    width: 440px; max-width: 44vw; background: var(--panel); border-left: 1px solid var(--border);
    display: flex; flex-direction: column; min-height: 0; overflow: hidden;
  }
  .tabs { display: flex; border-bottom: 1px solid var(--border); flex-shrink: 0; }
  .tab {
    flex: 1; padding: 9px 8px; text-align: center; cursor: pointer; font-weight: 600;
    color: var(--muted); border-bottom: 2px solid transparent; background: transparent; border-radius: 0; border-top: 0; border-left: 0; border-right: 0;
  }
  .tab.active { color: var(--gold); border-bottom-color: var(--gold); background: rgba(244,193,82,.06); }
  .tab-body { flex: 1; overflow-y: auto; padding: 10px 12px; display: none; }
  .tab-body.active { display: block; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
  th, td { padding: 5px 6px; border-bottom: 1px solid var(--border); text-align: right; }
  th:first-child, td:first-child { text-align: left; }
  th { color: var(--muted); font-weight: 600; font-size: 11px; }
  tr.tot td { font-weight: 700; color: var(--gold); border-top: 1px solid #48536e; }
  .good { color: var(--green); }
  .warn { color: var(--amber); }
  .bad { color: var(--red); }
  .badge {
    display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: 700;
    letter-spacing: .02em; margin-right: 5px;
  }
  .b-neon { background: rgba(168,85,247,.25); color: #e9d5ff; border: 1px solid rgba(168,85,247,.5); }
  .b-med { background: rgba(56,189,248,.22); color: #bae6fd; border: 1px solid rgba(56,189,248,.5); }
  .b-low { background: rgba(52,211,153,.18); color: #a7f3d0; border: 1px solid rgba(52,211,153,.45); }
  .b-mpc { background: rgba(6,182,212,.22); color: #a5f3fc; border: 1px solid rgba(34,211,238,.55); }
  .b-retry { background: rgba(251,191,36,.22); color: #fde68a; border: 1px solid rgba(251,191,36,.55); }
  .b-fb { background: rgba(248,113,113,.22); color: #fecaca; border: 1px solid rgba(248,113,113,.5); }
  .log-card {
    background: var(--card); border: 1px solid var(--border); border-radius: 7px;
    padding: 8px 10px; margin-bottom: 8px;
  }
  .log-card.reject { border-color: rgba(251,191,36,.5); background: rgba(251,191,36,.06); }
  .log-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; font-size: 11px; color: var(--muted); }
  .log-reason { color: var(--text); line-height: 1.4; margin-bottom: 4px; }
  .log-acts { color: #cbd5e1; font-size: 11px; font-family: ui-monospace, SFMono-Regular, monospace; line-height: 1.35; }
  .log-out { color: var(--green); font-size: 11px; margin-top: 3px; }
  .plan-box { background: var(--card); border: 1px solid var(--border); border-radius: 7px; padding: 10px; margin-bottom: 8px; }
  .plan-box h3 { margin: 0 0 6px; font-size: 12px; color: var(--gold); }
  .plan-box p { margin: 0 0 6px; line-height: 1.45; color: #dbe3f3; }
  .phase-item { border-left: 2px solid var(--neon); padding-left: 8px; margin: 6px 0; }
  .stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-bottom: 10px; }
  .stat-card { background: var(--card); border: 1px solid var(--border); border-radius: 7px; padding: 7px 8px; }
  .stat-card .k { font-size: 10px; color: var(--muted); }
  .stat-card .v { font-size: 14px; font-weight: 700; color: var(--text); margin-top: 2px; font-variant-numeric: tabular-nums; }
  @media (max-width: 980px) {
    .main { flex-direction: column; }
    .side-col { width: 100%; max-width: 100%; height: 42vh; border-left: 0; border-top: 1px solid var(--border); }
  }
</style>
</head>
<body>
<header>
  <div class="title-grp">
    <h1>⚔️ 삼국지 영걸전 Live AI</h1>
    <div id="statusPill" class="status-pill"><span class="pulse"></span><span id="statusText">초기화 중...</span></div>
  </div>
  <div class="controls">
    <button id="btnPause" onclick="togglePause()">⏸ 일시정지</button>
    <button id="spd250" onclick="setSpeed(250)">보통</button>
    <button id="spd120" class="active" onclick="setSpeed(120)">빠름</button>
    <button id="spd0" onclick="setSpeed(0)">즉시</button>
  </div>
</header>
<div class="main">
  <div class="stage-col">
    <div class="canvas-wrap">
      <canvas id="game" width="640" height="480"></canvas>
    </div>
    <div class="action-bar">
      <div class="act-text" id="curAction">게임 로딩 중...</div>
      <div class="meta" id="battleMeta">T0/0 · EXP +0 · Gold 0g</div>
    </div>
    <div class="roster-strip" id="rosterStrip"></div>
  </div>
  <div class="side-col">
    <div class="tabs">
      <button class="tab active" onclick="showTab('feed', this)">실시간 지휘</button>
      <button class="tab" onclick="showTab('score', this)">1599 성적표</button>
      <button class="tab" onclick="showTab('plan', this)">마스터 플랜</button>
    </div>
    <div id="tab-feed" class="tab-body active">
      <div class="stats-grid" id="statsGrid"></div>
      <div id="feedList"></div>
    </div>
    <div id="tab-score" class="tab-body">
      <div class="plan-box">
        <h3>🎯 #1~#5 EXP 누적 비교 (실제 자금 · 하드코딩 0줄)</h3>
        <table>
          <thead><tr><th>전투</th><th>현재 AI</th><th>Rust 기준</th><th>1599 표</th><th>턴/퇴각</th></tr></thead>
          <tbody id="scoreBody"></tbody>
        </table>
      </div>
      <div class="plan-box">
        <h3>🏆 현재 출진/로스터 레벨 현황</h3>
        <div id="rosterDetail"></div>
      </div>
    </div>
    <div id="tab-plan" class="tab-body">
      <div id="planContent"><p style="color:var(--muted)">Turn 1 마스터 플랜 생성 대기 중...</p></div>
    </div>
  </div>
</div>
<script>
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const img = ctx.createImageData(640, 480);
const rgba = new Uint32Array(img.data.buffer);
let lastFrameSeq = -1;
let pausedState = false;
let lastState = null;

function showTab(id, btn) {
  document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.tab-body').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  document.getElementById('tab-' + id).classList.add('active');
}

async function togglePause() {
  pausedState = !pausedState;
  await fetch('/control', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ paused: pausedState }) });
  document.getElementById('btnPause').textContent = pausedState ? '▶ 재개' : '⏸ 일시정지';
  document.getElementById('btnPause').classList.toggle('active', pausedState);
}

async function setSpeed(ms) {
  await fetch('/control', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ stepMs: ms }) });
  [250, 120, 0].forEach(v => document.getElementById('spd' + v).classList.toggle('active', v === ms));
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function tierBadge(tier) {
  const t = String(tier || '');
  if (t.includes('TACTICAL') || t.includes('MPC')) return '<span class="badge b-mpc">⚡ ' + esc(t) + '</span>';
  if (t.includes('AUTO')) return '<span class="badge b-low">⚡ ' + esc(t) + '</span>';
  if (t.includes('RETRY')) return '<span class="badge b-retry">' + esc(t) + '</span>';
  if (t.includes('NEON')) return '<span class="badge b-neon">' + esc(t) + '</span>';
  if (t.includes('HIGH') || t.includes('MED')) return '<span class="badge b-med">' + esc(t) + '</span>';
  if (t.includes('LOW') || t.includes('MIN')) return '<span class="badge b-low">' + esc(t) + '</span>';
  if (t.includes('FALLBACK')) return '<span class="badge b-fb">' + esc(t) + '</span>';
  return '<span class="badge b-med">' + esc(t || 'LLM') + '</span>';
}

async function pollFrame() {
  try {
    const r = await fetch('/frame.bin?seq=' + lastFrameSeq);
    if (r.status === 200) {
      const seqHdr = Number(r.headers.get('x-frame-seq') || -1);
      if (seqHdr >= 0) lastFrameSeq = seqHdr;
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.length >= 48 + 153600) {
        const lut = new Uint32Array(16);
        for (let i = 0; i < 16; i++) {
          lut[i] = 0xff000000 | (buf[i*3 + 2] << 16) | (buf[i*3 + 1] << 8) | buf[i*3];
        }
        let p = 0;
        for (let o = 48; o < 48 + 153600; o++) {
          const byte = buf[o];
          rgba[p++] = lut[byte >> 4];
          rgba[p++] = lut[byte & 15];
        }
        ctx.putImageData(img, 0, 0);
      }
    }
  } catch {}
  setTimeout(pollFrame, 90);
}

function renderState(s) {
  lastState = s;
  const pill = document.getElementById('statusPill');
  const txt = document.getElementById('statusText');
  let extra = '';
  if ((s.status === 'planning' || s.status === 'thinking') && s.thinkingStartedAt) {
    const sec = ((Date.now() - s.thinkingStartedAt) / 1000).toFixed(1);
    extra = ' (' + sec + 's)';
  }
  txt.textContent = (s.paused ? '⏸ 일시정지 · ' : '') + (s.statusText || '진행 중') + extra;
  pill.className = 'status-pill ' + (
    s.status === 'done' ? 'done' :
    (s.activeTier || '').includes('NEON') ? 'neon' :
    (s.activeTier || '').includes('HELIUM') ? 'helium' : 'exec'
  );

  document.getElementById('curAction').textContent = s.currentAction || (s.battleName ? s.battleName + ' 진행 중...' : '준비 중...');
  document.getElementById('battleMeta').textContent =
    (s.battleName || '-') + ' · T' + (s.turn || 0) + '/' + (s.turnLimit || 0) +
    ' · 전투EXP +' + (s.battleExp || 0) + ' · 누적 +' + (s.totalExpLive || 0) + ' · 잔금 ' + (s.gold ?? 0) + 'g';

  // Active unit strip
  const strip = document.getElementById('rosterStrip');
  strip.innerHTML = (s.allies || []).map(u => {
    const pct = Math.max(0, Math.min(100, Math.round((u.hp * 100) / Math.max(1, u.maxHp))));
    const cls = pct < 35 ? 'low' : pct < 65 ? 'mid' : '';
    return '<div class="unit-chip' + (u.vip ? ' vip' : '') + '">' +
      '<div class="u-top"><span>' + (u.vip ? '👑 ' : '') + esc(u.name) + '</span><span class="u-lv">Lv' + u.lv + '.' + String(u.exp).padStart(2,'0') + '</span></div>' +
      '<div class="hp-bar"><div class="hp-fill ' + cls + '" style="width:' + pct + '%"></div></div>' +
      '<div class="u-sub">HP ' + u.hp + '/' + u.maxHp + ' @(' + u.x + ',' + u.y + ') ' + esc(u.items || '') + '</div>' +
    '</div>';
  }).join('');

  // Stats grid
  const st = s.stats || {};
  const tc = st.tierCounts || {};
  const autoN = tc['AUTO-FARM'] || 0;
  const tacN = (tc['TACTICAL-50MS'] || 0) + (tc['MPC-EXEC'] || 0);
  const llmN = st.llmCalls || 0;
  document.getElementById('statsGrid').innerHTML =
    '<div class="stat-card"><div class="k">누적 EXP</div><div class="v" style="color:var(--gold)">+' + (s.totalExpLive || 0) + '</div></div>' +
    '<div class="stat-card"><div class="k">LLM / 50ms솔버</div><div class="v">' + llmN + ' / <span style="color:#22d3ee">' + tacN + '</span>+<span style="color:var(--green)">' + autoN + '</span></div></div>' +
    '<div class="stat-card"><div class="k">재시도 / 폴백</div><div class="v">' + (st.llmRetries || 0) + ' / ' + (st.fallbacks || 0) + '</div></div>';

  // Feed
  const feed = document.getElementById('feedList');
  feed.innerHTML = (s.logs || []).slice().reverse().map(l => {
    if (l.type === 'reject') {
      return '<div class="log-card reject"><div class="log-head"><span>' + tierBadge(l.tier) + esc(l.battle) + ' T' + l.turn + ' 검증 리젝트 → Neon 승격</span></div>' +
        '<div class="log-reason">' + esc((l.reasons || []).join(' | ')) + '</div></div>';
    }
    return '<div class="log-card">' +
      '<div class="log-head"><span>' + tierBadge(l.tier) + '<b>' + esc(l.battle) + ' T' + l.turn + '</b></span><span>' + (l.ms ? (l.ms/1000).toFixed(1)+'s' : '1ms') + '</span></div>' +
      '<div class="log-reason">' + esc(l.reasoning) + '</div>' +
      '<div class="log-acts">' + esc((l.actions || []).join(' · ')) + '</div>' +
      (l.outcome ? '<div class="log-out">5-시드 검증: ' + esc(l.outcome) + '</div>' : '') +
    '</div>';
  }).join('');

  // Score table
  const doneMap = new Map((s.battles || []).map(b => [b.idx, b]));
  let sumAi = 0, sumRust = 0, sum1599 = 0;
  const rows = (s.targets || []).map(t => {
    const b = doneMap.get(t.idx);
    const liveThis = (!b && s.battleIdx === t.idx) ? { exp: s.battleExp || 0, turns: s.turn || 0, limit: s.turnLimit || 0, ret: s.battleRetreats || 0, live: true } : null;
    const aiExp = b ? b.expGained : (liveThis ? liveThis.exp : null);
    if (aiExp !== null) sumAi += aiExp;
    sumRust += t.rust97;
    sum1599 += t.exp1599;
    const cls = aiExp === null ? '' : aiExp >= t.exp1599 ? 'good' : aiExp >= t.rust97 ? 'warn' : 'bad';
    return '<tr><td>#' + t.idx + ' ' + esc(t.name) + (liveThis ? ' ⏳' : '') + '</td>' +
      '<td class="' + cls + '">' + (aiExp === null ? '-' : '+' + aiExp) + '</td>' +
      '<td>+' + t.rust97 + '</td><td>+' + t.exp1599 + '</td>' +
      '<td>' + (b ? 'T'+b.turns+'/'+b.turnLimit+' r'+b.allyRetreats : liveThis ? 'T'+liveThis.turns+'/'+liveThis.limit : '-') + '</td></tr>';
  });
  rows.push('<tr class="tot"><td>합계 (#1~#5)</td><td>+' + sumAi + '</td><td>+' + sumRust + '</td><td>+' + sum1599 + '</td><td>' + Math.round((sumAi*100)/Math.max(1,sum1599)) + '%</td></tr>');
  document.getElementById('scoreBody').innerHTML = rows.join('');

  document.getElementById('rosterDetail').innerHTML = (s.roster || []).map(o =>
    '<div style="display:flex;justify-content:space-between;padding:3px 0;border-bottom:1px solid #252b3b">' +
    '<span>' + esc(o.name) + '</span><span style="color:var(--gold);font-variant-numeric:tabular-nums">Lv.' + o.lv + ' (' + String(o.exp).padStart(2,'0') + '/100)</span></div>'
  ).join('');

  // Master Plan
  const mp = s.masterPlan;
  if (mp) {
    const phasesHtml = (mp.phases || []).map(p =>
      '<div class="phase-item"><b>' + esc(p.turns) + '</b>: ' + esc(p.goal) + '<div style="color:var(--muted);font-size:11px">' + esc(p.positions || '') + '</div></div>'
    ).join('');
    const pitHtml = (mp.critical_pitfalls || []).map(x => '<li style="margin:3px 0">' + esc(x) + '</li>').join('');
    document.getElementById('planContent').innerHTML =
      '<div class="plan-box"><h3>📋 ' + esc(s.battleName || '') + ' 마스터 플랜 (gemini-4-neon · 4턴 선행 시뮬)</h3>' +
      '<p><b>승리 방식:</b> ' + esc(mp.win_method) + ' · <b>목표 종료턴:</b> T' + esc(mp.target_end_turn) + '</p>' +
      '<p><b>샌드백 계획:</b> ' + esc(mp.sandbag_plan) + '</p>' +
      '<p><b>EXP/Lv99 우선순위:</b> ' + esc(mp.exp_priority) + '</p></div>' +
      '<div class="plan-box"><h3>🗺️ 페이즈별 로드맵</h3>' + phasesHtml + '</div>' +
      '<div class="plan-box"><h3>⚠️ 주의사항</h3><ul style="margin:0;padding-left:16px">' + pitHtml + '</ul></div>';
  }
}

async function pollState() {
  try {
    const r = await fetch('/state.json');
    if (r.ok) renderState(await r.json());
  } catch {}
  setTimeout(pollState, 400);
}

setInterval(() => { if (lastState && (lastState.status === 'planning' || lastState.status === 'thinking')) renderState(lastState); }, 250);
pollFrame();
pollState();
</script>
</body>
</html>`;

export function createLiveViewer(port) {
  let frameBuf = Buffer.alloc(PACKED_BYTES);
  let frameSeq = 0;
  let lastCaptureAt = 0;
  let paused = false;
  let stepMs = 120;

  const state = {
    status: 'starting',
    statusText: '게임 엔진 시작 중...',
    thinkingStartedAt: 0,
    activeModel: '',
    activeTier: '',
    battleIdx: 0,
    battleName: '',
    turn: 0,
    turnLimit: 0,
    battleExp: 0,
    battleRetreats: 0,
    totalExpCompleted: 0,
    totalExpLive: 0,
    gold: 0,
    currentAction: '게임 초기화 중...',
    masterPlan: null,
    allies: [],
    roster: [],
    battles: [],
    logs: [],
    stats: {},
    targets: TARGET_1599,
    paused: false,
    stepMs,
  };

  function captureScreen(screen, force = false) {
    if (!screen || !screen.pixels || !screen.palette) return;
    const now = Date.now();
    if (!force && now - lastCaptureAt < 45) return;
    lastCaptureAt = now;
    const out = Buffer.allocUnsafe(PACKED_BYTES);
    const pal = screen.palette;
    for (let i = 0; i < 16; i++) {
      const c = pal[i] || [0, 0, 0];
      out[i * 3] = vga4to8(c[0]);
      out[i * 3 + 1] = vga4to8(c[1]);
      out[i * 3 + 2] = vga4to8(c[2]);
    }
    const px = screen.pixels;
    let o = 48;
    for (let i = 0; i < WIDTH * HEIGHT; i += 2) {
      out[o++] = ((px[i] & 15) << 4) | (px[i + 1] & 15);
    }
    frameBuf = out;
    frameSeq++;
  }

  function onLlmEvent(evt) {
    if (evt.type === 'planning_start') {
      state.status = 'planning';
      state.activeModel = evt.model || 'gemini-4-neon';
      state.activeTier = evt.tier || 'NEON-HIGH';
      state.thinkingStartedAt = Date.now();
      state.statusText = `🧠 ${evt.battleName} Turn 1 마스터 플랜 설계 중 (${state.activeTier})`;
    } else if (evt.type === 'master_plan') {
      state.masterPlan = evt.masterPlan || null;
      state.status = 'executing';
      state.statusText = `📋 ${evt.battleName} 마스터 플랜 완료`;
    } else if (evt.type === 'thinking_start') {
      state.status = 'thinking';
      state.activeModel = evt.model || '';
      state.activeTier = evt.tier || '';
      state.turn = evt.turn || state.turn;
      state.turnLimit = evt.turnLimit || state.turnLimit;
      state.thinkingStartedAt = Date.now();
      const icon = state.activeTier.includes('NEON') ? '🧠' : state.activeTier.includes('MED') ? '⚡' : '🪶';
      state.statusText = `${icon} ${evt.battleName} T${evt.turn}/${evt.turnLimit} [${state.activeTier}] 수읽기 중`;
    } else if (evt.type === 'verify_reject') {
      state.logs.push({
        type: 'reject',
        battle: evt.battleName,
        turn: evt.turn,
        tier: evt.tier,
        reasons: evt.rejectReasons || [],
      });
      if (state.logs.length > 50) state.logs.shift();
    } else if (evt.type === 'turn_done') {
      state.status = 'executing';
      state.activeTier = evt.tier || '';
      state.statusText = `🎬 ${evt.battleName} T${evt.turn}/${evt.turnLimit} 액션 실행 중`;
      state.logs.push({
        type: 'turn',
        battle: evt.battleName,
        turn: evt.turn,
        tier: evt.tier,
        source: evt.source,
        reasoning: evt.reasoning,
        actions: evt.actions,
        outcome: evt.outcome,
        ms: evt.ms,
      });
      if (state.logs.length > 50) state.logs.shift();
    }
  }

  function updateBattleSnapshot({ battleIdx, battleName, turn, turnLimit, battleExp, battleRetreats, gold, allies, roster, stats }) {
    if (battleIdx !== undefined) state.battleIdx = battleIdx;
    if (battleName !== undefined) state.battleName = battleName;
    if (turn !== undefined) state.turn = turn;
    if (turnLimit !== undefined) state.turnLimit = turnLimit;
    if (battleExp !== undefined) {
      state.battleExp = battleExp;
      state.totalExpLive = state.totalExpCompleted + battleExp;
    }
    if (battleRetreats !== undefined) state.battleRetreats = battleRetreats;
    if (gold !== undefined) state.gold = gold;
    if (allies !== undefined) state.allies = allies;
    if (roster !== undefined) state.roster = roster;
    if (stats !== undefined) state.stats = stats;
  }

  function setCurrentAction(text) {
    state.currentAction = text;
  }

  function recordBattleComplete(report, stats, roster) {
    state.battles.push({
      idx: report.idx,
      name: report.name,
      expGained: report.expGained,
      turns: report.turns,
      turnLimit: report.turnLimit,
      allyRetreats: report.allyRetreats,
      wonByAi: report.wonByAi,
    });
    state.totalExpCompleted += report.expGained;
    state.totalExpLive = state.totalExpCompleted;
    state.battleExp = 0;
    if (stats) state.stats = stats;
    if (roster) state.roster = roster;
    state.status = 'cutscene';
    state.statusText = `✅ #${report.idx} ${report.name} 완료 (+${report.expGained} EXP) · 다음 전투 이동 중`;
    state.currentAction = `#${report.idx} ${report.name} 승리! (+${report.expGained} EXP, 퇴각 ${report.allyRetreats})`;
  }

  function finishCampaign(summaryText, stats, roster) {
    state.status = 'done';
    state.statusText = summaryText;
    state.currentAction = summaryText;
    if (stats) state.stats = stats;
    if (roster) state.roster = roster;
  }

  async function waitIfPaused() {
    while (paused) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  async function stepPause() {
    await waitIfPaused();
    if (stepMs > 0) {
      await new Promise((r) => setTimeout(r, stepMs));
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(HTML_PAGE);
      return;
    }
    if (url.pathname === '/frame.bin') {
      const clientSeq = Number(url.searchParams.get('seq') ?? -1);
      if (clientSeq === frameSeq && frameSeq > 0) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'x-frame-seq': String(frameSeq),
        'cache-control': 'no-store',
      });
      res.end(frameBuf);
      return;
    }
    if (url.pathname === '/state.json') {
      state.paused = paused;
      state.stepMs = stepMs;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(state));
      return;
    }
    if (url.pathname === '/control' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const obj = JSON.parse(body || '{}');
          if (typeof obj.paused === 'boolean') paused = obj.paused;
          if (typeof obj.stepMs === 'number' && obj.stepMs >= 0 && obj.stepMs <= 2000) stepMs = obj.stepMs;
        } catch {}
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ paused, stepMs }));
      });
      return;
    }
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  server.listen(port, '0.0.0.0');

  return {
    captureScreen,
    onLlmEvent,
    updateBattleSnapshot,
    setCurrentAction,
    recordBattleComplete,
    finishCampaign,
    waitIfPaused,
    stepPause,
    close: () => server.close(),
  };
}
