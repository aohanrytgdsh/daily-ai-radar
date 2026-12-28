'use strict';
/*
 * 每日 AI 雷达 · GitHub Actions 定时采集器（只读公开 API，零密钥 / 不绑卡）
 * ------------------------------------------------------------------
 * 做三件事：
 *   1) 在线模式：只读调用 GitHub Search API（公开仓库元数据），10 组查询，礼貌限速；
 *      离线模式：--fixture=<file.json> 读取同结构快照（如本机 radar.json）跑同一套后处理，用于 dry-run。
 *   2) 清洗 / 去重 / 脱敏 / 规则打分分级（v0.1-draft，仅线索排序，待人工抽检）。
 *   3) 产出 snapshot/radar-snapshot.json + snapshot/index.html + snapshot/run-report.json。
 *
 * 边界：
 *   · 只访问 api.github.com 公开端点，不碰私有仓库、不抓登录态、不绕限流；
 *   · 不执行 git commit/push（提交由 workflow 的 git 步骤负责），不监听任何端口；
 *   · 不读取任何密钥文件；在线时仅使用 Actions 内置 GITHUB_TOKEN（若环境存在），
 *     该 token 由 GitHub 注入、随作业结束失效，脚本不打印、不落盘；
 *   · 公开数据仍做邮箱/手机号/密钥/私钥块脱敏兜底。
 *
 * 用法：
 *   node fetch-radar.mjs                         # 在线采集（Actions runner）
 *   node fetch-radar.mjs --dry-run               # 在线冒烟：仅 1 组查询、每组 5 条，不写文件
 *   node fetch-radar.mjs --fixture=./radar.json  # 离线：用已有快照跑全管线
 *   node fetch-radar.mjs --fixture=./r.json --dry-run
 *   node fetch-radar.mjs --out=./snapshot --limit-per-query=20
 */
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.resolve(__dirname, '..', 'snapshot');

function arg(name, def) {
  const hit = process.argv.slice(2).find((a) => a.startsWith('--' + name + '='));
  if (hit) return hit.slice(name.length + 3);
  return process.argv.includes('--' + name) ? true : def;
}
const OUT = arg('out', DEFAULT_OUT);
const FIXTURE = arg('fixture', '');
const DRY_RUN = !!arg('dry-run', false);
const LIMIT = parseInt(arg('limit-per-query', '20'), 10) || 20;
const TIMEOUT_MS = 20000;
const SLEEP_BETWEEN_QUERIES_MS = 2500;

function log(m) { console.log('[' + new Date().toISOString() + '] ' + m); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function isoDate(d) { return d.toISOString().slice(0, 10); }
const D45 = isoDate(new Date(Date.now() - 45 * 864e5));
const D30 = isoDate(new Date(Date.now() - 30 * 864e5));

/* 与本机 open-radar 同口径的 10 组查询；相对日期运行时动态计算，避免过期 */
const QUERIES = [
  { tag: 'AI Agent（高星）', q: 'stars:>2000 agent' },
  { tag: '自动化（高星）', q: 'stars:>1000 automation' },
  { tag: '语音/视频工具（高星）', q: 'stars:>1000 voice' },
  { tag: '本地推理（高星）', q: 'stars:>1000 llm' },
  { tag: '近45天新项目', q: 'agent created:>' + D45 + ' stars:>50' },
  { tag: '近45天活跃', q: 'agent pushed:>' + D45 + ' stars:>1000' },
  { tag: 'MCP', q: 'topic:mcp stars:>100' },
  { tag: 'Agent Skills', q: 'topic:agent-skills stars:>30' },
  { tag: '语音克隆', q: 'topic:voice-cloning stars:>50' },
  { tag: '本地推理', q: 'topic:local-llm stars:>100' }
];

/* ---------------- 脱敏（公开数据兜底；只放公开数据可能出现的类型） ---------------- */
const REDACT_RULES = [
  { name: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, to: '[email-redacted]' },
  { name: 'cn-mobile', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, to: '[phone-redacted]' },
  { name: 'secret-token', re: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|sk|pk|xox[baprs])_[A-Za-z0-9_]{20,}\b/g, to: '[secret-redacted]' },
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, to: '[private-key-redacted]' },
  { name: 'win-abs-path', re: /[A-Za-z]:\\[^\s"'<>|*?]+/g, to: '[local-path-redacted]' },
  { name: 'unix-home-path', re: /\/(?:home|Users)\/[^\s"<>|*?]+/g, to: '[local-path-redacted]' }
];
const redactionHits = {};
function redactString(s) {
  if (typeof s !== 'string') return s;
  let out = s;
  for (const r of REDACT_RULES) {
    const m = out.match(r.re);
    if (m && m.length) { redactionHits[r.name] = (redactionHits[r.name] || 0) + m.length; out = out.replace(r.re, r.to); }
  }
  return out;
}
function redactDeep(v) {
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = redactDeep(v[k]); return o; }
  if (typeof v === 'string') return redactString(v);
  return v;
}

/* ---------------- GitHub API（只读 GET，内置 token 不打印） ---------------- */
function githubGet(urlPath) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  return new Promise((resolve, reject) => {
    const u = new URL('https://api.github.com' + urlPath);
    const headers = {
      'User-Agent': 'open-radar-actions/1.0 (public read-only snapshot)',
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'GET',
      headers, timeout: TIMEOUT_MS
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { /* ignore */ }
        resolve({ status: res.statusCode, json, text: buf, headers: res.headers });
      });
    });
    req.on('timeout', () => req.destroy(new Error('GitHub API 超时')));
    req.on('error', reject);
    req.end();
  });
}

async function fetchOneQuery(q, perPage) {
  const urlPath = '/search/repositories?q=' + encodeURIComponent(q) +
    '&sort=stars&order=desc&per_page=' + perPage;
  const backoffs = [2000, 5000, 10000];
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await githubGet(urlPath);
      const remaining = r.headers['x-ratelimit-remaining'];
      const reset = r.headers['x-ratelimit-reset'];
      if (r.status === 200 && r.json) {
        return { ok: true, status: 200, total: r.json.total_count || 0, items: r.json.items || [], rateRemaining: remaining, rateReset: reset };
      }
      if (r.status === 403 || r.status === 429) {
        const waitSec = reset ? Math.max(0, Number(reset) - Math.floor(Date.now() / 1000)) : 0;
        if (remaining === '0' && waitSec > 0 && waitSec <= 120) {
          log('  限流，等待 ' + waitSec + 's 后重试：' + q);
          await sleep(waitSec * 1000 + 500);
          continue;
        }
        return { ok: false, status: r.status, error: 'rate-limited or forbidden: ' + String(r.json && r.json.message || r.text).slice(0, 160), rateRemaining: remaining, rateReset: reset };
      }
      if (r.status >= 500) { lastErr = new Error('HTTP ' + r.status); await sleep(backoffs[attempt]); continue; }
      return { ok: false, status: r.status, error: 'HTTP ' + r.status + ' ' + String(r.text || '').slice(0, 160) };
    } catch (e) {
      lastErr = e;
      await sleep(backoffs[attempt]);
    }
  }
  return { ok: false, status: 0, error: String((lastErr && lastErr.message) || lastErr) };
}

/* ---------------- 打分 / 分级 / 许可灯（可解释规则，v0.1-draft） ---------------- */
const PERMISSIVE = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'Unlicense', 'Zlib', 'BSL-1.0']);
const COPYLEFT = new Set(['GPL-2.0-only', 'GPL-3.0-only', 'GPL-2.0-or-later', 'GPL-3.0-or-later', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'LGPL-2.1-only', 'LGPL-3.0-only', 'MPL-2.0']);
const KEYWORDS = ['agent', 'llm', 'mcp', 'automation', 'voice', 'tts', 'speech', 'rag', 'local-llm', 'ai', 'workflow', 'skill'];

function daysSince(iso) {
  if (!iso) return 9999;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 9999;
  return Math.floor((Date.now() - t) / 864e5);
}
function asLicense(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  return v.spdx_id || v.name || v.key || '';
}
function licenseOf(r) { return asLicense(r.license); }
function licenseLight(lic) {
  if (!lic || lic === 'NOASSERTION') return 'red';
  if (PERMISSIVE.has(lic)) return 'green';
  if (COPYLEFT.has(lic)) return 'yellow';
  return 'yellow';
}
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); }
function scoreRepo(r, matched) {
  const stars = num(r.stargazers_count != null ? r.stargazers_count : r.stars, 0);
  let score = Math.min(40, Math.log10(stars + 1) * 10);
  const dUp = daysSince(r.pushed_at || r.updated_at);
  if (dUp <= 45) score += 15; else if (dUp <= 180) score += 8;
  const lic = licenseOf(r);
  const light = licenseLight(lic);
  if (light === 'green') score += 15; else if (light === 'yellow') score += 8;
  const blob = ((r.description || '') + ' ' + (r.topics || []).join(' ') + ' ' + (r.name || '')).toLowerCase();
  let kw = 0;
  for (const k of KEYWORDS) if (blob.indexOf(k) >= 0) kw++;
  score += Math.min(15, kw * 3);
  const forks = num(r.forks_count != null ? r.forks_count : r.forks, 0);
  if (stars > 100 && forks / stars > 0.08) score += 5;
  const issues = num(r.open_issues_count != null ? r.open_issues_count : r.issues, 0);
  if (issues > 50 && issues > stars * 0.2) score -= 5;
  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 75 ? 'S' : score >= 55 ? 'A' : 'B';
  return { score, grade, licenseLight: light, matchedQueries: matched || [] };
}

/* 兼容两种输入：GitHub 原始 API（stargazers_count / license 对象 / owner 对象 / html_url）
 * 与本机已加工快照（stars / license 字符串 / owner 字符串 / url，且 tier=SAB、grade=许可灯、score 已有）。
 * 识别为已加工快照时透传源分级与评分，避免用不同规则重算导致分布失真。 */
function normalize(raw, matched) {
  const lic = licenseOf(raw);
  const isSAB = (x) => x === 'S' || x === 'A' || x === 'B';
  const isLight = (x) => x === 'green' || x === 'yellow' || x === 'red';
  const preprocessed = isSAB(raw.tier) && isLight(raw.grade);
  const computed = scoreRepo(raw, matched);
  const grade = preprocessed ? raw.tier : (isSAB(raw.grade) ? raw.grade : computed.grade);
  const licenseLight = preprocessed ? raw.grade
    : (isLight(raw.licenseLight) ? raw.licenseLight : computed.licenseLight);
  const score = preprocessed && raw.score != null ? num(raw.score, computed.score) : computed.score;
  const owner = typeof raw.owner === 'string' ? raw.owner : ((raw.owner && raw.owner.login) || '');
  return redactDeep({
    full_name: raw.full_name,
    url: raw.html_url || raw.url || '',
    name: raw.name || raw.full_name,
    owner,
    description: raw.description || '',
    language: raw.language || '',
    stars: num(raw.stargazers_count != null ? raw.stargazers_count : raw.stars, 0),
    forks: num(raw.forks_count != null ? raw.forks_count : raw.forks, 0),
    issues: num(raw.open_issues_count != null ? raw.open_issues_count : raw.issues, 0),
    license: lic,
    topics: Array.isArray(raw.topics) ? raw.topics.slice(0, 20) : [],
    created_at: raw.created_at || '',
    updated_at: raw.updated_at || '',
    pushed_at: raw.pushed_at || '',
    homepage: raw.homepage || '',
    grade,
    score,
    licenseLight,
    matchedQueries: preprocessed ? (raw.matchedQueries || []) : (matched || [])
  });
}

function recomputeCounts(repos) {
  const c = { total: repos.length, S: 0, A: 0, B: 0, green: 0, yellow: 0, red: 0 };
  for (const r of repos) {
    c[r.grade] = (c[r.grade] || 0) + 1;
    c[r.licenseLight] = (c[r.licenseLight] || 0) + 1;
  }
  return c;
}

/* ---------------- 页面（与 P1-1 同一视觉；前端只用普通字符串拼接） ---------------- */
function renderHtml(snap) {
  const json = JSON.stringify(snap).replace(/</g, '\\u003c');
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>每日 AI 雷达 · 开源好项目自动扫描看板</title>
<style>
:root{--bg:#0a1120;--card:#121f38;--card2:#0f1a30;--line:#20314f;--txt:#e8f1ff;--mut:#93a7c7;--dim:#64789c;--cyan:#38e1ff;--amber:#ffc857;--green:#3ddc97;--red:#ff6b6b;--purple:#9d8cff;--blue:#5b8cff}
*{box-sizing:border-box}body{margin:0;color:var(--txt);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.55;background:radial-gradient(1200px 600px at 80% -10%,#14305c 0,transparent 60%),radial-gradient(900px 500px at -10% 0,#1a2350 0,transparent 55%),var(--bg)}
.wrap{max-width:1280px;margin:0 auto;padding:22px 18px 60px}
header.top{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-end;justify-content:space-between;margin-bottom:14px}
h1{font-size:clamp(20px,3.2vw,30px);margin:0 0 6px;font-weight:800}.dot{color:var(--cyan)}
.sub{color:var(--mut);font-size:12px;letter-spacing:2px;text-transform:uppercase}
.badges{display:flex;gap:8px;flex-wrap:wrap}.badge{font-size:12px;padding:5px 10px;border-radius:999px;border:1px solid var(--line);background:rgba(18,31,56,.7);color:var(--mut)}
.badge.live{color:#06121a;background:var(--cyan);border-color:var(--cyan);font-weight:700}.badge.warn{color:#2a1c02;background:var(--amber);border-color:var(--amber);font-weight:700}
.meta-line{color:var(--dim);font-size:12.5px;margin:0 0 18px}.meta-line b{color:var(--mut)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:18px}
.kpi{background:linear-gradient(180deg,var(--card),var(--card2));border:1px solid var(--line);border-radius:14px;padding:14px 16px;position:relative;overflow:hidden}
.kpi::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--cyan)}
.kpi.amber::before{background:var(--amber)}.kpi.green::before{background:var(--green)}.kpi.red::before{background:var(--red)}.kpi.purple::before{background:var(--purple)}.kpi.blue::before{background:var(--blue)}
.kpi .v{font-size:29px;font-weight:800;font-variant-numeric:tabular-nums}.kpi .l{color:var(--mut);font-size:12.5px;margin-top:4px}
.toolbar{position:sticky;top:0;z-index:20;background:rgba(10,17,32,.9);backdrop-filter:blur(10px);border:1px solid var(--line);border-radius:14px;padding:12px;margin-bottom:16px;display:grid;grid-template-columns:1.6fr repeat(4,minmax(110px,.8fr));gap:10px}
.toolbar input,.toolbar select{width:100%;background:var(--card2);border:1px solid var(--line);color:var(--txt);border-radius:9px;padding:9px 11px;font-size:13.5px;outline:none}
.toolbar input:focus,.toolbar select:focus{border-color:var(--cyan)}.toolbar option{background:var(--card2)}
.count-line{grid-column:1/-1;color:var(--dim);font-size:12.5px}.count-line b{color:var(--cyan)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:14px}
.card{background:linear-gradient(180deg,var(--card),var(--card2));border:1px solid var(--line);border-radius:14px;padding:15px 16px;display:flex;flex-direction:column;gap:9px}
.card:hover{border-color:#33507e}.row1{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.g{font-size:11px;font-weight:800;padding:2px 8px;border-radius:6px}.g.S{color:#2a1c02;background:linear-gradient(135deg,#ffd76a,#ffb02e)}.g.A{color:#04222b;background:linear-gradient(135deg,#6ff0ff,#27c7e6)}.g.B{color:#0b1530;background:linear-gradient(135deg,#a9bcff,#7c93f5)}
.light{font-size:11px;padding:1px 7px;border-radius:6px;border:1px solid}.light.green{color:var(--green);border-color:#1f5c46}.light.yellow{color:var(--amber);border-color:#6b5420}.light.red{color:var(--red);border-color:#6e2f2f}
.score{margin-left:auto;font-size:12px;color:var(--amber);font-weight:700;font-variant-numeric:tabular-nums}
.card h3{margin:0;font-size:16px;line-height:1.35;word-break:break-word}.card h3 a{color:var(--txt);text-decoration:none}.card h3 a:hover{color:var(--cyan)}
.owner{color:var(--dim);font-size:12px}.desc{color:#c3d2ec;font-size:13px;margin:0;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.topics{display:flex;flex-wrap:wrap;gap:6px}.chip{font-size:11px;color:#9fd8ff;background:rgba(56,225,255,.09);border:1px solid rgba(56,225,255,.25);padding:2px 8px;border-radius:999px}
.matched{font-size:11.5px;color:var(--purple)}
.meta{display:flex;flex-wrap:wrap;gap:12px;color:var(--mut);font-size:12px;border-top:1px dashed var(--line);padding-top:9px;margin-top:auto;font-variant-numeric:tabular-nums}.meta b{color:var(--txt)}
.empty{grid-column:1/-1;text-align:center;color:var(--dim);padding:60px 0}
footer{margin-top:34px;border-top:1px solid var(--line);padding-top:16px;color:var(--dim);font-size:12px;line-height:1.8}
@media(max-width:860px){.toolbar{grid-template-columns:1fr 1fr}.toolbar .search{grid-column:1/-1}}
@media(max-width:520px){.grid{grid-template-columns:1fr}.toolbar{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="wrap">
<header class="top">
  <div><h1>每日 AI 雷达 <span class="dot">●</span> 开源好项目自动扫描看板</h1>
  <div class="sub">DAILY AI RADAR · OPEN-SOURCE PROJECTS · GITHUB ACTIONS READ-ONLY SNAPSHOT</div></div>
  <div class="badges"><span class="badge live">只读公开 API</span><span class="badge warn">规则初判 v0.1-draft · 待抽检</span></div>
</header>
<p class="meta-line" id="metaLine"></p>
<section class="kpis" id="kpis"></section>
<section class="toolbar">
  <input class="search" id="q" type="search" placeholder="搜索名称 / 描述 / 作者 / 标签…">
  <select id="fGrade"><option value="ALL">全部等级</option><option value="S">S 级</option><option value="A">A 级</option><option value="B">B 级</option></select>
  <select id="fLang"><option value="ALL">全部语言</option></select>
  <select id="fLic"><option value="ALL">全部许可灯</option><option value="green">绿灯（宽松）</option><option value="yellow">黄灯（Copyleft/其他）</option><option value="red">红灯（无许可）</option></select>
  <select id="fSort"><option value="score">按评分</option><option value="stars">按 Stars</option><option value="updated">按更新</option><option value="forks">按 Forks</option></select>
  <div class="count-line" id="countLine"></div>
</section>
<main class="grid" id="grid"></main>
<footer>
  <div id="footNote"></div>
  <div>数据来源：GitHub Search API 公开仓库元数据，经 GitHub Actions 定时只读采集；本页为静态快照，不含密钥、登录态或私有数据。评分/分级为可解释规则初判，仅用于线索排序，不构成投资、采购或法律建议；许可以仓库 LICENSE 原文为准。</div>
</footer>
</div>
<script type="application/json" id="snap">__JSON__</script>
<script>
(function(){
  var DATA=JSON.parse(document.getElementById('snap').textContent);
  var state={q:'',grade:'ALL',lang:'ALL',lic:'ALL',sort:'score'};
  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  function fmt(n){n=Number(n)||0;return n>=1000?(n/1000).toFixed(n>=10000?0:1)+'k':''+n;}
  function day(s){return s?String(s).slice(0,10):'—';}
  function uniq(a){var o={},r=[];a.forEach(function(x){if(x&&!o[x]){o[x]=1;r.push(x);}});return r.sort();}
  var c=DATA.counts||{};
  document.getElementById('metaLine').innerHTML='生成时间：<b>'+esc(DATA.generatedAtLocal||DATA.generatedAt)+'</b>　｜　模式：<b>'+esc(DATA.mode)+'</b>　｜　来源：<b>'+esc(DATA.source||'GitHub Search API')+'</b>　｜　查询：<b>'+(DATA.queries||[]).length+'</b> 组';
  document.getElementById('footNote').innerHTML='查询口径：'+(DATA.queries||[]).map(function(q){return esc(q.tag)+(q.ok===false?'（失败）':'');}).join('、');
  function kpi(v,l,sub,cls){return '<div class="kpi '+cls+'"><div class="v">'+v+'</div><div class="l">'+l+'</div>'+(sub?'<div class="l" style="margin-top:2px;color:var(--dim)">'+sub+'</div>':'')+'</div>';}
  var langs=uniq(DATA.repos.map(function(r){return r.language;}).filter(Boolean));
  document.getElementById('kpis').innerHTML=
    kpi(c.total!=null?c.total:DATA.repos.length,'候选仓库','去重后','')+
    kpi(c.S||0,'S 级','优先看','amber')+kpi(c.A||0,'A 级','跟踪','blue')+kpi(c.B||0,'B 级','观察','purple')+
    kpi((c.green||0)+' / '+(c.yellow||0)+' / '+(c.red||0),'许可灯 绿/黄/红','宽松/Copyleft/无','green')+
    kpi(langs.length,'语言数','主语言聚合','red');
  var ls=document.getElementById('fLang');langs.forEach(function(l){var o=document.createElement('option');o.value=l;o.textContent=l;ls.appendChild(o);});
  function filt(){
    var q=state.q.toLowerCase();
    return DATA.repos.filter(function(r){
      if(state.grade!=='ALL'&&String(r.grade).toUpperCase()!==state.grade)return false;
      if(state.lang!=='ALL'&&r.language!==state.lang)return false;
      if(state.lic!=='ALL'&&r.licenseLight!==state.lic)return false;
      if(q){var hay=[r.name,r.full_name,r.owner,r.description,(r.topics||[]).join(' '),(r.matchedQueries||[]).join(' ')].join(' ').toLowerCase();if(hay.indexOf(q)<0)return false;}
      return true;
    }).sort(function(a,b){
      if(state.sort==='stars')return b.stars-a.stars;
      if(state.sort==='forks')return b.forks-a.forks;
      if(state.sort==='updated')return String(b.updated_at).localeCompare(String(a.updated_at));
      return (b.score-a.score)||(b.stars-a.stars);
    });
  }
  function card(r){
    var topics=(r.topics||[]).slice(0,8).map(function(t){return '<span class="chip">'+esc(t)+'</span>';}).join('');
    var mq=(r.matchedQueries||[]).slice(0,4).map(function(t){return '<span class="chip">#'+esc(t)+'</span>';}).join('');
    return '<article class="card"><div class="row1"><span class="g '+r.grade+'">'+esc(r.grade)+'</span>'+
      '<span class="light '+r.licenseLight+'">'+esc(r.license||'无许可')+'</span>'+
      '<span class="score">评分 '+esc(r.score)+'</span></div>'+
      '<h3><a href="'+esc(r.url||'#')+'" target="_blank" rel="noopener noreferrer">'+esc(r.name)+'</a></h3>'+
      '<div class="owner">'+esc(r.owner)+' · <a href="'+esc(r.url||'#')+'" target="_blank" rel="noopener noreferrer" style="color:var(--dim)">GitHub</a></div>'+
      (r.description?'<p class="desc">'+esc(r.description)+'</p>':'')+
      (mq?'<div class="matched">命中：'+mq+'</div>':'')+
      (topics?'<div class="topics">'+topics+'</div>':'')+
      '<div class="meta"><span>★ <b>'+fmt(r.stars)+'</b></span><span>⑂ <b>'+fmt(r.forks)+'</b></span><span>⚠ <b>'+fmt(r.issues)+'</b></span>'+
      (r.language?'<span>● <b>'+esc(r.language)+'</b></span>':'')+'<span>更新 <b>'+day(r.updated_at)+'</b></span></div></article>';
  }
  function render(){
    var a=filt();
    document.getElementById('countLine').innerHTML='当前显示 <b>'+a.length+'</b> / '+DATA.repos.length+' 个仓库';
    var g=document.getElementById('grid');
    g.innerHTML=a.length?a.map(card).join(''):'<div class="empty">没有符合条件的仓库。</div>';
  }
  document.getElementById('q').addEventListener('input',function(e){state.q=e.target.value.trim();render();});
  document.getElementById('fGrade').addEventListener('change',function(e){state.grade=e.target.value;render();});
  document.getElementById('fLang').addEventListener('change',function(e){state.lang=e.target.value;render();});
  document.getElementById('fLic').addEventListener('change',function(e){state.lic=e.target.value;render();});
  document.getElementById('fSort').addEventListener('change',function(e){state.sort=e.target.value;render();});
  render();
})();
</script>
</body></html>`;
  return html.replace('__JSON__', json);
}

/* ---------------- 主流程 ---------------- */
async function main() {
  const startedAt = new Date();
  const report = {
    schema: 'open-radar-actions-report/v1',
    startedAt: startedAt.toISOString(),
    mode: FIXTURE ? 'fixture' : (DRY_RUN ? 'online-dry-run' : 'online'),
    dryRun: DRY_RUN,
    outDir: 'snapshot/',
    queries: [],
    redactionHits,
    rateLimit: null,
    errors: []
  };

  let rawRepos = [];
  const queryMeta = [];

  if (FIXTURE) {
    log('离线 fixture 模式：' + path.basename(FIXTURE));
    const fx = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    const list = Array.isArray(fx.repos) ? fx.repos : [];
    const byName = new Map();
    for (const r of list) {
      if (!r || !r.full_name) continue;
      const key = r.full_name.toLowerCase();
      if (!byName.has(key)) byName.set(key, { raw: r, matched: [] });
      // fixture 自身可能带 grade/score，保留为参考；后处理会重算
      byName.get(key).matched.push(r.grade ? ('fixture:' + r.grade) : 'fixture');
    }
    rawRepos = Array.from(byName.values());
    queryMeta.push({ tag: 'fixture', q: '(offline-fixture; no network request)', ok: true, total: list.length, got: list.length });
    report.source = fx.source || 'fixture';
    report.sourceFetchedAt = fx.fetchedAt || '';
  } else {
    const queries = DRY_RUN ? QUERIES.slice(0, 1) : QUERIES;
    const perPage = DRY_RUN ? 5 : LIMIT;
    let tokenPresent = !!process.env.GITHUB_TOKEN;
    log('在线模式：' + queries.length + ' 组查询，每组 ' + perPage + ' 条；GITHUB_TOKEN=' + (tokenPresent ? 'present' : 'absent(60/h 限额)'));
    for (const qdef of queries) {
      log('查询：' + qdef.tag + ' :: ' + qdef.q);
      const res = await fetchOneQuery(qdef.q, perPage);
      queryMeta.push({ tag: qdef.tag, q: qdef.q, ok: res.ok, status: res.status, total: res.total || 0, got: res.items ? res.items.length : 0, error: res.error || null, rateRemaining: res.rateRemaining || null });
      if (res.ok) {
        for (const item of res.items) {
          const key = (item.full_name || '').toLowerCase();
          const found = rawRepos.find((x) => x.raw.full_name.toLowerCase() === key);
          if (found) found.matched.push(qdef.tag);
          else rawRepos.push({ raw: item, matched: [qdef.tag] });
        }
        if (res.rateRemaining != null) report.rateLimit = { remaining: res.rateRemaining, reset: res.rateReset };
      } else {
        report.errors.push({ tag: qdef.tag, error: res.error });
        log('  失败：' + res.error);
      }
      if (!DRY_RUN) await sleep(SLEEP_BETWEEN_QUERIES_MS);
    }
  }

  /* 归一化 + 去重（在线按 full_name；fixture 已去重） */
  const seen = new Set();
  const repos = [];
  for (const entry of rawRepos) {
    const name = entry.raw.full_name;
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    repos.push(normalize(entry.raw, entry.matched));
  }
  repos.sort((a, b) => (b.score - a.score) || (b.stars - a.stars));
  const counts = recomputeCounts(repos);

  const now = new Date();
  const snap = {
    schema: 'open-radar-actions-snapshot/v1',
    generatedAt: now.toISOString(),
    generatedAtLocal: now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
    mode: report.mode,
    source: FIXTURE ? (report.source || 'local fixture') : 'GitHub Search API（公开元数据，Actions 定时采集）',
    sourceFetchedAt: report.sourceFetchedAt || '',
    notice: '只读公开快照；评分分级为可解释规则初判（v0.1-draft），待人工抽检；不含密钥、登录态或私有数据。',
    counts,
    queries: queryMeta,
    repos
  };
  // 让运行报告的来源字段与快照保持一致（在线模式原先漏填，导致 run-report.json 的 source 为空）
  report.source = snap.source;

  report.finishedAt = new Date().toISOString();
  report.elapsedMs = new Date(report.finishedAt) - startedAt;
  report.queries = queryMeta;
  report.counts = counts;
  report.repoCount = repos.length;
  report.redactionHits = redactionHits;

  log('完成：' + repos.length + ' 仓库；S/A/B=' + counts.S + '/' + counts.A + '/' + counts.B +
    '；许可灯=' + counts.green + '/' + counts.yellow + '/' + counts.red +
    '；脱敏命中=' + JSON.stringify(redactionHits) + '；耗时 ' + report.elapsedMs + 'ms');

  if (DRY_RUN && !FIXTURE) {
    log('DRY-RUN 在线冒烟：不写文件。前 3 条：');
    repos.slice(0, 3).forEach((r) => log('  [' + r.grade + ' ' + r.score + '] ' + r.full_name + ' ★' + r.stars + ' ' + (r.license || '无许可')));
    console.log(JSON.stringify({ ok: repos.length > 0, mode: report.mode, repoCount: repos.length, queries: queryMeta.length, errors: report.errors }, null, 2));
    process.exit(repos.length > 0 ? 0 : 1);
  }

  if (repos.length === 0) {
    log('未采集到任何仓库（可能全部查询失败或网络受限）；不覆盖旧快照，退出码 1 让 Actions 显红。');
    process.exit(1);
  }

  fs.mkdirSync(OUT, { recursive: true });
  const jsonPath = path.join(OUT, 'radar-snapshot.json');
  const htmlPath = path.join(OUT, 'index.html');
  const reportPath = path.join(OUT, 'run-report.json');
  const safeSnap = redactDeep(snap);
  const safeReport = redactDeep(report);
  fs.writeFileSync(jsonPath, JSON.stringify(safeSnap, null, 2), 'utf8');
  fs.writeFileSync(htmlPath, renderHtml(safeSnap), 'utf8');
  fs.writeFileSync(reportPath, JSON.stringify(safeReport, null, 2), 'utf8');
  const rel = (p) => path.relative(path.resolve(__dirname, '..'), p).replace(/\\/g, '/');
  log('写出：' + rel(jsonPath));
  log('写出：' + rel(htmlPath));
  log('写出：' + rel(reportPath));
  console.log(JSON.stringify({ ok: true, out: 'snapshot/', repoCount: repos.length, counts, files: [rel(jsonPath), rel(htmlPath), rel(reportPath)] }, null, 2));
}

main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
