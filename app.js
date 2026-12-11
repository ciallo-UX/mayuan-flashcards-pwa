(() => {
  'use strict';

  const STORAGE_KEY = 'hit_mayuan_2026_state_v1';
  const WEIGHTS_KEY = 'hit_mayuan_2026_weights_v1';
  const AI_CFG_KEY = 'hit_mayuan_2026_ai_v1';
  const PREFS_KEY = 'hit_mayuan_2026_prefs_v3';

  const DECK = window.MAYUAN_DECK || { cards: [], stats: {} };
  const ALL_CARDS = DECK.cards || [];
  const BASICS = window.MAYUAN_BASICS || [];

  const DEFAULT_WEIGHTS = { template: 1.0, subjective: 1.0, analysis: 1.0, multi: 1.0, single: 1.0 };
  const PRESET_WEIGHTS = {
    exam: { template: 1.0, subjective: 1.0, analysis: 1.0, multi: 1.0, single: 1.0 },
    subjective: { template: 1.5, subjective: 2.5, analysis: 2.0, multi: 0.5, single: 0.3 },
    objective: { template: 0.4, subjective: 0.4, analysis: 1.0, multi: 2.5, single: 1.8 },
  };
  const DECK_META = [
    { id: 'smart', name: '智能冲刺', desc: '全库按考试分值加权混排 · 默认背诵', wide: false },
    { id: 'template', name: '技巧模板', desc: '考情、答题公式与避坑清单 · 必先看', wide: false },
    { id: 'subjective', name: '核心主观', desc: '1–4章高频主观 · 默认进书写工作台', wide: false },
    { id: 'analysis', name: '辨析防坑', desc: '8分/题 · 先判对错再选核心理由', wide: false },
    { id: 'objective', name: '客观刷题（单选 / 多选）', desc: '434题（26秋训练 + 肖1000全量 + 模拟卷 · 导论+1–4章）· 答对自动过', wide: true },
  ];

  let state = loadJSON(STORAGE_KEY, {
    progress: {},
    today: { date: todayStr(), count: 0 },
    lastCut: null,
    mockCount: 0,
    basicsDone: {},
  });
  if (!state.basicsDone) state.basicsDone = {};
  let weights = { ...DEFAULT_WEIGHTS, ...loadJSON(WEIGHTS_KEY, {}) };
  const CF_TUNNEL_GRADE_URL = 'https://generation-ids-streaming-use.trycloudflare.com/api/grade';
  const DEFAULT_AI_ENDPOINT =
    location.protocol.startsWith('http') && !location.hostname.endsWith('github.io')
      ? '/api/grade'
      : CF_TUNNEL_GRADE_URL;
  let aiConfig = { endpoint: DEFAULT_AI_ENDPOINT, token: '', model: '', ...loadJSON(AI_CFG_KEY, {}) };
  if (!aiConfig.endpoint) aiConfig.endpoint = DEFAULT_AI_ENDPOINT;
  let prefs = { autoNextOnCorrect: true, clozeMode: false, ...loadJSON(PREFS_KEY, {}) };

  let activeView = 'home'; // home | study | mock
  let currentMode = 'smart';
  let currentChapter = 'all';
  let currentSource = 'all';
  let wrongOnly = false;
  let graderMode = 'outline';

  // 刷题页状态
  let historyStack = [];
  let recentSeen = [];
  let sessionStep = 0;
  const wrongAtStep = {};
  let currentCard = null;
  let workbenchOpen = false;
  let activeLayer = 'write';
  let pickedOptions = new Set();
  let objectiveSubmitted = false;
  let judgeSubmitted = false;
  let reasonSubmitted = false;
  let autoNextTimer = null;
  let manualExpandLock = false;
  let deferredInstallPrompt = null;

  // 70分模考状态
  let mockSession = null;
  let mockTimerHandle = null;

  // 基础知识速通状态
  let basicsIdx = 0;
  let basicsCloze = false;

  const $ = (id) => document.getElementById(id);

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }
  function saveState() { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
  function savePrefs() { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); }
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function ensureToday() {
    const t = todayStr();
    if (!state.today || state.today.date !== t) state.today = { date: t, count: 0 };
  }
  function getCardProg(id) {
    return state.progress[id] || { score: 0, cut: false, wrong: false, reviews: 0, lastAt: 0 };
  }
  function clearAutoNext() {
    if (autoNextTimer) { clearTimeout(autoNextTimer); autoNextTimer = null; }
  }

  let toastTimer = null;
  function showToast(msg, ms = 2800) {
    let el = document.getElementById('appToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'appToast';
      el.className = 'app-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }
  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function effectiveWeight(card) {
    const base = Number(card.examWeight || 1);
    if (card.deck === 'template') return +(base * weights.template).toFixed(2);
    if (card.deck === 'subjective') return +(base * weights.subjective).toFixed(2);
    if (card.deck === 'analysis') return +(base * weights.analysis).toFixed(2);
    if (card.deck === 'objective') return +(base * (card.isMulti ? weights.multi : weights.single)).toFixed(2);
    return base;
  }

  function computePriority(card) {
    const prog = getCardProg(card.id);
    if (prog.cut) return -1;
    const ew = effectiveWeight(card);
    if (ew <= 0) return 0;
    const deficit = 6 - (prog.score || 0);
    const wrongBoost = prog.wrong ? 1.8 : 1.0;
    const tagBoost = /必考|必背|必刷|真题|HITSZ题集/.test(card.priorityTag || '') ? 1.45 : (/低频/.test(card.priorityTag || '') ? 0.45 : 1.0);
    const recencyPenalty = prog.lastAt && Date.now() - prog.lastAt < 90_000 ? 0.35 : 1.0;
    return ew * deficit * wrongBoost * tagBoost * recencyPenalty;
  }

  function calcPoolMetrics(cards) {
    let studied = 0;
    let cut = 0;
    let wrong = 0;
    let wSum = 0;
    let wTotal = 0;
    for (const c of cards) {
      const p = getCardProg(c.id);
      const w = Math.max(effectiveWeight(c), 0.1);
      wTotal += w * 5;
      if (p.cut) { studied++; cut++; wSum += w * 5; }
      else if (p.score > 0) { studied++; wSum += w * p.score; }
      if (p.wrong && !p.cut) wrong++;
    }
    const pct = wTotal > 0 ? Math.round((wSum / wTotal) * 100) : 0;
    return { total: cards.length, studied, cut, wrong, pct };
  }

  function getFilteredPool(mode = currentMode) {
    return ALL_CARDS.filter((c) => {
      if (mode !== 'smart' && c.deck !== mode) return false;
      if (currentChapter !== 'all' && c.chapter !== currentChapter) return false;
      if (mode === 'objective' && currentSource !== 'all') {
        if (currentSource === 'past') {
          if (!/(2023秋|2024秋|2025秋)/.test(c.source)) return false;
        } else if (currentSource === 'mock') {
          if (!c.source.startsWith('26秋哈工大模拟卷')) return false;
        } else if (currentSource === '肖1000精选') {
          if (!/(肖1000|腿四)/.test(c.source)) return false;
        } else if (c.source !== currentSource) {
          return false;
        }
      }
      const prog = getCardProg(c.id);
      if (wrongOnly) {
        if (prog.cut) return false;
        return prog.wrong || prog.score === 0 || prog.score <= 2;
      }
      return true;
    });
  }

  function weightedPick(items, weightFn) {
    if (!items.length) return null;
    const ws = items.map((c) => Math.max(weightFn(c), 0.05));
    const total = ws.reduce((s, x) => s + x, 0);
    let r = Math.random() * total;
    for (let i = 0; i < items.length; i++) {
      r -= ws[i];
      if (r <= 0) return items[i];
    }
    return items[items.length - 1];
  }

  function pickNextCard(excludeId = null) {
    const pool = getFilteredPool();
    if (!pool.length) return null;
    const active = pool.filter((c) => !getCardProg(c.id).cut);
    if (!active.length) return null;

    // 防乒乓冷却：优先排除最近看过的最多 12 题；题量不足时退化为仅排除上一题
    const recentSet = new Set(recentSeen);
    if (excludeId) recentSet.add(excludeId);
    let candidates = active.filter((c) => !recentSet.has(c.id));
    if (!candidates.length) {
      candidates = active.filter((c) => active.length === 1 || c.id !== excludeId);
    }
    if (!candidates.length) candidates = active;

    // 客观刷题专属：分层加权抽样（错题间隔>=5题回炉 + 单/多选按真卷2:1混出 + 真题/必刷优先 + 跨章打散）
    if (currentMode === 'objective') {
      const wrongReady = candidates.filter((c) => {
        const p = getCardProg(c.id);
        if (!p.wrong) return false;
        const wStep = wrongAtStep[c.id];
        if (wStep !== undefined) return (sessionStep - wStep) >= 5;
        return !p.lastAt || (Date.now() - p.lastAt) > 180_000;
      });
      if (wrongReady.length && Math.random() < 0.24) {
        return weightedPick(wrongReady, (c) => (c.isMulti ? 1.2 : 1.0));
      }

      const singles = candidates.filter((c) => !c.isMulti);
      const multis = candidates.filter((c) => c.isMulti);
      let bucket = candidates;
      if (singles.length && multis.length) {
        const ws = Math.max(weights.single || 0, 0);
        const wm = Math.max(weights.multi || 0, 0);
        const pSingle = (ws + wm) > 0 ? (2 * ws) / (2 * ws + wm) : (2 / 3);
        bucket = Math.random() < pSingle ? singles : multis;
      } else if (singles.length) {
        bucket = singles;
      } else if (multis.length) {
        bucket = multis;
      }

      const curChap = currentCard?.chapter || '';
      const hasOtherChap = curChap && bucket.some((c) => c.chapter !== curChap);
      return weightedPick(bucket, (c) => {
        const p = getCardProg(c.id);
        let w = 1.0;
        const tag = c.priorityTag || '';
        if (/真题|必刷|必考|必背|HITSZ题集/.test(tag)) w *= 2.6;
        else if (/低频/.test(tag)) w *= 0.35;
        if (p.score === 0) w *= 1.3;
        if (p.wrong) w *= 0.5; // 未满冷却步数的错题降低权重，避免立即连弹
        if (hasOtherChap && c.chapter === curChap) w *= 0.55; // 跨章打散
        return w;
      });
    }

    // 非客观模式（智能冲刺/主观/辨析/模板）：扩大候选池到 top 8 并加权抽样，避免同分死板顺序与跳过乒乓
    const scored = candidates
      .map((c) => ({ card: c, p: computePriority(c) * (0.92 + Math.random() * 0.16) }))
      .sort((a, b) => b.p - a.p);
    const topK = scored.slice(0, Math.min(8, scored.length));
    return weightedPick(topK, (x) => x.p)?.card || candidates[0];
  }

  // ===== 视图路由切换 =====
  function switchView(view) {
    clearAutoNext();
    activeView = view;
    $('homeView').hidden = view !== 'home';
    $('studyView').hidden = view !== 'study';
    $('mockView').hidden = view !== 'mock';
    $('basicsView').hidden = view !== 'basics';
    if (view === 'home') {
      renderHome();
    } else if (view === 'study') {
      updateStudyTopbar();
    } else if (view === 'basics') {
      renderBasicsView();
    }
  }

  function enterDeck(mode, extra = {}) {
    currentMode = mode;
    if (extra.chapter !== undefined) {
      currentChapter = extra.chapter;
      $('chapterFilter').value = currentChapter;
    }
    if (extra.source !== undefined) {
      currentSource = extra.source;
      $('sourceFilter').value = currentSource;
    }
    if (extra.wrongOnly !== undefined) {
      wrongOnly = extra.wrongOnly;
      $('wrongOnlyToggle').checked = wrongOnly;
    }
    const pool = getFilteredPool();
    const active = pool.filter((c) => !getCardProg(c.id).cut);
    if (pool.length && !active.length) {
      if (confirm(`当前题库已全部刷完（${pool.length}/${pool.length} 题已会）！\n点「确定」重置本库已会标记重新刷，点「取消」留在首页。`)) {
        for (const c of pool) {
          if (state.progress[c.id]) {
            state.progress[c.id].cut = false;
            state.progress[c.id].score = 0;
          }
        }
        saveState();
      } else {
        renderHome();
        return;
      }
    }
    historyStack = [];
    recentSeen = [];
    switchView('study');
    renderCard(pickNextCard());
  }

  // ===== 渲染独立首页 =====
  function updateCountdown() {
    const target = new Date(DECK.examDate || '2026-12-13T13:00:00+08:00').getTime();
    const diff = target - Date.now();
    const el = $('homeCountdown');
    if (diff <= 0) { el.textContent = '考试中'; return; }
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff % 86400000) / 3600000);
    el.textContent = days > 0 ? `距12.13考 ${days}天${hours}时` : `距考 ${hours}时`;
  }

  function renderHome() {
    ensureToday();
    const allM = calcPoolMetrics(ALL_CARDS);
    $('homeMasteryPercent').textContent = `${allM.pct}%`;
    $('homeProgressBar').style.width = `${allM.pct}%`;
    $('homeStudiedCount').textContent = `${allM.studied}/${allM.total}`;
    $('homeCutCount').textContent = `${allM.cut}`;
    $('homeTodayCount').textContent = `${state.today.count}`;
    $('homeWrongCount').textContent = `${allM.wrong}`;
    $('undoCutButton').hidden = !state.lastCut;
    $('wrongOnlyToggle').checked = wrongOnly;
    $('autoNextToggle').checked = prefs.autoNextOnCorrect;

    // 基础知识速通进度
    const bDoneCount = BASICS.filter((b) => state.basicsDone[b.id]).length;
    $('homeBasicsProgress').textContent = `${bDoneCount}/${BASICS.length}`;
    $('homeBasicsBar').style.width = `${BASICS.length ? Math.round((bDoneCount / BASICS.length) * 100) : 0}%`;

    // 渲染 6 天冲刺打卡清单（自动联动真实进度）
    const tplCards = ALL_CARDS.filter((c) => c.deck === 'template');
    const mustSubj = ALL_CARDS.filter((c) => c.deck === 'subjective');
    const anaCards = ALL_CARDS.filter((c) => c.deck === 'analysis');
    const trainObj = ALL_CARDS.filter((c) => c.deck === 'objective' && c.source === '2026秋选择题训练');
    const extraObj = ALL_CARDS.filter((c) => c.deck === 'objective' && c.source !== '2026秋选择题训练');

    const countStudied = (arr) => arr.filter((c) => getCardProg(c.id).score > 0 || getCardProg(c.id).cut).length;

    // Day 1 拆成左右两半：左=基础知识，右=技巧模板
    const tplStudied = countStudied(tplCards);
    const tasks = [
      {
        day: 'Day 1',
        split: [
          { label: '过完基础知识', cur: bDoneCount, tot: BASICS.length, action: () => switchView('basics') },
          { label: '+技巧模板', cur: tplStudied, tot: tplCards.length, action: () => enterDeck('template') },
        ],
      },
      { day: 'Day 2', label: '拿下 1–4章核心主观题', cur: countStudied(mustSubj), tot: mustSubj.length, action: () => enterDeck('subjective') },
      { day: 'Day 3', label: '通关高频辨析防坑专项', cur: countStudied(anaCards), tot: anaCards.length, action: () => enterDeck('analysis') },
      { day: 'Day 4', label: '刷完 26秋选择题训练（29题）', cur: countStudied(trainObj), tot: trainObj.length, action: () => enterDeck('objective', { source: '2026秋选择题训练' }) },
      { day: 'Day 5', label: '刷肖1000精选与模拟卷客观题', cur: countStudied(extraObj), tot: Math.min(40, extraObj.length), action: () => enterDeck('objective', { source: '肖1000精选' }) },
      { day: 'Day 6', label: '完成 1 套 70分全真模拟卷', cur: state.mockCount || 0, tot: 1, action: startMockExam },
    ];
    const isTaskDone = (t) => (t.split ? t.split.every((s) => s.cur >= s.tot) : t.cur >= t.tot);
    const doneNum = tasks.filter(isTaskDone).length;
    $('sprintDoneBadge').textContent = `${doneNum}/${tasks.length}`;
    const sl = $('sprintList');
    sl.innerHTML = '';
    for (const t of tasks) {
      if (t.split) {
        const row = document.createElement('li');
        row.className = 'sprint-item split-item';
        const mark = document.createElement('span');
        mark.className = 'split-mark';
        mark.innerHTML = `${isTaskDone(t) ? '✓' : '○'} <strong>${t.day}</strong>`;
        row.appendChild(mark);
        const halves = document.createElement('div');
        halves.className = 'split-halves';
        for (const s of t.split) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `sprint-half ${s.cur >= s.tot ? 'done' : ''}`;
          btn.innerHTML = `<span>${s.label}</span><small>${Math.min(s.cur, s.tot)}/${s.tot}</small>`;
          btn.addEventListener('click', s.action);
          halves.appendChild(btn);
        }
        row.appendChild(halves);
        sl.appendChild(row);
        continue;
      }
      const done = t.cur >= t.tot;
      const li = document.createElement('li');
      li.className = `sprint-item ${done ? 'done' : ''}`;
      li.innerHTML = `<span>${done ? '✓' : '○'} <strong>${t.day}</strong> ${t.label}</span><small>${Math.min(t.cur, t.tot)}/${t.tot}</small>`;
      li.addEventListener('click', t.action);
      sl.appendChild(li);
    }

    // 渲染 5 大卡组分进度卡片
    const list = $('homeDeckList');
    list.innerHTML = '';
    for (const dm of DECK_META) {
      const cards = dm.id === 'smart' ? ALL_CARDS : ALL_CARDS.filter((c) => c.deck === dm.id);
      const m = calcPoolMetrics(cards);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `deck-entry ${dm.wide ? 'wide' : ''}`;
      btn.innerHTML = `
        <div class="deck-entry-top">
          <strong>${dm.name}</strong>
          <span>${m.pct}%</span>
        </div>
        <div class="deck-entry-desc">${dm.desc}</div>
        <div class="bar-track"><span style="width:${m.pct}%"></span></div>
        <div class="deck-entry-foot">
          <span>已学 ${m.studied}/${m.total}</span>
          <span>${m.wrong > 0 ? `错题 ${m.wrong}` : `已会 ${m.cut}`}</span>
        </div>
      `;
      btn.addEventListener('click', () => enterDeck(dm.id));
      list.appendChild(btn);
    }
  }

  function updateStudyTopbar() {
    const pool = getFilteredPool();
    const m = calcPoolMetrics(pool);
    const meta = DECK_META.find((d) => d.id === currentMode);
    $('deckTitle').textContent = meta ? meta.name.split('（')[0] : '马原冲刺';
    $('deckCountChip').textContent = `${pool.length}`;
    $('wrongQuickNum').textContent = `${m.wrong}`;
    $('wrongQuickBtn').classList.toggle('active', wrongOnly);
    $('progressBar').style.width = `${m.pct}%`;
    $('autoNextQuickToggle').checked = prefs.autoNextOnCorrect;
  }

  // ===== 主观答案：粗体高亮 + 分条 + 🕳️ 关键词挖空 =====
  function renderRichAnswer(rawText, keywords, clozeMode) {
    if (!rawText) return '';
    // 按 ①②③④ 拆行，提升手机阅读可读性
    const normalized = String(rawText).replace(/\s*([②③④⑤])/g, '\n$1');
    const lines = normalized.split('\n').filter((l) => l.trim());

    // 收集去重、长度 >= 2 的核心关键词，按长度降序避免子串截断
    const kwSet = [...new Set((keywords || []).filter((k) => k && k.length >= 2))].sort((a, b) => b.length - a.length);
    const kwRegex = kwSet.length
      ? new RegExp(`(${kwSet.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g')
      : null;

    return lines
      .map((line) => {
        let html = escapeHtml(line);
        // 支持手动 **粗体** Markdown
        html = html.replace(/\*\*([^*]+)\*\*/g, (_, inner) =>
          clozeMode
            ? `<span class="cloze-blank" tabindex="0">${inner}</span>`
            : `<strong class="kw-hl">${inner}</strong>`
        );
        // 自动高亮/挖空核心采分关键词（仅替换标签外文本）
        if (kwRegex) {
          html = html
            .split(/(<[^>]+>)/g)
            .map((seg) => {
              if (seg.startsWith('<')) return seg;
              return seg.replace(kwRegex, (m) =>
                clozeMode
                  ? `<span class="cloze-blank" tabindex="0">${m}</span>`
                  : `<strong class="kw-hl">${m}</strong>`
              );
            })
            .join('');
        }
        return `<p class="ans-line">${html}</p>`;
      })
      .join('');
  }

  function renderStructuredAnswer(card) {
    if (!card || !card.answer || typeof card.answer !== 'object') {
      $('structuredAnswer').hidden = true;
      return;
    }
    const allKw = (card.rubric || []).flatMap((r) => r.keywords || []);
    const cloze = Boolean(prefs.clozeMode);
    $('ansConcept').innerHTML = renderRichAnswer(card.answer.concept, allKw, cloze);
    $('ansRelation').innerHTML = renderRichAnswer(card.answer.relation, allKw, cloze);
    $('ansMethodology').innerHTML = renderRichAnswer(card.answer.methodology, allKw, cloze);
    $('structuredAnswer').hidden = false;
    $('clozeToggleBtn').classList.toggle('active', cloze);
    $('clozeToggleBtn').textContent = cloze ? '🕳️ 挖空中' : '🕳️ 挖空背诵';
    $('clozeRevealAllBtn').hidden = !cloze;
    $('answerTools').querySelector('.answer-tools-title').textContent = cloze
      ? '点击灰色块逐个揭晓关键词'
      : '标准答案（核心采分词已加粗）';
  }

  function setQuestionCollapsed(collapsed) {
    const sq = $('stickyQuestion');
    sq.classList.toggle('collapsed', collapsed);
    const isLong = ($('questionText').textContent || '').length > 42;
    $('collapseHint').textContent = collapsed ? '展开 ▾' : isLong ? '收起 ▴' : '';
  }

  // ===== 渲染刷题卡片 =====
  let midBtnHandler = null;
  function updateMidButton(text, isAccent, handler) {
    const btn = $('midActionBtn');
    btn.textContent = text;
    btn.classList.toggle('accent', Boolean(isAccent));
    midBtnHandler = handler;
  }

  function renderCard(card) {
    clearAutoNext();
    currentCard = card;
    if (card) {
      sessionStep++;
      recentSeen = recentSeen.filter((id) => id !== card.id);
      recentSeen.push(card.id);
      if (recentSeen.length > 12) recentSeen.shift();
    }
    pickedOptions = new Set();
    objectiveSubmitted = false;
    judgeSubmitted = false;
    reasonSubmitted = false;
    manualExpandLock = false;
    $('stageBody').scrollTop = 0;
    setQuestionCollapsed(false);

    ['paneRecall', 'paneWrite', 'paneFeedback', 'paneAnalysis', 'paneObjective', 'paneAnswer'].forEach(
      (id) => ($(id).hidden = true)
    );
    $('layerTabs').hidden = true;
    $('ratingPanel').hidden = true;
    $('judgeFeedback').hidden = true;
    $('reasonStep').hidden = true;
    $('reasonFeedback').hidden = true;
    $('reasonNextRow').hidden = true;
    $('objectiveFeedback').hidden = true;
    $('objInlineAction').hidden = true;
    $('peekMnemonicBox').hidden = true;
    $('userAnswerInput').value = '';
    $('gradeResult').innerHTML = '<p class="empty-note">尚未提交作答，请在「✎ 作答」层输入思路后点击判题。</p>';

    updateStudyTopbar();

    if (!card) {
      $('cardChapter').textContent = '空';
      $('cardPriority').hidden = true;
      $('cardWeight').textContent = '-';
      $('cardScore').textContent = '-';
      $('cardKindLabel').textContent = '提示';
      $('cardIdLabel').textContent = '';
      $('questionText').textContent = '当前筛选条件下没有卡片，请返回首页切换卡组或关闭“仅看错题/未会”。';
      updateMidButton('返回首页', true, () => switchView('home'));
      return;
    }

    const prog = getCardProg(card.id);
    const ew = effectiveWeight(card);
    $('cardChapter').textContent = card.chapter;
    if (card.priorityTag) {
      $('cardPriority').textContent = card.priorityTag;
      $('cardPriority').hidden = false;
    } else {
      $('cardPriority').hidden = true;
    }
    $('cardWeight').textContent = `权${ew}`;
    $('cardScore').textContent = prog.cut ? '已会' : prog.score ? `${prog.score}/5` : '未学';
    $('cardIdLabel').textContent = card.id;
    $('questionText').textContent = card.question;

    // 预填充答案与口诀
    if (card.mnemonic) {
      $('mnemonicText').textContent = card.mnemonic;
      $('mnemonicCard').hidden = false;
      $('peekMnemonicBtn').hidden = false;
      $('peekMnemonicBox').textContent = `口诀：${card.mnemonic}`;
    } else {
      $('mnemonicCard').hidden = true;
      $('peekMnemonicBtn').hidden = true;
    }
    renderStructuredAnswer(card);

    if (Array.isArray(card.rubric) && card.rubric.length) {
      $('rubricList').innerHTML = card.rubric
        .map((r) => `<li><strong>[${r.weight}分]</strong> ${escapeHtml(r.point)}</li>`)
        .join('');
      $('rubricPreview').hidden = false;
      $('rubricPreview').open = false;
    } else {
      $('rubricPreview').hidden = true;
    }
    $('cardSourceFoot').textContent = `来源：${card.source || '26秋马原题库'}`;

    $('judgeTrueBtn').className = 'judge-btn';
    $('judgeFalseBtn').className = 'judge-btn';
    $('judgeTrueBtn').disabled = false;
    $('judgeFalseBtn').disabled = false;

    // ===== 四场景分流 =====
    if (card.deck === 'objective') {
      workbenchOpen = false;
      $('cardKindLabel').textContent = card.isMulti ? '多选(2分)' : '单选(1分)';
      $('paneObjective').hidden = false;
      $('objectiveRuleHint').textContent = card.isMulti
        ? '多选(2分 · 错漏均0分)：勾选后点下方提交'
        : '单选(1分)：点选即刻判分';
      renderObjectiveOptions(card);
      updateObjectiveInlineBtn();
      updateMidButton('‹ 返回首页', false, () => switchView('home'));
      return;
    }

    if (card.deck === 'analysis') {
      workbenchOpen = false;
      $('cardKindLabel').textContent = '辨析(8分)';
      $('paneAnalysis').hidden = false;
      updateMidButton('✎ 直接写理由', false, () => enterWorkbench('write'));
      return;
    }

    $('cardKindLabel').textContent = card.deck === 'template' ? '必背模板' : `主观(${card.examWeight}分)`;
    if (currentMode === 'subjective') {
      enterWorkbench('write');
    } else {
      workbenchOpen = false;
      $('paneRecall').hidden = false;
      updateMidButton('✎ 直接自测', true, () => enterWorkbench('write'));
    }
  }

  function revealRecallAnswer() {
    $('paneRecall').hidden = true;
    $('paneAnswer').hidden = false;
    $('ratingPanel').hidden = false;
    updateMidButton('✎ 默写自测', true, () => enterWorkbench('write'));
  }

  function enterWorkbench(layer = 'write') {
    workbenchOpen = true;
    $('paneRecall').hidden = true;
    $('paneAnalysis').hidden = true;
    $('layerTabs').hidden = false;
    switchLayer(layer);
  }

  function switchLayer(layer) {
    activeLayer = layer;
    $('layerTabs').querySelectorAll('.layer-tab').forEach((b) => {
      b.classList.toggle('selected', b.dataset.layer === layer);
    });
    $('paneWrite').hidden = layer !== 'write';
    $('paneFeedback').hidden = layer !== 'feedback';
    $('paneAnswer').hidden = layer !== 'answer';
    $('stageBody').scrollTop = 0;

    if (layer === 'answer') {
      $('ratingPanel').hidden = false;
      updateMidButton('✎ 返回作答', false, () => switchLayer('write'));
    } else if (layer === 'feedback') {
      $('ratingPanel').hidden = false;
      updateMidButton('📖 对照答案', true, () => switchLayer('answer'));
    } else {
      updateGraderPlaceholder();
      updateMidButton('📖 看标准答案', false, () => switchLayer('answer'));
    }
  }

  // ===== 客观题（紧贴选项正下方的提交/下一题） =====
  function renderObjectiveOptions(card) {
    const list = $('optionsList');
    list.innerHTML = '';
    for (const opt of card.options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'opt-btn';
      btn.dataset.key = opt.key;
      btn.innerHTML = `<span class="opt-key">${opt.key}.</span><span>${escapeHtml(opt.text)}</span>`;
      btn.addEventListener('click', () => handleOptionClick(opt.key, btn));
      list.appendChild(btn);
    }
  }

  function updateObjectiveInlineBtn() {
    if (!currentCard || currentCard.deck !== 'objective') return;
    const wrap = $('objInlineAction');
    const btn = $('objInlineSubmitBtn');
    if (objectiveSubmitted) {
      wrap.hidden = false;
      btn.textContent = '下一题 ›';
    } else if (currentCard.isMulti) {
      wrap.hidden = false;
      btn.textContent = `提交多选答案（已选 ${pickedOptions.size} 项）`;
    } else {
      wrap.hidden = true;
    }
  }

  function handleOptionClick(key, btn) {
    if (objectiveSubmitted || !currentCard) return;
    if (!currentCard.isMulti) {
      pickedOptions = new Set([key]);
      gradeObjective();
    } else {
      if (pickedOptions.has(key)) {
        pickedOptions.delete(key);
        btn.classList.remove('picked');
      } else {
        pickedOptions.add(key);
        btn.classList.add('picked');
      }
      updateObjectiveInlineBtn();
    }
  }

  function gradeObjective() {
    if (!currentCard || objectiveSubmitted) return;
    if (!pickedOptions.size) { alert('请至少勾选一个选项'); return; }
    objectiveSubmitted = true;
    const ansSet = new Set(currentCard.answer);
    const isExact = pickedOptions.size === ansSet.size && [...pickedOptions].every((k) => ansSet.has(k));

    $('optionsList').querySelectorAll('.opt-btn').forEach((b) => {
      const k = b.dataset.key;
      b.classList.remove('picked');
      if (ansSet.has(k)) b.classList.add('correct');
      else if (pickedOptions.has(k)) b.classList.add('wrong');
      b.disabled = true;
    });

    const fb = $('objectiveFeedback');
    fb.hidden = false;
    fb.className = `objective-feedback ${isExact ? 'ok' : 'bad'}`;
    const pickedStr = [...pickedOptions].sort().join('');
    const ansStr = [...ansSet].sort().join('');
    const autoHint = isExact && prefs.autoNextOnCorrect ? ' · 已自动过，0.8秒切下题（点此停留）' : (isExact ? ' · 已自动标会' : '');
    fb.innerHTML = `<strong>${isExact ? `✓ 正确！${autoHint}` : `✕ 错误（你选 ${pickedStr}，正解 ${ansStr}）`}</strong><br/>${escapeHtml(currentCard.explanation || '')}`;

    const p = getCardProg(currentCard.id);
    ensureToday();
    state.today.count++;
    if (isExact) { state.lastCut = { id: currentCard.id, prev: { ...p } }; delete wrongAtStep[currentCard.id]; } else { wrongAtStep[currentCard.id] = sessionStep; }
    state.progress[currentCard.id] = {
      ...p,
      score: isExact ? 5 : 1,
      cut: isExact ? true : false,
      wrong: !isExact,
      reviews: (p.reviews || 0) + 1,
      lastAt: Date.now(),
    };
    saveState();
    updateStudyTopbar();
    updateObjectiveInlineBtn();
    $('ratingPanel').hidden = false;

    if (isExact && prefs.autoNextOnCorrect) {
      clearAutoNext();
      autoNextTimer = setTimeout(() => { autoNextTimer = null; goNext(); }, 800);
    }
  }

  // ===== 辨析两步闯关：Step 1 判对错 → Step 2 选核心理由 → 选对自选是否弹全答案 =====
  function handleJudgeClick(val) {
    if (!currentCard || judgeSubmitted) return;
    judgeSubmitted = true;
    const userBool = val === 'true';
    const isRight = userBool === Boolean(currentCard.isCorrect);

    $('judgeTrueBtn').disabled = true;
    $('judgeFalseBtn').disabled = true;
    (userBool ? $('judgeTrueBtn') : $('judgeFalseBtn')).classList.add(isRight ? 'correct' : 'wrong');
    if (!isRight) (currentCard.isCorrect ? $('judgeTrueBtn') : $('judgeFalseBtn')).classList.add('correct');

    const fb = $('judgeFeedback');
    fb.hidden = false;
    fb.className = `judge-feedback ${isRight ? 'ok' : 'bad'}`;
    fb.innerHTML = isRight
      ? `<strong>✓ 第一步判断正确！</strong> 请继续在下方选择最准确的核心依据。`
      : `<strong>✕ 第一步判断踩坑！</strong> 该命题实际是<strong>${currentCard.isCorrect ? '正确' : '错误'}</strong>的，请继续选出核心依据巩固。`;

    // 渲染第二步理由选项（随机打乱顺序）
    const opts = currentCard.reasonOptions ? [...currentCard.reasonOptions].sort(() => Math.random() - 0.5) : [];
    if (opts.length) {
      $('reasonStep').hidden = false;
      const box = $('reasonOptions');
      box.innerHTML = '';
      opts.forEach((opt, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'reason-opt-btn';
        btn.dataset.correct = String(Boolean(opt.correct));
        btn.textContent = `${['A', 'B', 'C', 'D'][i]}. ${opt.text}`;
        btn.addEventListener('click', () => handleReasonPick(btn, isRight));
        box.appendChild(btn);
      });
    } else {
      // 无理由选项时兜底直接展开答案
      $('paneAnswer').hidden = false;
      $('ratingPanel').hidden = false;
    }
  }

  function handleReasonPick(clickedBtn, step1Right) {
    if (reasonSubmitted || !currentCard) return;
    reasonSubmitted = true;
    const step2Right = clickedBtn.dataset.correct === 'true';

    $('reasonOptions').querySelectorAll('.reason-opt-btn').forEach((b) => {
      b.disabled = true;
      if (b.dataset.correct === 'true') b.classList.add('correct');
      else if (b === clickedBtn) b.classList.add('wrong');
    });

    const bothRight = step1Right && step2Right;
    const rfb = $('reasonFeedback');
    rfb.hidden = false;
    rfb.className = `judge-feedback ${step2Right ? 'ok' : 'bad'}`;
    rfb.innerHTML = bothRight
      ? `<strong>✓ 两步全对！</strong> 你可以直接打分切下一题，或按需展开完整三段答案。`
      : step2Right
        ? `<strong>✓ 理由选对了！</strong>（第一步判错了，建议看一眼完整答案防再踩坑）`
        : `<strong>✕ 理由选错！</strong> 已自动标为错题并展开完整纠错解析。`;

    const p = getCardProg(currentCard.id);
    ensureToday();
    state.today.count++;
    state.progress[currentCard.id] = {
      ...p,
      wrong: !bothRight,
      score: bothRight ? Math.max(p.score, 4) : 1,
      reviews: (p.reviews || 0) + 1,
      lastAt: Date.now(),
    };
    saveState();
    updateStudyTopbar();

    $('ratingPanel').hidden = false;
    $('reasonNextRow').hidden = false;

    // 关键需求：如果选择正确，不强制弹出完整答案，由用户自选是否展开；选错则自动展开
    if (!step2Right) {
      $('paneAnswer').hidden = false;
      $('showFullAnalysisBtn').hidden = true;
    } else {
      $('paneAnswer').hidden = true;
      $('showFullAnalysisBtn').hidden = false;
    }
  }

  // ===== 本地采分点秒判与 AI 判题 =====
  function scoreRubricLocal(card, rawText, mode = 'outline') {
    const text = String(rawText || '').toLowerCase();
    let earned = 0;
    let total = 0;
    const rows = [];
    for (const r of card.rubric || []) {
      total += r.weight;
      const matched = (r.keywords || []).filter((kw) => text.includes(kw.toLowerCase()));
      let pts = 0;
      let status = 'miss';
      if (mode === 'outline') {
        if (matched.length >= 1) { pts = r.weight; status = 'hit'; }
      } else {
        const need = (r.keywords || []).length >= 3 ? 2 : 1;
        if (matched.length >= need) { pts = r.weight; status = 'hit'; }
        else if (matched.length >= 1) { pts = +(r.weight * 0.5).toFixed(1); status = 'hit'; }
      }
      earned += pts;
      rows.push({ point: r.point, weight: r.weight, pts, status });
    }
    const ratio = total > 0 ? earned / total : 0;
    const examScaled = Math.round(ratio * card.examWeight * 10) / 10;
    return { earned, total, ratio, examScaled, rows };
  }

  function runLocalGrader() {
    if (!currentCard || !Array.isArray(currentCard.rubric)) return;
    const raw = $('userAnswerInput').value.trim();
    if (!raw) { alert('请先输入核心关键词或答案！'); return; }
    const res = scoreRubricLocal(currentCard, raw, graderMode);

    $('gradeResult').innerHTML = `
      <div class="grade-score-bar">
        <span>本地采分点（${graderMode === 'outline' ? '思路速检' : '完整作答'}）</span>
        <span class="grade-score-num">${res.earned}/${res.total}点（约 ${res.examScaled}/${currentCard.examWeight}分）</span>
      </div>
      <ul class="rubric-check-list">
        ${res.rows
          .map((r) => `<li class="${r.status}"><span>${r.status === 'hit' ? '✓' : '✕'} ${escapeHtml(r.point)}</span><strong>${r.pts}/${r.weight}</strong></li>`)
          .join('')}
      </ul>
    `;

    const p = getCardProg(currentCard.id);
    ensureToday();
    state.today.count++;
    state.progress[currentCard.id] = {
      ...p,
      wrong: res.ratio < 0.6,
      score: Math.max(1, Math.min(5, Math.round(res.ratio * 5))),
      reviews: (p.reviews || 0) + 1,
      lastAt: Date.now(),
    };
    saveState();
    updateStudyTopbar();
    $('userAnswerInput').blur();
    switchLayer('feedback');
  }

  function buildGradingPrompt(card, userText) {
    const rubricText = (card.rubric || [])
      .map((r, i) => `${i + 1}. [${r.weight}分] ${r.point}（关键词：${r.keywords.join('、')}）`)
      .join('\n');
    const stdAns = card.answer
      ? `【概念】${card.answer.concept}\n【辩证关系】${card.answer.relation}\n【方法论】${card.answer.methodology}`
      : '';
    return `你是哈尔滨工业大学《马克思主义基本原理》期末阅卷老师。请按采分点批改：
作答模式：${graderMode === 'outline' ? '思路速检' : '完整作答'}
题目（满分${card.examWeight}分）：${card.question}
采分点：\n${rubricText}\n参考答案：\n${stdAns}\n\n学生作答：\n${userText}\n\n请简洁输出：1.预估得分；2.逐条采分点(✓/✕)；3.一句提分建议。`;
  }

  async function runAiGrader() {
    if (!currentCard) return;
    const raw = $('userAnswerInput').value.trim();
    if (!raw) { alert('请先输入思路或答案！'); return; }
    if (!aiConfig.endpoint) {
      openModal('aiModal');
      $('aiTestStatus').textContent = '请先填写服务器转发地址（或先用左侧“采分点秒判”）。';
      return;
    }
    $('userAnswerInput').blur();
    switchLayer('feedback');
    $('gradeResult').innerHTML = `<div class="grade-score-bar"><span>AI 阅卷中...</span><span>请稍候</span></div>`;

    const headers = { 'Content-Type': 'application/json' };
    if (aiConfig.token) headers.Authorization = `Bearer ${aiConfig.token}`;
    try {
      const resp = await fetch(aiConfig.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: aiConfig.model || 'deepseek-chat',
          temperature: 0.2,
          messages: [
            { role: 'system', content: '你是严谨简洁的大学马原阅卷老师，直接给分、逐点核对并提一句改写建议。' },
            { role: 'user', content: buildGradingPrompt(currentCard, raw) },
          ],
        }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const content = data?.choices?.[0]?.message?.content || data?.reply || data?.content || JSON.stringify(data);
      $('gradeResult').innerHTML = `
        <div class="grade-score-bar"><span>AI 深度阅卷</span><span class="grade-score-num">已完成</span></div>
        <div style="white-space:pre-wrap;line-height:1.58;">${escapeHtml(content)}</div>
      `;
    } catch (err) {
      $('gradeResult').innerHTML = `<div class="grade-score-bar"><span>AI 调用失败</span></div><p style="margin:0;color:#b91c1c;">${escapeHtml(err.message)}</p>`;
    }
  }

  function copyGradingPrompt() {
    if (!currentCard) return;
    const raw = $('userAnswerInput').value.trim() || '（在此粘贴作答）';
    navigator.clipboard?.writeText(buildGradingPrompt(currentCard, raw)).then(() => {
      $('copyPromptBtn').textContent = '已复制';
      setTimeout(() => ($('copyPromptBtn').textContent = '复制'), 1200);
    });
  }

  function updateGraderPlaceholder() {
    $('userAnswerInput').placeholder =
      graderMode === 'outline'
        ? '【思路速检】写核心关键词或框架（如：概念+辩证关系+方法论，手机可直接语音输入）...'
        : '【完整作答】按考场三段式写完整段落，系统将按采分点严格核对...';
  }

  function rateCard(score, isCut = false) {
    if (!currentCard) return;
    clearAutoNext();
    ensureToday();
    const prev = getCardProg(currentCard.id);
    if (isCut) state.lastCut = { id: currentCard.id, prev: { ...prev } };
    state.today.count++;
    state.progress[currentCard.id] = {
      score: isCut ? 5 : score,
      cut: isCut ? true : false,
      wrong: !isCut && score <= 2,
      reviews: (prev.reviews || 0) + 1,
      lastAt: Date.now(),
    };
    saveState();
    goNext();
  }

  function goNext() {
    clearAutoNext();
    if (currentCard) historyStack.push(currentCard.id);
    if (historyStack.length > 50) historyStack.shift();
    const next = pickNextCard(currentCard?.id || null);
    if (!next) {
      const deckLabel = (DECK_META.find((d) => d.id === currentMode) || {}).name || '当前题库';
      switchView('home');
      showToast(`🎉 ${deckLabel} 已全部刷完！已自动返回首页`, 3200);
      return;
    }
    renderCard(next);
  }

  function goPrev() {
    clearAutoNext();
    if (!historyStack.length) return;
    const prevId = historyStack.pop();
    const card = ALL_CARDS.find((c) => c.id === prevId);
    if (card) renderCard(card);
  }

  // ==================== 刷题前必背 · 基础知识（精编） ====================
  function renderBasicsRichLine(mdText, cloze) {
    let html = escapeHtml(mdText);
    html = html.replace(/\*\*([^*]+)\*\*/g, (_, inner) =>
      cloze
        ? `<span class="cloze-blank" tabindex="0">${inner}</span>`
        : `<strong class="kw-hl">${inner}</strong>`
    );
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    return html;
  }

  function renderBasicsView() {
    if (!BASICS.length) return;
    const tabs = $('basicsTabs');
    tabs.innerHTML = '';
    BASICS.forEach((sec, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const done = Boolean(state.basicsDone[sec.id]);
      btn.className = `basics-tab ${i === basicsIdx ? 'selected' : ''} ${done ? 'done' : ''}`;
      btn.textContent = `${done ? '✓ ' : ''}${sec.short}`;
      btn.addEventListener('click', () => {
        basicsIdx = i;
        renderBasicsView();
      });
      tabs.appendChild(btn);
    });

    const sec = BASICS[basicsIdx];
    const done = Boolean(state.basicsDone[sec.id]);
    $('basicsClozeBtn').classList.toggle('active', basicsCloze);
    $('basicsClozeBtn').textContent = basicsCloze ? '🕳️ 挖空中' : '🕳️ 挖空';
    $('basicsRevealAllBtn').hidden = !basicsCloze;
    $('basicsMarkDoneBtn').textContent = done ? '✓ 本节已过' : '○ 标记已过';
    $('basicsNextSecBtn').textContent = basicsIdx < BASICS.length - 1 ? '下一节 ›' : '回到导论 ›';

    const body = $('basicsBody');
    let html = `
      <div class="basics-head-card">
        <h3>${escapeHtml(sec.title)}</h3>
        <p>${escapeHtml(sec.hint)}</p>
      </div>
    `;
    for (const blk of sec.blocks) {
      html += `<section class="basics-block"><h4>${escapeHtml(blk.heading)}</h4><ul>`;
      for (const item of blk.items) {
        html += `<li>${renderBasicsRichLine(item, basicsCloze)}</li>`;
      }
      html += `</ul></section>`;
    }
    body.innerHTML = html;
    body.scrollTop = 0;
  }

  // ==================== 70分全真闭卷模考引擎 ====================
  function sampleRandom(arr, n) {
    return [...arr].sort(() => Math.random() - 0.5).slice(0, n);
  }

  function startMockExam() {
    const singles = sampleRandom(ALL_CARDS.filter((c) => c.deck === 'objective' && !c.isMulti), 10);
    const multis = sampleRandom(ALL_CARDS.filter((c) => c.deck === 'objective' && c.isMulti), 5);
    const allSubj = ALL_CARDS.filter((c) => c.deck === 'subjective');
    const essayPool = allSubj.filter((c) => c.examWeight >= 12);
    const essay = sampleRandom(essayPool.length ? essayPool : allSubj, 1);
    const shorts = sampleRandom(allSubj.filter((c) => c.id !== essay[0]?.id), 3);
    const analyses = sampleRandom(ALL_CARDS.filter((c) => c.deck === 'analysis'), 2);

    const questions = [
      ...singles.map((c) => ({ type: 'single', label: '单选题', maxScore: 1, card: c })),
      ...multis.map((c) => ({ type: 'multi', label: '多选题', maxScore: 2, card: c })),
      ...shorts.map((c) => ({ type: 'short', label: '简答题', maxScore: 7, card: c })),
      ...analyses.map((c) => ({ type: 'analysis', label: '辨析题', maxScore: 8, card: c })),
      ...essay.map((c) => ({ type: 'essay', label: '论述题', maxScore: 13, card: c })),
    ];

    mockSession = {
      questions,
      answers: {}, // idx -> Set(['A']) 或 string
      idx: 0,
      submitted: false,
      report: null,
      remainSec: 120 * 60,
    };

    if (mockTimerHandle) clearInterval(mockTimerHandle);
    mockTimerHandle = setInterval(() => {
      if (!mockSession || mockSession.submitted) return;
      mockSession.remainSec = Math.max(0, mockSession.remainSec - 1);
      const mm = String(Math.floor(mockSession.remainSec / 60)).padStart(2, '0');
      const ss = String(mockSession.remainSec % 60).padStart(2, '0');
      $('mockTimerBadge').textContent = `${mm}:${ss}`;
    }, 1000);
    $('mockTimerBadge').textContent = '120:00';
    $('submitMockBtn').textContent = '交卷';
    switchView('mock');
    renderMockQuestion();
  }

  function renderMockStrip() {
    const strip = $('mockNumStrip');
    strip.innerHTML = '';
    mockSession.questions.forEach((q, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const ans = mockSession.answers[i];
      const hasAns = ans instanceof Set ? ans.size > 0 : Boolean(ans && String(ans).trim());
      let cls = 'mock-num-pill';
      if (i === mockSession.idx) cls += ' current';
      else if (mockSession.submitted && mockSession.report) {
        const sc = mockSession.report.itemScores[i];
        cls += sc >= q.maxScore * 0.6 ? ' ok' : ' bad';
      } else if (hasAns) cls += ' answered';
      btn.className = cls;
      btn.textContent = `${i + 1}`;
      btn.addEventListener('click', () => { mockSession.idx = i; renderMockQuestion(); });
      strip.appendChild(btn);
    });
  }

  function renderMockQuestion() {
    if (!mockSession) return;
    renderMockStrip();
    const i = mockSession.idx;
    const q = mockSession.questions[i];
    const body = $('mockBody');
    $('mockProgressLabel').textContent = `第 ${i + 1} / ${mockSession.questions.length} 题`;

    let html = '';
    if (mockSession.submitted && mockSession.report) {
      const r = mockSession.report;
      html += `
        <div class="mock-report-card">
          <span class="card-kicker">26秋 70分闭卷模考成绩单</span>
          <div class="mock-report-score">${r.totalScore} / 70 分</div>
          <div style="font-size:12.5px;color:#334155;">
            客观题：<strong>${r.objScore}/20分</strong> ｜ 主观+辨析估分：<strong>${r.subjScore}/50分</strong>
          </div>
        </div>
      `;
    }

    html += `
      <div class="mock-q-head">
        <span class="tag priority">${q.label}（${q.maxScore}分）</span>
        <span class="tag chapter">${escapeHtml(q.card.chapter)}</span>
      </div>
      <div class="question-text" style="margin-bottom:10px;">${i + 1}. ${escapeHtml(q.card.question)}</div>
    `;

    if (q.type === 'single' || q.type === 'multi') {
      const picked = mockSession.answers[i] instanceof Set ? mockSession.answers[i] : new Set();
      const ansSet = new Set(q.card.answer);
      html += `<div class="options-list" id="mockOpts">`;
      for (const opt of q.card.options) {
        let cls = 'opt-btn';
        if (mockSession.submitted) {
          if (ansSet.has(opt.key)) cls += ' correct';
          else if (picked.has(opt.key)) cls += ' wrong';
        } else if (picked.has(opt.key)) cls += ' picked';
        html += `<button type="button" class="${cls}" data-mkey="${opt.key}" ${mockSession.submitted ? 'disabled' : ''}>
          <span class="opt-key">${opt.key}.</span><span>${escapeHtml(opt.text)}</span>
        </button>`;
      }
      html += `</div>`;
      if (mockSession.submitted) {
        const got = mockSession.report.itemScores[i];
        html += `<div class="objective-feedback ${got > 0 ? 'ok' : 'bad'}">
          <strong>得分：${got}/${q.maxScore} 分（正解 ${q.card.answer.join('')}）</strong><br/>${escapeHtml(q.card.explanation || '')}
        </div>`;
      }
    } else {
      const val = typeof mockSession.answers[i] === 'string' ? mockSession.answers[i] : '';
      html += `<textarea class="mock-textarea" id="mockTextInput" ${mockSession.submitted ? 'readonly' : ''} placeholder="在此输入你的作答或核心采分思路...">${escapeHtml(val)}</textarea>`;
      if (mockSession.submitted) {
        const got = mockSession.report.itemScores[i];
        const allKw = (q.card.rubric || []).flatMap((r) => r.keywords || []);
        html += `
          <div class="judge-feedback ${got >= q.maxScore * 0.6 ? 'ok' : 'bad'}">
            <strong>采分点自动估分：${got} / ${q.maxScore} 分</strong>
          </div>
          <div class="structured-answer" style="margin-top:8px;">
            <div class="ans-block c1"><h4>概念 / 判断</h4><div class="ans-rich">${renderRichAnswer(q.card.answer?.concept, allKw, false)}</div></div>
            <div class="ans-block c2"><h4>辩证关系 / 要点</h4><div class="ans-rich">${renderRichAnswer(q.card.answer?.relation, allKw, false)}</div></div>
            <div class="ans-block c3"><h4>方法论 / 避坑</h4><div class="ans-rich">${renderRichAnswer(q.card.answer?.methodology, allKw, false)}</div></div>
          </div>
        `;
      }
    }

    body.innerHTML = html;
    body.scrollTop = 0;

    // 绑定模考交互
    body.querySelectorAll('[data-mkey]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.mkey;
        if (q.type === 'single') {
          mockSession.answers[i] = new Set([k]);
        } else {
          const cur = mockSession.answers[i] instanceof Set ? mockSession.answers[i] : new Set();
          if (cur.has(k)) cur.delete(k); else cur.add(k);
          mockSession.answers[i] = cur;
        }
        renderMockQuestion();
      });
    });

    const ta = $('mockTextInput');
    if (ta && !mockSession.submitted) {
      ta.addEventListener('input', () => {
        mockSession.answers[i] = ta.value;
        renderMockStrip();
      });
    }
  }

  function submitMockExam() {
    if (!mockSession || mockSession.submitted) return;
    if (!confirm('确认交卷并自动估分吗？')) return;
    mockSession.submitted = true;
    if (mockTimerHandle) clearInterval(mockTimerHandle);

    let objScore = 0;
    let subjScore = 0;
    const itemScores = [];

    mockSession.questions.forEach((q, i) => {
      if (q.type === 'single' || q.type === 'multi') {
        const picked = mockSession.answers[i] instanceof Set ? mockSession.answers[i] : new Set();
        const ansSet = new Set(q.card.answer);
        const exact = picked.size === ansSet.size && [...picked].every((k) => ansSet.has(k));
        const sc = exact ? q.maxScore : 0;
        objScore += sc;
        itemScores.push(sc);
      } else {
        const txt = typeof mockSession.answers[i] === 'string' ? mockSession.answers[i] : '';
        const res = scoreRubricLocal(q.card, txt, 'outline');
        const sc = Math.round(res.ratio * q.maxScore * 10) / 10;
        subjScore += sc;
        itemScores.push(sc);
      }
    });

    subjScore = Math.round(subjScore * 10) / 10;
    mockSession.report = {
      objScore,
      subjScore,
      totalScore: Math.round((objScore + subjScore) * 10) / 10,
      itemScores,
    };
    state.mockCount = (state.mockCount || 0) + 1;
    saveState();
    $('submitMockBtn').textContent = '已交卷';
    mockSession.idx = 0;
    renderMockQuestion();
  }

  // ===== 弹窗与配置 =====
  function openModal(id) { $(id).hidden = false; }
  function closeModal(id) { $(id).hidden = true; }
  function syncWeightSliders() {
    [['wTemplate', 'wTemplateVal', 'template'], ['wSubjective', 'wSubjectiveVal', 'subjective'],
     ['wAnalysis', 'wAnalysisVal', 'analysis'], ['wMulti', 'wMultiVal', 'multi'], ['wSingle', 'wSingleVal', 'single']]
      .forEach(([id, valId, key]) => { $(id).value = weights[key]; $(valId).textContent = `${Number(weights[key]).toFixed(1)}x`; });
  }

  function initFilters() {
    const chapters = [...new Set(ALL_CARDS.map((c) => c.chapter))];
    const sel = $('chapterFilter');
    for (const ch of chapters) {
      const opt = document.createElement('option');
      opt.value = ch;
      opt.textContent = ch;
      sel.appendChild(opt);
    }
  }

  function setupKeyboardViewport() {
    if (!window.visualViewport) return;
    const shell = $('appShell');
    const onResize = () => {
      if (activeView !== 'study') return;
      const vh = window.visualViewport.height;
      const isKb = vh < window.innerHeight * 0.78 && document.activeElement?.tagName === 'TEXTAREA';
      document.body.classList.toggle('kb-open', isKb);
      if (isKb) {
        shell.style.height = `${vh}px`;
        setQuestionCollapsed(true);
      } else {
        shell.style.height = '';
        if (!manualExpandLock && $('stageBody').scrollTop <= 28) setQuestionCollapsed(false);
      }
    };
    window.visualViewport.addEventListener('resize', onResize);
    $('userAnswerInput').addEventListener('focus', () => setTimeout(onResize, 120));
    $('userAnswerInput').addEventListener('blur', () => {
      document.body.classList.remove('kb-open');
      shell.style.height = '';
    });
  }

  function setupSwipeGesture() {
    const body = $('stageBody');
    let startX = 0, startY = 0, ignore = false;
    body.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) { ignore = true; return; }
      if (e.target.closest('textarea, input, select')) { ignore = true; return; }
      const x = e.touches[0].clientX;
      if (x < 24 || x > window.innerWidth - 24) { ignore = true; return; }
      ignore = false;
      startX = x;
      startY = e.touches[0].clientY;
    }, { passive: true });
    body.addEventListener('touchend', (e) => {
      if (ignore || !e.changedTouches.length) return;
      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.6) {
        if (dx < 0) goNext(); else goPrev();
      }
    }, { passive: true });
  }

  function bindEvents() {
    // 首页入口按钮
    $('homeWeightBtn').addEventListener('click', () => { syncWeightSliders(); openModal('weightModal'); });
    $('weightBtn').addEventListener('click', () => { syncWeightSliders(); openModal('weightModal'); });

    const openAi = () => {
      $('aiEndpoint').value = aiConfig.endpoint || '';
      $('aiToken').value = aiConfig.token || '';
      $('aiModel').value = aiConfig.model || '';
      $('aiTestStatus').textContent = '';
      openModal('aiModal');
    };
    $('homeAiBtn').addEventListener('click', openAi);
    $('aiConfigBtn').addEventListener('click', openAi);

    $('backHomeBtn').addEventListener('click', () => switchView('home'));
    $('startMockBtn').addEventListener('click', startMockExam);
    $('openBasicsBtn').addEventListener('click', () => switchView('basics'));
    $('exitBasicsBtn').addEventListener('click', () => switchView('home'));
    $('basicsClozeBtn').addEventListener('click', () => {
      basicsCloze = !basicsCloze;
      renderBasicsView();
    });
    $('basicsRevealAllBtn').addEventListener('click', () => {
      $('basicsBody').querySelectorAll('.cloze-blank').forEach((el) => el.classList.add('revealed'));
    });
    $('basicsBody').addEventListener('click', (e) => {
      const b = e.target.closest('.cloze-blank');
      if (b) b.classList.toggle('revealed');
    });
    $('basicsMarkDoneBtn').addEventListener('click', () => {
      const sec = BASICS[basicsIdx];
      if (!sec) return;
      state.basicsDone[sec.id] = !state.basicsDone[sec.id];
      saveState();
      renderBasicsView();
    });
    $('basicsPracticeBtn').addEventListener('click', () => {
      const sec = BASICS[basicsIdx];
      if (!sec) return;
      enterDeck('smart', { chapter: sec.chapterMatch, wrongOnly: false });
    });
    $('basicsNextSecBtn').addEventListener('click', () => {
      if (!BASICS.length) return;
      basicsIdx = (basicsIdx + 1) % BASICS.length;
      renderBasicsView();
    });

    // 筛选与开关
    $('chapterFilter').addEventListener('change', (e) => { currentChapter = e.target.value; });
    $('sourceFilter').addEventListener('change', (e) => { currentSource = e.target.value; });
    $('wrongOnlyToggle').addEventListener('change', (e) => { wrongOnly = e.target.checked; });
    $('wrongQuickBtn').addEventListener('click', () => {
      wrongOnly = !wrongOnly;
      $('wrongOnlyToggle').checked = wrongOnly;
      renderCard(pickNextCard());
    });

    const syncAutoNext = (checked) => {
      prefs.autoNextOnCorrect = checked;
      $('autoNextToggle').checked = checked;
      $('autoNextQuickToggle').checked = checked;
      savePrefs();
    };
    $('autoNextToggle').addEventListener('change', (e) => syncAutoNext(e.target.checked));
    $('autoNextQuickToggle').addEventListener('change', (e) => syncAutoNext(e.target.checked));

    // 分范围重置
    $('resetButton').addEventListener('click', () => {
      const scope = $('resetScopeSelect').value;
      const label = $('resetScopeSelect').selectedOptions[0].textContent;
      if (!confirm(`确定执行「${label}」吗？`)) return;
      if (scope === 'all') {
        state = { progress: {}, today: { date: todayStr(), count: 0 }, lastCut: null, mockCount: 0 };
      } else if (scope === 'wrong') {
        Object.keys(state.progress).forEach((id) => { state.progress[id].wrong = false; });
      } else {
        const ids = new Set(ALL_CARDS.filter((c) => c.deck === scope).map((c) => c.id));
        ids.forEach((id) => delete state.progress[id]);
      }
      saveState();
      renderHome();
    });

    $('undoCutButton').addEventListener('click', () => {
      if (!state.lastCut) return;
      state.progress[state.lastCut.id] = state.lastCut.prev;
      state.lastCut = null;
      saveState();
      renderHome();
    });

    // 刷题页：吸顶题干 & 滚动折叠
    $('stickyQuestion').addEventListener('click', () => {
      const next = !$('stickyQuestion').classList.contains('collapsed');
      manualExpandLock = !next;
      setQuestionCollapsed(next);
    });
    $('stageBody').addEventListener('scroll', () => {
      if (manualExpandLock) return;
      // 仅在向下滚动超过阈值且当前未折叠时自动收起；绝不在 scroll 中自动重新展开，
      // 避免折叠导致 Flex 容器 clientHeight 突增 -> scrollTop 被浏览器 clamp 回 0 -> 再次触发展开的死循环弹回
      if (!$('stickyQuestion').classList.contains('collapsed') && $('stageBody').scrollTop > 48) {
        setQuestionCollapsed(true);
      }
    }, { passive: true });

    // 纯背诵层双动作（直接默写自测 vs 展开答案）
    $('peekMnemonicBtn').addEventListener('click', () => { $('peekMnemonicBox').hidden = !$('peekMnemonicBox').hidden; });
    $('recallSelfTestBtn').addEventListener('click', () => enterWorkbench('write'));
    $('recallRevealBtn').addEventListener('click', revealRecallAnswer);

    // 答案区：🕳️ 关键词挖空背诵 + 点击单个词揭晓
    $('clozeToggleBtn').addEventListener('click', () => {
      prefs.clozeMode = !prefs.clozeMode;
      savePrefs();
      if (currentCard) renderStructuredAnswer(currentCard);
    });
    $('clozeRevealAllBtn').addEventListener('click', () => {
      $('structuredAnswer').querySelectorAll('.cloze-blank').forEach((el) => el.classList.add('revealed'));
    });
    $('structuredAnswer').addEventListener('click', (e) => {
      const blank = e.target.closest('.cloze-blank');
      if (blank) blank.classList.toggle('revealed');
    });

    // 三层工作台
    $('layerTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.layer-tab');
      if (btn) switchLayer(btn.dataset.layer);
    });
    $('backToWriteBtn').addEventListener('click', () => switchLayer('write'));
    $('gotoAnswerBtn').addEventListener('click', () => switchLayer('answer'));
    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        graderMode = btn.dataset.gmode;
        document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
        updateGraderPlaceholder();
      });
    });
    $('localGradeBtn').addEventListener('click', runLocalGrader);
    $('aiGradeBtn').addEventListener('click', runAiGrader);
    $('copyPromptBtn').addEventListener('click', copyGradingPrompt);

    // 辨析两步闯关
    $('judgeTrueBtn').addEventListener('click', () => handleJudgeClick('true'));
    $('judgeFalseBtn').addEventListener('click', () => handleJudgeClick('false'));
    $('showFullAnalysisBtn').addEventListener('click', () => {
      $('paneAnswer').hidden = false;
      $('showFullAnalysisBtn').hidden = true;
    });
    $('writeAnalysisBtn').addEventListener('click', () => enterWorkbench('write'));

    // 客观紧贴按钮 & 点击解析停留
    $('objInlineSubmitBtn').addEventListener('click', () => {
      if (objectiveSubmitted) goNext();
      else gradeObjective();
    });
    $('objectiveFeedback').addEventListener('click', () => {
      if (autoNextTimer) {
        clearAutoNext();
        $('objectiveFeedback').innerHTML = $('objectiveFeedback').innerHTML.replace(/ · 0\.8秒后自动切题（点此停留）/, ' · 已停留');
      }
    });

    // 评分与底栏
    $('ratingButtons').addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.id === 'cutButton') rateCard(5, true);
      else if (btn.dataset.score) rateCard(Number(btn.dataset.score), false);
    });
    $('prevButton').addEventListener('click', goPrev);
    $('nextButton').addEventListener('click', goNext);
    $('midActionBtn').addEventListener('click', () => { if (midBtnHandler) midBtnHandler(); });

    // 70分模考导航
    $('exitMockBtn').addEventListener('click', () => {
      if (mockSession && !mockSession.submitted && !confirm('确定退出当前模考吗？')) return;
      if (mockTimerHandle) clearInterval(mockTimerHandle);
      switchView('home');
    });
    $('submitMockBtn').addEventListener('click', submitMockExam);
    $('mockPrevBtn').addEventListener('click', () => {
      if (mockSession && mockSession.idx > 0) { mockSession.idx--; renderMockQuestion(); }
    });
    $('mockNextBtn').addEventListener('click', () => {
      if (mockSession && mockSession.idx < mockSession.questions.length - 1) { mockSession.idx++; renderMockQuestion(); }
    });

    // 权重与 AI 弹窗
    ['wTemplate', 'wSubjective', 'wAnalysis', 'wMulti', 'wSingle'].forEach((id) => {
      $(id).addEventListener('input', (e) => { $(`${id}Val`).textContent = `${Number(e.target.value).toFixed(1)}x`; });
    });
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => { weights = { ...PRESET_WEIGHTS[btn.dataset.preset] }; syncWeightSliders(); });
    });
    $('saveWeightsBtn').addEventListener('click', () => {
      weights = {
        template: Number($('wTemplate').value),
        subjective: Number($('wSubjective').value),
        analysis: Number($('wAnalysis').value),
        multi: Number($('wMulti').value),
        single: Number($('wSingle').value),
      };
      localStorage.setItem(WEIGHTS_KEY, JSON.stringify(weights));
      closeModal('weightModal');
      if (activeView === 'home') renderHome();
      else renderCard(pickNextCard());
    });

    $('saveAiBtn').addEventListener('click', () => {
      aiConfig = { endpoint: $('aiEndpoint').value.trim(), token: $('aiToken').value.trim(), model: $('aiModel').value.trim() };
      localStorage.setItem(AI_CFG_KEY, JSON.stringify(aiConfig));
      closeModal('aiModal');
    });
    $('testAiBtn').addEventListener('click', async () => {
      const ep = $('aiEndpoint').value.trim();
      if (!ep) { $('aiTestStatus').textContent = '请先输入转发接口 URL。'; return; }
      $('aiTestStatus').textContent = '测试中...';
      try {
        const headers = { 'Content-Type': 'application/json' };
        const tk = $('aiToken').value.trim();
        if (tk) headers.Authorization = `Bearer ${tk}`;
        const resp = await fetch(ep, {
          method: 'POST', headers,
          body: JSON.stringify({ model: $('aiModel').value.trim() || 'deepseek-chat', messages: [{ role: 'user', content: '只回复两个字：正常' }] }),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        $('aiTestStatus').textContent = '✓ 连接成功！';
      } catch (e) {
        $('aiTestStatus').textContent = `✕ 失败：${e.message}`;
      }
    });

    document.querySelectorAll('[data-close]').forEach((btn) => btn.addEventListener('click', () => closeModal(btn.dataset.close)));
    document.querySelectorAll('.modal-backdrop').forEach((bg) => bg.addEventListener('click', (e) => { if (e.target === bg) bg.hidden = true; }));

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      $('installButton').hidden = false;
    });
    $('installButton').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $('installButton').hidden = true;
    });
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  initFilters();
  bindEvents();
  setupKeyboardViewport();
  setupSwipeGesture();
  updateCountdown();
  setInterval(updateCountdown, 60_000);
  switchView('home');
})();
