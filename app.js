(() => {
  'use strict';

  const STORAGE_KEY = 'hit_mayuan_2026_state_v1';
  const WEIGHTS_KEY = 'hit_mayuan_2026_weights_v1';
  const AI_CFG_KEY = 'hit_mayuan_2026_ai_v1';

  const DECK = window.MAYUAN_DECK || { cards: [], stats: {} };
  const ALL_CARDS = DECK.cards || [];

  const DEFAULT_WEIGHTS = {
    template: 1.0,
    subjective: 1.0,
    analysis: 1.0,
    multi: 1.0,
    single: 1.0,
  };

  const PRESET_WEIGHTS = {
    exam: { template: 1.0, subjective: 1.0, analysis: 1.0, multi: 1.0, single: 1.0 },
    subjective: { template: 1.5, subjective: 2.5, analysis: 2.0, multi: 0.5, single: 0.3 },
    objective: { template: 0.4, subjective: 0.4, analysis: 1.0, multi: 2.5, single: 1.8 },
  };

  const MODE_TITLES = {
    smart: '智能加权冲刺',
    template: '答题技巧与必背模板',
    subjective: '26秋核心主观题',
    analysis: '辨析防坑专项',
    objective: '交互式客观刷题',
  };

  // 运行时状态
  let state = loadJSON(STORAGE_KEY, {
    progress: {}, // id -> { score: 0..5, cut: false, wrong: false, reviews: 0, lastAt: 0 }
    today: { date: todayStr(), count: 0 },
    lastCut: null,
  });
  let weights = { ...DEFAULT_WEIGHTS, ...loadJSON(WEIGHTS_KEY, {}) };
  let aiConfig = loadJSON(AI_CFG_KEY, { endpoint: '', token: '', model: '' });

  let currentMode = 'smart';
  let currentChapter = 'all';
  let currentSource = 'all';
  let wrongOnly = false;
  let graderMode = 'outline'; // outline | full

  let historyStack = [];
  let currentCard = null;
  let pickedOptions = new Set();
  let objectiveSubmitted = false;
  let judgeSubmitted = false;
  let deferredInstallPrompt = null;

  const $ = (id) => document.getElementById(id);

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function ensureToday() {
    const t = todayStr();
    if (!state.today || state.today.date !== t) {
      state.today = { date: t, count: 0 };
    }
  }

  function getCardProg(id) {
    return state.progress[id] || { score: 0, cut: false, wrong: false, reviews: 0, lastAt: 0 };
  }

  function effectiveWeight(card) {
    const base = Number(card.examWeight || 1);
    if (card.deck === 'template') return +(base * weights.template).toFixed(2);
    if (card.deck === 'subjective') return +(base * weights.subjective).toFixed(2);
    if (card.deck === 'analysis') return +(base * weights.analysis).toFixed(2);
    if (card.deck === 'objective') {
      return +(base * (card.isMulti ? weights.multi : weights.single)).toFixed(2);
    }
    return base;
  }

  function computePriority(card) {
    const prog = getCardProg(card.id);
    if (prog.cut) return -1;
    const ew = effectiveWeight(card);
    if (ew <= 0) return 0;
    const deficit = 6 - (prog.score || 0); // 未学=6, 1分=5, ..., 5分=1
    const wrongBoost = prog.wrong ? 1.8 : 1.0;
    const tagBoost = /必考|必背|必刷/.test(card.priorityTag || '') ? 1.35 : 1.0;
    const recencyPenalty = prog.lastAt && Date.now() - prog.lastAt < 90_000 ? 0.35 : 1.0;
    return ew * deficit * wrongBoost * tagBoost * recencyPenalty;
  }

  function getFilteredPool() {
    return ALL_CARDS.filter((c) => {
      if (currentMode !== 'smart' && c.deck !== currentMode) return false;
      if (currentChapter !== 'all' && c.chapter !== currentChapter) return false;
      if (currentMode === 'objective' && currentSource !== 'all') {
        if (currentSource === 'mock') {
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

  function pickNextCard(excludeId = null) {
    const pool = getFilteredPool();
    if (!pool.length) return null;
    const active = pool.filter((c) => !getCardProg(c.id).cut);
    const candidates = active.length ? active : pool;

    const scored = candidates
      .filter((c) => candidates.length === 1 || c.id !== excludeId)
      .map((c) => ({ card: c, p: computePriority(c) }))
      .sort((a, b) => b.p - a.p);

    if (!scored.length) return candidates[0];
    // 在前 3 名高优卡中做加权随机，既保证高分弱项绝对优先，又避免死循环
    const topK = scored.slice(0, Math.min(3, scored.length));
    const sum = topK.reduce((s, x) => s + Math.max(x.p, 0.1), 0);
    let r = Math.random() * sum;
    for (const item of topK) {
      r -= Math.max(item.p, 0.1);
      if (r <= 0) return item.card;
    }
    return topK[0].card;
  }

  // ===== 倒计时 =====
  function updateCountdown() {
    const target = new Date(DECK.examDate || '2026-12-13T13:00:00+08:00').getTime();
    const diff = target - Date.now();
    const el = $('countdownBadge');
    if (diff <= 0) {
      el.textContent = '考试进行中/已结束';
      return;
    }
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff % 86400000) / 3600000);
    el.textContent = `距12.13考 ${days}天${hours}时`;
  }

  // ===== 章节下拉框初始化 =====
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

  // ===== 顶部数量与统计更新 =====
  function updateStats() {
    ensureToday();
    const counts = {
      smart: ALL_CARDS.length,
      template: ALL_CARDS.filter((c) => c.deck === 'template').length,
      subjective: ALL_CARDS.filter((c) => c.deck === 'subjective').length,
      analysis: ALL_CARDS.filter((c) => c.deck === 'analysis').length,
      objective: ALL_CARDS.filter((c) => c.deck === 'objective').length,
    };
    $('smartCount').textContent = `${counts.smart}张`;
    $('templateCount').textContent = `${counts.template}张`;
    $('subjectiveCount').textContent = `${counts.subjective}张`;
    $('analysisCount').textContent = `${counts.analysis}张`;
    $('objectiveCount').textContent = `${counts.objective}题`;

    const pool = getFilteredPool();
    let studied = 0;
    let weightedSum = 0;
    let weightedTotal = 0;
    let wrongTotal = 0;

    for (const c of pool) {
      const p = getCardProg(c.id);
      const w = Math.max(effectiveWeight(c), 0.1);
      weightedTotal += w * 5;
      if (p.cut) {
        studied++;
        weightedSum += w * 5;
      } else if (p.score > 0) {
        studied++;
        weightedSum += w * p.score;
      }
      if (p.wrong && !p.cut) wrongTotal++;
    }

    const pct = weightedTotal > 0 ? Math.round((weightedSum / weightedTotal) * 100) : 0;
    $('studiedCount').textContent = `${studied}/${pool.length}`;
    $('masteryPercent').textContent = `${pct}%`;
    $('todayCount').textContent = `${state.today.count}`;
    $('wrongCount').textContent = `${wrongTotal}`;
    $('progressBar').style.width = `${pct}%`;

    $('undoCutButton').hidden = !state.lastCut;
    $('graderEngineTag').textContent = aiConfig.endpoint ? 'AI转发 + 本地采分点' : '本地采分点引擎（离线）';
  }

  // ===== 渲染当前卡片 =====
  function renderCard(card) {
    currentCard = card;
    pickedOptions = new Set();
    objectiveSubmitted = false;
    judgeSubmitted = false;

    const answerPanel = $('answerPanel');
    const ratingPanel = $('ratingPanel');
    const gradeResult = $('gradeResult');
    const judgeFeedback = $('judgeFeedback');
    const objFeedback = $('objectiveFeedback');

    answerPanel.hidden = true;
    ratingPanel.hidden = true;
    gradeResult.hidden = true;
    judgeFeedback.hidden = true;
    objFeedback.hidden = true;
    $('userAnswerInput').value = '';

    if (!card) {
      $('cardChapter').textContent = '空';
      $('cardPriority').hidden = true;
      $('cardWeight').textContent = '-';
      $('cardScore').textContent = '-';
      $('cardKindLabel').textContent = '提示';
      $('cardIdLabel').textContent = '';
      $('questionText').textContent = '当前筛选条件下没有卡片，请取消“仅错题/未会”或切换章节。';
      $('analysisJudgeBox').hidden = true;
      $('objectiveBox').hidden = true;
      $('graderBox').hidden = true;
      $('revealRow').hidden = true;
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
    $('cardWeight').textContent = `权重 ${ew}`;
    $('cardScore').textContent = prog.cut ? '已标会' : prog.score ? `掌握 ${prog.score}/5` : '未学习';
    $('cardIdLabel').textContent = card.id;
    $('questionText').textContent = card.question;

    // 重置辨析按钮样式
    $('judgeTrueBtn').className = 'judge-btn';
    $('judgeFalseBtn').className = 'judge-btn';
    $('judgeTrueBtn').disabled = false;
    $('judgeFalseBtn').disabled = false;

    if (card.deck === 'objective') {
      $('cardKindLabel').textContent = card.isMulti ? '多选题（2分 · 错漏均0分）' : '单选题（1分）';
      $('analysisJudgeBox').hidden = true;
      $('graderBox').hidden = true;
      $('revealRow').hidden = true;
      $('objectiveBox').hidden = false;
      $('objectiveRuleHint').textContent = card.isMulti
        ? '多选题（2分，错选/漏选均 0 分）：勾选所有正确项后提交'
        : '单选题（1分）：点击选项即刻判分';
      $('multiSubmitRow').hidden = !card.isMulti;
      renderObjectiveOptions(card);
    } else {
      const kindMap = {
        template: '答题技巧 / 必背模板',
        subjective: `核心主观题（基准分值 ${card.examWeight}）`,
        analysis: '辨析防坑题（8分）',
      };
      $('cardKindLabel').textContent = kindMap[card.deck] || '闪卡';
      $('objectiveBox').hidden = true;
      $('analysisJudgeBox').hidden = card.deck !== 'analysis';
      $('graderBox').hidden = false;
      $('revealRow').hidden = false;
      $('revealBtn').textContent = '查看标准答案与口诀';
      updateGraderPlaceholder();
    }

    // 预填充答案区
    if (card.mnemonic) {
      $('mnemonicText').textContent = card.mnemonic;
      $('mnemonicCard').hidden = false;
    } else {
      $('mnemonicCard').hidden = true;
    }

    if (card.answer && typeof card.answer === 'object') {
      $('ansConcept').textContent = card.answer.concept || '';
      $('ansRelation').textContent = card.answer.relation || '';
      $('ansMethodology').textContent = card.answer.methodology || '';
      $('structuredAnswer').hidden = false;
    } else {
      $('structuredAnswer').hidden = true;
    }

    if (Array.isArray(card.rubric) && card.rubric.length) {
      $('rubricList').innerHTML = card.rubric
        .map((r) => `<li><strong>[${r.weight}分]</strong> ${escapeHtml(r.point)}</li>`)
        .join('');
      $('rubricPreview').hidden = false;
    } else {
      $('rubricPreview').hidden = true;
    }

    $('cardSourceFoot').textContent = `来源：${card.source || '26秋马原题库'}`;
  }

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
    }
  }

  function gradeObjective() {
    if (!currentCard || objectiveSubmitted) return;
    if (!pickedOptions.size) {
      alert('请至少选择一个选项');
      return;
    }
    objectiveSubmitted = true;
    const ansSet = new Set(currentCard.answer);
    const isExact =
      pickedOptions.size === ansSet.size && [...pickedOptions].every((k) => ansSet.has(k));

    const buttons = $('optionsList').querySelectorAll('.opt-btn');
    buttons.forEach((b) => {
      const k = b.dataset.key;
      b.classList.remove('picked');
      if (ansSet.has(k)) {
        b.classList.add('correct');
      } else if (pickedOptions.has(k) && !ansSet.has(k)) {
        b.classList.add('wrong');
      }
      b.disabled = true;
    });

    const fb = $('objectiveFeedback');
    fb.hidden = false;
    fb.className = `objective-feedback ${isExact ? 'ok' : 'bad'}`;
    const pickedStr = [...pickedOptions].sort().join('');
    const ansStr = [...ansSet].sort().join('');
    fb.innerHTML = `<strong>${isExact ? '✓ 回答正确！' : `✕ 回答错误（你选了 ${pickedStr}，正确答案 ${ansStr}）`}</strong><br/>${escapeHtml(currentCard.explanation || '')}`;

    // 自动记录错题/复习
    const p = getCardProg(currentCard.id);
    ensureToday();
    state.today.count++;
    state.progress[currentCard.id] = {
      ...p,
      score: isExact ? Math.max(p.score, 4) : 1,
      wrong: !isExact,
      reviews: (p.reviews || 0) + 1,
      lastAt: Date.now(),
    };
    saveState();
    updateStats();
    $('ratingPanel').hidden = false;
  }

  // ===== 辨析正误点选 =====
  function handleJudgeClick(val) {
    if (!currentCard || judgeSubmitted) return;
    judgeSubmitted = true;
    const userBool = val === 'true';
    const isRight = userBool === Boolean(currentCard.isCorrect);

    $('judgeTrueBtn').disabled = true;
    $('judgeFalseBtn').disabled = true;
    const chosenBtn = userBool ? $('judgeTrueBtn') : $('judgeFalseBtn');
    const rightBtn = currentCard.isCorrect ? $('judgeTrueBtn') : $('judgeFalseBtn');
    chosenBtn.classList.add(isRight ? 'correct' : 'wrong');
    if (!isRight) rightBtn.classList.add('correct');

    const fb = $('judgeFeedback');
    fb.hidden = false;
    fb.className = `judge-feedback ${isRight ? 'ok' : 'bad'}`;
    fb.innerHTML = isRight
      ? `<strong>✓ 判断准确！</strong> 该命题确实是<strong>${currentCard.isCorrect ? '正确' : '错误'}</strong>的。你可以继续在下方输入理由做采分点自检，或直接展开标准答案。`
      : `<strong>✕ 判断踩坑！</strong> 该命题实际是<strong>${currentCard.isCorrect ? '正确' : '错误'}</strong>的！已自动标为错题，请查看下方纠错解析。`;

    if (!isRight) {
      const p = getCardProg(currentCard.id);
      state.progress[currentCard.id] = { ...p, wrong: true, score: Math.min(p.score || 1, 1), lastAt: Date.now() };
      saveState();
      updateStats();
    }
    revealAnswer();
  }

  // ===== 双引擎判题：1) 本地采分点秒判 =====
  function runLocalGrader() {
    if (!currentCard || !Array.isArray(currentCard.rubric)) return;
    const raw = $('userAnswerInput').value.trim();
    if (!raw) {
      alert('请先输入你的答案或核心思路关键词！');
      return;
    }
    const text = raw.toLowerCase();
    let earned = 0;
    let total = 0;
    const rows = [];

    for (const r of currentCard.rubric) {
      total += r.weight;
      const matched = (r.keywords || []).filter((kw) => text.includes(kw.toLowerCase()));
      // 思路速检模式命中 >= 1 个核心词即算覆盖；完整作答模式若关键词 >= 3 个则需命中 >= 2 个拿满分，命中 1 个拿一半
      let pts = 0;
      let status = 'miss';
      if (graderMode === 'outline') {
        if (matched.length >= 1) {
          pts = r.weight;
          status = 'hit';
        }
      } else {
        const need = (r.keywords || []).length >= 3 ? 2 : 1;
        if (matched.length >= need) {
          pts = r.weight;
          status = 'hit';
        } else if (matched.length >= 1) {
          pts = +(r.weight * 0.5).toFixed(1);
          status = 'hit';
        }
      }
      earned += pts;
      rows.push({ point: r.point, weight: r.weight, pts, status, matched });
    }

    const ratio = total > 0 ? earned / total : 0;
    const examScaled = Math.round(ratio * currentCard.examWeight * 10) / 10;

    const box = $('gradeResult');
    box.hidden = false;
    box.innerHTML = `
      <div class="grade-score-bar">
        <span>本地采分点（${graderMode === 'outline' ? '思路速检' : '完整作答'}）</span>
        <span class="grade-score-num">${earned}/${total} 点（折合 ${examScaled}/${currentCard.examWeight} 分）</span>
      </div>
      <ul class="rubric-check-list">
        ${rows
          .map(
            (r) => `<li class="${r.status}">
              <span>${r.status === 'hit' ? '✓' : '✕'} ${escapeHtml(r.point)}</span>
              <strong>${r.pts}/${r.weight}</strong>
            </li>`
          )
          .join('')}
      </ul>
    `;

    // 若得分 < 60% 自动标记错题，同时展开标准答案方便对照补漏
    const p = getCardProg(currentCard.id);
    ensureToday();
    state.today.count++;
    state.progress[currentCard.id] = {
      ...p,
      wrong: ratio < 0.6,
      score: Math.max(1, Math.min(5, Math.round(ratio * 5))),
      reviews: (p.reviews || 0) + 1,
      lastAt: Date.now(),
    };
    saveState();
    updateStats();
    revealAnswer();
  }

  // ===== 双引擎判题：2) 自定义服务器转发 AI 深度判题 =====
  function buildGradingPrompt(card, userText) {
    const rubricText = (card.rubric || [])
      .map((r, i) => `${i + 1}. [${r.weight}分] ${r.point}（关键词：${r.keywords.join('、')}）`)
      .join('\n');
    const stdAns = card.answer
      ? `【概念】${card.answer.concept}\n【辩证关系】${card.answer.relation}\n【方法论】${card.answer.methodology}`
      : '';
    return `你是哈尔滨工业大学《马克思主义基本原理》期末阅卷老师。请严格按照以下采分点批改学生作答。
作答模式：${graderMode === 'outline' ? '思路速检（学生只写框架和关键词，命中核心维度即可给分）' : '完整作答（按闭卷考场「概念+辩证关系+方法论」标准严格打分）'}
题目（满分 ${card.examWeight} 分）：${card.question}
采分点：
${rubricText}
参考答案：
${stdAns}

学生作答：
${userText}

请用简洁中文输出：
1. 预估得分：X / ${card.examWeight} 分
2. 采分点逐条判定（✓ 命中 / ✕ 遗漏）
3. 一句最关键的考场提分建议`;
  }

  async function runAiGrader() {
    if (!currentCard) return;
    const raw = $('userAnswerInput').value.trim();
    if (!raw) {
      alert('请先输入你的答案或思路再点 AI 判题！');
      return;
    }
    if (!aiConfig.endpoint) {
      openModal('aiModal');
      $('aiTestStatus').textContent = '请先填写你的服务器转发地址（或先使用左侧“采分点秒判”）。';
      return;
    }

    const box = $('gradeResult');
    box.hidden = false;
    box.innerHTML = `<div class="grade-score-bar"><span>AI 阅卷中...</span><span>请稍候</span></div>`;

    const prompt = buildGradingPrompt(currentCard, raw);
    const headers = { 'Content-Type': 'application/json' };
    if (aiConfig.token) {
      headers.Authorization = `Bearer ${aiConfig.token}`;
    }

    try {
      // 同时兼容 OpenAI /v1/chat/completions 与自建 /api/grade 转发协议
      const body = {
        model: aiConfig.model || 'deepseek-chat',
        temperature: 0.2,
        messages: [
          { role: 'system', content: '你是严谨简洁的大学马原阅卷老师，直接给分、逐点核对并提一句改写建议。' },
          { role: 'user', content: prompt },
        ],
      };
      const resp = await fetch(aiConfig.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 120)}`);
      }
      const data = await resp.json();
      const content =
        data?.choices?.[0]?.message?.content ||
        data?.reply ||
        data?.content ||
        JSON.stringify(data);

      box.innerHTML = `
        <div class="grade-score-bar">
          <span>AI 深度阅卷反馈</span>
          <span class="grade-score-num">已批改</span>
        </div>
        <div style="white-space:pre-wrap;line-height:1.6;">${escapeHtml(content)}</div>
      `;
      revealAnswer();
    } catch (err) {
      box.innerHTML = `
        <div class="grade-score-bar">
          <span>AI 调用失败（已保留本地秒判可用）</span>
        </div>
        <p style="margin:0;color:#b91c1c;">${escapeHtml(err.message)}</p>
      `;
    }
  }

  function copyGradingPrompt() {
    if (!currentCard) return;
    const raw = $('userAnswerInput').value.trim() || '（我先输入思路在这里）';
    const prompt = buildGradingPrompt(currentCard, raw);
    navigator.clipboard?.writeText(prompt).then(
      () => {
        const btn = $('copyPromptBtn');
        const old = btn.textContent;
        btn.textContent = '已复制';
        setTimeout(() => (btn.textContent = old), 1200);
      },
      () => alert('复制失败，请手动复制')
    );
  }

  function revealAnswer() {
    $('answerPanel').hidden = false;
    $('ratingPanel').hidden = false;
    $('revealRow').hidden = true;
  }

  function updateGraderPlaceholder() {
    $('userAnswerInput').placeholder =
      graderMode === 'outline'
        ? '【思路速检】写核心关键词/框架即可（如：概念+辩证关系+方法论，手机可点语音输入）...'
        : '【完整作答】按考场标准写完整段落，系统将按采分点严格打分...';
  }

  // ===== 掌握度评分与斩题 =====
  function rateCard(score, isCut = false) {
    if (!currentCard) return;
    ensureToday();
    const prev = getCardProg(currentCard.id);
    if (isCut) {
      state.lastCut = { id: currentCard.id, prev: { ...prev } };
    }
    state.today.count++;
    state.progress[currentCard.id] = {
      score: isCut ? 5 : score,
      cut: isCut ? true : false,
      wrong: !isCut && score <= 2,
      reviews: (prev.reviews || 0) + 1,
      lastAt: Date.now(),
    };
    saveState();
    updateStats();
    goNext();
  }

  function goNext() {
    if (currentCard) historyStack.push(currentCard.id);
    if (historyStack.length > 50) historyStack.shift();
    const next = pickNextCard(currentCard?.id || null);
    renderCard(next);
  }

  function goPrev() {
    if (!historyStack.length) return;
    const prevId = historyStack.pop();
    const card = ALL_CARDS.find((c) => c.id === prevId);
    if (card) renderCard(card);
  }

  // ===== 弹窗工具 =====
  function openModal(id) {
    $(id).hidden = false;
  }
  function closeModal(id) {
    $(id).hidden = true;
  }

  function syncWeightSliders() {
    const map = [
      ['wTemplate', 'wTemplateVal', 'template'],
      ['wSubjective', 'wSubjectiveVal', 'subjective'],
      ['wAnalysis', 'wAnalysisVal', 'analysis'],
      ['wMulti', 'wMultiVal', 'multi'],
      ['wSingle', 'wSingleVal', 'single'],
    ];
    for (const [id, valId, key] of map) {
      $(id).value = weights[key];
      $(valId).textContent = `${Number(weights[key]).toFixed(1)}x`;
    }
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // ===== 事件绑定 =====
  function bindEvents() {
    // 模式切换
    $('modeTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.mode-tab');
      if (!btn) return;
      currentMode = btn.dataset.mode;
      $('modeTabs').querySelectorAll('.mode-tab').forEach((b) => b.classList.remove('selected'));
      btn.classList.add('selected');
      $('deckTitle').textContent = MODE_TITLES[currentMode] || '马原冲刺';
      $('sourceFilter').hidden = currentMode !== 'objective';
      updateStats();
      renderCard(pickNextCard());
    });

    $('chapterFilter').addEventListener('change', (e) => {
      currentChapter = e.target.value;
      updateStats();
      renderCard(pickNextCard());
    });

    $('sourceFilter').addEventListener('change', (e) => {
      currentSource = e.target.value;
      updateStats();
      renderCard(pickNextCard());
    });

    $('wrongOnlyToggle').addEventListener('change', (e) => {
      wrongOnly = e.target.checked;
      updateStats();
      renderCard(pickNextCard());
    });

    // 辨析正误
    $('judgeTrueBtn').addEventListener('click', () => handleJudgeClick('true'));
    $('judgeFalseBtn').addEventListener('click', () => handleJudgeClick('false'));

    // 多选提交
    $('submitMultiBtn').addEventListener('click', gradeObjective);

    // 作答模式切换
    document.querySelectorAll('.mini-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        graderMode = btn.dataset.gmode;
        document.querySelectorAll('.mini-tab').forEach((b) => b.classList.remove('selected'));
        btn.classList.add('selected');
        updateGraderPlaceholder();
      });
    });

    $('localGradeBtn').addEventListener('click', runLocalGrader);
    $('aiGradeBtn').addEventListener('click', runAiGrader);
    $('copyPromptBtn').addEventListener('click', copyGradingPrompt);
    $('revealBtn').addEventListener('click', revealAnswer);

    // 评分按钮
    $('ratingButtons').addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.id === 'cutButton') {
        rateCard(5, true);
      } else if (btn.dataset.score) {
        rateCard(Number(btn.dataset.score), false);
      }
    });

    $('undoCutButton').addEventListener('click', () => {
      if (!state.lastCut) return;
      const { id, prev } = state.lastCut;
      state.progress[id] = prev;
      state.lastCut = null;
      saveState();
      updateStats();
      const card = ALL_CARDS.find((c) => c.id === id);
      if (card) renderCard(card);
    });

    $('prevButton').addEventListener('click', goPrev);
    $('nextButton').addEventListener('click', goNext);
    $('resetButton').addEventListener('click', () => {
      if (!confirm('确定要清空所有学习记录与错题本吗？')) return;
      state = { progress: {}, today: { date: todayStr(), count: 0 }, lastCut: null };
      saveState();
      updateStats();
      renderCard(pickNextCard());
    });

    // 权重弹窗
    $('weightBtn').addEventListener('click', () => {
      syncWeightSliders();
      openModal('weightModal');
    });

    ['wTemplate', 'wSubjective', 'wAnalysis', 'wMulti', 'wSingle'].forEach((id) => {
      $(id).addEventListener('input', (e) => {
        $(`${id}Val`).textContent = `${Number(e.target.value).toFixed(1)}x`;
      });
    });

    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        weights = { ...PRESET_WEIGHTS[btn.dataset.preset] };
        syncWeightSliders();
      });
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
      updateStats();
      renderCard(pickNextCard());
    });

    // AI 弹窗
    $('aiConfigBtn').addEventListener('click', () => {
      $('aiEndpoint').value = aiConfig.endpoint || '';
      $('aiToken').value = aiConfig.token || '';
      $('aiModel').value = aiConfig.model || '';
      $('aiTestStatus').textContent = '';
      openModal('aiModal');
    });

    $('saveAiBtn').addEventListener('click', () => {
      aiConfig = {
        endpoint: $('aiEndpoint').value.trim(),
        token: $('aiToken').value.trim(),
        model: $('aiModel').value.trim(),
      };
      localStorage.setItem(AI_CFG_KEY, JSON.stringify(aiConfig));
      updateStats();
      closeModal('aiModal');
    });

    $('testAiBtn').addEventListener('click', async () => {
      const ep = $('aiEndpoint').value.trim();
      if (!ep) {
        $('aiTestStatus').textContent = '请先输入转发接口 URL。';
        return;
      }
      $('aiTestStatus').textContent = '正在测试连接...';
      try {
        const headers = { 'Content-Type': 'application/json' };
        const tk = $('aiToken').value.trim();
        if (tk) headers.Authorization = `Bearer ${tk}`;
        const resp = await fetch(ep, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: $('aiModel').value.trim() || 'deepseek-chat',
            messages: [{ role: 'user', content: '只回复两个字：正常' }],
          }),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        $('aiTestStatus').textContent = '✓ 连接成功！可以点击保存并开始 AI 深度判题。';
      } catch (e) {
        $('aiTestStatus').textContent = `✕ 连接失败：${e.message}（请检查 CORS 跨域头或接口地址）`;
      }
    });

    // 关闭弹窗
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.addEventListener('click', (e) => {
        if (e.target === bg) bg.hidden = true;
      });
    });

    // PWA 安装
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

  // ===== 启动 =====
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  initFilters();
  bindEvents();
  updateCountdown();
  setInterval(updateCountdown, 60_000);
  updateStats();
  renderCard(pickNextCard());
})();
