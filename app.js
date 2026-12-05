(function () {
  'use strict';
  const app = document.querySelector('#app');
  const storageButton = document.querySelector('#storage');
  const bank = globalThis.RareSkillBank;
  const scoredBank = globalThis.RareSkillScoredBank;
  const { VERSION, MODEL } = globalThis.RareSkillScoring;
  const config = scoredBank.scoring;
  const reviewMode = new URLSearchParams(globalThis.location?.search).get('review') === '1';
  const descriptions = globalThis.RareSkillDescriptions;
  const legacyStorageKey = 'assault-lily:rare-skill-quiz';
  const storageKey = legacyStorageKey + ':' + VERSION;
  const SHARE_URL = 'https://ankonyan.github.io/rare-skill-diagnosis/';
  const FORM_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSeKQcZRsGJI8rZfbFpFSv-HrZuaSi8ru6CS9Tnc51PySn9bNA/viewform';
  const shareCards = globalThis.RareSkillShareCards || {};
  let shareNote = '';
  const total = bank?.questions.length;
  const screens = globalThis.RareSkillDisplay.screens;
  const screenCount = screens.length;
  const byId = new Map(bank.questions.map(q => [q.id, q]));
  const screenIndex = new Map(screens.flatMap((ids, i) => ids.map(id => [id, i])));
  const DEMO_ANSWERS = Object.fromEntries(
    'C D C D C D C C C D C C E AE A BF DA D A B AC B DC B F A B CA D D C C C C C C C C'
      .split(' ').map((value, i) => [bank.questions[i].id, value.length === 2 ? [...value] : value]));
  const labels = {
    clear: '明確な適性', first: '第一候補', weak: '最も近い候補（適性の根拠は弱め）',
    tie: '同等候補', insufficient_answers: '判定保留', insufficient_evidence: '判定保留', special_awakened: '特殊覚醒',
  };
  const missingLabels = { skip: 'スキップ', NA: '分からない', EQ: '同程度', OTHER: '近い選択肢なし・判断不能' };
  let scorer;
  let state;
  let page = 'start';
  let editing = false;
  let saveEnabled = true;
  let saved = false;
  let storageNote = '';
  let error = '';
  let confirmSkip = null;
  // --- 回答ログ ---
  const Log = globalThis.RareSkillLog;
  let logNote = '';
  let lastLogStatus = null; // 'added' | 'duplicate' | 'full' | 'error'
  let lastEntryId = null;
  let latestEntry = null;
  let pendingDelete = null; // {kind: 'one'|'all', id?}
  let pendingRestart = false; // 「最初から」の2段階確認が武装中か
  let pendingDiscard = false; // フッターの保存データ削除の2段階確認が武装中か
  let discardTimer = null;
  const DISCARD_ARM_MS = 10000;
  const DISCARD_ARMED_NOTE = 'もう一度押すと、この端末に保存した回答を削除します。';
  let rescorePanel = null; // {id, ok, ...}
  let downloadFallback = '';
  let jsonPanel = null; // {key, text, copyNote} 「JSONを表示してコピー」の表示中パネル
  let demoMode = false; // テスト用デモ表示（?demo=1 / #demo）かどうか
  let demoEntry = null; // デモ表示専用のメモリ上エントリ（履歴には保存しない）
  let shownAt = null;
  let shownIds = null;

  function trackLeave() {
    if (shownIds && shownAt != null) {
      const elapsed = Math.max(0, Math.round(performance.now() - shownAt));
      state.timing.elapsed_ms = (state.timing.elapsed_ms ?? 0) + elapsed;
      if (shownIds.length === 1) {
        const id = shownIds[0];
        state.timing.per_question_ms[id] = (state.timing.per_question_ms[id] ?? 0) + elapsed;
      }
    }
    shownIds = shownAt = null;
  }

  function trackEnter() {
    shownIds = screens[state.index];
    shownAt = performance.now();
    for (const id of shownIds) {
      state.timing.per_question_visits[id] = (state.timing.per_question_visits[id] ?? 0) + 1;
    }
  }

  function h(tag, attributes = {}, ...children) {
    const element = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) {
      if (key === 'class') element.className = value;
      else if (key === 'onClick') element.addEventListener('click', value);
      else if (value !== false) element.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child != null && child !== false) element.append(child);
    }
    return element;
  }

  const button = (label, onClick, attributes = {}) =>
    h('button', { type: 'button', class: 'button', ...attributes, onClick }, label);
  const heading = text => h('h1', { tabindex: '-1', id: 'page-heading' }, text);
  const actions = (...children) => h('div', { class: 'actions' }, children);
  const exceptions = q => q.options.filter(o => o.missing).map(o => o.id);
  const makeOrder = q => q.options.map(o => o.id);
  const validOrder = (q, order) => Array.isArray(order) && order.length === q.options.length
    && q.options.every((o, i) => o.id === order[i]);

  // テスト用デモ表示の判定。埋め込み環境ではクエリが iframe に渡らないことがあるため、
  // クエリ（?demo=1）とハッシュ（#demo）の両方を見る。どちらにも無ければ通常フロー。
  function detectDemoMode() {
    try {
      const loc = (typeof location !== 'undefined' && location)
        || (typeof window !== 'undefined' && window.location) || null;
      if (!loc) return false;
      const hasDemo = params => {
        try { return new URLSearchParams(params || '').has('demo'); } catch { return false; }
      };
      if (hasDemo(loc.search)) return true;
      const hash = String(loc.hash || '').replace(/^#/, '');
      if (hasDemo(hash)) return true;
      // ハッシュルーティング形式（#/path?demo=1）でも拾えるよう '?' 以降も見る
      const q = hash.indexOf('?');
      return q >= 0 && hasDemo(hash.slice(q));
    } catch { return false; }
  }

  // デモ表示専用のメモリ上の状態。本物の保存データは読みも書きもしない
  function buildDemoState() {
    return {
      version: VERSION, model: MODEL, page: 'result',
      index: screenCount - 1, reached: screenCount - 1, answers: { ...DEMO_ANSWERS },
      orders: Object.fromEntries(bank.questions.map(q => [q.id, q.options.map(o => o.id)])),
      started_at: null,
      timing: { per_question_ms: {}, per_question_visits: {} },
      logged_hash: null,
    };
  }

  function load() {
    let raw;
    try {
      raw = localStorage.getItem(storageKey);
    } catch {
      storageNote = 'このブラウザでは回答を端末に保存できません。';
      saveEnabled = false;
      return null;
    }
    if (!raw) return null;
    try {
      const record = JSON.parse(raw);
      if (record.version !== VERSION || record.model !== MODEL
        || !['question', 'review', 'result'].includes(record.page)
        || !Number.isInteger(record.index) || !Number.isInteger(record.reached)
        || (record.editing && (record.page !== 'question' || record.reached !== screenCount - 1))
        || record.index < 0 || record.index > record.reached || record.reached >= screenCount
        || (record.page !== 'question' && record.reached !== screenCount - 1)
        || !bank.questions.every(q => validOrder(q, record.orders?.[q.id]))) throw new Error();
      record.timing ??= { per_question_ms: {}, per_question_visits: {} };
      record.timing.per_question_ms ??= {};
      record.timing.per_question_visits ??= {};
      record.started_at ??= null;
      record.logged_hash ??= null;
      scorer.normalize(record.answers);
      if (screens.slice(record.reached + 1).flat().some(id => Object.hasOwn(record.answers, id))) throw new Error();
      saved = true;
      return record;
    } catch {
      storageNote = '保存されていた回答を読み込めませんでした。新しく診断を始められます。';
      saved = true;
      return null;
    }
  }

  function save() {
    // デモ表示中は本物の保存データを一切上書きしない（画面遷移してもメモリ上だけで完結させる）
    if (demoMode || !saveEnabled || !state || page === 'start') return;
    try {
      state.page = page;
      state.editing = editing;
      localStorage.setItem(storageKey, JSON.stringify(state));
      saved = true;
      storageNote = '';
    } catch {
      saveEnabled = false;
      storageNote = 'このブラウザでは回答を端末に保存できません。';
    }
  }

  function disarmDiscard() {
    pendingDiscard = false;
    if (discardTimer) { clearTimeout(discardTimer); discardTimer = null; }
    storageButton.textContent = 'この端末の保存データを削除';
    storageButton.className = 'subtle';
  }

  function discard() {
    // 埋め込み画面では window.confirm が出ないことがあるため、2段階ボタン式にする
    if (!pendingDiscard) {
      pendingDiscard = true;
      storageButton.textContent = '本当に削除する';
      storageButton.className = 'subtle danger';
      storageNote = DISCARD_ARMED_NOTE;
      if (discardTimer) clearTimeout(discardTimer);
      discardTimer = setTimeout(() => {
        if (storageNote === DISCARD_ARMED_NOTE) storageNote = '';
        disarmDiscard();
        render({ focus: false });
      }, DISCARD_ARM_MS);
      render({ focus: false });
      storageButton.focus();
      return;
    }
    disarmDiscard();
    try {
      localStorage.removeItem(storageKey);
      saved = false;
      saveEnabled = false;
      if (page === 'start') state = null;
      storageNote = '保存データを削除しました。この画面での回答保存は停止しています。';
    } catch {
      storageNote = '保存データを削除できませんでした。';
    }
    render({ focus: false });
    (storageButton.hidden ? document.querySelector('#page-heading') : storageButton)?.focus();
  }

  // 回答を保持したまま開始画面へ戻るボタン。回答は自動保存されているので消えない
  // （開始画面の「続きから」で再開できる）。データを消す「最初から」とは別物。
  // navigate('start') では save() が何もしないため、保存済みレコードの page は
  // question/review/result のまま残り、再読み込みしても再開できる。
  const toTopRow = () => h('div', { class: 'to-top' },
    button('トップへ戻る', () => navigate('start'), { class: 'subtle' }));

  // 「最初から」系ボタン。保存中の回答がある時は1回目で確認状態に武装し、2回目で実行する
  function restartActions(label) {
    if (pendingRestart) {
      return [button('本当に最初から診断する', start, { class: 'button danger' }),
        button('やめる', () => { pendingRestart = false; render({ focus: false }); })];
    }
    return button(label, start);
  }

  function start() {
    // 埋め込み画面では window.confirm が出ないことがあるため、2段階ボタン式にする
    if ((saved || state) && !pendingRestart) {
      pendingRestart = true;
      render({ focus: false });
      return;
    }
    pendingRestart = false;
    // デモ表示から明示的に診断を始めたら、通常フロー（保存・履歴あり）に戻す
    demoMode = false;
    demoEntry = null;
    state = {
      version: VERSION, model: MODEL, page: 'question',
      index: 0, reached: 0, answers: {}, orders: Object.fromEntries(bank.questions.map(q => [q.id, makeOrder(q)])),
      started_at: new Date().toISOString(),
      timing: { per_question_ms: {}, per_question_visits: {} },
      logged_hash: null,
    };
    lastLogStatus = null;
    lastEntryId = null;
    rescorePanel = null;
    editing = false;
    navigate('question');
  }

  function navigate(next) {
    trackLeave();
    if (next === 'start') save();
    page = next;
    error = '';
    confirmSkip = null;
    shareNote = '';
    jsonPanel = null;
    pendingRestart = false;
    if (next === 'question') trackEnter();
    save();
    render();
  }

  function setAnswer(id, value, buttonId) {
    state.answers[id] = value;
    error = '';
    confirmSkip = null;
    save();
    render({ focus: false });
    const control = document.getElementById(buttonId);
    (control && !control.disabled ? control : document.querySelector('#page-heading'))?.focus({ preventScroll: true });
  }

  function advance(skip) {
    const ids = screens[state.index];
    if (skip) {
      for (const id of ids) {
        if (ids.length === 1 || !Object.hasOwn(state.answers, id)) state.answers[id] = null;
      }
    }
    const pending = ids.filter(id => !Object.hasOwn(state.answers, id));
    if (pending.length) {
      confirmSkip = pending;
      render({ focus: false });
      document.querySelector('#skip-confirm')?.focus();
      return;
    }
    confirmSkip = null;
    if (editing || state.index === screenCount - 1) {
      editing = false;
      navigate('review');
      return;
    }
    state.index++;
    state.reached = Math.max(state.index, state.reached);
    navigate('question');
  }

  function startView() {
    const content = h('div', { class: 'start-copy' },
      h('div', { class: 'kicker' }, '非公式ファン診断'),
      h('h1', { id: 'page-heading', tabindex: '-1' }, 'アサルトリリィ', h('br'), 'レアスキル診断（β版）'),
      h('div', { class: 'intro' }, bank.respondent_intro.split('\n').map(p => h('p', {}, p))),
      h('details', {}, h('summary', {}, '回答方法'),
        h('ul', {}, Object.values(bank.respondent_instructions).map(s => h('li', {}, s)))),
      actions(state ? [
        button('続きから', () => navigate(state.page), { class: 'button primary' }),
        restartActions('最初から'),
      ] : button('診断を始める', start, { class: 'button primary' })),
      h('p', { class: 'storage-note' }, saveEnabled ? (state
        ? '回答の途中経過はこの端末のブラウザに保存されています。途中で閉じても、同じ端末・ブラウザで開き直せば続きから再開できます。'
        : '回答はこの端末のブラウザに自動保存されます。途中で閉じても、同じ端末・ブラウザで開き直せば続きから再開できます。') : ''),
      reviewMode ? historyPanel() : null,
      h('div', { class: 'changelog' },
        h('p', {}, '今後の開発方針'),
        h('ul', {},
          h('li', {}, '質問文・選択肢の改善'),
          h('li', {}, '診断結果の判定バランスの調整'))),
      h('div', { class: 'changelog' },
        h('p', {}, '更新履歴'),
        h('ul', {},
          h('li', {}, '2.0-beta.12：診断結果の表示方式を変更し、メインの結果を1種類で表示するようにしました。僅差の同点の場合は同等候補として併記します。'),
          h('li', {}, '2.0-beta.11',
            h('ul', {},
              h('li', {}, '判定アルゴリズムを見直し、回答をスキップした場合や、該当する選択肢がない場合の判定処理を改善しました。'),
              h('li', {}, '各レアスキルの特性をより適切に判定できるよう、質問・選択肢の見直しと追加を行いました。'),
              h('li', {}, '質問数を32問から38問に変更しました。'),
              h('li', {}, '5段階評価型の質問をまとめて表示し、回答画面数を32画面から22画面に削減しました。')),
            h('p', {}, '判定方法や質問内容の変更に伴い、以前とは異なる診断結果になる場合があります。'))),
        h('details', {}, h('summary', {}, '過去の更新履歴'),
          h('ul', {},
            h('li', {}, '2.0-beta.6：一部の質問文・選択肢の文面と、段階評価の選択肢の並び順を改善しました。'),
            h('li', {}, '2.0-beta.5：テスタメントに関する選択肢の文面を改善しました。'),
            h('li', {}, '2.0-beta.4：セイクリッドドミネーターの覚醒条件を調整しました。'),
            h('li', {}, '2.0-beta.3：Ver.2.0（全32問）のβ版を公開しました。')))),
    );
    return h('section', { class: 'start' }, content,
      h('div', { class: 'art', 'aria-hidden': 'true' },
        h('div', { class: 'emblem' }, Array.from({ length: 5 }, () => h('i', { class: 'petal' })),
          h('span', { class: 'core-star' }, '✦')),
        ['one', 'two', 'three', 'four'].map(s => h('i', { class: 'spark ' + s }))));
  }

  function scaleItem(q) {
    const current = state.answers[q.id];
    const promptId = 'prompt-' + q.id;
    return h('section', { class: 'scale-item', 'aria-labelledby': promptId },
      h('h2', { id: promptId, tabindex: '-1' }, q.id + '　' + q.prompt),
      h('div', { class: 'scale-options', role: 'group', 'aria-labelledby': promptId },
        q.options.map(option => {
          const id = q.id + '-' + option.id;
          return button(option.text, () => setAnswer(q.id, option.id, id),
            { id, class: 'choice', 'aria-pressed': String(current === option.id) });
        })));
  }

  function singleItem(q) {
    const ranked = q.response_mode === globalThis.RareSkillScoring.RANK;
    const current = state.answers[q.id];
    const selected = Array.isArray(current) ? current : current == null ? [] : [current];
    const usable = selected.filter(id => !exceptions(q).includes(id));
    const choice = (option, rank = 0) => {
      const { id, text, missing } = option;
      const controlId = (rank === 1 ? 'second-' : 'option-') + id;
      const active = selected[rank] === id;
      return button([
        h('span', { class: 'choice-state', 'aria-hidden': 'true' }, active ? '✓' : ''),
        h('span', { class: 'choice-label' }, text),
      ], () => {
        if (!ranked || missing) setAnswer(q.id, id, controlId);
        else if (rank === 1) setAnswer(q.id, active ? [usable[0]] : [usable[0], id], controlId);
        else setAnswer(q.id, usable[1] && usable[1] !== id ? [id, usable[1]] : [id], controlId);
      }, {
        id: controlId, class: 'choice', 'aria-pressed': String(active),
        disabled: rank === 1 && (!usable.length || usable[0] === id),
      });
    };
    const substantive = q.options.filter(o => !o.missing);
    return [
      h('p', { class: 'kicker' }, q.format),
      heading(q.prompt),
      ranked
        ? h('p', { class: 'hint hint-ranked', id: 'answer-hint' },
            h('strong', {}, 'この質問は2つまで選べます。'),
            '一番近いものを第一に、次に近いものがあれば第二にも選んでください（第二は選ばなくても大丈夫です）。')
        : h('p', { class: 'hint', id: 'answer-hint' }, '普段の自分に最も近いものを1つ選んでください。'),
      ranked ? h('h2', { id: 'first-rank' }, '第1希望') : null,
      h('div', { class: 'options', role: 'group', 'aria-labelledby': ranked ? 'first-rank' : 'page-heading',
        'aria-describedby': 'answer-hint' }, substantive.map(option => choice(option))),
      ranked && usable.length ? [
        h('h2', { id: 'second-rank' }, '第2希望（任意）'),
        h('div', { class: 'options', role: 'group', 'aria-labelledby': 'second-rank' },
          substantive.map(option => choice(option, 1))),
        usable.length === 2 ? h('div', { class: 'ranks' },
          button('第一と第二を入れ替える', () => setAnswer(q.id, [usable[1], usable[0]], 'swap'), { id: 'swap', class: 'subtle' }),
          button('第二を取り消す', () => setAnswer(q.id, [usable[0]], 'option-' + usable[0]), { class: 'subtle' })) : null,
      ] : null,
      h('div', { class: 'options exceptions', role: 'group', 'aria-label': '補足選択肢' },
        q.options.filter(o => o.missing).map(option => choice(option))),
    ];
  }

  function questionView() {
    const ids = screens[state.index];
    const grouped = ids.length > 1;
    const counts = scorer.normalize(state.answers);
    return h('section', { class: 'flow' },
      h('div', { class: 'progress-copy' },
        h('strong', {}, (state.index + 1) + ' / ' + screenCount + ' 画面'),
        h('span', {}, '回答済み ' + Object.values(state.answers).filter(v => v != null).length
          + ' / ' + total + ' 問（有効 ' + counts.responses.size + ' 問）')),
      h('progress', { max: screenCount, value: state.index + 1, 'aria-label': '現在の画面位置' }),
      h('div', { class: 'panel question' },
        grouped ? [
          heading(ids[0] + '～' + ids.at(-1) + '　段階評価'),
          h('p', { class: 'hint' }, bank.respondent_instructions.scale),
          ids.map(id => scaleItem(byId.get(id))),
        ] : singleItem(byId.get(ids[0])),
        confirmSkip ? h('div', { class: 'confirm-skip', id: 'skip-confirm', role: 'alert', tabindex: '-1' },
          h('p', {}, '未回答の質問があります（' + confirmSkip.join('・') + '）。スキップして進みますか？'),
          h('div', { class: 'actions' },
            button('スキップして進む', () => advance(true), { class: 'button primary' }),
            button('もどって回答する', () => { confirmSkip = null; render({ focus: false }); }))) : null,
        h('div', { class: 'actions question-nav' },
          button(editing ? '確認に戻る' : '戻る', () => {
            if (editing) {
              editing = false;
              navigate('review');
            } else {
              state.index--;
              navigate('question');
            }
          }, { disabled: !editing && state.index === 0 }),
          button(editing ? '確認へ' : state.index === screenCount - 1 ? '回答を確認' : '次へ',
            () => advance(false), { class: 'button primary' })),
        toTopRow()));
  }

  function reviewView() {
    const { responses, missing } = scorer.normalize(state.answers);
    return h('section', { class: 'flow panel' },
      h('p', { class: 'kicker' }, '全' + total + '問の提示が完了'),
      heading('回答を確認する'),
      h('dl', { class: 'stats' }, [
        ['回答済み', total - missing.skip], ['スキップ', missing.skip], ['有効回答', responses.size],
      ].map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, value + ' 問')))),
      h('p', { class: 'result-caption' }, ['NA', 'EQ', 'OTHER']
        .map(id => missingLabels[id] + ' ' + missing[id] + '問').join(' ／ ')),
      h('details', {}, h('summary', {}, '質問を選んで見直す'),
        h('ol', { class: 'review-list' }, bank.questions.map(q => {
          const answer = state.answers[q.id];
          const status = answer == null ? missingLabels.skip
            : [answer].flat().map(id => q.options.find(option => option.id === id).text).join(' ／ ');
          return h('li', {}, button(q.id + ' ' + status, () => {
            state.index = screenIndex.get(q.id);
            editing = true;
            navigate('question');
            document.getElementById('prompt-' + q.id)?.focus();
          }));
        }))),
      actions(button('最後の問題に戻る', () => {
        state.index = screenCount - 1;
        navigate('question');
      }), button('診断結果を見る', () => {
        try {
          scorer.normalize(state.answers);
          navigate('result');
        } catch (failure) {
          error = failure.message;
          render();
        }
      }, { class: 'button primary' })),
      error ? h('p', { class: 'error', role: 'alert' }, error) : null,
      toTopRow());
  }

  const skillName = id => descriptions[id]?.name ?? config.skills[id]?.name;
  const fit = (diagnosis, id) => diagnosis.skills[id].S.toFixed(config.result_policy.display_rounding_decimals) + ' / 100 点';

  function resultView() {
    const topUrl = new URL(location.href);
    topUrl.searchParams.delete('demo');
    topUrl.hash = '';
    const d = scorer.score(state.answers);
    maybeLog(d);
    const hold = !d.result.length;
    const provisionalOnly = hold && d.provisional_candidates.length > 0;
    const isAwakened = d.sd_status === 'awakened';
    const isTie = d.confidence === 'tie';
    const label = labels[d.confidence];
    const ids = d.result;
    // メイン表示は1種だけ（score_order 先頭）。同等候補の全データは ids に保持する
    // 完全同点のときは、集計で出にくいスキルをメインにする（表示上のタイブレーク）
    const RARITY_ORDER = ['BR', 'TE', 'LA', 'XE', 'PT', 'WO', 'Z', 'PH', 'RE', 'AM', 'UE', 'SH', 'CI', 'HA', 'HE', 'LT'];
    let mainId = ids.length ? (ids.includes(d.score_order[0]) ? d.score_order[0] : ids[0]) : null;
    let exactTie = false;
    if (isTie && ids.length > 1) {
      const topS = Math.max(...ids.map(id => d.skills[id].S));
      const exactTied = ids.filter(id => Math.abs(d.skills[id].S - topS) < 1e-9);
      if (exactTied.length > 1) {
        exactTie = true;
        exactTied.sort((a, b) => RARITY_ORDER.indexOf(a) - RARITY_ORDER.indexOf(b));
        mainId = exactTied[0];
      }
    }
    const mainIds = mainId ? [mainId] : [];
    const tieOthers = isTie ? ids.filter(id => id !== mainId) : [];
    const showScore = !isAwakened;
    const runners = !isTie && showScore && ids.length ? d.score_order.filter(id => !ids.includes(id)).slice(0, 2) : [];
    return h('section', { class: 'flow panel' },
      demoMode ? h('p', { class: 'notice' }, 'テスト表示（デモ回答の結果です）') : null,
      hold ? null : h('p', { class: 'kicker' }, label),
      heading(mainIds.length === 1 ? skillName(mainId) : provisionalOnly ? '暫定候補' : '判定保留'),
      h('p', { class: 'result-caption' }, '有効回答 ' + d.valid_count + ' / ' + total + ' 問'),
      provisionalOnly ? [
        h('p', { class: 'notice' }, '回答から関連する傾向は見られましたが、判定に必要な測定が不足しているため、覚醒するレアスキルは確定できません。'),
        h('ul', {}, d.provisional_candidates.map(id => h('li', {}, skillName(id)))),
      ] : hold ? h('p', { class: 'notice' }, d.confidence === 'insufficient_answers'
        ? '有効回答が不足しています。判定には ' + config.normal_candidate.min_valid_answers + ' 問以上の有効回答が必要です。'
        : '今回の回答では候補を確定するための根拠が十分に揃いませんでした。気になる質問があれば、回答確認から見直せます。') : null,
      mainIds.length ? h('div', { class: 'result-cards' }, mainIds.map(id => {
        const description = descriptions[id];
        return h('article', { class: 'result-card' },
          h('h2', {}, mainIds.length > 1 ? skillName(id) : '診断上の傾向'),
          h('p', { class: 'tendency' }, description.heading),
          // body 内の空行は段落区切りとして描画する（区切りのない文は従来どおり <p> 1つ）
          description.body.split(/\n{2,}/).map(paragraph => h('p', {}, paragraph)),
          showScore ? h('p', { class: 'fit' }, '適合度 ' + fit(d, id)) : null);
      })) : null,
      runners.length ? h('section', { class: 'runner' },
        h('h2', {}, '次点候補'),
        h('ul', {}, runners.map(id => h('li', {}, skillName(id) + '　' + fit(d, id))))) : null,
      tieOthers.length ? h('section', { class: 'runner' },
        h('h2', {}, '同等候補'),
        h('ul', {}, tieOthers.map(id => h('li', {}, skillName(id) + '　' + fit(d, id))))) : null,
      showScore && d.comparison_override ? h('p', { class: 'notice' }, '候補の点差が小さいため、回答で優先した行動の違いをもとに判定しました。') : null,
      actions(button('回答を見直す', () => navigate('review')), restartActions('もう一度診断する')),
      sharePanel(mainIds, isAwakened, exactTie), surveyPanel(ids), reviewMode ? resultLogPanel() : null,
      h('div', { class: 'to-top' },
        h('a', { class: 'subtle', href: topUrl.href, onClick: event => {
          if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          navigate('start');
        } }, 'トップへ戻る')));
  }

  // --- 結果の共有（カード画像の保存・Xシェア） ---
  function shareText(names) {
    return 'レアスキル診断の結果は【' + names + '】でした！\n\n' + SHARE_URL + '\n\n#レアスキル診断';
  }

  // アウトライン版SVGを 1200×630 の PNG File 化する。失敗時は null（呼び出し側で代替導線に落とす）
  async function cardPngFile(cardId) {
    try {
      const svg = shareCards[cardId];
      if (!svg) return null;
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
      try {
        const img = new Image();
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
        const canvas = document.createElement('canvas');
        canvas.width = 1200; canvas.height = 630;
        canvas.getContext('2d').drawImage(img, 0, 0, 1200, 630);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        return blob ? new File([blob], 'rare-skill-' + cardId + '.png', { type: 'image/png' }) : null;
      } finally { URL.revokeObjectURL(url); }
    } catch { return null; }
  }

  function sharePanel(ids, isAwakened, exactTie) {
    if (!ids.length) return null;
    const cardId = isAwakened ? 'SD' : ids[0];
    const svg = shareCards[cardId];
    if (!svg) return null;
    const names = isAwakened ? skillName('SD') : ids.map(skillName).join('・');
    const preview = h('div', { class: 'share-card', 'data-skill': cardId });
    preview.innerHTML = svg;
    return h('section', { class: 'share' },
      h('h2', {}, '結果を共有する'),
      preview,
      exactTie && !isAwakened ? h('p', { class: 'storage-note' },
        '同等候補が他にもありますが、カードと投稿文はメイン結果「' + skillName(ids[0]) + '」のものを使います。') : null,
      actions(
        button('結果を画像で保存', async () => {
          const file = await cardPngFile(cardId);
          if (!file) {
            shareNote = '画像を作成できませんでした。カードのスクリーンショットでも代用できます。';
            render();
            return;
          }
          const url = URL.createObjectURL(file);
          const anchor = h('a', { href: url, download: file.name });
          document.body.append(anchor);
          anchor.click();
          anchor.remove();
          setTimeout(() => URL.revokeObjectURL(url), 4000);
          shareNote = '画像を保存しました。';
          render();
        }),
        h('a', { class: 'button', href: 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(shareText(names)), target: '_blank', rel: 'noopener noreferrer' }, 'Xでポストする')),
      h('p', { class: 'storage-note' }, 'Xに画像を付けてポストする場合は、先に「結果を画像で保存」で保存した画像を、投稿に添付してください。'),
      shareNote ? h('p', { class: 'storage-note', role: 'status' }, shareNote) : null);
  }

  // --- 回答ログ: 保存 ---
  function maybeLog(d) {
    // デモ表示では履歴に保存せず、メモリ上のエントリだけを用意する（JSON表示・コピー・共有の動作確認用）
    if (demoMode) { prepareDemoEntry(d); return; }
    if (!Log || !state) return;
    try {
      const entry = Log.buildEntry({
        screenCount, elapsedMs: state.timing?.elapsed_ms, bank: scoredBank, answers: state.answers, orders: state.orders, diagnosis: d,
        startedAt: state.started_at ?? null,
        completedAt: new Date().toISOString(),
        perQuestionMs: state.timing?.per_question_ms ?? {},
        perQuestionVisits: state.timing?.per_question_visits ?? {},
      });
      latestEntry = entry;
      if (state.logged_hash === entry.answers_hash) {
        const found = Log.loadLog(localStorage).entries.find(e => e.answers_hash === entry.answers_hash);
        if (found) {
          lastLogStatus = 'duplicate';
          lastEntryId = found.log_id;
          return;
        }
      }
      const res = Log.addEntry(localStorage, entry);
      lastLogStatus = res.status;
      if (res.status === 'added' || res.status === 'duplicate') {
        state.logged_hash = entry.answers_hash;
        lastEntryId = res.status === 'added' ? entry.log_id : (res.entry?.log_id ?? null);
        save();
      }
    } catch {
      lastLogStatus = 'error';
    }
  }

  function prepareDemoEntry(d) {
    if (!Log || demoEntry) return;
    try {
      demoEntry = Log.buildEntry({
        screenCount, elapsedMs: state.timing?.elapsed_ms, bank: scoredBank, answers: state.answers, orders: state.orders, diagnosis: d,
        startedAt: null,
        completedAt: new Date().toISOString(),
        perQuestionMs: {},
        perQuestionVisits: {},
      });
    } catch {
      demoEntry = null;
    }
  }

  // --- βテストのアンケート導線（回答者向け） ---
  // 内部内訳を含む完全な診断ログはレビュー表示でのみ扱い、ここでは再採点に必要な
  // 回答だけを抜き出した軽量な記録を渡す。
  function surveyPanel(ids) {
    let entry = null;
    try {
      if (demoMode) entry = demoEntry;
      else if (Log) entry = Log.loadLog(localStorage).entries.find(x => x.log_id === lastEntryId) || latestEntry;
      else entry = latestEntry;
    } catch { entry = latestEntry; }
    const slim = {
      quiz: 'rare-skill-diagnosis',
      version: VERSION,
      question_count: total,
      screen_count: screenCount,
      result: ids,
      result_names: ids.map(skillName),
      answers: entry ? entry.answers : [],
    };
    return h('section', { class: 'history' },
      h('h2', {}, 'βテストにご協力ください'),
      h('p', { class: 'storage-note' }, 'いまはVer.2.0のβテスト中です。判定の改善のため、「回答記録を表示してコピー」から記録をコピーして、アンケートの欄に貼っていただけると大変助かります（任意です）。'),
      actions(
        button('回答記録を表示してコピー', () => showJSON('survey', slim)),
        h('a', { class: 'button', href: FORM_URL, target: '_blank', rel: 'noopener noreferrer' }, 'アンケートを開く（別タブで開きます）')),
      jsonPanelView('survey'));
  }

  function resultLogPanel() {
    if (demoMode) {
      if (!Log || !demoEntry) return null;
      const e = demoEntry;
      return h('section', { class: 'history' },
        h('h2', {}, '診断記録（テスト表示）'),
        h('p', { class: 'storage-note', role: 'status' }, 'テスト表示のため、この記録はこの端末の履歴には保存されていません。'),
        actions(
          button('今回の記録をJSONでダウンロード', () => downloadJSON(fileNameFor(e), e)),
          button('JSONを表示してコピー', () => showJSON('latest', e))),
        jsonPanelView('latest'));
    }
    if (!Log) return null;
    if (lastLogStatus === 'added' || lastLogStatus === 'duplicate') {
      return h('section', { class: 'history' },
        h('h2', {}, '診断履歴（この端末）'),
        h('p', { class: 'storage-note', role: 'status' }, '今回の診断記録をこの端末の履歴に保存しました。'),
        actions(
          button('今回の記録をJSONでダウンロード', () => {
            const e = Log.loadLog(localStorage).entries.find(x => x.log_id === lastEntryId);
            if (e) downloadJSON(fileNameFor(e), e);
          }),
          button('JSONを表示してコピー', () => {
            const e = Log.loadLog(localStorage).entries.find(x => x.log_id === lastEntryId);
            if (e) showJSON('latest', e);
          }),
          button('履歴を見る（開始画面）', () => navigate('start'))),
        jsonPanelView('latest'));
    }
    if (!latestEntry) return null;
    return h('section', { class: 'history' },
      h('h2', {}, '診断記録'),
      h('p', { class: 'storage-note', role: 'status' }, '今回の記録を履歴に保存できませんでした。'),
      actions(button('今回の記録をJSONでダウンロード', () => downloadJSON(fileNameFor(latestEntry), latestEntry)),
        button('JSONを表示してコピー', () => showJSON('latest', latestEntry))),
      jsonPanelView('latest'));
  }

  // --- 回答ログ: 履歴UI ---
  const fmtDate = iso => iso ? iso.slice(0, 10) + ' ' + iso.slice(11, 16) : '';
  const dateStamp = () => new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const fileNameFor = e => 'rare-skill-log_' + e.completed_at.slice(0, 10).replaceAll('-', '')
    + '-' + e.completed_at.slice(11, 16).replace(':', '') + '_' + e.log_id.slice(0, 8) + '.json';
  const entryTitle = e => (e.result.hold_reason || !e.result.skill_ids.length)
    ? '判定保留' : e.result.skill_ids.map(id => skillName(id)).join('・');
  const topSkills = (e, n = 3) => e.result.score_order.slice(0, n).map(id => [id, e.scores.skills[id]]);

  // 書き出し用に orders（選択肢の表示順）を除いた軽量コピーを返す（2026-12-02）。
  // 理由: フルJSONは約2万字あり、スマホのコピー/貼り付けが途中で切れる環境がある
  // （実測: Braveでちょうど20000字で切断）。orders は再採点に不要なため書き出し
  // からのみ除き、端末内の履歴データはそのまま保持する。
  function exportCopy(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj.entries)) return { ...obj, entries: obj.entries.map(exportCopy) };
    if (!('orders' in obj)) return obj;
    const { orders, ...rest } = obj;
    return { ...rest, orders_omitted: true };
  }

  function downloadJSON(name, obj) {
    // ダウンロードは完全版（orders含む）のまま。軽量化はコピー・共有経路のみ。
    const text = JSON.stringify(obj, null, 2);
    try {
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      downloadFallback = '';
    } catch {
      // 埋め込み環境でダウンロードが使えない場合のフォールバック（設計 §2-8）
      downloadFallback = text;
      render({ focus: false });
    }
  }

  // --- 回答ログ: JSONの表示・コピー（埋め込み/WebViewでダウンロードが保存に至らない環境向け） ---
  function showJSON(key, obj) {
    jsonPanel = { key, text: JSON.stringify(exportCopy(obj), null, 2), copyNote: '' };
    render({ focus: false });
  }

  function closeJSONPanel() {
    jsonPanel = null;
    render({ focus: false });
  }

  // パネルのテキストエリアを全選択する（手動コピーが可能な環境向けの補助導線）
  function selectJSONText() {
    try {
      const ta = document.getElementById('json-panel-text');
      if (!ta) return null;
      if (typeof ta.focus === 'function') ta.focus();
      if (typeof ta.select === 'function') ta.select();
      // iOS Safari は select() だけでは選択が確定しないことがあるため setSelectionRange も併用する
      if (typeof ta.setSelectionRange === 'function' && jsonPanel) {
        try { ta.setSelectionRange(0, jsonPanel.text.length); } catch { /* 選択できなくても表示はされている */ }
      }
      return ta;
    } catch { return null; }
  }

  function copyJSONPanel() {
    if (!jsonPanel) return;
    const text = jsonPanel.text;
    const finish = ok => {
      if (!jsonPanel) return;
      jsonPanel.copyNote = ok
        ? 'コピーしました。メモアプリやファイルに貼り付けて保存してください。'
        : '自動でコピーできませんでした。テキスト全体が選択されています。そのままコピーしてください（長押し→コピー、または Ctrl+C）。';
      render({ focus: false });
      // 再描画でテキストエリアが作り直されるため、選択は描画後に行う。
      // （以前は描画前の要素を選択していたので、注記と実際の選択状態が食い違っていた）
      if (!ok) selectJSONText();
    };
    // 1) 本命: タップのジェスチャ文脈が生きている間に、同期的に全選択→execCommand('copy') を試し、戻り値で成否を判定する。
    //    従来は非同期の clipboard API の結果を待ってから選択していたため、モバイルではジェスチャ文脈が切れて効かなかった。
    let ta = null;
    try { ta = document.getElementById('json-panel-text'); } catch { ta = null; }
    let restoreReadonly = false;
    if (ta) {
      try { if (typeof ta.focus === 'function') ta.focus(); } catch { /* noop */ }
      // iOS Safari は readonly の入力欄だと execCommand('copy') が失敗することがあるため、同期処理の中だけで一時的に外す
      // （フォーカスは readonly のまま先に当てているので、キーボードは出ない）
      try { if (ta.readOnly) { ta.readOnly = false; restoreReadonly = true; } } catch { /* noop */ }
    }
    selectJSONText();
    let copied = false;
    try {
      copied = typeof document.execCommand === 'function' && document.execCommand('copy') === true;
    } catch { copied = false; }
    if (restoreReadonly && ta) { try { ta.readOnly = true; } catch { /* noop */ } }
    if (copied) { finish(true); return; }
    // 2) Clipboard API（デスクトップ等で有効な経路）。失敗したら共有・手動の案内を出す
    try {
      const clip = typeof navigator !== 'undefined' ? navigator.clipboard : null;
      if (clip && typeof clip.writeText === 'function') {
        clip.writeText(text).then(() => finish(true), () => finish(false));
      } else {
        finish(false);
      }
    } catch {
      finish(false);
    }
  }

  // OSの共有シートへ送る。長押しメニューが出ない環境でも、メモアプリ等へ送れれば回収経路が確保できる
  function jsonPanelView(key) {
    if (!jsonPanel || jsonPanel.key !== key) return null;
    return h('div', { class: 'json-panel' },
      h('p', { class: 'storage-note' }, 'コピー用のJSONです。完全版はダウンロードできます。'),
      h('textarea', { class: 'json-fallback', id: 'json-panel-text', readonly: true, rows: '12', onClick: () => selectJSONText() }, jsonPanel.text),
      actions(
        button('コピー', copyJSONPanel),
        button('閉じる', closeJSONPanel)),
      jsonPanel.copyNote ? h('p', { class: 'storage-note', role: 'status' }, jsonPanel.copyNote) : null);
  }

  function rescoreEntry(e) {
    try {
      if (e.app.quiz_version !== VERSION) throw new Error('Incompatible quiz version');
      const d = scorer.score(Log.answersToObject(e));
      rescorePanel = {
        id: e.log_id, ok: true,
        savedTitle: entryTitle(e),
        savedTop: topSkills(e).map(([id, s]) => skillName(id) + ' ' + s.S.toFixed(config.result_policy.display_rounding_decimals)).join(' ／ '),
        savedSd: e.scores.sd.status,
        nowTitle: (!d.result.length) ? '判定保留' : d.result.map(id => skillName(id)).join('・'),
        nowTop: d.score_order.slice(0, 3)
          .map(id => skillName(id) + ' ' + d.skills[id].S.toFixed(config.result_policy.display_rounding_decimals)).join(' ／ '),
        nowSd: d.sd_status,
        sameModel: e.app.model_id === MODEL && e.app.quiz_version === VERSION,
      };
    } catch {
      rescorePanel = { id: e.log_id, ok: false, message: '再採点できませんでした（質問構成が異なる可能性があります）。' };
    }
    render({ focus: false });
  }

  function rescoreView(p) {
    if (!p.ok) return h('p', { class: 'notice', role: 'status' }, p.message);
    return h('div', { class: 'rescore' },
      h('p', {}, '保存時: ' + p.savedTitle + '（' + p.savedTop + ' ／ SD: ' + p.savedSd + '）'),
      h('p', {}, '現在　: ' + p.nowTitle + '（' + p.nowTop + ' ／ SD: ' + p.nowSd + '）'),
      p.sameModel ? h('p', { class: 'storage-note' }, '保存時と同じ版・同じ配点モデルのため、通常は結果が一致します。') : null);
  }

  function entryRow(e) {
    const sd = Object.entries(e.scores.sd.conditions).map(([k, v]) => k + (v ? '○' : '×')).join(' ');
    const armed = pendingDelete?.kind === 'one' && pendingDelete.id === e.log_id;
    // 再描画で details が閉じると、再採点結果や削除確認ボタンが見えなくなるため、
    // 操作中のエントリは開いた状態で再描画する
    const keepOpen = armed || (rescorePanel && rescorePanel.id === e.log_id)
      || (jsonPanel && jsonPanel.key === 'entry:' + e.log_id);
    return h('details', { class: 'history-entry', ...(keepOpen ? { open: true } : {}) },
      h('summary', {}, fmtDate(e.completed_at) + '　' + entryTitle(e)
        + '（' + (labels[e.result.confidence] ?? e.result.confidence) + '）'),
      h('p', {}, '上位: ' + topSkills(e).map(([id, s]) => skillName(id) + ' ' + s.S.toFixed(config.result_policy.display_rounding_decimals)).join(' ／ ')),
      h('p', {}, 'SD: ' + sd + '（' + e.scores.sd.status + '）'),
      h('p', {}, '有効回答 ' + e.scores.valid_count + ' 問 ／ 所要 ' + Math.round((e.duration.total_ms ?? 0) / 1000)
        + ' 秒 ／ 版 ' + e.app.quiz_version),
      actions(
        button('JSONダウンロード', () => downloadJSON(fileNameFor(e), e)),
        button('JSONを表示してコピー', () => showJSON('entry:' + e.log_id, e)),
        button('現在の版で再採点', () => rescoreEntry(e)),
        armed
          ? [button('本当に削除する', () => {
               Log.removeEntry(localStorage, e.log_id);
               pendingDelete = null;
               if (jsonPanel && jsonPanel.key === 'entry:' + e.log_id) jsonPanel = null;
               render({ focus: false });
             }, { class: 'button danger' }),
             button('やめる', () => { pendingDelete = null; render({ focus: false }); })]
          : button('この記録を削除', () => { pendingDelete = { kind: 'one', id: e.log_id }; render({ focus: false }); })),
      jsonPanelView('entry:' + e.log_id),
      rescorePanel && rescorePanel.id === e.log_id ? rescoreView(rescorePanel) : null);
  }

  function historyPanel() {
    if (!Log) return null;
    let log;
    try { log = Log.loadLog(localStorage); } catch { return null; }
    if (!log.entries.length && !downloadFallback) return null;
    const u = Log.usage(log);
    const armedAll = pendingDelete?.kind === 'all';
    const children = [
      h('h2', {}, 'これまでの診断履歴（この端末）'),
      h('p', { class: 'storage-note' }, '履歴はこのブラウザ・このURLでのみ保存されます。端末やURLが変わると引き継がれません。引き継ぎにはJSONダウンロードを使ってください。'),
      h('p', { class: 'storage-note' }, log.entries.length + ' 件 ／ 上限 ' + Log.MAX_ENTRIES + ' 件（容量 '
        + Math.round(u.bytes / 1024) + ' KB ／ ' + Math.round(Log.MAX_BYTES / 1024) + ' KB）'),
      (u.ratio >= 0.8 && log.entries.length)
        ? h('p', { class: 'notice', role: 'status' }, '履歴の残量が少なくなっています。ダウンロードしてから削除してください。') : null,
      actions(
        button('全件JSONダウンロード', () => downloadJSON('rare-skill-log_all_' + dateStamp() + '.json',
          { schema_version: Log.SCHEMA_VERSION, exported_at: new Date().toISOString(), entries: log.entries })),
        button('全件JSONを表示してコピー', () => showJSON('all',
          { schema_version: Log.SCHEMA_VERSION, exported_at: new Date().toISOString(), entries: log.entries })),
        armedAll
          ? [button('本当にすべて削除する', () => { Log.clearLog(localStorage); pendingDelete = null; jsonPanel = null; render({ focus: false }); }, { class: 'button danger' }),
             button('やめる', () => { pendingDelete = null; render({ focus: false }); })]
          : button('履歴をすべて削除', () => { pendingDelete = { kind: 'all' }; render({ focus: false }); })),
      jsonPanelView('all'),
      h('div', { class: 'history-list' },
        [...log.entries].sort((a, b) => (b.completed_at < a.completed_at ? -1 : 1)).map(e => entryRow(e))),
    ];
    if (downloadFallback) {
      children.push(h('div', {},
        h('p', { class: 'storage-note' }, 'ダウンロードが使えない環境のため、JSONをここに表示します。コピーして保存してください。'),
        h('textarea', { class: 'json-fallback', readonly: true, rows: '12' }, downloadFallback)));
    }
    return h('section', { class: 'history' }, children);
  }

  function render({ focus = true } = {}) {
    const view = { start: startView, question: questionView, review: reviewView, result: resultView }[page]();
    if (storageNote) view.append(h('p', { class: 'storage-note', role: 'status' }, storageNote));
    app.replaceChildren(view);
    storageButton.hidden = !saved;
    if (focus) {
      document.querySelector('#page-heading')?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }

  try {
    scorer = globalThis.RareSkillScoring.createScorer(scoredBank);
    document.querySelector('.edition').textContent = '試験版 ' + VERSION;
    demoMode = detectDemoMode();
    if (demoMode) {
      // デモ表示: 本物の保存データは読み込まず、デモ状態で結果画面を直接開く
      state = buildDemoState();
      page = 'result';
    } else {
      state = load();
      editing = state?.editing === true;
    }
    storageButton.addEventListener('click', discard);
    render({ focus: false });
  } catch (failure) {
    app.replaceChildren(h('p', { role: 'alert' }, '診断データを読み込めませんでした。フォルダー内のファイルが揃っているか確認してください。'));
    console.error(failure);
  }
})();
