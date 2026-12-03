(function (root) {
  'use strict';
  const VERSION = '2.0-beta.11';
  const MODEL = 'D2';
  const RANK = 'rank';
  const sum = values => values.reduce((a, b) => a + b, 0);
  const clip = value => Math.max(0, Math.min(100, value));
  const pairKey = (a, b) => [a, b].sort().join('/');
  function weighted(values) {
    const observed = values.filter(([value]) => value !== null);
    return observed.length ? sum(observed.map(([value, weight]) => value * weight))
      / sum(observed.map(([, weight]) => weight)) : null;
  }

  function chooseNormal(order, rows, compare, rule, eps) {
    if (!order.length) return [];
    const gap = skill => rows[order[0]].S - rows[skill].S;
    const near = order.filter(skill => gap(skill) <= rule.ordinary_window + eps);
    const winners = near.filter(skill => near.every(other => other === skill
      || compare(skill, other) >= rule.min_net_margin));
    return winners.length ? winners : near.filter(skill => gap(skill) <= rule.tie_window + eps);
  }

  function createScorer(bank) {
    const cfg = bank.scoring;
    const rules = cfg.normal_candidate;
    const eps = cfg.axis_scoring.epsilon;
    const rankWeights = Object.values(cfg.axis_scoring.rank_weights);
    const codes = [...Object.keys(bank.axes), ...Object.keys(bank.composites)];
    const questions = new Map(bank.questions.map(q => [q.id, q]));
    const options = new Map(bank.questions.map(q => [q.id, new Map(q.options.map(o => [o.id, o]))]));
    const legalCache = new Map();
    const boundsCache = new Map();
    const capCache = new Map();

    const directBySkill = {};
    for (const [skill, config] of Object.entries(cfg.skills)) {
      const core = Object.entries(config.core_weights_percent);
      const required = [config.required_confirmed_composite, config.required_strong_support_code].filter(Boolean);
      if (!core.length || required.some(code => !Object.hasOwn(config.core_weights_percent, code))) {
        throw new Error('Invalid core configuration: ' + skill);
      }
      directBySkill[skill] = {};
      for (const [code, weight] of core) {
        const direct = cfg.axis_scoring.opportunities[code]?.direct_question_ids;
        const limit = cfg.core_question_restrictions[skill]?.[code];
        if (!codes.includes(code) || !Number.isFinite(weight) || weight <= 0 || !Array.isArray(direct)
          || [...direct, ...(limit ?? [])].some(id => !questions.has(id))) {
          throw new Error('Invalid core configuration: ' + skill + '/' + code);
        }
        const ids = [...new Set(direct.filter(id => !limit || limit.includes(id)))];
        if (!ids.length) throw new Error('Empty core opportunities: ' + skill + '/' + code);
        directBySkill[skill][code] = ids;
      }
    }

    function normalize(answers) {
      if (!answers || ![null, Object.prototype].includes(Object.getPrototypeOf(answers))) {
        throw new TypeError('Answers must be an object keyed by question ID');
      }
      for (const id of Object.keys(answers)) {
        if (!questions.has(id)) throw new TypeError('Unknown question: ' + id);
      }
      const responses = new Map();
      const missing = { skip: 0, NA: 0, EQ: 0, OTHER: 0 };
      const missingById = {};
      for (const [id, question] of questions) {
        const value = Object.hasOwn(answers, id) ? answers[id] : null;
        if (value === null) {
          missing.skip++;
          missingById[id] = 'skip';
          continue;
        }
        const ranks = typeof value === 'string' ? [value] : value;
        const rank = question.response_mode === RANK;
        if (!Array.isArray(ranks) || (!rank && Array.isArray(value))
          || ranks.length < 1 || ranks.length > (rank ? cfg.input.rank_max : 1)
          || new Set(ranks).size !== ranks.length || Array.from(ranks).some(o => !options.get(id).has(o))) {
          throw new TypeError(id + ': invalid answer');
        }
        const exception = ranks.find(o => options.get(id).get(o).missing);
        if (exception) {
          if (ranks.length !== 1) throw new TypeError(id + ': exception must be exclusive');
          missing[exception]++;
          missingById[id] = exception;
        } else responses.set(id, [...ranks]);
      }
      return { responses, missing, missingById };
    }

    const original = (id, option, code) => options.get(id).get(option).scores[code] ?? 0;
    const points = (id, ranks, code) => sum(ranks.map((o, i) => original(id, o, code) * rankWeights[i]));

    function legal(id, count) {
      const key = id + '/' + count;
      if (!legalCache.has(key)) {
        const ids = questions.get(id).options.filter(o => !o.missing).map(o => o.id);
        legalCache.set(key, count === 1 ? ids.map(a => [a])
          : ids.flatMap(a => ids.filter(b => b !== a).map(b => [a, b])));
      }
      return legalCache.get(key);
    }

    function bounds(id, count, code) {
      const key = [id, count, code].join('/');
      if (!boundsCache.has(key)) {
        const values = legal(id, count).map(ranks => points(id, ranks, code));
        const base = questions.get(id).response_mode === 'scale' ? 0 : sum(values) / values.length;
        boundsCache.set(key, [base, Math.max(...values), Math.min(...values)]);
      }
      return boundsCache.get(key);
    }

    function normalizeAxis(d, u, l) {
      if (u + l <= eps) return null;
      if (Math.abs(d) <= eps) return 50;
      const denominator = d > 0 ? u : l;
      if (denominator <= eps) throw new Error('Invalid axis denominator');
      const value = 50 + 50 * d / denominator;
      if (value < -eps || value > 100 + eps) throw new Error('Axis outside [0, 100]');
      return clip(value);
    }

    function axis(code, valid, restriction) {
      const direct = new Set(cfg.axis_scoring.opportunities[code].direct_question_ids
        .filter(id => !restriction || restriction.includes(id)));
      let d = 0, u = 0, l = 0, measuredDirect = 0;
      const hits = [], strong = [], measured = [];
      for (const [id, ranks] of valid) {
        if (restriction && !restriction.includes(id)) continue;
        const [base, high, low] = bounds(id, ranks.length, code);
        if (high - low > eps) {
          d += points(id, ranks, code) - base;
          u += high - base;
          l += base - low;
          measured.push(id);
        }
        if (!direct.has(id)) continue;
        measuredDirect++;
        const scale = questions.get(id).response_mode === 'scale';
        const strongHit = scale ? rules.strong_scale_ids.includes(ranks[0])
          : original(id, ranks[0], code) === rules.strong_relative_original_points;
        const hit = scale ? strongHit : ranks.some(o => original(id, o, code) >= rules.direct_relative_original_points_min);
        if (hit) hits.push(id);
        if (strongHit) strong.push(id);
      }
      return {
        D: d, U: u, L: l, T: normalizeAxis(d, u, l), scored_ids: measured,
        valid_direct: measuredDirect, total_direct: direct.size, ratio: direct.size ? measuredDirect / direct.size : 0,
        hits, strong_hits: strong, adequate: measuredDirect >= rules.min_valid_direct_opportunities_per_core_code
          && measuredDirect + eps >= rules.min_direct_opportunity_ratio * direct.size,
      };
    }

    function maximumCore(skill, core, valid) {
      if (core.length === 1) return 100;
      const signature = [...valid].map(([id, ranks]) => [id, ranks.length]);
      const key = JSON.stringify([bank.version, skill, signature]);
      if (capCache.has(key)) return capCache.get(key);
      const restriction = core.map(([code]) => cfg.core_question_restrictions[skill]?.[code]);
      const fixed = core.map(() => 0);
      const upper = [...fixed], lower = [...fixed], variable = [];
      for (const [id, count] of signature) {
        const allowed = restriction.map(ids => !ids || ids.includes(id));
        const ranges = core.map(([code], i) => allowed[i] ? bounds(id, count, code) : [0, 0, 0]);
        if (ranges.every(([, high, low]) => high - low <= eps)) continue;
        ranges.forEach(([base, high, low], i) => {
          upper[i] += high - base;
          lower[i] += base - low;
        });
        const vectors = new Map();
        for (const ranks of legal(id, count)) {
          const vector = core.map(([code], i) => allowed[i] ? points(id, ranks, code) - ranges[i][0] : 0);
          vectors.set(vector.join(','), vector);
        }
        // The normalized weighted score is monotonic in each component.
        const unique = [...vectors.values()];
        const frontier = unique.filter(a => !unique.some(b => b.every((v, i) => v >= a[i] - eps)
          && b.some((v, i) => v > a[i] + eps)));
        if (frontier.length > 1) variable.push(frontier);
        else frontier[0].forEach((v, i) => { fixed[i] += v; });
      }
      let best = -Infinity;
      function search(index, totals) {
        if (index === variable.length) {
          const value = weighted(core.map(([, weight], i) =>
            [normalizeAxis(totals[i], upper[i], lower[i]), weight]));
          if (value !== null) best = Math.max(best, value);
          return;
        }
        for (const vector of variable[index]) search(index + 1, totals.map((v, i) => v + vector[i]));
      }
      search(0, fixed);
      if (!Number.isFinite(best)) throw new Error('Missing core maximum');
      if (capCache.size >= 32768) capCache.delete(capCache.keys().next().value);
      capCache.set(key, best);
      return best;
    }

    function score(answers) {
      const { responses: valid, missingById } = normalize(answers);
      const axes = Object.fromEntries(codes.map(code => [code, axis(code, valid)]));
      const restricted = {}, composites = {}, rows = {};
      for (const code of ['J01', 'J02', 'ZLINK']) {
        const t = axes[code];
        const confirmed = t.hits.length >= rules.composite_confirmed_min_direct
          && t.strong_hits.length >= rules.composite_confirmed_min_first;
        composites[code] = !t.adequate ? 'insufficient' : confirmed ? 'confirmed' : t.hits.length ? 'provisional' : 'no_support';
      }
      for (const [skill, config] of Object.entries(cfg.skills)) {
        const core = Object.entries(config.core_weights_percent);
        const stats = Object.fromEntries(core.map(([code]) => {
          const ids = cfg.core_question_restrictions[skill]?.[code];
          if (!ids) return [code, axes[code]];
          const t = axis(code, valid, ids);
          restricted[skill + ':' + code] = t;
          return [code, t];
        }));
        const values = Object.values(stats);
        const hits = [...new Set(values.flatMap(t => t.hits))].sort();
        const strong = [...new Set(values.flatMap(t => t.strong_hits))].sort();
        const reasons = [];
        if (valid.size < rules.min_valid_answers) reasons.push('insufficient_answers');
        if (values.some(t => !t.adequate)) reasons.push('core_coverage');
        if (hits.length < rules.min_distinct_core_support_questions) reasons.push('core_support');
        if (strong.length < rules.min_distinct_strong_core_support_questions) reasons.push('strong_core_support');
        const required = config.required_strong_support_code;
        if (required && !stats[required].strong_hits.length) reasons.push('required_strong:' + required);
        const composite = config.required_confirmed_composite;
        if (composite && composites[composite] !== 'confirmed') reasons.push('unconfirmed:' + composite);
        const measurements = {};
        const union = new Set();
        for (const [code] of core) {
          const ids = directBySkill[skill][code].filter(id => valid.has(id));
          ids.forEach(id => union.add(id));
          const t = stats[code];
          measurements[code] = { n: ids.length, N: t.total_direct, ratio: t.ratio, valid_direct_ids: ids };
        }
        const rate = weighted(core.map(([code, weight]) => [stats[code].ratio, weight]));
        const measurement = [], support = reasons.filter(reason =>
          reason === 'core_support' || reason === 'strong_core_support' || reason.startsWith('required_strong:'));
        if (union.size < 3 || values.some(t => !t.valid_direct) || rate + eps < rules.min_direct_opportunity_ratio) {
          measurement.push('core_coverage');
        }
        let evidence = null;
        if (composite) {
          const t = stats[composite];
          const measured = t.valid_direct >= rules.min_valid_direct_opportunities_per_core_code;
          const enoughHits = t.hits.length >= rules.composite_confirmed_min_direct;
          const enoughStrong = t.strong_hits.length >= rules.composite_confirmed_min_first;
          evidence = { code: composite, n: t.valid_direct, N: t.total_direct, ratio: t.ratio,
            measurement_met: measured, support_met: enoughHits && enoughStrong, hits: t.hits, strong_hits: t.strong_hits };
          if (!measured) measurement.push('composite_coverage:' + composite);
          if (!enoughHits) support.push('composite_support:' + composite);
          if (!enoughStrong) support.push('composite_strong:' + composite);
        }
        const state = !union.size ? 'unmeasured' : support.length
          ? (measurement.length ? 'undetermined' : 'unsupported')
          : (measurement.length ? 'provisional' : 'confirmed');
        const exclusions = [...(valid.size < rules.min_valid_answers ? ['insufficient_answers'] : []), ...measurement, ...support];
        const eligible = state === 'confirmed' && valid.size >= rules.min_valid_answers;
        const K = weighted(core.map(([code, weight]) => [stats[code].T, weight]));
        const Kmax = eligible ? maximumCore(skill, core, valid) : null;
        let Kprime = K;
        if (eligible && K > 50) {
          if (Kmax <= 50 + eps || K > Kmax + eps) throw new Error('Invalid core maximum');
          Kprime = clip(50 + 50 * (K - 50) / (Kmax - 50));
        }
        const aux = Object.entries(config.aux_weights).map(([code, weight]) => [axes[code].T, weight]);
        const observed = sum(aux.filter(([value]) => value !== null).map(([, weight]) => weight));
        const H = observed + eps >= rules.min_aux_observed_weight_ratio * sum(aux.map(([, w]) => w)) ? weighted(aux) : null;
        const S = Kprime === null ? null : Kprime + 0.1 * Math.max(0, (H ?? Kprime) - Kprime);
        rows[skill] = {
          eligible, reasons: exclusions, exclusions, baseline_reasons: reasons, state,
          n: union.size, rate, measurement_met: !measurement.length, support_met: !support.length,
          core_measurements: measurements, required_composite_evidence: evidence, K, Kmax, Kprime, H, S, core_hits: hits, strong_core_hits: strong,
          core_coverage: Object.fromEntries(Object.entries(stats).map(([code, t]) => [code, t.ratio])),
        };
      }

      const comparisonVotes = Object.fromEntries(cfg.comparison.pairs.map(({ skills, question_ids }) => {
        const [a, b] = [...skills].sort();
        const votes = {};
        let margin = 0;
        for (const id of question_ids) {
          const vote = (valid.get(id) ?? []).map(o => options.get(id).get(o).comparison_skill)
            .find(tag => tag === a || tag === b);
          if (!vote) continue;
          votes[id] = vote;
          margin += vote === a ? 1 : -1;
        }
        return [pairKey(a, b), { margin_for_first: margin, votes }];
      }));
      const compare = (a, b) => (comparisonVotes[pairKey(a, b)]?.margin_for_first ?? 0) * (a < b ? 1 : -1);
      const order = Object.keys(rows).filter(s => rows[s].eligible)
        .sort((a, b) => rows[b].S - rows[a].S || (a < b ? -1 : 1));
      const raw = order[0] ?? null;
      const top = chooseNormal(order, rows, compare, cfg.comparison, eps);
      const override = top.length === 1 && top[0] !== raw;
      const special = cfg.special;
      const conditions = Object.fromEntries(Object.entries(special.conditions).map(([code, rule]) => {
        const hits = rule.first_any.filter(entry => {
          const [id, option] = entry.split('-');
          return valid.get(id)?.[0] === option;
        });
        return [code, hits.length >= rule.min_first
          && rule.scale_all.every(id => special.scale_support_ids.includes(valid.get(id)?.[0]))];
      }));
      const allMet = Object.values(conditions).every(Boolean);
      const margin = null;
      const awakened = valid.size >= special.min_valid_answers && allMet
        && top.some(id => special.compatible_normal_top_any_of.includes(id));
      const c = cfg.confidence;
      let confidence;
      if (awakened) confidence = 'special_awakened';
      else if (!top.length) confidence = valid.size < rules.min_valid_answers ? 'insufficient_answers' : 'insufficient_evidence';
      else if (top.length > 1) confidence = 'tie';
      else {
        const row = rows[top[0]];
        const runner = order.find(s => s !== top[0]);
        const clear = row.Kprime >= c.clear_core_gte - eps && runner && row.S - rows[runner].S >= c.clear_gap_gte - eps
          && Math.min(...Object.values(row.core_coverage)) >= c.clear_min_direct_opportunity_ratio - eps
          && row.strong_core_hits.length >= c.clear_min_distinct_strong_core_support && !override;
        confidence = clear ? 'clear' : row.Kprime < c.weak_core_lt - eps ? 'weak' : 'first';
      }
      const missingCounts = {};
      for (const reason of Object.values(missingById)) missingCounts[reason] = (missingCounts[reason] ?? 0) + 1;
      return {
        version: VERSION, source_bank_version: bank.version, model: MODEL,
        provisional_candidates: Object.keys(rows).filter(s => valid.size >= rules.min_valid_answers && rows[s].state === 'provisional'),
        answers, valid_count: valid.size, missing_counts: missingCounts,
        missing: missingById, axes, restricted_axes: restricted, composites, skills: rows,
        score_order: order, raw_top: raw, normal_top: top, comparison_override: override,
        comparison_votes: comparisonVotes, sd_conditions: conditions, sd_margin: margin,
        sd_status: awakened ? 'awakened' : allMet ? 'special_hold' : 'conditions_incomplete',
        result: awakened ? [special.skill_id] : top, confidence,
      };
    }

    return { normalize, score };
  }

  const api = { VERSION, MODEL, RANK, createScorer, chooseNormal };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RareSkillScoring = api;
})(globalThis);
