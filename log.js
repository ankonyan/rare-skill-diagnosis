(function (root) {
  'use strict';
  // 回答ログ（端末内）モジュール。設計: proposal-work/log-and-chatgpt.md §2
  // 途中経過とは別キー・別ライフサイクル。版をまたぐ固定キーに保存する。
  const KEY = 'assault-lily:rare-skill-quiz:2.0-beta.11:log:v2';
  const SCHEMA_VERSION = 2;
  const MAX_ENTRIES = 30;
  const MAX_BYTES = 1024 * 1024; // 1MB

  // cyrb53 を2本組み合わせた安定ハッシュ（重複保存防止用。暗号学的強度は不要）
  function stableHash(text) {
    let h1 = 0xdeadbeef ^ 0;
    let h2 = 0x41c6ce57 ^ 0;
    for (let i = 0, ch; i < text.length; i++) {
      ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  function makeLogId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    // 代替生成（端末・人を識別する恒常IDではない。回ごとのランダム値）
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.floor(Math.random() * 16);
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function emptyLog() {
    return { schema_version: SCHEMA_VERSION, entries: [] };
  }

  function loadLog(storage) {
    try {
      const raw = storage.getItem(KEY);
      if (!raw) return emptyLog();
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.schema_version !== SCHEMA_VERSION || !Array.isArray(parsed.entries)) return emptyLog();
      return parsed;
    } catch {
      return emptyLog();
    }
  }

  function serialize(log) {
    return JSON.stringify(log);
  }

  function byteSize(text) {
    return new TextEncoder().encode(text).length;
  }

  function usage(log) {
    const bytes = byteSize(serialize(log));
    return {
      count: log.entries.length,
      bytes,
      ratio: Math.max(log.entries.length / MAX_ENTRIES, bytes / MAX_BYTES),
    };
  }

  // 保存を試みる。戻り値: {status: 'added'|'duplicate'|'full'|'error', log?, entry?}
  // 上限到達時は古いものを勝手に消さず、新規保存だけを止める（設計 §2-5）。
  function addEntry(storage, entry) {
    try {
      const log = loadLog(storage);
      if (log.entries.some(e => e.answers_hash === entry.answers_hash)) {
        return { status: 'duplicate', log, entry: log.entries.find(e => e.answers_hash === entry.answers_hash) };
      }
      const next = { schema_version: SCHEMA_VERSION, entries: [...log.entries, entry] };
      if (next.entries.length > MAX_ENTRIES || byteSize(serialize(next)) > MAX_BYTES) {
        return { status: 'full', log };
      }
      storage.setItem(KEY, serialize(next));
      return { status: 'added', log: next, entry };
    } catch {
      return { status: 'error' };
    }
  }

  function removeEntry(storage, logId) {
    try {
      const log = loadLog(storage);
      const next = { schema_version: SCHEMA_VERSION, entries: log.entries.filter(e => e.log_id !== logId) };
      storage.setItem(KEY, serialize(next));
      return { status: 'removed', log: next };
    } catch {
      return { status: 'error' };
    }
  }

  function clearLog(storage) {
    try {
      storage.removeItem(KEY);
      return { status: 'cleared' };
    } catch {
      return { status: 'error' };
    }
  }

  function classifyKind(question, value, exceptionIds) {
    if (value == null) return 'skip';
    if (exceptionIds.includes(Array.isArray(value) ? value[0] : value)) return 'exception';
    if (Array.isArray(value)) return 'ranked';
    return 'single';
  }

  // 診断1回分からログエントリを構築する（設計 §2-2 のスキーマ）
  // ctx: {bank, answers, orders, diagnosis, startedAt, completedAt, perQuestionMs, perQuestionVisits}
  function buildEntry(ctx) {
    const { bank, answers, orders, diagnosis } = ctx;
    const exceptionIdsOf = q => q.options.filter(o => o.missing).map(o => o.id);
    const answersList = bank.questions.map(q => {
      const value = Object.hasOwn(answers, q.id) ? answers[q.id] : null;
      return {
        question_id: q.id,
        format: q.format,
        value: value == null ? null : (Array.isArray(value) ? [...value] : value),
        kind: classifyKind(q, value, exceptionIdsOf(q)),
      };
    });
    const canonical = {};
    for (const q of bank.questions) canonical[q.id] = Object.hasOwn(answers, q.id) ? answers[q.id] : null;
    const answersHash = stableHash(JSON.stringify({
      v: diagnosis.version, m: diagnosis.model, a: canonical,
    }));
    const perQuestionMs = ctx.perQuestionMs ?? {};
    const totalMs = Object.values(perQuestionMs).reduce((sum, ms) => sum + ms, 0);
    const completedAt = ctx.completedAt ?? new Date().toISOString();
    return {
      schema_version: SCHEMA_VERSION,
      log_id: makeLogId(),
      created_at: ctx.startedAt ?? completedAt,
      completed_at: completedAt,
      app: {
        quiz_version: diagnosis.version,
        source_bank_version: diagnosis.source_bank_version,
        model_id: diagnosis.model,
        question_count: bank.questions.length,
        screen_count: ctx.screenCount,
      },
      answers_hash: answersHash,
      duration: {
        total_ms: Math.round(ctx.elapsedMs ?? totalMs),
        per_question_ms: { ...perQuestionMs },
        per_question_visits: { ...(ctx.perQuestionVisits ?? {}) },
      },
      answers: answersList,
      orders: orders ? JSON.parse(JSON.stringify(orders)) : {},
      scores: {
        valid_count: diagnosis.valid_count,
        missing_counts_by_kind: { ...diagnosis.missing_counts },
        missing: diagnosis.missing,
        axes: diagnosis.axes,
        restricted_axes: diagnosis.restricted_axes,
        composites: diagnosis.composites,
        skills: diagnosis.skills,
        comparison_votes: diagnosis.comparison_votes,
        sd: { conditions: diagnosis.sd_conditions, status: diagnosis.sd_status, margin: diagnosis.sd_margin },
      },
      result: {
        skill_ids: [...diagnosis.result],
        provisional_candidates: [...diagnosis.provisional_candidates],
        confidence: diagnosis.confidence,
        is_awakened: diagnosis.sd_status === 'awakened',
        raw_top: diagnosis.raw_top,
        normal_top: diagnosis.normal_top,
        score_order: diagnosis.score_order,
        comparison_override: diagnosis.comparison_override,
        hold_reason: diagnosis.result.length ? null : diagnosis.confidence,
      },
    };
  }

  // 再採点用: エントリの answers を score() へそのまま再投入できるオブジェクトに戻す
  function answersToObject(entry) {
    const answers = {};
    for (const item of entry.answers) answers[item.question_id] = item.value == null ? null : item.value;
    return answers;
  }

  const api = {
    KEY, SCHEMA_VERSION, MAX_ENTRIES, MAX_BYTES,
    stableHash, makeLogId, loadLog, addEntry, removeEntry, clearLog,
    usage, buildEntry, answersToObject, classifyKind,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RareSkillLog = api;
})(globalThis);
