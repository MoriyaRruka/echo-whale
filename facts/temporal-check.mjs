// Adapted for Echo Whale's public preview on 2026-12-05. See MIT-LICENSE.txt.
// 比对现行条目、历史、身份和撤销记录，返回异常、覆盖率与摘要。
// 缺少的元数据标为未配置。是否因异常中止由调用方决定。

import crypto from 'node:crypto';

export const VERSION = 'temporal-check 1.0.0 · 2026-11-03';

export const SUMMARY_MAX = 47;

export function sha256(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex').toUpperCase();
}

// 稳定号使用去掉来源标记和空白的正文计算。
export function factUid(content) {
  const body = String(content ?? '').replace(/〔源(·推)?[：:][^〕]*〕/g, '').replace(/\s+/g, '');
  return sha256(body).slice(0, 12);
}

// 一条结论在正表里的完整行（含 "- "）——条件绑定的是这一版正文＋出处，不是仅正文。
export function tableLineOf(content) {
  return `- ${content}`;
}

// ---------------------------------------------------------------- 条件账（第二件的落点）

export const CONDITION_HEAD = [
  '# 失效条件账（一条件一版本，只追加、不覆盖旧批准证据）',
  '# 一行一条：- [C-xx] 目标UID=… | 目标F=F-xx | 原文SHA=… | 条件版本=1 | 判定类=人工 | 状态=生效 | 条件=… | 批准人=… | 批准时间=… | 依据=… | 消息=… | 池条目=P-xx | 替代=— | 提交事务=…',
  '# 值里不许出现 | ，要写就换成全角｜。本文件不进每轮注入，只在每轮只读校验时读一遍。',
  '# 机器条件需要单独配置判定器。',
  '',
].join('\n');

export const CONDITION_STATUS = ['生效', '停用'];

// 池里那条条件草案用同一套字段名，批准时几乎原样搬过来。
export function parseConditions(text) {
  const records = [];
  const errors = [];
  String(text ?? '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n').forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const m = t.match(/^- \[([^\]]+)\]\s*(.*)$/);
    if (!m) { errors.push({ code: 'parse-error', line: i + 1, detail: t.slice(0, 60) }); return; }
    const f = {};
    for (const segment of m[2].split(' | ')) {
      const j = segment.indexOf('=');
      if (j < 0) continue;
      f[segment.slice(0, j).trim()] = segment.slice(j + 1).trim();
    }
    const missing = ['目标UID', '原文SHA', '判定类', '条件'].filter((k) => !f[k]);
    if (missing.length) { errors.push({ code: 'missing-field', line: i + 1, id: m[1].trim(), missing }); return; }
    if (!CONDITION_STATUS.includes(f['状态'] ?? '生效')) { errors.push({ code: 'bad-status', line: i + 1, id: m[1].trim(), detail: f['状态'] }); return; }
    records.push({
      id: m[1].trim(),
      targetUid: f['目标UID'],
      targetF: f['目标F'] ?? '',
      lineSha: f['原文SHA'],
      version: Number(f['条件版本'] ?? 1) || 1,
      kind: f['判定类'],
      status: f['状态'] ?? '生效',
      text: f['条件'],
      by: f['批准人'] ?? '',
      at: f['批准时间'] ?? '',
      basis: f['依据'] ?? '',
      msgId: f['消息'] ?? '',
      poolId: f['池条目'] ?? '',
      replaces: f['替代'] ?? '—',
      txid: f['提交事务'] ?? '',
      line: i + 1,
    });
  });
  return { records, errors };
}

export function renderCondition(rec) {
  const order = ['目标UID', '目标F', '原文SHA', '条件版本', '判定类', '状态', '条件', '批准人', '批准时间', '依据', '消息', '池条目', '替代', '提交事务'];
  const map = {
    目标UID: rec.targetUid,
    目标F: rec.targetF,
    原文SHA: rec.lineSha,
    条件版本: String(rec.version ?? 1),
    判定类: rec.kind,
    状态: rec.status ?? '生效',
    条件: rec.text,
    批准人: rec.by,
    批准时间: rec.at,
    依据: rec.basis,
    消息: rec.msgId,
    池条目: rec.poolId,
    替代: rec.replaces ?? '—',
    提交事务: rec.txid,
  };
  const segs = order.map((k) => (map[k] === undefined || map[k] === '' ? null : `${k}=${map[k]}`)).filter(Boolean);
  return `- [${rec.id}] ${segs.join(' | ')}`;
}

// 同一目标以最高版本为准；旧版本留着当批准证据，不删。
export function effectiveConditionByUid(records) {
  const byUid = new Map();
  for (const r of records) {
    const cur = byUid.get(r.targetUid);
    if (!cur || r.version >= cur.version) byUid.set(r.targetUid, r);
  }
  return byUid;
}

// ---------------------------------------------------------------- 三类检查

const LEVEL_ABNORMAL = '异常';
const LEVEL_PENDING = '待核';
const LEVEL_UNSET = '未配置';

// 完全重复判定：剥来源＋空白后逐字相同（跟 facts-core 的 normalizeForDup 同口径）。
function dupKey(content) {
  return String(content ?? '').replace(/〔源(·推)?[：:][^〕]*〕/g, '').replace(/\s+/g, '').trim();
}

export function checkTemporal(opts = {}) {
  const rows = opts.rows ?? [];
  const today = opts.today ?? '';
  const conditions = opts.conditions ?? { records: [], errors: [], missing: true };
  const identity = opts.identity ?? { map: {}, missing: true };
  const history = opts.history ?? { uids: new Set(), missing: true };
  const revokes = opts.revokes ?? { unmatched: [], mismatched: [], invalid: 0 };
  const notInjected = Number(opts.notInjected ?? 0);
  const maxSummary = Number(opts.maxSummary ?? SUMMARY_MAX);

  const findings = [];
  const add = (code, level, detail) => findings.push({ code, level, ...detail });

  // —— 一、过期／替代状态不一致
  for (const r of rows) {
    const uid = factUid(r.content);
    if (history.uids && history.uids.has(uid)) {
      add('exit-in-history', LEVEL_ABNORMAL, {
        id: r.id, uid, detail: '已登记退出（在历史表里），正表这一行还在，仍会注入',
      });
    }
  }
  if ((revokes.unmatched ?? []).length) {
    add('revoke-unmatched', LEVEL_ABNORMAL, { ids: revokes.unmatched.slice(0, 8), count: revokes.unmatched.length, detail: '撤销记录指不到表里任何一行' });
  }
  if ((revokes.mismatched ?? []).length) {
    add('revoke-mismatch', LEVEL_ABNORMAL, { ids: revokes.mismatched.slice(0, 8), count: revokes.mismatched.length, detail: '撤销记录 id 与原话错位，未撤销' });
  }
  if (Number(revokes.invalid ?? 0) > 0) {
    add('revoke-invalid', LEVEL_ABNORMAL, { count: revokes.invalid, detail: '撤销记录有坏行未生效' });
  }

  // —— 冲突：只报结构性的，不判语义（语义冲突没有完备判据，不许自造）
  const uidSeen = new Map();
  const contentSeen = new Map();
  for (const r of rows) {
    const uid = factUid(r.content);
    if (uidSeen.has(uid)) add('dup-uid', LEVEL_ABNORMAL, { id: r.id, other: uidSeen.get(uid), uid, detail: '同一稳定号指了两行' });
    else uidSeen.set(uid, r.id);
    const k = dupKey(r.content);
    if (k && contentSeen.has(k)) add('dup-content', LEVEL_ABNORMAL, { id: r.id, other: contentSeen.get(k), detail: '两行正文（去出处后）逐字相同' });
    else if (k) contentSeen.set(k, r.id);
  }

  // —— 身份：没绑上的只能报缺口，不能当「检查正常」
  // 2026-11-03：这两类按「一整类一条」汇总，不逐行刷——表里删掉一条就会让后面全体错一位，
  // 逐行报一次就是 29 条噪音、摘要也放不下。明细带前几个编号和条数，逐行清单留给调用方落 trace。
  if (identity.missing) {
    add('identity-missing', LEVEL_UNSET, { detail: '身份对照表不存在，稳定号未绑定' });
  } else {
    const unbound = [];
    const drifted = [];
    for (const r of rows) {
      const uid = factUid(r.content);
      const hit = identity.map?.[uid];
      if (!hit) unbound.push({ id: r.id, uid });
      else if (hit.order && hit.order !== r.id) drifted.push({ id: r.id, uid, registered: hit.order });
    }
    if (unbound.length) {
      add('identity-unbound', LEVEL_PENDING, {
        count: unbound.length,
        ids: unbound.map((x) => x.id),
        detail: `${unbound.length} 行没有稳定号登记`,
      });
    }
    if (drifted.length) {
      add('identity-drift', LEVEL_PENDING, {
        count: drifted.length,
        ids: drifted.map((x) => x.id),
        detail: `${drifted.length} 行登记的顺序号与本轮位置不一致（正表删过行就会整段往下错位）`,
        firstRegistered: drifted.slice(0, 3).map((x) => `${x.id}↔${x.registered}`),
      });
    }
  }

  // —— 三、失效条件命中
  if (conditions.missing) {
    add('conditions-missing', LEVEL_UNSET, { detail: '失效条件账不存在，无法检查已登记的条件' });
  }
  if ((conditions.errors ?? []).length) {
    add('conditions-bad-rows', LEVEL_UNSET, { count: conditions.errors.length, detail: '条件账有解析不了的行' });
  }
  const eff = effectiveConditionByUid(conditions.records ?? []);
  const checkedUids = new Set();
  for (const r of rows) {
    const uid = factUid(r.content);
    checkedUids.add(uid);
    const c = eff.get(uid);
    if (!c || c.status === '停用') continue;
    if (c.lineSha !== sha256(tableLineOf(r.content))) {
      add('condition-sha-drift', LEVEL_PENDING, { id: r.id, condition: c.id, detail: '条件绑的那版正文已变，要重新核绑定' });
      continue;
    }
    if (c.kind === '人工') {
      add('condition-human', LEVEL_PENDING, { id: r.id, condition: c.id, detail: '人工条件，需人复核它是否已不成立' });
    } else {
      add('condition-machine', LEVEL_UNSET, { id: r.id, condition: c.id, detail: '机器条件判定器未配置' });
    }
  }
  // 条件指向的行已经不在了 → 也是待核，不静默丢
  for (const [uid, c] of eff) {
    if (!checkedUids.has(uid) && c.status !== '停用') {
      add('condition-orphan', LEVEL_PENDING, { condition: c.id, uid, detail: '条件指的那一行不在正表里' });
    }
  }

  const counts = {
    abnormal: findings.filter((f) => f.level === LEVEL_ABNORMAL).length,
    pending: findings.filter((f) => f.level === LEVEL_PENDING).length,
    unset: findings.filter((f) => f.level === LEVEL_UNSET).length,
    notInjected,
  };

  // 摘要里点名的编号：先点异常、再点待核；人数按不同事实去重。
  const names = [];
  for (const f of findings) {
    if (f.level === LEVEL_UNSET) continue;
    if (f.id && !names.includes(f.id)) names.push(f.id);
  }

  const coverage = {
    rows: rows.length,
    identityBound: identity.missing ? 0 : rows.filter((r) => identity.map?.[factUid(r.content)]).length,
    conditionsConfigured: [...eff.values()].filter((c) => c.status !== '停用').length,
    historyKnown: !history.missing,
    revokesKnown: revokes.known !== false,
  };

  const built = buildSummary(counts, names, maxSummary);
  return {
    version: VERSION,
    today,
    findings,
    counts,
    coverage,
    summary: built.summary,
    summaryOverflow: built.overflow,
    detailKey: sha256(JSON.stringify(findings.map((f) => `${f.code}:${f.id ?? ''}:${f.uid ?? ''}`))).slice(0, 16),
  };
}

export function buildSummary(counts, names, maxSummary = SUMMARY_MAX) {
  const base = `校验：异常${counts.abnormal}，待核${counts.pending}`;
  const tail = `；未配${counts.unset}；未入${counts.notInjected}`;
  for (let n = Math.min(3, names.length); n >= 0; n--) {
    const seg = n ? `；${names.slice(0, n).join('/')}` : '';
    const text = base + seg + tail;
    if (text.length <= maxSummary) return { summary: text, overflow: false };
  }
  return { summary: '校验：未完成；摘要超限', overflow: true };
}
