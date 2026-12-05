// Adapted for Echo Whale's public preview on 2026-12-05. See MIT-LICENSE.txt.
// 读取现行结论表、快照和撤销记录，生成给 AI 使用的上下文。
// 现行表不可用时尝试校验快照。两种来源都须处理撤销记录。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { checkTemporal, parseConditions, factUid } from './temporal-check.mjs';

export const VERSION = 'facts-core 1.2.0 · 2026-11-03';
export const SCHEMA = 'facts-v2';

export const LIMITS = { maxChars: 3000, reserveChars: 200 };
export const VALID_SCOPES = ['全部', '群'];
export const VALID_STATUS = ['生效', '被替代', '作废'];
const FIELD_ORDER = ['状态', '生效', '记录', '源', '替代', '范围', '红线', '内容'];

// ---------------------------------------------------------------- 小工具

export function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex').toUpperCase();
}

// 本地日期。别用 toISOString().slice(0,10)：北京时间 0–8 点它给的是前一天，
// 当天的结论（比如 F-16/F-17）会被误判成「还没生效」——2026-10-24 04:11 实测踩到过一次。
export function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function normBody(s) {
  return String(s ?? '').replace(/^\uFEFF/, '').replace(/\r/g, '');
}

function splitFields(rest) {
  // 内容里可能含「|」，所以先定位 `内容=`，它前面的才按 ` | ` 切
  const at = rest.indexOf('内容=');
  if (at < 0) return { fields: null, content: null, meta: rest };
  const meta = rest.slice(0, at);
  const content = rest.slice(at + '内容='.length);
  const out = {};
  for (const seg of meta.split(' | ')) {
    const i = seg.indexOf('=');
    if (i < 0) continue;
    out[seg.slice(0, i).trim()] = seg.slice(i + 1).trim();
  }
  return { fields: out, content, meta };
}

// ---------------------------------------------------------------- 解析

export function parseV2(text) {
  const rows = [];
  const errors = [];
  const lines = normBody(text).split('\n');
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const m = t.match(/^- \[([^\]]+)\]\s+(.*)$/);
    if (!m) {
      errors.push({ code: 'parse-error', line: i + 1, detail: t.slice(0, 60) });
      return;
    }
    const id = m[1].trim();
    const { fields, content } = splitFields(m[2]);
    if (!fields || content === null) {
      errors.push({ code: 'parse-error', line: i + 1, id, detail: '缺 内容=' });
      return;
    }
    rows.push({
      id,
      status: fields['状态'] ?? '',
      effective: fields['生效'] ?? '',
      recorded: fields['记录'] ?? '',
      source: fields['源'] ?? '',
      replaces: fields['替代'] ?? '—',
      scope: fields['范围'] ?? '',
      redline: fields['红线'] ?? '',
      content,
      line: i + 1,
      raw: t,
    });
  });
  return { rows, errors };
}

// ---------------------------------------------------------------- 校验

// 2026-10-26 00:1x：dateOk 认「待补」了。
// recorded 记真实登记日、历史查不到就写「待补」、不许编日期；
// 原来只放过「待核」和空值，写「待补」直接判 bad-date，等于逼着人去编一个日期。
// 注意：待补 只表示日期没核到，不代表这条内容可信或已生效；非法日期照样拒（正则没松）。
const DATE_UNKNOWN = new Set(['待核', '待补']);

function dateOk(s) {
  if (DATE_UNKNOWN.has(s) || !s) return true;
  return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(s);
}

export function validateRows(rows, opts = {}) {
  const errors = [];
  const aliases = opts.aliases ?? {};
  const ids = new Set();
  const idCount = new Map();
  for (const r of rows) {
    idCount.set(r.id, (idCount.get(r.id) ?? 0) + 1);
  }
  for (const [id, n] of idCount) if (n > 1) errors.push({ code: 'dup-id', id, detail: `${n} 行` });
  for (const r of rows) {
    for (const f of FIELD_ORDER) {
      const key = { 状态: 'status', 生效: 'effective', 记录: 'recorded', 源: 'source', 替代: 'replaces', 范围: 'scope', 红线: 'redline', 内容: 'content' }[f];
      if (r[key] === undefined || r[key] === '') errors.push({ code: 'missing-field', id: r.id, field: f });
    }
    if (r.status && !VALID_STATUS.includes(r.status)) errors.push({ code: 'bad-status', id: r.id, detail: r.status });
    if (r.scope && !VALID_SCOPES.includes(r.scope)) errors.push({ code: 'bad-scope', id: r.id, detail: r.scope });
    if (r.redline && !['是', '否'].includes(r.redline)) errors.push({ code: 'bad-redline', id: r.id, detail: r.redline });
    if (!dateOk(r.effective)) errors.push({ code: 'bad-date', id: r.id, detail: r.effective });
    if (!dateOk(r.recorded)) errors.push({ code: 'bad-date', id: r.id, detail: r.recorded });
    if (r.replaces && r.replaces !== '—') {
      const target = aliases[r.replaces] ?? r.replaces;
      if (target === r.id) errors.push({ code: 'self-ref', id: r.id });
      else if (!rows.some((x) => x.id === target)) errors.push({ code: 'bad-ref', id: r.id, detail: r.replaces });
    }
  }
  ids.clear();

  // 环：沿 替代= 走，走回自己就是环
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const r of rows) {
    if (!r.replaces || r.replaces === '—') continue;
    const seen = new Set([r.id]);
    let cur = r.replaces;
    while (cur && cur !== '—') {
      const t = aliases[cur] ?? cur;
      if (seen.has(t)) {
        errors.push({ code: 'cycle', id: r.id, detail: [...seen, t].join(' → ') });
        break;
      }
      seen.add(t);
      const row = byId.get(t);
      cur = row?.replaces && row.replaces !== '—' ? row.replaces : '';
    }
  }
  return errors;
}

// ---------------------------------------------------------------- 撤销覆盖层

export function parseRevokes(text) {
  const rows = [];
  const invalid = [];
  const lines = normBody(text ?? '').split('\n');
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const m = t.match(/^-\s*(.*)$/);
    if (!m) return;
    const out = {};
    for (const seg of m[1].split(' | ')) {
      const j = seg.indexOf('=');
      if (j < 0) continue;
      out[seg.slice(0, j).trim()] = seg.slice(j + 1).trim();
    }
    const id = out['id'] || out['编号'];
    const required = [
      ['id', id],
      ['原话', out['原话']],
      ['撤回人', out['撤回人']],
      ['依据', out['依据']],
      ['消息', out['消息']],
    ];
    const missing = required.filter(([, value]) => !String(value ?? '').trim()).map(([key]) => key);
    if (missing.length) {
      invalid.push({ line: i + 1, raw: t, missing });
      return;
    }
    rows.push({ id, quote: out['原话'] ?? '', coord: out['坐标'] ?? '', at: out['时间'] ?? '', revokeTo: out['撤销到'] ?? '', line: i + 1 });
  });
  rows.invalid = invalid;
  return rows;
}

// 撤销记录 → 真正该撤掉哪些行（2026-10-26 14:3x 加的内容一路）。
// 以前只按 id 认。原表这条路上 id 是按行号现排的（F-01…），表里插一行就全体错位，
// 可能把不相干的那条撤掉。现在两头都认：
//   一、id 能对上 → 撤那行；记录里给了原话却和那行对不上，再按原话找一遍，找不到就照 id 撤、并在注入里点名；
//   二、id 对不上 → 按原话（内容）找，找到就撤（review.mjs 写的就是这种：id 记待定池编号，原话记表里那行）。
// 两路都落空的记进 unmatched，注入里点名，不静默丢。
export function resolveRevoked(rows, revokes = []) {
  const norm = (s) => String(s ?? '').replace(/\s+/g, '');
  const ids = new Set();
  const unmatched = [];
  const mismatched = [];
  const loose = [];      // 原话和 id 指的那行对不上、仍按 id 撤的
  const remapped = [];   // id 对不上、靠原话定位到别的行的
  for (const rev of revokes) {
    const id = String(rev.id ?? '').trim();
    const quote = norm(rev.quote);
    const byId = rows.find((r) => r.id === id);
    if (byId) {
      if (!quote || norm(byId.content).includes(quote) || quote.includes(norm(byId.content))) { ids.add(byId.id); continue; }
      const alt = rows.find((r) => norm(r.content) === quote)
        || (quote.length >= 12 ? rows.find((r) => norm(r.content).includes(quote)) : null);
      if (alt) { ids.add(alt.id); remapped.push(`${id}→${alt.id}`); continue; }
      mismatched.push(`${id}${rev.line ? `@${rev.line}` : ''}`);
      continue;
    }
    const alt = rows.find((r) => norm(r.content) === quote)
      || (quote.length >= 12 ? rows.find((r) => norm(r.content).includes(quote)) : null)
      || (quote.length >= 12 ? rows.find((r) => quote.includes(norm(r.content)) && norm(r.content).length >= 12) : null);
    if (alt) { ids.add(alt.id); continue; }
    unmatched.push(id || '(空 id)');
  }
  const notices = [];
  const few = (a) => `${a.slice(0, 4).join('、')}${a.length > 4 ? '…' : ''}`;
  if (unmatched.length) notices.push(`- 撤销记录：${unmatched.length} 条对不上表里的任何一行（${few(unmatched)}），未生效`);
  if (mismatched.length) notices.push(`- 撤销记录：${mismatched.length} 条 id 与原话错位，未撤销（${few(mismatched)}）`);
  if (loose.length) notices.push(`- 撤销记录：${loose.length} 条原话与那行对不上，仍按 id 撤（${few(loose)}）`);
  if (remapped.length) notices.push(`- 撤销记录：${remapped.length} 条按原话定位到别的行（${few(remapped)}）`);
  return { ids, unmatched, mismatched, loose, remapped, notices };
}

// ---------------------------------------------------------------- 生效集合（组 3）

function isEffective(r, today) {
  // 待核／待补＝生效日期不明，按「现行仍生效」处理，不误伤（S8 同口径：待补≠失效）。
  if (DATE_UNKNOWN.has(r.effective) || !r.effective) return true;
  return String(r.effective).slice(0, 10) <= today;
}

export function computeActive(rows, opts = {}) {
  const today = opts.today ?? localDay();
  const revoked = opts.revoked ?? new Set();
  const aliases = opts.aliases ?? {};
  const activeNow = rows.filter((r) => r.status === '生效' && isEffective(r, today));
  const activeIds = new Set(activeNow.map((r) => r.id));
  // 正向索引：谁替代了谁（只认已生效的替代行）
  const replacedBy = new Map();
  for (const r of activeNow) {
    if (!r.replaces || r.replaces === '—') continue;
    const target = aliases[r.replaces] ?? r.replaces;
    if (!activeIds.has(target)) continue;
    if (!replacedBy.has(target)) replacedBy.set(target, []);
    replacedBy.get(target).push(r.id);
  }
  const excluded = [];
  const active = [];
  for (const r of rows) {
    const rev = revoked.has(r.id);
    if (rev) { excluded.push({ id: r.id, reason: 'revoked' }); continue; }
    if (r.status !== '生效') { excluded.push({ id: r.id, reason: `status:${r.status}` }); continue; }
    if (!isEffective(r, today)) { excluded.push({ id: r.id, reason: 'not-effective', effective: r.effective }); continue; }
    if (replacedBy.has(r.id)) { excluded.push({ id: r.id, reason: `superseded-by:${replacedBy.get(r.id).join(',')}` }); continue; }
    active.push(r);
  }
  return { active, excluded, replacedBy };
}

// ---------------------------------------------------------------- 渲染（组 4）

export function renderInjection(active, opts = {}) {
  const maxChars = opts.maxChars ?? LIMITS.maxChars;
  const reserve = opts.reserveChars ?? LIMITS.reserveChars;
  const capacityAvail = maxChars - reserve;
  const notices = (opts.notices ?? []).slice();
  const kept = [];
  const deferred = [];
  let used = 0;
  for (const r of active) {
    const line = `- [${r.id}] ${r.content}`;
    const add = (kept.length ? 1 : 0) + line.length;
    if (used + add > capacityAvail) { deferred.push(r); continue; }
    kept.push(r);
    used += add;
  }
  const capacityLine = deferred.length ? `- 容量：${deferred.length} 条待入` : '- 容量：—';
  // 超限的已有条目要点名可见（复审第 3 条）：不注入 ≠ 消失，注入里给条数和 id，全文另落 _未注入.md
  if (deferred.length) {
    const shown = deferred.slice(0, 6).map((r) => r.id).join('、');
    const more = deferred.length > 6 ? `…等 ${deferred.length} 条` : '';
    notices.push(`- 结论表：预算超限，${deferred.length} 条未注入（${shown}${more}）`);
  }
  const head = notices.length ? notices.join('\n') : '';
  const body = kept.map((r) => `- [${r.id}] ${r.content}`).join('\n');
  const text = [head, body, capacityLine].filter(Boolean).join('\n');
  return {
    text,
    ids: kept.map((r) => r.id),
    deferredIds: deferred.map((r) => r.id),
    deferredRows: deferred.map((r) => ({ ...r, chars: `- [${r.id}] ${r.content}`.length })),
    bodyChars: body.length,
    totalChars: text.length,
    capacityLine,
    capacityAvail,
    overBudget: deferred.length > 0,
  };
}

// ---------------------------------------------------------------- 主入口：降级阶梯（组 2）

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

function snapshotParse(text) {
  // 第一行：`# snapshot hash=<hex> generated=<iso> chars=<n>`，其后是 v2 行
  const lines = normBody(text).split('\n');
  const head = lines.find((l) => l.trim().startsWith('# snapshot'));
  if (!head) return { ok: false, reason: 'snapshot-head-missing' };
  const hash = head.match(/hash=([0-9A-Fa-f]{64})/)?.[1]?.toUpperCase();
  const generated = head.match(/generated=([^\s]+)/)?.[1] ?? '';
  const body = lines.filter((l) => l.trim() && !l.trim().startsWith('#')).join('\n').trim();
  if (!hash) return { ok: false, reason: 'snapshot-hash-missing' };
  const actual = sha256(body);
  if (actual !== hash) return { ok: false, reason: 'snapshot-hash-mismatch', expected: hash, actual };
  return { ok: true, body, generated, hash };
}

// 超预算清单：loadFacts 渲染完顺手把未注入条目整理出来；给了 notInjectedPath 就落盘（同数据不重写）。
function notInjectedOf(rendered, today, opts) {
  const list = (rendered.deferredRows ?? []).map((r) => ({
    id: r.id, chars: r.chars, status: r.status, effective: r.effective,
    scope: r.scope, source: r.source, content: r.content,
  }));
  let written = null;
  if (list.length && opts.notInjectedPath) {
    written = writeNotInjected(opts.notInjectedPath, list, {
      today, maxChars: opts.maxChars, reserveChars: opts.reserveChars,
    });
  }
  return { list, written };
}

// ---------------------------------------------------------------- 时态校验接线（第三件）
function historyUids(raw) {
  const uids = new Set();
  for (const line of normBody(raw ?? '').split('\n')) {
    const t = line.trim();
    if (t.startsWith('- ')) {
      const uid = factUid(t.slice(2));
      if (uid) uids.add(uid);
    }
    for (const m of t.matchAll(/〔退出[：:][^〕]*?([0-9A-Fa-f]{12})〕/g)) uids.add(m[1].toUpperCase());
  }
  return uids;
}

function temporalInputs(opts) {
  const readJson = (p) => {
    const t = p ? readText(p) : null;
    if (t === null) return null;
    try { return JSON.parse(t); } catch { return null; }
  };
  const cText = opts.conditionsPath ? readText(opts.conditionsPath) : null;
  const conditions = cText === null
    ? { records: [], errors: [], missing: true }
    : { ...parseConditions(cText), missing: false };
  const idJson = opts.identityPath ? readJson(opts.identityPath) : null;
  const identity = idJson && idJson.facts
    ? { map: idJson.facts, missing: false }
    : { map: {}, missing: true };
  const hText = opts.historyPath ? readText(opts.historyPath) : null;
  const history = hText === null
    ? { uids: new Set(), missing: true }
    : { uids: historyUids(hText), missing: false };
  return { conditions, identity, history };
}

function temporalFor(rows, ctx) {
  const inputs = ctx.inputs ?? temporalInputs(ctx.opts ?? {});
  const rv = ctx.rv ?? {};
  return checkTemporal({
    rows,
    today: ctx.today,
    conditions: inputs.conditions,
    identity: inputs.identity,
    history: inputs.history,
    revokes: {
      unmatched: rv.unmatched ?? [],
      mismatched: rv.mismatched ?? [],
      invalid: ctx.revokeInvalid ?? 0,
      known: ctx.revokeKnown !== false,
    },
    notInjected: ctx.notInjected ?? 0,
    maxSummary: ctx.maxSummary,
  });
}

// 总长闸：renderInjection 只按正文预算装箱，notices 和容量行是外加的，
// 加起来可能超 maxChars。这里按「最终 text 总长」再收一次，最多三轮回退。
export function renderBounded(active, opts = {}) {
  const maxChars = opts.maxChars ?? LIMITS.maxChars;
  const reserveChars = opts.reserveChars ?? LIMITS.reserveChars;
  let budget = maxChars;
  let out = renderInjection(active, { ...opts, maxChars: budget });
  for (let i = 0; i < 3 && out.totalChars > maxChars; i++) {
    budget -= out.totalChars - maxChars;
    if (budget - reserveChars < 0) break;
    out = renderInjection(active, { ...opts, maxChars: budget });
  }
  return out;
}

function composeInjection(scoped, rows, ctx) {
  const { today, maxChars, reserveChars, opts } = ctx;
  const notices = [...(ctx.notices ?? [])];
  let temporal = null;
  let summaryAt = -1;
  if (opts.temporalPolicy) {
    const inputs = temporalInputs(opts);
    temporal = temporalFor(rows, {
      today, inputs, rv: ctx.rv, revokeInvalid: ctx.revokeInvalid,
      revokeKnown: ctx.revokeKnown, notInjected: 0, maxSummary: opts.temporalMaxSummary,
    });
    summaryAt = notices.length;
    notices.push(`- ${temporal.summary}`);
  }
  let rendered = renderBounded(scoped, { maxChars, reserveChars, notices });
  if (temporal && rendered.deferredIds.length) {
    // 未入数要进摘要，所以知道装箱结果后再算一遍（同一份 rows，纯内存）
    const inputs = temporalInputs(opts);
    temporal = temporalFor(rows, {
      today, inputs, rv: ctx.rv, revokeInvalid: ctx.revokeInvalid, revokeKnown: ctx.revokeKnown,
      notInjected: rendered.deferredIds.length, maxSummary: opts.temporalMaxSummary,
    });
    if (summaryAt >= 0) notices[summaryAt] = `- ${temporal.summary}`;
    rendered = renderBounded(scoped, { maxChars, reserveChars, notices });
  }
  if (temporal) temporal.blocked = opts.temporalPolicy === 'block' && temporal.counts.abnormal > 0;
  const ni = notInjectedOf(rendered, today, opts);
  return { rendered, ni, temporal };
}

function temporalBlockedResult(out, temporal, maxChars, reserveChars) {
  return {
    ...out,
    mode: 'temporal-blocked',
    degraded: 'blocked',
    readonly: true,
    text: '',
    ids: [],
    deferredIds: [],
    deferredRows: [],
    notInjected: [],
    notInjectedFile: null,
    bodyChars: 0,
    totalChars: 0,
    capacityLine: '',
    capacityAvail: maxChars - reserveChars,
    temporal,
    budget: { maxChars, reserveChars, available: maxChars - reserveChars },
  };
}

export function loadFacts(opts = {}) {
  const today = opts.today ?? localDay();
  const maxChars = opts.maxChars ?? LIMITS.maxChars;
  const reserveChars = opts.reserveChars ?? LIMITS.reserveChars;
  const scope = opts.scope ?? '全部';
  const paths = {
    v2: opts.v2Path,
    snapshot: opts.snapshotPath,
    revoke: opts.revokePath,
  };
  const base = {
    version: VERSION,
    scope,
    today,
    mode: 'none',
    degraded: null,
    readonly: false,
    notices: [],
    errors: [],
    aliases: {},
    revokeStatus: paths.revoke ? 'available' : 'unconfigured',
    revokeInvalid: [],
    revokes: [],
    rows: [],
    active: [],
    excluded: [],
  };

  // 撤销层先读：任何路径都要过它
  let revokes = [];
  const revokeNotes = [];
  if (paths.revoke) {
    const t = readText(paths.revoke);
    if (t !== null) {
      revokes = parseRevokes(t);
      base.revokeInvalid = revokes.invalid ?? [];
      if (base.revokeInvalid.length) {
        const lines = base.revokeInvalid.map((r) => r.line).join('、');
        revokeNotes.push(`- 撤销记录：${base.revokeInvalid.length} 条坏行未生效（第 ${lines} 行）`);
      }
    }
    // 2026-10-26 14:3x：文件被删以前等于静默「没有撤销」，现在告警可见——
    // 撤销记录丢了，撤销效力就是未知的，不能当没事。
    else {
      base.revokeStatus = 'unavailable';
      revokeNotes.push(`- 撤销记录：文件缺失或不可读（${paths.revoke}），本轮按「没有撤销」处理，撤销效力未知`);
    }
  }
  // 1) v2
  if (paths.v2) {
    const raw = readText(paths.v2);
    if (raw !== null) {
      const { rows, errors } = parseV2(raw);
      const verrs = validateRows(rows, { aliases: base.aliases });
      if (!errors.length && !verrs.length && rows.length) {
        const rv = resolveRevoked(rows, revokes);
        const { active, excluded } = computeActive(rows, { today, revoked: rv.ids, aliases: base.aliases });
        const scoped = active.filter((r) => r.scope === '全部' || r.scope === scope);
        const out = { ...base, mode: 'v2', rows, active: scoped, excluded, revokes, revokedApplied: rv.ids.size };
        const composed = composeInjection(scoped, rows, {
          today, maxChars, reserveChars, opts,
          notices: [...revokeNotes, ...rv.notices],
          rv, revokeInvalid: base.revokeInvalid.length, revokeKnown: base.revokeStatus !== 'unavailable',
        });
        const { rendered, ni, temporal } = composed;
        if (temporal?.blocked) return temporalBlockedResult(out, temporal, maxChars, reserveChars);
        return { ...out, ...rendered, temporal, notInjected: ni.list, notInjectedFile: ni.written, budget: { maxChars, reserveChars, available: rendered.capacityAvail } };
      }
      base.errors = [...errors, ...verrs];
      base.notices.push(`- 结论表：v2 校验不过（${[...errors, ...verrs].map((e) => e.code).slice(0, 3).join(',')}），走降级`);
    } else {
      base.errors.push({ code: 'v2-missing' });
      base.notices.push('- 结论表：v2 不存在，走降级');
    }
  } else {
    base.errors.push({ code: 'v2-missing' });
  }

  // 2) last-good 快照
  if (paths.snapshot) {
    const raw = readText(paths.snapshot);
    if (raw !== null) {
      const snap = snapshotParse(raw);
      if (snap.ok) {
        const { rows } = parseV2(snap.body);
        const rv = resolveRevoked(rows, revokes);
        const { active, excluded } = computeActive(rows, { today, revoked: rv.ids, aliases: base.aliases });
        const scoped = active.filter((r) => r.scope === '全部' || r.scope === scope);
        const removed = rv.ids.size;
        const notice = `- 结论表：降级（快照 ${snap.generated || '时间未知'}，已剔除 ${removed} 条撤销）`;
        const rendered = renderInjection(scoped, { maxChars, reserveChars, notices: [notice, ...revokeNotes, ...rv.notices] });
        const ni = notInjectedOf(rendered, today, opts);
        return {
          ...base,
          mode: 'snapshot',
          degraded: 'snapshot',
          snapshot: { hash: snap.hash, generated: snap.generated },
          rows,
          active: scoped,
          excluded,
          revokes,
          ...rendered,
          notInjected: ni.list,
          notInjectedFile: ni.written,
          budget: { maxChars, reserveChars, available: rendered.capacityAvail },
        };
      }
      base.notices.push(`- 结论表：快照不可用（${snap.reason}）`);
    }
  }

  const notice = '- 结论表：不可用（无可用的结论表或快照），未注入';
  const text = `${notice}\n- 容量：—`;
  return {
    ...base,
    mode: 'none',
    degraded: 'none',
    readonly: true,
    text,
    ids: [],
    deferredIds: [],
    deferredRows: [],
    notInjected: [],
    notInjectedFile: null,
    bodyChars: 0,
    totalChars: text.length,
    capacityLine: '- 容量：—',
    budget: { maxChars, reserveChars, available: maxChars - reserveChars },
  };
}

// ---------------------------------------------------------------- 完全重复合并（组 1）

export function normalizeForDup(content) {
  return String(content ?? '')
    .replace(/〔源(·推)?[：:][^〕]*〕/g, '')
    .replace(/\s+/g, '')
    .trim();
}

export function mergeExactDuplicates(rows) {
  const merges = [];
  const aliases = {};
  const out = [];
  const byKey = new Map();
  for (const r of rows) {
    const key = `${r.scope}\u0001${normalizeForDup(r.content)}`;
    const first = byKey.get(key);
    if (!first) {
      byKey.set(key, r);
      out.push({ ...r });
      continue;
    }
    // 主 id：记录时间早的；同刻取小 id
    const keep = String(first.recorded) <= String(r.recorded) ? first : r;
    const drop = keep === first ? r : first;
    if (keep === r) {
      const idx = out.findIndex((x) => x.id === first.id);
      out[idx] = { ...r };
      byKey.set(key, r);
    }
    const target = out.find((x) => x.id === keep.id);
    const srcs = [target.source, drop.source].join(';').split(';').map((s) => s.trim()).filter(Boolean);
    target.source = [...new Set(srcs)].join(';');
    aliases[drop.id] = keep.id;
    merges.push({
      keep: keep.id,
      drop: drop.id,
      sources: [keep.source, drop.source],
      beforeHash: sha256(`${keep.content}\u0001${drop.content}`),
      afterHash: sha256(target.content),
      at: new Date().toISOString(),
    });
  }
  return { rows: out, merges, aliases };
}

// ---------------------------------------------------------------- 候选判定（提交侧，不写生产）
// 复审第 1 条（2026-10-24 04:2x）：自动只留给「完全重复合并」，普通新条目一律进待核；
// 红线类即使完全重复也必须人工确认；「完全重复」至少同时比对 范围／状态／生效时间 三个字段。

export function evaluateCandidate(rows, cand, opts = {}) {
  const aliases = opts.aliases ?? {};
  const need = ['状态', '生效', '记录', '源', '替代', '范围', '红线', '内容'];
  for (const f of need) {
    const key = { 状态: 'status', 生效: 'effective', 记录: 'recorded', 源: 'source', 替代: 'replaces', 范围: 'scope', 红线: 'redline', 内容: 'content' }[f];
    if (!cand[key]) return { decision: 'reject', reason: `missing-field:${f}` };
  }
  if (!VALID_SCOPES.includes(cand.scope)) return { decision: 'reject', reason: 'bad-scope' };
  if (!VALID_STATUS.includes(cand.status)) return { decision: 'reject', reason: 'bad-status' };
  if (rows.some((r) => r.id === cand.id)) {
    return { decision: 'needs-human', reason: 'same-id-new-version', detail: '同 ID 新版本不能单独构成替代依据' };
  }
  const target = cand.replaces && cand.replaces !== '—' ? (aliases[cand.replaces] ?? cand.replaces) : null;
  if (target) {
    const old = rows.find((r) => r.id === target);
    if (!old) return { decision: 'reject', reason: 'bad-ref' };
    if (old.status !== '生效') return { decision: 'needs-human', reason: 'target-not-active' };
    if (cand.redline === '是' || old.redline === '是') {
      return { decision: 'needs-human', reason: 'redline', detail: '红线类要每次单独问' };
    }
    return { decision: 'needs-human', reason: 'semantic-replacement', detail: '结构合法，但两句是不是真替代关系只能人来判' };
  }
  // 完全重复：范围、状态、生效时间都相同，且内容（去掉出处后）逐字相同，才算同一件事
  const dup = rows.find((r) =>
    r.scope === cand.scope
    && String(r.status) === String(cand.status)
    && String(r.effective) === String(cand.effective)
    && normalizeForDup(r.content) === normalizeForDup(cand.content));
  if (dup) {
    if (cand.redline === '是' || dup.redline === '是') {
      return { decision: 'needs-human', reason: 'redline-duplicate', alias: dup.id, detail: '红线类完全重复也须人工确认' };
    }
    return { decision: 'auto-accept', reason: 'exact-duplicate', alias: dup.id };
  }
  if (cand.redline === '是') return { decision: 'needs-human', reason: 'redline' };
  return { decision: 'needs-human', reason: 'new-row', detail: '普通新条目不能自动接收，进待核' };
}

// ---------------------------------------------------------------- 写盘（只在隔离副本调用）

function writeFileDurable(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows 上目标被占用时 rename 会 EPERM/EEXIST，退回「先删再改名」；这个窗口由 journal 兜底
    fs.rmSync(file, { force: true });
    fs.renameSync(tmp, file);
  }
}

function renameIntoPlace(staged, target) {
  try {
    fs.renameSync(staged, target);
  } catch {
    fs.rmSync(target, { force: true });
    fs.renameSync(staged, target);
  }
}

export function writeV2Atomic(file, rows) {
  const body = renderV2(rows);
  writeFileDurable(file, body + '\n');
  return { chars: body.length, hash: sha256(body), lines: rows.length };
}

export function writeSnapshot(file, rows, generated = new Date().toISOString()) {
  const body = renderV2(rows);
  const head = `# snapshot hash=${sha256(body)} generated=${generated} chars=${body.length}`;
  writeFileDurable(file, head + '\n' + body + '\n');
  return { chars: body.length, hash: sha256(body) };
}

export function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
}

// 候选进待核：完整内容一行不截断（组 5 第 1 条）。返回写入的字数，便于回执。
export function writePending(file, cand, reason, at = new Date().toISOString()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = `- [${cand.id}] 时间=${at} | 原因=${reason} | 状态=${cand.status} | 生效=${cand.effective} | 记录=${cand.recorded} | 源=${cand.source} | 替代=${cand.replaces} | 范围=${cand.scope} | 红线=${cand.redline} | 内容=${cand.content}`;
  fs.appendFileSync(file, line + '\n', 'utf8');
  return { chars: line.length, line };
}

// 超预算时，已有有效条目写进「未注入」清单（复审第 3 条）：
// 不注入不等于消失，每条 id＋完整内容都要能重读；同一天同样的数据不重写，免得每轮 loadFacts 都动盘。
export function writeNotInjected(file, entries, opts = {}) {
  const reason = opts.reason ?? 'over-budget';
  const today = opts.today ?? localDay();
  const maxChars = opts.maxChars ?? LIMITS.maxChars;
  const reserveChars = opts.reserveChars ?? LIMITS.reserveChars;
  const body = entries.map((e) => `- [${e.id}] 原因=${reason} | 字数=${e.chars} | 状态=${e.status} | 生效=${e.effective} | 范围=${e.scope} | 源=${e.source} | 内容=${e.content}`).join('\n');
  const head = `# 未注入结论（${reason}）\n> 日期=${today} | 条数=${entries.length} | 预算=${maxChars}（正文上限 ${maxChars - reserveChars}）`;
  const text = head + '\n' + body + '\n';
  const changed = readText(file) !== text;
  if (changed) writeFileDurable(file, text);
  return { file, changed, count: entries.length, chars: body.length };
}

// ---------------------------------------------------------------- 原子提交（组 2 / 复审第 2 条）
// v2、快照、changes 三处各写各的会留下「v2 新、快照旧」的混合态。
// 做法：三份都先写 staging → 落 journal（恢复清单）→ 备份旧文件 → 逐个换入 → 标 committed → 清理。
// 任一步失败按 journal 回滚；进程半路死掉，下一个进程用 recoverCommit() 按同一份清单回滚。
function txid(at) {
  return 'tx-' + String(at).replace(/[^0-9]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex');
}

function cleanupTargets(targets) {
  for (const t of targets ?? []) {
    fs.rmSync(t.staged, { force: true });
    fs.rmSync(t.backup, { force: true });
  }
}

function rollbackFromJournal(journal, journalPath) {
  const problems = [];
  const restored = [];
  try {
    for (const t of [...(journal.targets ?? [])].reverse()) {
      const applied = !fs.existsSync(t.staged);
      if (!applied) continue;
      if (t.existed === undefined) { problems.push(`unknown-existed:${t.target}`); continue; }
      if (t.existed) {
        if (fs.existsSync(t.backup)) { fs.copyFileSync(t.backup, t.target); restored.push(t.target); }
        else problems.push(`backup-missing:${t.target}`);
      } else {
        fs.rmSync(t.target, { force: true });
        restored.push(t.target);
      }
    }
    cleanupTargets(journal.targets);
    if (journalPath) fs.rmSync(journalPath, { force: true });
    return { ok: problems.length === 0, restored, problems };
  } catch (e) {
    return { ok: false, restored, problems: [...problems, String(e.message)] };
  }
}

export function commitV2({ v2Path, snapshotPath, rows, changesPath, at = new Date().toISOString(), journalPath, fault }) {
  const id = txid(at);
  const jPath = journalPath ?? `${v2Path}.commit.journal`;
  const v2Body = renderV2(rows);
  const snapBody = v2Body;
  const targets = [{ kind: 'v2', target: v2Path, staged: `${v2Path}.staged-${id}`, backup: `${v2Path}.bak-${id}` }];
  if (snapshotPath) targets.push({ kind: 'snapshot', target: snapshotPath, staged: `${snapshotPath}.staged-${id}`, backup: `${snapshotPath}.bak-${id}` });
  let changesText = null;
  if (changesPath) {
    const old = readText(changesPath) ?? '';
    const line = JSON.stringify({
      type: 'commit', txid: id, at, chars: v2Body.length, hash: sha256(v2Body),
      ids: rows.map((r) => r.id), snapshotHash: snapshotPath ? sha256(snapBody) : null,
    }) + '\n';
    changesText = old + line;
    targets.push({ kind: 'changes', target: changesPath, staged: `${changesPath}.staged-${id}`, backup: `${changesPath}.bak-${id}` });
  }
  const journal = { txid: id, at, phase: 'prepared', targets, v2Path, snapshotPath, changesPath };
  const step = (name) => {
    if (fault === name || (typeof fault === 'function' && fault(name))) {
      const e = new Error(`injected-fault:${name}`);
      e.injected = name;
      throw e;
    }
  };
  const stagedText = (t) => (t.kind === 'v2' ? v2Body + '\n'
    : t.kind === 'snapshot' ? `# snapshot hash=${sha256(snapBody)} generated=${at} chars=${snapBody.length}\n${snapBody}\n`
      : changesText);

  try {
    // 1) 先写 staging，正式文件一个都不动
    for (const t of targets) {
      writeFileDurable(t.staged, stagedText(t));
      step(`stage-${t.kind}`);
    }
    // 2) 恢复清单先落盘；这份在，进程半路死也能回滚
    writeFileDurable(jPath, JSON.stringify(journal, null, 2));
    step('journal-prepared');
    // 3) 备份旧文件（existed 写进 journal，回滚时才知道该恢复还是该删）
    for (const t of targets) {
      t.existed = fs.existsSync(t.target);
      if (t.existed) fs.copyFileSync(t.target, t.backup);
    }
    journal.phase = 'backed-up';
    writeFileDurable(jPath, JSON.stringify(journal, null, 2));
    step('backup');
    // 4) 逐个换入
    for (const t of targets) {
      renameIntoPlace(t.staged, t.target);
      step(`apply-${t.kind}`);
    }
    // 5) 标 committed → 清理
    journal.phase = 'committed';
    writeFileDurable(jPath, JSON.stringify(journal, null, 2));
    step('mark-committed');
    cleanupTargets(targets);
    fs.rmSync(jPath, { force: true });
    return {
      txid: id, chars: v2Body.length, hash: sha256(v2Body), lines: rows.length,
      snapshot: snapshotPath ? { chars: snapBody.length, hash: sha256(snapBody) } : null,
      journalPath: jPath,
    };
  } catch (err) {
    const rb = rollbackFromJournal(journal, jPath);
    const e = new Error(`commit-failed:${err.injected ?? err.message}; rollback=${rb.ok ? 'ok' : 'failed'}`);
    e.cause = err;
    e.txid = id;
    e.rollback = rb;
    throw e;
  }
}

// 进程半路死掉后，下一次启动调这个：journal 在就按清单回滚；已 committed 只清理。
export function recoverCommit(journalPath) {
  const raw = readText(journalPath);
  if (raw === null) return { ok: true, action: 'none', reason: 'no-journal' };
  let j;
  try { j = JSON.parse(raw); } catch { return { ok: false, action: 'none', reason: 'journal-corrupt' }; }
  if (j.phase === 'committed') {
    cleanupTargets(j.targets);
    fs.rmSync(journalPath, { force: true });
    return { ok: true, action: 'cleanup', txid: j.txid };
  }
  const rb = rollbackFromJournal(j, journalPath);
  return { ok: rb.ok, action: 'rolled-back', txid: j.txid, restored: rb.restored, problems: rb.problems };
}

export function renderV2(rows) {
  return rows.map((r) => `- [${r.id}] 状态=${r.status} | 生效=${r.effective} | 记录=${r.recorded} | 源=${r.source} | 替代=${r.replaces} | 范围=${r.scope} | 红线=${r.redline} | 内容=${r.content}`).join('\n');
}

// 出处分类：给 provenance-check 用，三档 + 命令/示例
export function classifySource(marker) {
  if (/待补/.test(marker)) return 'unverified';
  if (!marker || /^[…\.\s]*$/.test(marker)) return 'placeholder';
  if (/命令|跑出的|实跑|输出|卷子/.test(marker) && !/\.jsonl:\d+/.test(marker) && !/事件卡/.test(marker)) return 'runtime';
  return 'direct';
}
