/* =========================================================================
 * util.js — 基础工具层
 * 日期 / 时长 / 提示 / 震动 / 音效 / 任务智能归类
 * ========================================================================= */
(function (global) {
  'use strict';

  /* ----------------------------- DOM 快捷 ----------------------------- */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  /* ----------------------------- 通用工具 ----------------------------- */
  function uid(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }
  function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function debounce(fn, wait) {
    let t = null;
    return function () {
      const args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(self, args); }, wait || 200);
    };
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ----------------------------- 日期 ----------------------------- */
  const DAY_MS = 86400000;
  const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];

  function startOfDay(d) {
    const x = new Date(d || Date.now());
    x.setHours(0, 0, 0, 0);
    return x.getTime();
  }
  function startOfWeek(d) {
    // 以周一为一周起点
    const x = new Date(startOfDay(d));
    const wd = (x.getDay() + 6) % 7;
    x.setDate(x.getDate() - wd);
    return x.getTime();
  }
  function startOfMonth(d) {
    const x = new Date(d || Date.now());
    x.setDate(1); x.setHours(0, 0, 0, 0);
    return x.getTime();
  }
  function addDays(ts, n) { return ts + n * DAY_MS; }
  function dayKey(ts) {
    const d = new Date(ts == null ? Date.now() : ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function isSameDay(a, b) { return dayKey(a) === dayKey(b); }

  /** 'YYYY-MM-DD' → 当天 00:00 的时间戳（按本地时区解析，避免被当成 UTC） */
  function parseDayKey(key) {
    const p = String(key || '').split('-');
    const d = new Date(+p[0], (+p[1] || 1) - 1, +p[2] || 1);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  /** 某天是星期几：0=周日 … 6=周六 */
  function weekdayOf(key) { return new Date(parseDayKey(key)).getDay(); }
  function shiftKey(key, n) { return dayKey(parseDayKey(key) + n * DAY_MS); }
  /** 'HH:MM' → 当天分钟数 */
  function parseClock(text) {
    const m = String(text || '').match(/(\d{1,2})\s*[:：.]\s*(\d{2})/);
    if (!m) return null;
    return clamp(+m[1], 0, 23) * 60 + clamp(+m[2], 0, 59);
  }
  function fmtHM(min) {
    const m = clamp(Math.round(min || 0), 0, 24 * 60);
    return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60);
  }

  function fmtClock(sec) {
    const s = Math.max(0, Math.round(sec));
    return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
  }
  function fmtMinutes(min) {
    const m = Math.round(min || 0);
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60), r = m % 60;
    return r ? h + ' 小时 ' + r + ' 分' : h + ' 小时';
  }
  function fmtMinutesShort(min) {
    const m = Math.round(min || 0);
    if (m < 60) return m + 'm';
    return (m / 60).toFixed(m % 60 === 0 ? 0 : 1) + 'h';
  }

  function fmtDateLabel(ts) {
    const d = new Date(ts);
    const today = startOfDay();
    const diff = Math.round((startOfDay(d) - today) / DAY_MS);
    if (diff === 0) return '今天';
    if (diff === 1) return '明天';
    if (diff === 2) return '后天';
    if (diff === -1) return '昨天';
    if (diff > 2 && diff < 7) return '周' + WEEK_CN[d.getDay()];
    return (d.getMonth() + 1) + '/' + d.getDate();
  }

  function fmtDue(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const time = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    const isZeroTime = d.getHours() === 0 && d.getMinutes() === 0;
    const label = fmtDateLabel(ts);
    return isZeroTime ? label : label + ' ' + time;
  }
  function isOverdue(ts) { return !!ts && ts < Date.now(); }

  function greeting() {
    const h = new Date().getHours();
    if (h < 5) return '夜深了';
    if (h < 9) return '早上好';
    if (h < 12) return '上午好';
    if (h < 14) return '中午好';
    if (h < 18) return '下午好';
    if (h < 23) return '晚上好';
    return '夜深了';
  }
  function todayLabel() {
    const d = new Date();
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 周' + WEEK_CN[d.getDay()];
  }

  /* ----------------------------- 提示 / 反馈 ----------------------------- */
  let toastTimer = null;
  function hideToast() {
    const el = $('#toast');
    if (el) el.classList.remove('is-show');
  }
  /**
   * 通用提示条。
   * opts.action 存在时渲染一个「撤销/恢复」按钮（PAIN-2 软删除撤销用）。
   */
  function toast(msg, ms, opts) {
    const el = $('#toast');
    if (!el) return;
    clearTimeout(toastTimer);
    if (opts && opts.action) {
      el.innerHTML = '';
      const span = document.createElement('span');
      span.className = 'toast__msg';
      span.textContent = msg;
      const btn = document.createElement('button');
      btn.className = 'toast__act';
      btn.type = 'button';
      btn.textContent = opts.action;
      btn.addEventListener('click', function () {
        try { if (opts.onAction) opts.onAction(); } catch (e) { console.error(e); }
        hideToast();
      });
      el.appendChild(span);
      el.appendChild(btn);
    } else {
      el.textContent = msg;
    }
    el.classList.add('is-show');
    toastTimer = setTimeout(hideToast, ms || 1900);
  }

  /** 轻震动：优先走原生桥，其次 WebView 的标准 API */
  function haptic(kind) {
    const s = global.Store && global.Store.state && global.Store.state.settings;
    if (s && s.vibrate === false) return;
    const map = { light: 12, medium: 22, success: [14, 60, 22], warn: [30, 50, 30] };
    const pattern = map[kind] || map.light;
    try {
      if (global.AndroidBridge && typeof global.AndroidBridge.vibrate === 'function') {
        global.AndroidBridge.vibrate(Array.isArray(pattern) ? pattern[0] : pattern);
        return;
      }
      if (navigator.vibrate) navigator.vibrate(pattern);
    } catch (e) { /* 忽略：部分环境不支持震动 */ }
  }

  /** 温和的结束提示音：合成正弦单音，无需音频资源文件 */
  let audioCtx = null;
  function beep(kind) {
    const s = global.Store && global.Store.state && global.Store.state.settings;
    if (s && s.sound === false) return;
    try {
      const AC = global.AudioContext || global.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const notes = kind === 'break' ? [523.25, 659.25] : [659.25, 523.25];
      const t0 = audioCtx.currentTime;
      notes.forEach(function (freq, i) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        const at = t0 + i * 0.22;
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(0.11, at + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.5);
        osc.connect(gain); gain.connect(audioCtx.destination);
        osc.start(at); osc.stop(at + 0.55);
      });
    } catch (e) { /* 忽略 */ }
  }

  /* ----------------------------- 图标 ----------------------------- */
  const ICONS = {
    check: '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7"/></svg>',
    pin: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 14.5 12 8l6 6.5"/><path d="M6 20h12"/></svg>',
    clock: '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>',
    tomato: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="14" r="7"/><path d="M12 7c0-2 1.5-3.5 3.5-4M12 7c0-2-1.5-3.5-3.5-4"/></svg>',
    deep: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></svg>',
    plus: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    sun: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M18.7 5.3l-1.6 1.6M6.9 17.1l-1.6 1.6"/></svg>',
    moon: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8Z"/></svg>',
    x: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>'
  };
  function icon(name) { return ICONS[name] || ''; }

  /* ----------------------------- 四象限元数据 ----------------------------- */
  const QUADS = [
    { q: 1, name: '重要且紧急', act: '立即做', cls: 'q1', desc: '马上处理，别攒着' },
    { q: 2, name: '重要不紧急', act: '重点深耕', cls: 'q2', desc: '刷题 / 备考 / 主线积累' },
    { q: 3, name: '紧急不重要', act: '快速处理', cls: 'q3', desc: '限时清掉，别上头' },
    { q: 4, name: '不紧急不重要', act: '尽量少做', cls: 'q4', desc: '能砍就砍，别自我安慰' }
  ];
  function quad(q) { return QUADS[q - 1] || QUADS[1]; }

  /* ----------------------------- 智能归类 -----------------------------
   * 规则化识别：关键词权重 + 截止时间紧迫度修正。
   * 返回 { q, reason, score }，score 越高越可信。
   * ------------------------------------------------------------------- */
  const KW = {
    1: ['截止', 'ddl', 'deadline', '提交', '交作业', '交表', '报名', '面试', '答辩', '开题',
        '今天', '今晚', '明天', '明早', '马上', '立刻', '紧急', '催', '到期', '最后一天',
        '倒计时', '考试', '小测', '期中', '期末', '上线', '汇报', '交', '抢', '确认'],
    2: ['刷题', '真题', '做题', '错题', '复习', '预习', '备考', '考研', '保研', '蓝桥', 'acm',
        '算法', '编程', '代码', '项目', '背单词', '单词', '读书', '看书', '论文', '文献',
        '复盘', '总结', '整理笔记', '练习', '课程', '网课', '听课', '推导', '实验', '写作',
        '健身', '跑步', '英语', '听力', '口语', '数学', '专业课', '课设', '实习'],
    3: ['回复', '回消息', '回邮件', '取快递', '快递', '缴费', '交费', '签到', '打印', '复印',
        '买东西', '采购', '打电话', '电话', '填表', '开会', '会议', '班群', '通知', '截图',
        '上传', '请假', '借', '还书', '洗衣', '打扫', '整理桌面', '排队', '接'],
    4: ['刷视频', '刷剧', '抖音', 'b站', 'bilibili', '微博', '小红书', '游戏', '打游戏',
        '王者', '原神', '综艺', '追剧', '闲逛', '发呆', '水群', '闲聊', '睡懒觉', '熬夜',
        '购物', '剁手', '躺', '摸鱼']
  };

  function classify(title, note, due) {
    const text = ((title || '') + ' ' + (note || '')).toLowerCase();
    const scores = { 1: 0, 2: 0, 3: 0, 4: 0 };
    const hits = { 1: [], 2: [], 3: [], 4: [] };

    [1, 2, 3, 4].forEach(function (q) {
      KW[q].forEach(function (kw) {
        if (text.indexOf(kw.toLowerCase()) !== -1) {
          // 长关键词更可信，给更高权重
          scores[q] += kw.length >= 3 ? 2 : 1.2;
          if (hits[q].length < 2) hits[q].push(kw);
        }
      });
    });

    // 截止时间修正：24 小时内 → 强正向拉进 Q1；已逾期同理
    if (due) {
      const left = due - Date.now();
      if (left < 0) { scores[1] += 3; hits[1].push('已到期'); }
      else if (left <= DAY_MS) { scores[1] += 2.5; hits[1].push('24h 内到期'); }
      else if (left <= 3 * DAY_MS) { scores[1] += 1; }
    }

    let best = 2, bestScore = scores[2];
    [1, 2, 3, 4].forEach(function (q) {
      if (scores[q] > bestScore) { best = q; bestScore = scores[q]; }
    });

    // 全部没命中：默认落在「重要不紧急」，这是学生最该投入的象限
    if (bestScore === 0) {
      return { q: 2, score: 0, reason: '没有明显的时间压力，建议放进「重点深耕」慢慢推进' };
    }
    const meta = quad(best);
    const words = hits[best].slice(0, 2).map(function (w) { return '「' + w + '」'; }).join('');
    return {
      q: best,
      score: bestScore,
      reason: '识别到 ' + words + ' → ' + meta.name + ' · ' + meta.act
    };
  }

  /* ----------------------------- 自然语言录入解析 -----------------------------
   * AI 场景 A（端侧，零联网）：从一句话里抽出「截止时间」和「预计番茄数」，
   * 只做建议回填，绝不自动保存。
   * 返回 { due: 时间戳|null, est: 番茄数|null, timeText: 命中的时间片段 }
   * ------------------------------------------------------------------- */
  const NL_DAY = {
    '今天': 0, '今日': 0, '今儿': 0,
    '明天': 1, '明日': 1, '明早': 1, '明晚': 1, '明个': 1,
    '后天': 2, '大后天': 3
  };
  const NL_WEEK = {
    '周一': 1, '星期二': 2, '周二': 2, '星期三': 3, '周三': 3,
    '星期四': 4, '周四': 4, '星期五': 5, '周五': 5, '星期六': 6, '周六': 6,
    '星期日': 0, '周日': 0, '星期天': 0
  };
  // 时段词 → 兜底小时（无具体时刻时用）
  const NL_PERIOD = {
    '凌晨': 2, '早上': 8, '早晨': 8, '上午': 9, '中午': 12,
    '下午': 14, '傍晚': 18, '晚上': 20, '夜里': 22
  };
  // 需要 +12 的时段（12 小时制「X点」按此修正到下午/晚上）
  const NL_PM = /下午|晚上|傍晚|夜里|今晚|明晚|晚|夜/;
  const NL_AM = /凌晨|早上|早晨|上午|明早|早/;

  function parseNatural(text) {
    const s = String(text || '');
    let due = null, est = null, timeText = '';

    // 1) 番茄数：`N 个番茄` / `N 番茄` / `×N`
    let m = s.match(/([1-9]\d?)\s*个?\s*番茄/);
    if (!m) m = s.match(/[×xX]\s*([1-9]\d?)\s*$/);
    if (m) est = U.clamp(parseInt(m[1], 10), 1, 12);

    // 2) 日期基准：今天/明天/后天/周X/下周X
    let baseDay = null, baseText = '';
    const dayHit = Object.keys(NL_DAY).filter(function (k) { return s.indexOf(k) >= 0; })
      .sort(function (a, b) { return b.length - a.length; })[0];
    if (dayHit) { baseDay = NL_DAY[dayHit]; baseText = dayHit; }

    if (baseDay == null) {
      const wkHit = Object.keys(NL_WEEK).filter(function (k) { return s.indexOf(k) >= 0; })
        .sort(function (a, b) { return b.length - a.length; })[0];
      if (wkHit) {
        const target = NL_WEEK[wkHit];
        const todayWd = (new Date().getDay() + 6) % 7;  // 周一=0 … 周日=6
        const targetIdx = (target + 6) % 7;              // 转成周一=0 的编号
        let diff = targetIdx - todayWd;
        if (diff < 0) diff += 7;                          // 本周已过则顺延到下周
        if (s.indexOf('下周') >= 0) diff += 7;
        baseDay = diff; baseText = wkHit + (diff > 6 ? '（下周）' : '');
      }
    }

    if (baseDay == null) return { due: null, est: est, timeText: '' };

    // 3) 具体时刻：`X点` / `X点半` / `X:X` / 时段词兜底
    const cnNum = { 零: 0, 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    let hour = null, minute = 0;
    const hm = s.match(/([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)/);
    const clock = s.match(/([01]?\d|2[0-3]|零|一|两|二|三|四|五|六|七|八|九|十)[点时]\s*(半|一刻|三刻)?/);
    if (hm) {
      hour = parseInt(hm[1], 10); minute = parseInt(hm[2], 10);
      // H:MM 且小于 13 时，若有下午/晚上时段词则 +12
      if (hour < 13 && NL_PM.test(s)) hour += 12;
      timeText = hm[0];
    } else if (clock) {
      const raw = clock[1];
      hour = cnNum[raw] != null ? cnNum[raw] : parseInt(raw, 10);
      if (clock[2] === '半') minute = 30;
      else if (clock[2] === '一刻') minute = 15;
      else if (clock[2] === '三刻') minute = 45;
      // 12 小时制「X点」：按时段词修正到下午/晚上
      if (hour < 13 && NL_PM.test(s)) hour += 12;
      timeText = clock[0];
    } else {
      // 没有具体时刻，按时段词兜底
      const fixHit = Object.keys(NL_PERIOD).filter(function (k) { return s.indexOf(k) >= 0; })
        .sort(function (a, b) { return b.length - a.length; })[0];
      if (fixHit) { hour = NL_PERIOD[fixHit]; timeText = fixHit; }
    }

    const d = new Date();
    d.setHours(hour == null ? 12 : hour, minute, 0, 0);
    d.setDate(d.getDate() + baseDay);

    // 已过去则顺延一天（避免解析出一个过去的时间点）
    if (baseDay === 0 && d.getTime() < Date.now()) d.setDate(d.getDate() + 1);

    return { due: d.getTime(), est: est, timeText: (baseText || '') + (timeText ? ' ' + timeText : '') };
  }

  /* --------------------- 长按文本选中：全局关闭 ---------------------
     与 style.css 里「长按文本选中策略」配套：
       · CSS 负责让浏览器不进入选中态（原生长按选择因此不会启动）；
       · 这里负责吃掉仍然可能冒出来的 contextmenu / selectstart，
         覆盖个别机型 WebView 不认 user-select 的兜底。
     输入类控件与 .selectable 区域必须放行，否则英文输入、选中改写都会坏。 */
  const EDITABLE_SEL =
    'input, textarea, select, [contenteditable="true"], [contenteditable=""], .selectable';

  function isEditable(el) {
    let node = el;
    if (node && node.nodeType !== 1) node = node.parentElement;
    if (!node || !node.closest) return false;
    return !!node.closest(EDITABLE_SEL);
  }

  let selLocked = false;
  function lockTextSelection() {
    if (selLocked) return;
    selLocked = true;
    // 1) 系统长按菜单：复制 / 分享 / 全选 / AI 写作…
    document.addEventListener('contextmenu', function (e) {
      if (!isEditable(e.target)) e.preventDefault();
    }, { passive: false });
    // 2) 拖选 / 长按进入选中态（连指针拖选一并挡掉，展示文字不需要被框选）
    document.addEventListener('selectstart', function (e) {
      if (!isEditable(e.target)) e.preventDefault();
    }, { passive: false });
  }

  /* ----------------------------- 导出 ----------------------------- */
  global.U = {
    $: $, $$: $$,
    uid: uid, clamp: clamp, pad2: pad2, debounce: debounce, escapeHtml: escapeHtml,
    DAY_MS: DAY_MS, WEEK_CN: WEEK_CN,
    startOfDay: startOfDay, startOfWeek: startOfWeek, startOfMonth: startOfMonth,
    addDays: addDays, dayKey: dayKey, isSameDay: isSameDay,
    parseDayKey: parseDayKey, weekdayOf: weekdayOf, shiftKey: shiftKey,
    parseClock: parseClock, fmtHM: fmtHM,
    fmtClock: fmtClock, fmtMinutes: fmtMinutes, fmtMinutesShort: fmtMinutesShort,
    fmtDateLabel: fmtDateLabel, fmtDue: fmtDue, isOverdue: isOverdue,
    greeting: greeting, todayLabel: todayLabel,
    toast: toast, haptic: haptic, beep: beep,
    isEditable: isEditable, lockTextSelection: lockTextSelection,
    icon: icon, QUADS: QUADS, quad: quad, classify: classify, parseNatural: parseNatural
  };
})(window);
