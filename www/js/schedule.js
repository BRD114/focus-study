/* =========================================================================
 * schedule.js — 日程表
 *  年 / 月 / 周 三视图；四象限配色；从矩阵多选导入并拖到时间块；
 *  课表截图识别（识别引擎见 ocr.js）
 * ========================================================================= */
(function (global) {
  'use strict';

  const U = global.U;
  const S = global.Store;

  const HOUR_H_DEF = 56;      // 周视图每小时默认高度（px）
  const HOUR_H_MIN = 24;      // 缩到最小：7:00–23:00 十六小时也能一屏看完
  const HOUR_H_MAX = 110;
  const SNAP = 15;            // 拖拽吸附分钟
  const NEW_EVENT_DUR = 120;  // 新建日程默认跨度：2 小时（9:00–11:00）
  const DEFAULT_DUR = 45;     // 任务估算缺失时的兜底时长（排期用，勿与上面混用）
  const SCROLL_PAD = 4;       // .wk__scroll 的 padding-top

  let view = 'week';
  let anchor = U.dayKey();    // 当前定位的日期
  let weekScroll = null;      // 记住周视图滚动位置
  let editingId = null;       // 正在编辑的事件
  let evQ = 2;                // 编辑面板里选中的象限
  let tray = [];              // 待安排的任务 id
  let picked = {};            // 导入面板的多选状态
  let hourH = HOUR_H_DEF;     // 时间轴缩放：每小时像素
  let pinch = null;           // 双指缩放状态
  let zoomTipTimer = null;

  /* ========================= 基础工具 ========================= */
  const DAY_CN = ['日', '一', '二', '三', '四', '五', '六'];

  function startHour() { return U.clamp(parseInt(S.settings.schedStartHour, 10) || 7, 0, 12); }
  function endHour() { return U.clamp(parseInt(S.settings.schedEndHour, 10) || 23, 14, 24); }
  function ppm() { return hourH / 60; }              // 每分钟像素
  /* 新建日程的默认结束时间：开始 + 2 小时。
     time 输入框上界按 23:45 收（对齐 SNAP），避免出现 24:00 这种非法值；
     若被上界压到不晚于开始时间，退化为 +15 分钟，保证表单一开始就合法。 */
  function defaultEndMin(start) {
    const CAP = 23 * 60 + 45;
    const end = Math.min(CAP, start + NEW_EVENT_DUR);
    return end > start ? end : Math.min(CAP, start + SNAP);
  }
  function termEndKey() {
    const start = S.settings.termStart || U.dayKey(U.startOfWeek());
    const weeks = U.clamp(parseInt(S.settings.termWeeks, 10) || 18, 1, 30);
    return U.shiftKey(start, weeks * 7 - 1);
  }
  function taskById(id) { return S.tasks.find(function (t) { return t.id === id; }) || null; }

  function weekKeys(key) {
    const from = U.dayKey(U.startOfWeek(U.parseDayKey(key)));
    const out = [];
    for (let i = 0; i < 7; i++) out.push(U.shiftKey(from, i));
    return out;
  }
  function monthKeys(key) {
    const first = U.dayKey(U.startOfMonth(U.parseDayKey(key)));
    const from = U.dayKey(U.startOfWeek(U.parseDayKey(first)));
    const lastDay = new Date(U.parseDayKey(first));
    lastDay.setMonth(lastDay.getMonth() + 1, 0);
    const to = U.dayKey(U.startOfWeek(U.parseDayKey(U.dayKey(lastDay.getTime()))) + 6 * U.DAY_MS);
    const out = [];
    let k = from;
    while (k <= to) { out.push(k); k = U.shiftKey(k, 1); }
    return out;
  }
  function evCountOf(key) { return S.eventsOn(key).length; }

  /** 同一天内互相重叠的事件 → 分列显示，避免叠在一起 */
  function layoutDay(list) {
    const items = list.map(function (ev) { return { ev: ev, start: ev.start, end: ev.end, col: 0, cols: 1 }; });
    items.sort(function (a, b) { return a.start - b.start || a.end - b.end; });
    let cluster = [], clusterEnd = -1;
    function flush() {
      if (!cluster.length) return;
      const cols = [];
      cluster.forEach(function (it) {
        let c = 0;
        while (cols[c] != null && cols[c] > it.start) c++;
        cols[c] = it.end;
        it.col = c;
      });
      const n = cols.length;
      cluster.forEach(function (it) { it.cols = n; });
      cluster = [];
    }
    items.forEach(function (it) {
      if (cluster.length && it.start >= clusterEnd) flush();
      cluster.push(it);
      clusterEnd = Math.max(clusterEnd, it.end);
    });
    flush();
    return items;
  }

  /* ========================= 视图：周 ========================= */
  function weekHtml() {
    const keys = weekKeys(anchor);
    const sh = startHour(), eh = endHour();
    const span = eh - sh;
    const today = U.dayKey();

    let head = '<span class="wk__gut"></span>';
    keys.forEach(function (k) {
      const wd = U.weekdayOf(k);
      const d = new Date(U.parseDayKey(k));
      const isToday = k === today;
      const n = evCountOf(k);
      head += '<button class="wk__day' + (isToday ? ' is-today' : '') + (wd === 0 || wd === 6 ? ' is-weekend' : '') +
        '" data-act="jump" data-key="' + k + '" type="button">' +
        '<i>' + DAY_CN[wd] + '</i><b>' + d.getDate() + '</b>' +
        '<em>' + (n ? n : '·') + '</em>' +
        '</button>';
    });

    let hours = '';
    for (let h = sh; h <= eh; h++) {
      hours += '<span class="wk__hour' + (h === sh ? ' is-first' : '') + '" style="top:calc(var(--hour) * ' + (h - sh) + ')">' +
        (h === 24 ? '24' : h) + '</span>';
    }

    let cols = '';
    keys.forEach(function (k) {
      const items = layoutDay(S.eventsOn(k));
      let blocks = '';
      items.forEach(function (it) {
        const ev = it.ev;
        const topMin = Math.max(ev.start, sh * 60) - sh * 60;
        const botMin = Math.min(ev.end, eh * 60) - sh * 60;
        const durMin = Math.max(5, botMin - topMin);
        const w = 100 / it.cols;
        const left = w * it.col;
        const compact = durMin < 43;     // 不到一节课：只留课名
        const meta = U.fmtHM(ev.start) + (ev.place && durMin > 66 ? ' · ' + ev.place : '');
        blocks += '<button class="ev q' + ev.q + (ev.kind === 'course' ? ' ev--course' : '') + (ev.repeat ? ' ev--repeat' : '') + (compact ? ' ev--compact' : '') +
          '" data-act="ev" data-id="' + ev.id + '" data-key="' + k + '" type="button" ' +
          'style="top:calc(var(--hour) * ' + (topMin / 60).toFixed(4) + ');height:calc(var(--hour) * ' + (durMin / 60).toFixed(4) + ');' +
          'left:calc(' + left.toFixed(2) + '% + 1px);width:calc(' + w.toFixed(2) + '% - 2px)">' +
          '<span class="ev__title">' + U.escapeHtml(ev.title) + '</span>' +
          (compact ? '' : '<span class="ev__meta">' + U.escapeHtml(meta) + '</span>') +
          '</button>';
      });
      cols += '<div class="wk__col" data-key="' + k + '">' + blocks + '</div>';
    });

    const weekHas = keys.some(function (k) { return evCountOf(k) > 0; });
    const empty = weekHas ? '' :
      '<div class="wk__empty" style="top:calc(var(--hour) * ' + (9 - sh) + ')">' +
        '<b>这一周还没有安排</b>' +
        '<span>点空白时间格新建，或用顶部「更多」里的「导入任务」「识别课表」</span>' +
      '</div>';

    // 当前时间线
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    let nowLine = '';
    const todayIdx = keys.indexOf(U.dayKey());
    if (todayIdx >= 0 && nowMin >= sh * 60 && nowMin <= eh * 60) {
      // 左侧有 40px 时间轴列，7 列区域从 40px 才开始；
      // left/width 用 calc 精确落在「今天」那一列，右端正好压在该列右边界线上
      nowLine = '<div class="wk__now" style="top:calc(var(--hour) * ' + ((nowMin - sh * 60) / 60).toFixed(4) + ');left:calc(40px + (100% - 40px) * ' + todayIdx + ' / 7);width:calc((100% - 40px) / 7)"><i></i></div>';
    }

    return '<div class="wk">' +
      '<div class="wk__days">' + head + '</div>' +
      '<div class="wk__scroll" id="wkScroll">' +
        '<div class="wk__canvas' + (hourH < 38 ? ' is-dense' : '') + '" id="wkCanvas" ' +
          'style="--hour:' + hourH + 'px;height:calc(var(--hour) * ' + span + ' + 24px)">' +
          '<div class="wk__hours">' + hours + '</div>' +
          '<div class="wk__cols">' + cols + '</div>' +
          empty + nowLine +
        '</div>' +
      '</div>' +
      '<button class="wk__zoom" id="wkZoom" type="button" title="点击恢复默认比例">' +
        Math.round((hourH / HOUR_H_DEF) * 100) + '%' +
      '</button>' +
    '</div>';
  }

  /* ========================= 视图：月 ========================= */
  function monthHtml() {
    const keys = monthKeys(anchor);
    const cur = new Date(U.parseDayKey(anchor));
    const curM = cur.getMonth();
    const today = U.dayKey();

    let head = '';
    ['一', '二', '三', '四', '五', '六', '日'].forEach(function (w, i) {
      head += '<span class="mo__wd' + (i >= 5 ? ' is-weekend' : '') + '">' + w + '</span>';
    });

    let cells = '';
    keys.forEach(function (k) {
      const d = new Date(U.parseDayKey(k));
      const out = d.getMonth() !== curM;
      const evs = S.eventsOn(k);
      let bars = '';
      evs.slice(0, 3).forEach(function (e) {
        bars += '<i class="mo__bar q' + e.q + '"></i>';
      });
      const more = evs.length > 3 ? '<span class="mo__more">+' + (evs.length - 3) + '</span>' : '';
      cells += '<button class="mo__day' + (out ? ' is-out' : '') + (k === today ? ' is-today' : '') +
        '" data-act="day" data-key="' + k + '" type="button">' +
        '<span class="mo__num">' + d.getDate() + '</span>' +
        '<span class="mo__bars">' + bars + more + '</span>' +
        '</button>';
    });

    return '<div class="mo">' +
      '<div class="mo__head">' + head + '</div>' +
      '<div class="mo__grid">' + cells + '</div>' +
      '<p class="mo__hint">点任意一天进入周视图 · 竖条颜色 = 该日程所在象限</p>' +
    '</div>';
  }

  /* ========================= 视图：年 ========================= */
  function yearHtml() {
    const y = new Date(U.parseDayKey(anchor)).getFullYear();
    const today = U.dayKey();
    const curM = new Date(U.parseDayKey(anchor)).getMonth();
    let rows = '';
    let total = 0, busiest = { m: -1, n: 0 }, activeDays = 0;
    for (let m = 0; m < 12; m++) {
      const days = new Date(y, m + 1, 0).getDate();
      let cells = '', cnt = 0;
      for (let d = 1; d <= days; d++) {
        const k = y + '-' + U.pad2(m + 1) + '-' + U.pad2(d);
        const n = evCountOf(k);
        cnt += n;
        if (n) activeDays++;
        const lv = n >= 4 ? 4 : n;
        cells += '<i class="yr__c' + (n ? ' has lv' + lv : '') + (k === today ? ' is-today' : '') + '"></i>';
      }
      for (let d = days + 1; d <= 31; d++) cells += '<i class="yr__c is-pad"></i>';
      total += cnt;
      if (cnt > busiest.n) busiest = { m: m, n: cnt };
      rows += '<button class="yr__row' + (m === curM ? ' is-cur' : '') + '" data-act="month" data-month="' + m + '" type="button">' +
        '<span class="yr__lab">' + (m + 1) + '月</span>' +
        '<span class="yr__cells">' + cells + '</span>' +
        '<span class="yr__cnt">' + (cnt || '') + '</span>' +
        '</button>';
    }
    const foot = '<div class="yr__foot">' +
      '<div class="yr__kpi"><b>' + total + '</b><span>全年安排</span></div>' +
      '<div class="yr__kpi"><b>' + (busiest.m < 0 ? '—' : (busiest.m + 1) + '月') + '</b><span>最忙月份</span></div>' +
      '<div class="yr__kpi"><b>' + activeDays + '</b><span>有安排的天数</span></div>' +
      '</div>' +
      '<p class="yr__hint">横条 = 一个月里的 31 天 · 颜色越深当天安排越多 · 点一行进入月视图</p>';
    return '<div class="yr"><div class="yr__list">' + rows + '</div>' + foot + '</div>';
  }

  /* ========================= 图例 ========================= */
  function renderLegend() {
    const el = U.$('#schedLegend');
    if (!el) return;
    let html = '<span class="lg__hint">颜色＝象限</span>';
    U.QUADS.forEach(function (q) {
      html += '<span class="lg__item q' + q.q + '"><i></i>' + q.name + '</span>';
    });
    el.innerHTML = html;
  }

  /* ========================= 顶部日期标签 ========================= */
  function renderLabel() {
    const el = U.$('#schedLabel');
    if (!el) return;
    if (view === 'week') {
      const keys = weekKeys(anchor);
      const a = new Date(U.parseDayKey(keys[0])), b = new Date(U.parseDayKey(keys[6]));
      const term = termWeekNo(keys[0]);
      el.textContent = (a.getMonth() + 1) + '/' + a.getDate() + ' – ' + (b.getMonth() + 1) + '/' + b.getDate() +
        (term ? ' · 第' + term + '周' : '');
    } else if (view === 'month') {
      const d = new Date(U.parseDayKey(anchor));
      el.textContent = d.getFullYear() + ' 年 ' + (d.getMonth() + 1) + ' 月';
    } else {
      el.textContent = new Date(U.parseDayKey(anchor)).getFullYear() + ' 年';
    }
  }
  function termWeekNo(key) {
    const start = S.settings.termStart;
    if (!start) return 0;
    const diff = Math.round((U.parseDayKey(key) - U.parseDayKey(start)) / (7 * U.DAY_MS));
    return diff >= 0 ? diff + 1 : 0;
  }

  /* ========================= 渲染入口 ========================= */
  function render() {
    const body = U.$('#schedBody');
    if (!body) return;
    const scrollEl = U.$('#wkScroll');
    if (scrollEl) weekScroll = scrollEl.scrollTop;

    renderLegend();
    renderLabel();
    body.innerHTML = view === 'week' ? weekHtml() : view === 'month' ? monthHtml() : yearHtml();

    U.$$('#schedSeg .seg__btn').forEach(function (b) { b.classList.toggle('is-active', b.dataset.view === view); });

    if (view === 'week') {
      const sc = U.$('#wkScroll');
      if (sc) {
        if (weekScroll != null) sc.scrollTop = weekScroll;
        else sc.scrollTop = Math.max(0, (8 - startHour()) * hourH - 12);   // 首屏对齐到 8:00
      }
    }
    renderTray();
  }

  /* ========================= 待安排托盘 ========================= */
  function renderTray() {
    const trayEl = U.$('#schedTray');
    if (!trayEl) return;
    const list = U.$('#trayList');
    trayEl.hidden = tray.length === 0;
    if (!tray.length) { if (list) list.innerHTML = ''; return; }
    U.$('#trayCount').textContent = tray.length;
    list.innerHTML = tray.map(function (id) {
      const t = taskById(id);
      if (!t) return '';
      return '<button class="chip q' + t.q + (picked[id] ? ' is-moving' : '') + '" data-tray="' + id + '" type="button">' +
        '<i class="chip__dot"></i>' + U.escapeHtml(t.title) + '</button>';
    }).join('');
  }

  function beginTray(ids) {
    tray = ids.slice();
    picked = {};
    view = 'week';
    render();
    U.toast('把任务拖到时间块上，或点「自动排」');
  }

  /* ========================= 时间滚轮 ========================= */
  /* 替代原生 input[type=time] 的「圆圈转盘」：两列滚轮（时 / 分），上下滑动 + 松手吸附。
     滑动过程实时刷新标题下的区间与时长预览；点「确定」写回表单，点「取消」丢弃。 */
  const TP_ROW = 44;        // 行高，必须与 CSS .tpick__item / .tpick__band 一致
  const TP_MIN_STEP = 5;    // 分钟步长（与旧的 step="300" 对齐）

  let tpState = null;       // 打开时的上下文 { target, start, end, onOk }
  let tpMins = [];          // 分钟列的值（步长 5，必要时补入当前分钟）

  function tpHourEl() { return U.$('#tpHour'); }
  function tpMinEl() { return U.$('#tpMin'); }

  /** 分钟候选 0,5,…,55；当前值若不是 5 的倍数（历史数据 / 识别结果），插进去保留原值 */
  function minuteList(cur) {
    const out = [];
    for (let m = 0; m < 60; m += TP_MIN_STEP) out.push(m);
    if (out.indexOf(cur) < 0) { out.push(cur); out.sort(function (a, b) { return a - b; }); }
    return out;
  }

  function markCol(el, idx) {
    el._idx = idx;
    U.$$('.tpick__item', el).forEach(function (it) {
      const on = parseInt(it.dataset.i, 10) === idx;
      it.classList.toggle('is-on', on);
      it.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function fillCol(el, values, curIdx) {
    el.innerHTML = '<div class="tpick__pad"></div>' +
      values.map(function (v, i) {
        return '<div class="tpick__item" role="option" data-i="' + i + '" aria-selected="false">' + U.pad2(v) + '</div>';
      }).join('') +
      '<div class="tpick__pad"></div>';
    el._vals = values;
    el.scrollTop = curIdx * TP_ROW;   // 上下留白 = (容器高 - 行高) / 2，故停在第 i 项即 i * 行高
    markCol(el, curIdx);
  }

  function colIdx(el) {
    const n = el && el._vals ? el._vals.length : 1;
    return U.clamp(Math.round((el ? el.scrollTop : 0) / TP_ROW), 0, Math.max(0, n - 1));
  }

  function pickerMinute() {
    const h = tpHourEl(), m = tpMinEl();
    if (!h || !m || !m._vals) return 0;
    return colIdx(h) * 60 + m._vals[colIdx(m)];
  }

  function bindCol(el) {
    if (!el || el._bound) return;
    el._bound = true;

    let raf = 0;
    el.addEventListener('scroll', function () {
      if (raf) return;
      raf = requestAnimationFrame(function () {
        raf = 0;
        const idx = colIdx(el);
        if (idx === el._idx) return;
        markCol(el, idx);
        U.haptic('light');          // 每跨一行给一点点反馈，像拨动实体转盘
        paintTpHint();
      });
    }, { passive: true });

    // 点某一项：平滑滚到中间（桌面鼠标、无障碍也能用）
    el.addEventListener('click', function (e) {
      const it = e.target.closest('.tpick__item');
      if (!it) return;
      el.scrollTo({ top: parseInt(it.dataset.i, 10) * TP_ROW, behavior: 'smooth' });
    });

    // 键盘 ↑↓ 微调
    el.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const max = (el._vals ? el._vals.length : 1) - 1;
      const next = U.clamp(colIdx(el) + (e.key === 'ArrowDown' ? 1 : -1), 0, Math.max(0, max));
      el.scrollTo({ top: next * TP_ROW, behavior: 'smooth' });
    });
  }

  function paintTpHint() {
    if (!tpState) return;
    const box = U.$('#tpHint');
    if (!box) return;
    const v = pickerMinute();
    const s = tpState.target === 'start' ? v : tpState.start;
    const e = tpState.target === 'start' ? tpState.end : v;
    if (e > s) {
      box.classList.remove('is-bad');
      box.textContent = U.fmtHM(s) + ' – ' + U.fmtHM(e) + ' · 共 ' + U.fmtMinutes(e - s);
    } else {
      box.classList.add('is-bad');
      box.textContent = tpState.target === 'start'
        ? U.fmtHM(s) + ' 起 · 结束时间将自动顺延'
        : U.fmtHM(v) + ' 早于开始 ' + U.fmtHM(s);
    }
  }

  /** opts: { target:'start'|'end', title, min, start, end, onOk(start, end, adjusted) } */
  function openClock(opts) {
    const st = {
      target: opts.target === 'end' ? 'end' : 'start',
      start: opts.start,
      end: opts.end,
      onOk: opts.onOk || function () {}
    };
    tpState = st;

    const cur = U.clamp(opts.min == null ? st.start : opts.min, 0, 23 * 60 + 59);
    const h = Math.floor(cur / 60), m = cur % 60;
    tpMins = minuteList(m);

    const hours = [];
    for (let i = 0; i < 24; i++) hours.push(i);

    U.$('#tpTitle').textContent = opts.title || '选择时间';
    fillCol(tpHourEl(), hours, h);
    fillCol(tpMinEl(), tpMins, tpMins.indexOf(m));
    paintTpHint();

    // 收起软键盘，避免遮住滚轮
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();

    const el = U.$('#timePick');
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
  }

  function closeClock() {
    const el = U.$('#timePick');
    if (!el) return;
    el.classList.remove('is-open');
    el.setAttribute('aria-hidden', 'true');
    tpState = null;
  }

  function confirmClock() {
    const st = tpState;
    if (!st) return;
    const v = pickerMinute();
    if (st.target === 'start') {
      let end = st.end, adjusted = false;
      if (end <= v) { end = defaultEndMin(v); adjusted = true; }
      st.onOk(v, end, adjusted);
    } else {
      if (v <= st.start) {              // 结束不能早于/等于开始：留在滚轮上改，不写脏数据
        U.toast('结束时间要晚于开始时间');
        U.haptic('warn');
        return;
      }
      st.onOk(st.start, v, false);
    }
    closeClock();
    U.haptic('light');
  }

  /** 表单时间：隐藏域为准（saveEvent 仍按原方式读），胶囊文案与时长跟着同步 */
  function setTimes(start, end) {
    U.$('#evStart').value = U.fmtHM(start);
    U.$('#evEnd').value = U.fmtHM(end);
    syncTimeChips();
  }

  function syncTimeChips() {
    const s = U.parseClock(U.$('#evStart').value);
    const e = U.parseClock(U.$('#evEnd').value);
    const sv = U.$('#evStartBtn .time-chip__val');
    const ev = U.$('#evEndBtn .time-chip__val');
    if (sv) sv.textContent = U.fmtHM(s == null ? 0 : s);
    if (ev) ev.textContent = U.fmtHM(e == null ? 0 : e);
    const dur = U.$('#evDur');
    if (!dur) return;
    const bad = s == null || e == null || e <= s;
    dur.classList.toggle('is-bad', bad);
    dur.textContent = bad ? '时间未定' : U.fmtMinutes(e - s);
  }

  /** 打开「开始 / 结束」滚轮 */
  function openEvClock(which) {
    const s0 = U.parseClock(U.$('#evStart').value);
    const e0 = U.parseClock(U.$('#evEnd').value);
    const s = s0 == null ? 9 * 60 : s0;
    const e = e0 == null ? defaultEndMin(s) : e0;
    openClock({
      target: which,
      title: which === 'start' ? '开始时间' : '结束时间',
      min: which === 'start' ? s : e,
      start: s, end: e,
      onOk: function (ns, ne, adjusted) {
        setTimes(ns, ne);
        if (adjusted) U.toast('结束时间顺延到 ' + U.fmtHM(ne), 2600);
      }
    });
  }

  /* ========================= 事件面板 ========================= */
  function openEvent(id, key, silent) {
    closeClock();                       // 防御：上一轮若停在滚轮上，先收掉
    const ev = id ? S.events.find(function (x) { return x.id === id; }) : null;
    editingId = ev ? ev.id : null;
    U.$('#evSheetTitle').textContent = ev ? '编辑日程' : '新建日程';
    U.$('#evDelete').style.display = ev ? '' : 'none';
    U.$('#evTitle').value = ev ? ev.title : '';
    U.$('#evDate').value = ev ? ev.date : (key || anchor);
    setTimes(ev ? ev.start : 9 * 60, ev ? ev.end : defaultEndMin(9 * 60));
    U.$('#evPlace').value = ev ? ev.place : '';
    U.$('#evNote').value = ev ? ev.note : '';
    U.$('#evRepeat').checked = ev ? ev.repeat === 'weekly' : false;
    U.$('#evUntil').value = ev && ev.until ? ev.until : termEndKey();
    U.$('#evUntilRow').hidden = !U.$('#evRepeat').checked;
    selectQuad(ev ? ev.q : 2);
    global.Sheet.open('#eventSheet');
    if (!silent && !ev) setTimeout(function () { U.$('#evTitle').focus(); }, 300);
  }

  function selectQuad(q) {
    evQ = U.clamp(q, 1, 4);
    U.$$('#evQuadPick .quad-pick__btn').forEach(function (b) {
      b.classList.toggle('is-active', parseInt(b.dataset.eq, 10) === evQ);
    });
  }

  function saveEvent() {
    const title = U.$('#evTitle').value.trim();
    if (!title) { U.toast('先给这段时间起个名字'); U.$('#evTitle').focus(); return; }
    const date = U.$('#evDate').value || anchor;
    const start = U.parseClock(U.$('#evStart').value);
    const end = U.parseClock(U.$('#evEnd').value);
    if (start == null || end == null) { U.toast('时间填完整一点'); return; }
    if (end <= start) { U.toast('结束时间要晚于开始时间'); return; }
    const repeat = U.$('#evRepeat').checked;
    const payload = {
      title: title, q: evQ, date: date, start: start, end: end,
      place: U.$('#evPlace').value.trim(),
      note: U.$('#evNote').value.trim(),
      kind: editingId ? undefined : 'event',
      repeat: repeat ? 'weekly' : null,
      until: repeat ? (U.$('#evUntil').value || termEndKey()) : null
    };
    if (editingId) {
      const old = S.events.find(function (x) { return x.id === editingId; });
      if (old && old.kind) payload.kind = old.kind;
      S.updateEvent(editingId, payload);
      U.toast('已保存');
    } else {
      S.addEvent(payload);
      U.toast('已加入日程 · 第' + (termWeekNo(date) || 1) + '周');
      U.haptic('success');
    }
    global.Sheet.close('#eventSheet');
  }

  /* ========================= 从矩阵导入 ========================= */
  function openImport() {
    picked = {};
    renderImportList();
    global.Sheet.open('#importSheet');
  }

  function renderImportList() {
    const body = U.$('#importBody');
    if (!body) return;
    const open = S.tasks.filter(function (t) { return !t.done; });
    if (!open.length) {
      body.innerHTML = '<p class="imp__empty">四象限里还没有待办任务，先去「任务」页记两件要做的事。</p>';
      updateImportFoot();
      return;
    }
    let html = '';
    U.QUADS.forEach(function (q) {
      const list = open.filter(function (t) { return t.q === q.q; }).sort(S.displayOrder);
      if (!list.length) return;
      html += '<div class="imp__group"><div class="imp__head"><i class="imp__dot q' + q.q + '"></i>' +
        q.name + '<span>' + q.act + '</span></div>';
      list.forEach(function (t) {
        const has = S.eventOfTask(t.id);
        html += '<label class="imp__row' + (picked[t.id] ? ' is-on' : '') + (has ? ' is-done' : '') + '">' +
          '<input type="checkbox" data-pick="' + t.id + '"' + (picked[t.id] ? ' checked' : '') + '>' +
          '<span class="imp__box"></span>' +
          '<span class="imp__title">' + U.escapeHtml(t.title) + '</span>' +
          (has ? '<span class="imp__flag">已排</span>' : (t.est ? '<span class="imp__est">' + t.est + '🍅</span>' : '')) +
          '</label>';
      });
      html += '</div>';
    });
    body.innerHTML = html;
    updateImportFoot();
  }

  function updateImportFoot() {
    const n = Object.keys(picked).filter(function (k) { return picked[k]; }).length;
    const btn = U.$('#importNext');
    if (!btn) return;
    btn.disabled = n === 0;
    btn.textContent = n ? '下一步：排期 ' + n + ' 项' : '选择任务';
    U.$('#importAll').textContent = n >= S.tasks.filter(function (t) { return !t.done; }).length ? '全不选' : '全选';
  }

  function togglePick(id, on) {
    if (on) picked[id] = true; else delete picked[id];
    const row = U.$('[data-pick="' + id + '"]');
    if (row) {
      const label = row.closest('.imp__row');
      if (label) label.classList.toggle('is-on', !!on);
    }
    U.haptic('light');
    updateImportFoot();
  }

  /* ========================= 排期：拖拽 / 自动 ========================= */
  function taskDuration(t) {
    if (t && t.est > 0) return U.clamp(t.est * 25, 25, 150);
    return DEFAULT_DUR;
  }

  function placeTask(taskId, key, start, dur) {
    const t = taskById(taskId);
    if (!t) return null;
    const ev = S.addEvent({
      title: t.title,
      q: t.q,
      date: key,
      start: start,
      end: Math.min(1440, start + (dur || taskDuration(t))),
      note: t.note || '',
      taskId: t.id,
      kind: 'task'
    });
    tray = tray.filter(function (x) { return x !== taskId; });
    return ev;
  }

  /** 自动排：从今天 8:00 起找最近的空闲时段，逐条落位 */
  function autoArrange() {
    if (!tray.length) return;
    let key = U.dayKey();
    const nowD = new Date();
    let cursor = Math.max(8 * 60, Math.ceil((nowD.getHours() * 60 + nowD.getMinutes() + 10) / SNAP) * SNAP);
    if (cursor > 21 * 60) { key = U.shiftKey(key, 1); cursor = 8 * 60; }
    let placed = 0;
    const ids = tray.slice();
    ids.forEach(function (id) {
      const t = taskById(id);
      const dur = taskDuration(t);
      let done = false;
      for (let day = 0; day < 21 && !done; day++) {
        const k = U.shiftKey(key, day);
        const evs = S.eventsOn(k);
        const from = day === 0 ? cursor : 8 * 60;
        for (let s = from; s + dur <= 22 * 60; s += SNAP) {
          const clash = evs.some(function (e) { return s < e.end && s + dur > e.start; });
          if (!clash) {
            placeTask(id, k, s, dur);
            placed++;
            done = true;
            break;
          }
        }
      }
    });
    if (placed) {
      U.haptic('success');
      U.toast('已排入 ' + placed + ' 项' + (tray.length ? '，还有 ' + tray.length + ' 项放不下' : ''));
    } else {
      U.toast('最近三周都排满了，先清点一下已有安排');
    }
    if (!tray.length) tray = [];
    render();
  }

  /* 拖拽：从托盘拖到时间块 */
  let drag = null;

  function pointerMinute(colEl, clientY) {
    const rect = colEl.getBoundingClientRect();
    const y = clientY - rect.top;
    const raw = startHour() * 60 + y / ppm();
    return U.clamp(Math.round(raw / SNAP) * SNAP, startHour() * 60, endHour() * 60 - SNAP);
  }

  function onTrayDown(e, id) {
    const t = taskById(id);
    if (!t) return;
    drag = {
      id: id, pointerId: e.pointerId, kind: 'new',
      ghost: null, target: null, key: null, start: null
    };
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost drag-ghost--task q' + t.q;
    ghost.textContent = t.title;
    document.body.appendChild(ghost);
    drag.ghost = ghost;
    moveGhost(e.clientX, e.clientY);
    U.haptic('medium');
    window.addEventListener('pointermove', onDragMove, { passive: false });
    window.addEventListener('pointerup', onDragUp);
    window.addEventListener('pointercancel', onDragUp);
    document.addEventListener('touchmove', blockTouch, { passive: false });
  }

  function blockTouch(e) { e.preventDefault(); }

  function moveGhost(x, y) {
    if (!drag || !drag.ghost) return;
    drag.ghost.style.left = (x - drag.ghost.offsetWidth / 2) + 'px';
    drag.ghost.style.top = (y - drag.ghost.offsetHeight - 16) + 'px';
  }

  function onDragMove(e) {
    if (!drag) return;
    if (drag.pointerId != null && e.pointerId != null && e.pointerId !== drag.pointerId) return;
    moveGhost(e.clientX, e.clientY);
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const col = el && el.closest ? el.closest('.wk__col') : null;
    const holder = U.$('#wkDropHint');
    if (!col) {
      if (holder) holder.remove();
      drag.target = null;
      return;
    }
    const key = col.dataset.key;
    let start = pointerMinute(col, e.clientY);
    const dur = drag.kind === 'new' ? taskDuration(taskById(drag.id)) : drag.duration;
    if (start + dur > endHour() * 60) start = endHour() * 60 - dur;
    drag.target = col; drag.key = key; drag.start = Math.max(startHour() * 60, start);

    let hint = holder;
    if (!hint) {
      hint = document.createElement('div');
      hint.id = 'wkDropHint';
      hint.className = 'wk__hint';
      col.appendChild(hint);
    } else if (hint.parentElement !== col) {
      col.appendChild(hint);
    }
    hint.className = 'wk__hint q' + (drag.kind === 'new' ? (taskById(drag.id) || {}).q || 2 : drag.q);
    hint.style.top = ((drag.start - startHour() * 60) * ppm()).toFixed(1) + 'px';
    hint.style.height = (dur * ppm()).toFixed(1) + 'px';
    hint.textContent = U.fmtHM(drag.start) + ' – ' + U.fmtHM(drag.start + dur);
  }

  function onDragUp(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragUp);
    window.removeEventListener('pointercancel', onDragUp);
    document.removeEventListener('touchmove', blockTouch);
    if (d.ghost) d.ghost.remove();
    const hint = U.$('#wkDropHint');
    if (hint) hint.remove();

    suppressClick = Date.now() + 320;

    if (!d.target || d.start == null) { render(); return; }

    if (d.kind === 'new') {
      const ev = placeTask(d.id, d.key, d.start, null);
      if (ev) {
        U.haptic('success');
        U.toast('已安排到 ' + (d.key === U.dayKey() ? '今天' : U.fmtDateLabel(U.parseDayKey(d.key))) + ' ' + U.fmtHM(d.start));
      }
      if (!tray.length) { tray = []; U.toast('全部安排完了'); }
      render();
    } else {
      const ev = S.events.find(function (x) { return x.id === d.id; });
      if (!ev) { render(); return; }
      const dur = ev.end - ev.start;
      const oldKey = d.originKey || ev.date;
      const deltaDays = Math.round((U.parseDayKey(d.key) - U.parseDayKey(oldKey)) / U.DAY_MS);
      const patch = { start: d.start, end: Math.min(1440, d.start + dur) };
      if (deltaDays) patch.date = U.shiftKey(ev.date, deltaDays);
      S.updateEvent(ev.id, patch);
      U.haptic('success');
      U.toast('改到 ' + U.fmtHM(d.start) + (deltaDays ? ' · ' + U.fmtDateLabel(U.parseDayKey(d.key)) : ''));
      render();
    }
  }

  /** 打断进行中的拖拽（双指按下时手指数量变了，继续拖会乱飞） */
  function abortDrag() {
    if (!drag) return;
    const d = drag;
    drag = null;
    window.removeEventListener('pointermove', onDragMove);
    window.removeEventListener('pointerup', onDragUp);
    window.removeEventListener('pointercancel', onDragUp);
    document.removeEventListener('touchmove', blockTouch);
    if (d.ghost) d.ghost.remove();
    const hint = U.$('#wkDropHint');
    if (hint) hint.remove();
    U.$$('.ev.is-dragging').forEach(function (n) { n.classList.remove('is-dragging'); });
    suppressClick = Date.now() + 220;
  }

  /* ==================== 双指缩放时间轴（仅纵向） ==================== */
  function applyHourH(v) {
    hourH = U.clamp(v, HOUR_H_MIN, HOUR_H_MAX);
    const cv = U.$('#wkCanvas');
    if (!cv) return;
    cv.style.setProperty('--hour', hourH + 'px');
    cv.classList.toggle('is-dense', hourH < 38);
    const tip = U.$('#wkZoom');
    if (tip) tip.textContent = Math.round((hourH / HOUR_H_DEF) * 100) + '%';
  }

  function twoFinger(touches) {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return {
      dist: Math.max(20, Math.sqrt(dx * dx + dy * dy)),   // 两指间距：只影响纵向比例
      cy: (touches[0].clientY + touches[1].clientY) / 2
    };
  }

  function pinchStart(e) {
    const sc = e.target && e.target.closest ? e.target.closest('.wk__scroll') : null;
    if (!sc || e.touches.length !== 2) return;
    abortDrag();
    const t = twoFinger(e.touches);
    const rect = sc.getBoundingClientRect();
    pinch = {
      sc: sc,
      dist0: t.dist,
      h0: hourH,
      top: sc.scrollTop,
      cy: t.cy - rect.top
    };
    sc.classList.add('is-pinch');
  }

  function pinchMove(e) {
    if (!pinch || e.touches.length !== 2) return;
    if (e.cancelable) e.preventDefault();
    const t = twoFinger(e.touches);
    const next = pinch.h0 * (t.dist / pinch.dist0);
    if (Math.abs(next - hourH) < 0.3 && next > HOUR_H_MIN && next < HOUR_H_MAX) return;
    // 手势中心对着的时刻保持不动，缩放不会把内容甩出去
    const minute = Math.max(0, pinch.top + pinch.cy - SCROLL_PAD) / (pinch.h0 / 60);
    applyHourH(next);
    pinch.sc.scrollTop = Math.max(0, minute * (hourH / 60) + SCROLL_PAD - pinch.cy);
  }

  function pinchEnd(e) {
    if (!pinch) return;
    if (e.touches && e.touches.length >= 2) return;
    pinch.sc.classList.remove('is-pinch');
    pinch = null;
    if (Math.abs(hourH - (parseInt(S.settings.weekHourH, 10) || HOUR_H_DEF)) >= 1) {
      S.setSetting('weekHourH', Math.round(hourH));   // 记住这次的缩放比例
    }
  }

  /** 已存在的日程：长按（触屏）/ 移动 4px（鼠标）后拖动改时间 */
  let suppressClick = 0;

  function bindEventDrag(e) {
    const card = e.target.closest('.ev');
    if (!card) return;
    const ev = S.events.find(function (x) { return x.id === card.dataset.id; });
    if (!ev) return;

    const touch = e.pointerType !== 'mouse';
    let started = false, aborted = false;
    const sx = e.clientX, sy = e.clientY;
    let timer = null;

    function startDrag(px, py) {
      if (started || aborted) return;
      started = true;
      drag = {
        id: ev.id, kind: 'move', pointerId: e.pointerId, q: ev.q, duration: ev.end - ev.start,
        originKey: card.dataset.key, ghost: null, target: null, key: null, start: null
      };
      const ghost = document.createElement('div');
      ghost.className = 'drag-ghost drag-ghost--ev q' + ev.q;
      ghost.textContent = ev.title;
      document.body.appendChild(ghost);
      drag.ghost = ghost;
      card.classList.add('is-dragging');
      moveGhost(px, py);
      U.haptic('medium');
      window.addEventListener('pointermove', onDragMove, { passive: false });
      window.addEventListener('pointerup', onDragUp);
      window.addEventListener('pointercancel', onDragUp);
      document.addEventListener('touchmove', blockTouch, { passive: false });
      cleanup();
    }

    if (touch) timer = setTimeout(function () { startDrag(sx, sy); }, 260);

    function onMove(ev2) {
      if (started) return;
      const dx = Math.abs(ev2.clientX - sx), dy = Math.abs(ev2.clientY - sy);
      if (!touch) {
        if (dx + dy >= 4) startDrag(ev2.clientX, ev2.clientY);
      } else if (dx > 9 || dy > 9) {
        aborted = true;
        cleanup();
      }
    }
    function onUp() { cleanup(); }
    function cleanup() {
      clearTimeout(timer);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    }
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  /* ========================= 点击 ========================= */
  function onBodyClick(e) {
    if (Date.now() < suppressClick) return;   // 刚拖完，别把松手当成点击

    const zoomBtn = e.target.closest('#wkZoom');
    if (zoomBtn) {
      applyHourH(HOUR_H_DEF);
      S.setSetting('weekHourH', HOUR_H_DEF);
      U.haptic('light');
      U.toast('时间轴已恢复 100%');
      return;
    }

    const jump = e.target.closest('[data-act="jump"]');
    if (jump) { anchor = jump.dataset.key; render(); return; }

    const dayBtn = e.target.closest('[data-act="day"]');
    if (dayBtn) { anchor = dayBtn.dataset.key; view = 'week'; render(); return; }

    const mon = e.target.closest('[data-act="month"]');
    if (mon) {
      const y = new Date(U.parseDayKey(anchor)).getFullYear();
      anchor = y + '-' + U.pad2(parseInt(mon.dataset.month, 10) + 1) + '-01';
      view = 'month';
      render();
      return;
    }

    const ev = e.target.closest('[data-act="ev"]');
    if (ev) { openEvent(ev.dataset.id); return; }

    // 点空白时间块 → 在那个时间新建
    const col = e.target.closest('.wk__col');
    if (col) {
      const start = pointerMinute(col, e.clientY);
      openEvent(null, col.dataset.key, true);
      setTimes(start, defaultEndMin(start));
      return;
    }
  }

  /* ========================= 绑定 ========================= */
  function bind() {
    // 时间胶囊 → 滚轮选择
    const startBtn = U.$('#evStartBtn'), endBtn = U.$('#evEndBtn');
    if (startBtn) startBtn.addEventListener('click', function () { openEvClock('start'); });
    if (endBtn) endBtn.addEventListener('click', function () { openEvClock('end'); });
    bindCol(tpHourEl());
    bindCol(tpMinEl());
    const okBtn = U.$('#tpOk'), cancelBtn = U.$('#tpCancel');
    if (okBtn) okBtn.addEventListener('click', confirmClock);
    if (cancelBtn) cancelBtn.addEventListener('click', closeClock);
    U.$$('#timePick [data-tp="cancel"]').forEach(function (n) {
      n.addEventListener('click', closeClock);
    });

    const seg = U.$('#schedSeg');
    if (seg) {
      seg.addEventListener('click', function (e) {
        const b = e.target.closest('.seg__btn');
        if (!b) return;
        view = b.dataset.view;
        weekScroll = null;
        render();
        U.haptic('light');
      });
    }
    U.$('#schedPrev').addEventListener('click', function () { shift(-1); });
    U.$('#schedNext').addEventListener('click', function () { shift(1); });
    U.$('#schedLabel').addEventListener('click', function () {
      anchor = U.dayKey(); weekScroll = null; render(); U.toast('回到今天');
    });

    const body = U.$('#schedBody');
    body.addEventListener('click', onBodyClick);
    body.addEventListener('pointerdown', function (e) {
      if (e.button > 0) return;
      bindEventDrag(e);
    });

    // 双指捏合缩放时间轴（只改每小时高度，横向七天布局不动）
    body.addEventListener('touchstart', pinchStart, { passive: true });
    body.addEventListener('touchmove', pinchMove, { passive: false });
    body.addEventListener('touchend', pinchEnd, { passive: true });
    body.addEventListener('touchcancel', pinchEnd, { passive: true });

    // 新建日程：入口统一收敛到顶栏加号（tasks.js 在日程页会调用 openEvent）
    U.$('#btnSchedImport').addEventListener('click', function () { toggleMore(); openImport(); });
    U.$('#btnSchedScan').addEventListener('click', function () { toggleMore(); global.Ocr.openWizard(); });
    // 「更多」菜单展开/收起（按钮在顶栏、菜单从按钮组下方展开）
    const moreBtn = U.$('#btnTopMore'), moreMenu = U.$('#schedMoreMenu');
    function toggleMore(force) {
      if (!moreMenu) return;
      const show = force == null ? moreMenu.hidden : force;
      moreMenu.hidden = !show;
      if (moreBtn) {
        moreBtn.setAttribute('aria-expanded', show ? 'true' : 'false');
        moreBtn.classList.toggle('is-on', show);
      }
    }
    if (moreBtn) {
      moreBtn.addEventListener('click', function () { toggleMore(); });
      document.addEventListener('click', function (e) {
        // 点在按钮组（按钮或菜单）内部不关闭；点到别处就收起
        if (!moreMenu.hidden && !e.target.closest('#topbarActs')) toggleMore(false);
      });
    }
    global.Schedule.closeMore = function () { toggleMore(false); };

    // 导入面板
    U.$('#importBody').addEventListener('change', function (e) {
      const cb = e.target.closest('[data-pick]');
      if (cb) togglePick(cb.dataset.pick, cb.checked);
    });
    U.$('#importAll').addEventListener('click', function () {
      const open = S.tasks.filter(function (t) { return !t.done; });
      const all = open.every(function (t) { return picked[t.id]; });
      open.forEach(function (t) { if (all) delete picked[t.id]; else picked[t.id] = true; });
      renderImportList();
    });
    U.$('#importNext').addEventListener('click', function () {
      const ids = Object.keys(picked).filter(function (k) { return picked[k]; });
      if (!ids.length) return;
      global.Sheet.close('#importSheet');
      beginTray(ids);
    });

    // 托盘
    U.$('#trayList').addEventListener('pointerdown', function (e) {
      const chip = e.target.closest('[data-tray]');
      if (!chip) return;
      e.preventDefault();
      onTrayDown(e, chip.dataset.tray);
    });
    U.$('#trayAuto').addEventListener('click', autoArrange);
    U.$('#trayClose').addEventListener('click', function () {
      tray = []; render(); U.toast('已退出排期');
    });

    // 事件面板
    U.$('#evQuadPick').addEventListener('click', function (e) {
      const b = e.target.closest('[data-eq]');
      if (!b) return;
      selectQuad(parseInt(b.dataset.eq, 10));
      U.haptic('light');
    });
    U.$('#evRepeat').addEventListener('change', function () {
      U.$('#evUntilRow').hidden = !this.checked;
    });
    U.$('#evSave').addEventListener('click', saveEvent);
    U.$('#evDelete').addEventListener('click', function () {
      if (!editingId) return;
      const ev = S.events.find(function (x) { return x.id === editingId; });
      S.deleteEvent(editingId);
      global.Sheet.close('#eventSheet');
      U.toast('已删除「' + (ev ? ev.title : '') + '」', 5000, { action: '撤销', onAction: function () { S.undo(); } });
    });
    U.$$('#eventSheet [data-close]').forEach(function (n) {
      n.addEventListener('click', function () { global.Sheet.close('#eventSheet'); });
    });

    // 周视图左右滑动切换（在表头区域）
    let swX = null, swY = null;
    const days = U.$('.wk__days');
    if (days) {
      days.addEventListener('touchstart', function (e) {
        swX = e.touches[0].clientX; swY = e.touches[0].clientY;
      }, { passive: true });
      days.addEventListener('touchend', function (e) {
        if (swX == null) return;
        const dx = e.changedTouches[0].clientX - swX;
        const dy = e.changedTouches[0].clientY - swY;
        if (Math.abs(dx) > 46 && Math.abs(dx) > Math.abs(dy) * 1.5) shift(dx > 0 ? -1 : 1);
        swX = null;
      }, { passive: true });
    }
  }

  function shift(dir) {
    if (view === 'week') anchor = U.shiftKey(anchor, dir * 7);
    else if (view === 'month') {
      const d = new Date(U.parseDayKey(anchor));
      d.setMonth(d.getMonth() + dir);
      anchor = U.dayKey(d.getTime());
    } else {
      const d = new Date(U.parseDayKey(anchor));
      d.setFullYear(d.getFullYear() + dir);
      anchor = U.dayKey(d.getTime());
    }
    render();
    U.haptic('light');
  }

  /* ========================= 初始化 ========================= */
  function init() {
    bind();
    const saved = parseInt(S.settings.weekHourH, 10);
    if (saved) hourH = U.clamp(saved, HOUR_H_MIN, HOUR_H_MAX);
    render();
  }

  global.Schedule = {
    init: init,
    render: render,
    openEvent: openEvent,
    goToday: function () { anchor = U.dayKey(); weekScroll = null; render(); },
    goTo: function (key) { anchor = key || U.dayKey(); weekScroll = null; render(); },
    setView: function (v) { view = v; render(); },
    get view() { return view; },
    get anchor() { return anchor; },
    termEndKey: termEndKey,
    termWeekNo: termWeekNo,
    refreshOcr: function () { render(); },
    /* 时间滚轮：给原生返回键 / Esc 用，先收滚轮再收面板 */
    timePickOpen: function () {
      const el = U.$('#timePick');
      return !!(el && el.classList.contains('is-open'));
    },
    closeTimePick: closeClock,
    openClock: openClock
  };
})(window);
