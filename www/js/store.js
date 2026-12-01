/* =========================================================================
 * store.js — 数据层
 * 单一数据源 + localStorage 持久化（防丢失：写入去抖 + 页面隐藏立刻落盘）
 * 全部数据留在本地，不联网、不上传。
 * ========================================================================= */
(function (global) {
  'use strict';

  const U = global.U;
  const KEY = 'focus.study.v1';
  const VERSION = 1;
  // 分 key 落盘：主 key 只存轻量 meta（settings/timer/版本/seed），重数据拆到独立 key，
  // 每次变更只写「脏」分区，避免整份 state 反复 JSON.stringify（PERF-2）。
  const SPLIT_KEYS = ['tasks', 'todos', 'goals', 'sessions', 'events'];
  function splitKey(name) { return KEY + '.' + name; }

  const DEFAULT_SETTINGS = {
    focusMin: 25,          // 专注时长
    breakMin: 5,           // 短休息
    longBreakMin: 15,      // 长休息
    roundsBeforeLong: 4,   // 几轮后长休息
    autoBreak: true,       // 结束后自动进入休息
    notify: true,          // 结束震动 + 提示音
    vibrate: true,
    sound: true,
    theme: 'light',        // light | dark | auto
    deepTone: 'white',     // white | black
    statsRange: 'week',    // day | week | month
    termStart: '',         // 学期第一周周一（YYYY-MM-DD），课表按周重复的截止基准
    termWeeks: 18,         // 学期周数
    schedStartHour: 7,     // 周视图时间轴起点（07:00）
    schedEndHour: 23,      // 周视图时间轴终点（23:00）
    weekHourH: 56,         // 周视图每小时高度（双指缩放会改它）
    schedRangeFixed: false,// 老数据的时间轴范围是否已收窄到 7–23
    hideDone: false,       // 任务页「只看未完成」开关的记忆值
    todoHideDone: false    // 待办页「只看未完成」开关的记忆值
  };

  function emptyState() {
    return {
      version: VERSION,
      createdAt: Date.now(),
      tasks: [],
      todos: [],
      goals: [],
      sessions: [],
      events: [],
      settings: Object.assign({}, DEFAULT_SETTINGS),
      timer: null,
      seeded: false
    };
  }

  /* ----------------------------- 内部状态 ----------------------------- */
  let state = emptyState();
  const listeners = { change: [], tick: [] };
  let storageOK = true;

  /* 软删除撤销快照（PAIN-2）：只保留「最近一次」删除/覆盖，5 秒内可还原 */
  let undoSnap = null;

  /* ----------------------------- 持久化 ----------------------------- */
  let legacyRaw = false;
  function readRaw() {
    legacyRaw = false;
    try {
      const main = localStorage.getItem(KEY);
      if (!main) return null;
      const m = JSON.parse(main);
      if (!m || m.__split !== 1) { legacyRaw = true; return m; }  // 旧单 key 全量格式
      // 新分 key 格式：meta 来自主 key，重数据来自分 key
      const s = {
        version: m.version, createdAt: m.createdAt, seeded: m.seeded,
        settings: m.settings, timer: m.timer,
        tasks: [], todos: [], goals: [], sessions: [], events: []
      };
      SPLIT_KEYS.forEach(function (k) {
        try {
          const v = localStorage.getItem(splitKey(k));
          if (v != null) s[k] = JSON.parse(v);
        } catch (e) { /* 单个分区损坏时按空处理，主流程不崩 */ }
      });
      return s;
    } catch (e) {
      console.warn('[store] 读取本地数据失败，将使用空数据', e);
      storageOK = false;
      return null;
    }
  }

  /* 脏分区标记：changed() 根据变更类型标记，writeNow 只写脏分区 */
  const dirty = {};
  function markDirty(name) { dirty[name] = true; }
  function markAllDirty() {
    dirty.meta = true;
    SPLIT_KEYS.forEach(function (k) { dirty[k] = true; });
  }
  function clearDirty() { for (var k in dirty) delete dirty[k]; }

  function writeMeta() {
    localStorage.setItem(KEY, JSON.stringify({
      __split: 1,
      version: state.version,
      createdAt: state.createdAt,
      seeded: state.seeded,
      settings: state.settings,
      timer: state.timer
    }));
  }

  function writeNow() {
    if (!storageOK) return;
    try {
      if (dirty.meta) writeMeta();
      SPLIT_KEYS.forEach(function (k) {
        if (dirty[k]) localStorage.setItem(splitKey(k), JSON.stringify(state[k]));
      });
      clearDirty();
    } catch (e) {
      console.warn('[store] 写入失败', e);
      storageOK = false;
    }
  }
  const writeSoon = U.debounce(writeNow, 260);

  /* ------------------------- 排序 ------------------------- */
  /** 显示顺序：先未完成、后已完成；同组内按 ord 升序（ord 由拖拽写入） */
  function displayOrder(a, b) {
    if (a.done !== b.done) return a.done ? 1 : -1;
    const ao = a.ord == null ? Infinity : a.ord;
    const bo = b.ord == null ? Infinity : b.ord;
    if (ao !== bo) return ao - bo;
    return b.createdAt - a.createdAt;
  }

  /** 老数据没有 ord：按升级前的规则（置顶 → 截止近 → 新建早）落成一份显式顺序 */
  function normalizeOrd(tasks) {
    const groups = {};
    tasks.forEach(function (t) { (groups[t.q] || (groups[t.q] = [])).push(t); });
    Object.keys(groups).forEach(function (q) {
      const list = groups[q];
      if (list.every(function (t) { return t.ord != null; })) return;
      list.sort(function (a, b) {
        if (a.done !== b.done) return a.done ? 1 : -1;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const ad = a.due || Infinity, bd = b.due || Infinity;
        if (ad !== bd) return ad - bd;
        return b.createdAt - a.createdAt;
      }).forEach(function (t, i) { t.ord = (i + 1) * 10; });
    });
  }

  /** 组内最靠前的 ord 再往上挪一格：新增 / 置顶时用 */
  function topOrd(q, done, excludeId) {
    let min = Infinity;
    state.tasks.forEach(function (t) {
      if (t.q === q && !!t.done === !!done && t.id !== excludeId && typeof t.ord === 'number') {
        if (t.ord < min) min = t.ord;
      }
    });
    return min === Infinity ? 10 : min - 10;
  }

  /** 数据迁移 / 结构补全：保证旧版本数据不会因缺字段崩溃 */
  function migrate(raw) {
    const s = Object.assign(emptyState(), raw || {});
    s.settings = Object.assign({}, DEFAULT_SETTINGS, s.settings || {});
    s.tasks = (s.tasks || []).filter(function (t) { return t && t.title; }).map(function (t) {
      return {
        id: t.id || U.uid('t'),
        title: String(t.title).slice(0, 120),
        note: t.note || '',
        q: U.clamp(parseInt(t.q, 10) || 2, 1, 4),
        done: !!t.done,
        pinned: !!t.pinned,
        due: t.due || null,
        est: t.est == null ? 0 : t.est,
        spent: t.spent || 0,
        ord: typeof t.ord === 'number' && isFinite(t.ord) ? t.ord : null,
        createdAt: t.createdAt || Date.now(),
        doneAt: t.doneAt || null
      };
    });
    normalizeOrd(s.tasks);
    s.todos = (s.todos || []).filter(function (t) { return t && t.title; });
    s.goals = (s.goals || []).filter(function (g) { return g && g.title; });
    s.sessions = (s.sessions || []).filter(function (x) { return x && x.start; });
    s.events = (s.events || []).filter(function (e) { return e && e.title; }).map(normalizeEvent);
    if (!s.settings.termStart) s.settings.termStart = U.dayKey(U.startOfWeek());
    // 老数据的默认范围是 6:00–24:00，一次性收窄到 7:00–23:00
    if (!s.settings.schedRangeFixed) {
      const a = parseInt(s.settings.schedStartHour, 10);
      const b = parseInt(s.settings.schedEndHour, 10);
      if (!a || a <= 6) s.settings.schedStartHour = 7;
      if (!b || b >= 24) s.settings.schedEndHour = 23;
      s.settings.schedRangeFixed = true;
    }
    s.version = VERSION;
    return s;
  }

  /* ------------------------- 日程事件 ------------------------- */
  /** 统一补全事件字段，避免旧数据 / 外部导入缺字段导致渲染异常 */
  function normalizeEvent(e) {
    const start = U.clamp(parseInt(e.start, 10) || 0, 0, 1439);
    const end = U.clamp(parseInt(e.end, 10) || start + 60, start + 5, 1440);
    return {
      id: e.id || U.uid('ev'),
      title: String(e.title).slice(0, 80),
      q: U.clamp(parseInt(e.q, 10) || 2, 1, 4),
      date: /^\d{4}-\d{2}-\d{2}$/.test(e.date || '') ? e.date : U.dayKey(),
      start: start,
      end: end,
      place: String(e.place || '').slice(0, 40),
      note: String(e.note || '').slice(0, 400),
      taskId: e.taskId || null,
      kind: e.kind === 'course' ? 'course' : (e.kind === 'task' ? 'task' : 'event'),
      repeat: e.repeat === 'weekly' ? 'weekly' : null,
      until: /^\d{4}-\d{2}-\d{2}$/.test(e.until || '') ? e.until : null,
      skip: Array.isArray(e.skip) ? e.skip : [],
      createdAt: e.createdAt || Date.now()
    };
  }

  /** 某条日程是否落在 key 这一天（支持每周重复与单日跳过） */
  function eventOnDay(ev, key) {
    if (ev.repeat === 'weekly') {
      if (key < ev.date) return false;
      if (ev.until && key > ev.until) return false;
      if (ev.skip && ev.skip.indexOf(key) >= 0) return false;
      return U.weekdayOf(key) === U.weekdayOf(ev.date);
    }
    return ev.date === key;
  }

  function eventsOn(key) {
    return state.events
      .filter(function (e) { return eventOnDay(e, key); })
      .sort(function (a, b) { return a.start - b.start || a.end - b.end; });
  }

  /** 区间内展开成 [{ ev, key }]，最多 400 天，防误用 */
  function eventsInRange(fromKey, toKey) {
    const out = [];
    let k = fromKey, guard = 0;
    while (k <= toKey && guard++ < 400) {
      eventsOn(k).forEach(function (e) { out.push({ ev: e, key: k }); });
      k = U.shiftKey(k, 1);
    }
    return out;
  }

  function addEvent(data) {
    const ev = normalizeEvent(Object.assign({}, data, { id: U.uid('ev') }));
    if (!ev.title) return null;
    state.events.unshift(ev);
    changed({ type: 'event:add', event: ev });
    return ev;
  }

  /** 批量写入（课表识别）：只触发一次变更事件 */
  function addEventsBulk(list) {
    const created = (list || []).map(function (d) {
      return normalizeEvent(Object.assign({}, d, { id: U.uid('ev') }));
    }).filter(function (e) { return e.title; });
    if (!created.length) return [];
    state.events = created.concat(state.events);
    changed({ type: 'event:bulk', count: created.length });
    return created;
  }

  function updateEvent(id, patch) {
    const i = state.events.findIndex(function (x) { return x.id === id; });
    if (i < 0) return null;
    state.events[i] = normalizeEvent(Object.assign({}, state.events[i], patch));
    changed({ type: 'event:update', event: state.events[i] });
    return state.events[i];
  }

  function deleteEvent(id) {
    const i = state.events.findIndex(function (x) { return x.id === id; });
    if (i < 0) return;
    const removed = state.events[i];
    state.events.splice(i, 1);
    undoSnap = { type: 'event', index: i, item: removed };
    changed({ type: 'event:delete', id: id });
  }

  /** 批量删除（课表覆盖导入 / 清理重复课）：只触发一次变更事件 */
  function deleteEventsBulk(ids) {
    if (!ids || !ids.length) return 0;
    const set = {};
    ids.forEach(function (id) { set[id] = 1; });
    const before = state.events.length;
    state.events = state.events.filter(function (e) { return !set[e.id]; });
    const n = before - state.events.length;
    if (n) changed({ type: 'event:bulkDelete', count: n });
    return n;
  }

  function eventOfTask(taskId) {
    return state.events.find(function (e) { return e.taskId === taskId; }) || null;
  }

  /* ----------------------------- 事件 ----------------------------- */
  function on(evt, fn) {
    (listeners[evt] || (listeners[evt] = [])).push(fn);
  }
  function emit(evt, payload) {
    (listeners[evt] || []).forEach(function (fn) {
      try { fn(payload); } catch (e) { console.error('[store] listener error', e); }
    });
  }
  /* 变更类型 → 需要落盘的分区 */
  function partsForType(type) {
    const t = String(type || '').split(':')[0];
    const map = {
      task: ['tasks'], todo: ['todos'], goal: ['goals'],
      session: ['sessions', 'tasks'],   // addSession 会累计 task.spent
      event: ['events'],
      settings: ['meta'], timer: ['meta'],
      import: null, reset: null
    };
    if (map[t] === null) { markAllDirty(); return; }
    (map[t] || ['meta', 'tasks', 'todos', 'goals', 'sessions', 'events']).forEach(markDirty);
  }

  function changed(meta) {
    partsForType(meta && meta.type);
    writeSoon();
    emit('change', meta || {});
  }

  /* ============================ 任务 ============================ */
  function addTask(data) {
    const task = {
      id: U.uid('t'),
      title: String(data.title || '').trim().slice(0, 120),
      note: String(data.note || '').slice(0, 400),
      q: U.clamp(data.q || 2, 1, 4),
      done: false,
      pinned: !!data.pinned,
      due: data.due || null,
      est: data.est == null ? 0 : U.clamp(data.est, 0, 24),
      spent: 0,
      createdAt: Date.now(),
      doneAt: null
    };
    if (!task.title) return null;
    task.ord = topOrd(task.q, false, null);   // 新任务落在未完成组最前面
    state.tasks.unshift(task);
    changed({ type: 'task:add', task: task });
    return task;
  }

  function updateTask(id, patch) {
    const t = state.tasks.find(function (x) { return x.id === id; });
    if (!t) return null;
    const wasPinned = !!t.pinned;
    Object.keys(patch).forEach(function (k) { t[k] = patch[k]; });
    // 新置顶：浮到所在组的最前面（之后仍可用拖拽自由调整）
    if (!wasPinned && t.pinned) t.ord = topOrd(t.q, t.done, t.id);
    changed({ type: 'task:update', task: t });
    return t;
  }

  function deleteTask(id) {
    const i = state.tasks.findIndex(function (x) { return x.id === id; });
    if (i < 0) return;
    const removed = state.tasks[i];
    const linkedEvents = state.events.filter(function (e) { return e.taskId === id; })
      .map(function (e) { return e.id; });
    state.tasks.splice(i, 1);
    if (state.timer && state.timer.taskId === id) state.timer.taskId = null;
    // 任务删了，日程里保留时间块但解除关联，避免出现指向空任务的条目
    state.events.forEach(function (e) { if (e.taskId === id) e.taskId = null; });
    markDirty('events');   // 解除关联也会改到 events 分区
    undoSnap = { type: 'task', index: i, item: removed, linkedEvents: linkedEvents };
    changed({ type: 'task:delete', id: id });
  }

  function toggleTask(id, force) {
    const t = state.tasks.find(function (x) { return x.id === id; });
    if (!t) return;
    t.done = force == null ? !t.done : !!force;
    t.doneAt = t.done ? Date.now() : null;
    changed({ type: 'task:toggle', task: t });
  }

  function moveTask(id, q) {
    const t = state.tasks.find(function (x) { return x.id === id; });
    if (!t || t.q === q) return;
    t.q = U.clamp(q, 1, 4);
    changed({ type: 'task:move', task: t });
  }

  function togglePin(id) {
    const t = state.tasks.find(function (x) { return x.id === id; });
    if (!t) return;
    t.pinned = !t.pinned;
    // 置顶＝一键浮到所在组的最前面，之后仍可用拖拽自由调整
    if (t.pinned) t.ord = topOrd(t.q, t.done, t.id);
    changed({ type: 'task:pin', task: t });
  }

  /**
   * 拖拽排序：把任务放到象限 q 的 beforeId 之前（beforeId 为空＝放到组末）。
   * 完成 / 未完成为两个分组，落点自动吸附到所属分组的边界内。
   * 返回是否真的发生了变化。
   */
  function reorderTask(id, q, beforeId) {
    const t = state.tasks.find(function (x) { return x.id === id; });
    if (!t) return false;
    const targetQ = U.clamp(parseInt(q, 10) || t.q, 1, 4);
    const prevQ = t.q;

    const list = state.tasks
      .filter(function (x) { return x.q === targetQ && x.id !== id; })
      .sort(displayOrder);

    let idx = list.length;
    if (beforeId) {
      const j = list.findIndex(function (x) { return x.id === beforeId; });
      if (j >= 0) idx = j;
    }
    // 不允许跨「完成状态」分组落位
    const openCount = list.filter(function (x) { return !x.done; }).length;
    const from = t.done ? openCount : 0;
    const to = t.done ? list.length : openCount;
    idx = U.clamp(idx, from, to);

    const beforeOrder = state.tasks
      .filter(function (x) { return x.q === targetQ; })
      .sort(displayOrder)
      .map(function (x) { return x.id; })
      .join('|');

    list.splice(idx, 0, t);
    t.q = targetQ;
    list.forEach(function (x, i) { x.ord = (i + 1) * 10; });

    const afterOrder = list.map(function (x) { return x.id; }).join('|');
    if (prevQ === targetQ && beforeOrder === afterOrder) return false;

    changed({ type: 'task:reorder', task: t });
    return true;
  }

  /* ============================ 待办 ============================ */
  function addTodo(title) {
    const text = String(title || '').trim().slice(0, 60);
    if (!text) return null;
    const todo = { id: U.uid('td'), title: text, done: false, createdAt: Date.now(), day: U.dayKey() };
    state.todos.unshift(todo);
    changed({ type: 'todo:add' });
    return todo;
  }
  function toggleTodo(id) {
    const t = state.todos.find(function (x) { return x.id === id; });
    if (!t) return;
    t.done = !t.done;
    if (t.done) t.doneAt = Date.now();
    changed({ type: 'todo:toggle' });
  }
  function deleteTodo(id) {
    const i = state.todos.findIndex(function (x) { return x.id === id; });
    if (i < 0) return;
    const removed = state.todos[i];
    state.todos.splice(i, 1);
    undoSnap = { type: 'todo', index: i, item: removed };
    changed({ type: 'todo:delete' });
  }

  /* ============================ 长期目标 ============================ */
  function addGoal(title) {
    const text = String(title || '').trim().slice(0, 60);
    if (!text) return null;
    const goal = { id: U.uid('g'), title: text, progress: 0, archived: false, createdAt: Date.now(), milestones: [] };
    state.goals.unshift(goal);
    changed({ type: 'goal:add' });
    return goal;
  }
  /** 目标里程碑（PAIN-4）：有里程碑时进度由里程碑完成度自动算，不再手动 +10% */
  function addMilestone(goalId, text) {
    const g = state.goals.find(function (x) { return x.id === goalId; });
    const t = String(text || '').trim().slice(0, 40);
    if (!g || !t) return null;
    g.milestones = g.milestones || [];
    g.milestones.push({ id: U.uid('m'), text: t, done: false });
    recalcGoalProgress(g);
    changed({ type: 'goal:milestone' });
    return g;
  }
  function toggleMilestone(goalId, mid) {
    const g = state.goals.find(function (x) { return x.id === goalId; });
    if (!g) return;
    const m = (g.milestones || []).find(function (x) { return x.id === mid; });
    if (!m) return;
    m.done = !m.done;
    recalcGoalProgress(g);
    changed({ type: 'goal:milestone' });
  }
  function recalcGoalProgress(g) {
    const ms = g.milestones || [];
    if (ms.length) {
      const done = ms.filter(function (m) { return m.done; }).length;
      g.progress = Math.round(done / ms.length * 100);
      if (g.progress >= 100) g.archived = true;
    }
  }
  function stepGoal(id, delta) {
    const g = state.goals.find(function (x) { return x.id === id; });
    if (!g) return;
    // 有里程碑的目标不手动步进（进度由里程碑决定）
    if ((g.milestones || []).length) return;
    g.progress = U.clamp((g.progress || 0) + delta, 0, 100);
    if (g.progress >= 100) g.archived = true;
    changed({ type: 'goal:step' });
  }
  function archiveGoal(id) {
    const g = state.goals.find(function (x) { return x.id === id; });
    if (!g) return;
    g.archived = !g.archived;
    changed({ type: 'goal:archive' });
  }
  function deleteGoal(id) {
    const i = state.goals.findIndex(function (x) { return x.id === id; });
    if (i < 0) return;
    const removed = state.goals[i];
    state.goals.splice(i, 1);
    undoSnap = { type: 'goal', index: i, item: removed };
    changed({ type: 'goal:delete' });
  }

  /* ============================ 撤销（软删除还原） ============================ */
  /** 课表覆盖导入前调用：给整份 events 拍快照，导入后可一键回滚 */
  function beginBulkUndo() {
    undoSnap = { type: 'bulk-events', before: state.events.slice() };
  }
  function hasUndo() { return !!undoSnap; }
  /** 撤销最近一次删除 / 覆盖，返回是否成功 */
  function undo() {
    if (!undoSnap) return false;
    const snap = undoSnap; undoSnap = null;
    if (snap.type === 'task') {
      state.tasks.splice(Math.min(snap.index, state.tasks.length), 0, snap.item);
      if (snap.linkedEvents) snap.linkedEvents.forEach(function (id) {
        const e = state.events.find(function (x) { return x.id === id; });
        if (e) e.taskId = snap.item.id;
      });
      markDirty('events');
      changed({ type: 'task:undo' });
      return true;
    }
    if (snap.type === 'event') {
      state.events.splice(Math.min(snap.index, state.events.length), 0, snap.item);
      changed({ type: 'event:undo' });
      return true;
    }
    if (snap.type === 'todo') {
      state.todos.splice(Math.min(snap.index, state.todos.length), 0, snap.item);
      changed({ type: 'todo:undo' });
      return true;
    }
    if (snap.type === 'goal') {
      state.goals.splice(Math.min(snap.index, state.goals.length), 0, snap.item);
      changed({ type: 'goal:undo' });
      return true;
    }
    if (snap.type === 'bulk-events') {
      state.events = snap.before;
      markDirty('events');
      changed({ type: 'event:undo' });
      return true;
    }
    if (snap.type === 'archive') {
      state.tasks = snap.tasks;
      state.events = snap.events;
      markDirty('tasks');
      markDirty('events');
      changed({ type: 'archive:undo' });
      return true;
    }
    return false;
  }

  /* ============================ 专注记录 ============================ */
  /** @param {{mode:'pomodoro'|'deep'|'break', minutes:number, start:number, end:number, taskId?:string, completed?:boolean}} s */
  function addSession(s) {
    if (!s || !(s.minutes > 0)) return null;
    const session = {
      id: U.uid('s'),
      mode: s.mode || 'pomodoro',
      minutes: Math.round(s.minutes * 10) / 10,
      start: s.start || Date.now() - s.minutes * 60000,
      end: s.end || Date.now(),
      taskId: s.taskId || null,
      completed: s.completed !== false
    };
    state.sessions.unshift(session);
    // 只保留最近 180 天，避免无限膨胀
    const cutoff = U.startOfDay() - 180 * U.DAY_MS;
    state.sessions = state.sessions.filter(function (x) { return x.end >= cutoff; });

    // 挂到任务上的专注时间累计
    if (session.taskId && session.mode !== 'break') {
      const t = state.tasks.find(function (x) { return x.id === session.taskId; });
      if (t) t.spent = (t.spent || 0) + session.minutes;
    }
    changed({ type: 'session:add', session: session });
    return session;
  }

  /* ============================ 计时器快照 ============================ */
  function setTimer(snapshot) {
    state.timer = snapshot;
    changed({ type: 'timer' });
  }

  /* ============================ 设置 ============================ */
  function setSetting(key, value) {
    state.settings[key] = value;
    changed({ type: 'settings', key: key, value: value });
  }

  /* ============================ 统计查询 ============================ */
  function sessionsBetween(from, to) {
    return state.sessions.filter(function (s) { return s.end >= from && s.end < to; });
  }
  function focusMinutesBetween(from, to) {
    return sessionsBetween(from, to)
      .filter(function (s) { return s.mode !== 'break'; })
      .reduce(function (sum, s) { return sum + s.minutes; }, 0);
  }
  function pomodoroCountBetween(from, to) {
    return sessionsBetween(from, to).filter(function (s) {
      return s.mode === 'pomodoro' && s.completed;
    }).length;
  }
  function tasksDoneBetween(from, to) {
    return state.tasks.filter(function (t) { return t.done && t.doneAt >= from && t.doneAt < to; }).length;
  }
  /** 某天是否有打卡（有 ≥10 分钟专注 或 完成过任务） */
  function isCheckinDay(dayTs) {
    const from = U.startOfDay(dayTs), to = from + U.DAY_MS;
    if (focusMinutesBetween(from, to) >= 10) return true;
    return state.tasks.some(function (t) { return t.done && t.doneAt >= from && t.doneAt < to; });
  }
  function streak() {
    let n = 0;
    let cursor = U.startOfDay();
    // 今天还没打卡不算断，从今天开始往前数
    if (!isCheckinDay(cursor)) cursor = U.addDays(cursor, -1);
    while (isCheckinDay(cursor) && n < 999) { n++; cursor = U.addDays(cursor, -1); }
    return n;
  }
  function totalFocusMinutes() {
    return state.sessions.filter(function (s) { return s.mode !== 'break'; })
      .reduce(function (a, s) { return a + s.minutes; }, 0);
  }

  /* ============================ 导入 / 导出 / 重置 ============================ */
  function exportJSON() {
    return JSON.stringify(state, null, 2);
  }
  function importJSON(text) {
    const raw = JSON.parse(text);
    state = migrate(raw);
    markAllDirty();
    writeNow();
    emit('change', { type: 'import' });
    return true;
  }
  function reset() {
    state = emptyState();
    markAllDirty();
    writeNow();
    emit('change', { type: 'reset' });
  }

  /* ============================ 归档清理（PERF-4） ============================ */
  /** 归档清理前拍快照（tasks + events），清理后可整体撤销 */
  function beginArchiveUndo() {
    undoSnap = { type: 'archive', tasks: state.tasks.slice(), events: state.events.slice() };
  }
  /** 清理 N 天前已结束的非重复日程，返回删除条数 */
  function pruneOldEvents(daysAgo) {
    const cutoff = U.dayKey(U.addDays(U.startOfDay(), -Math.max(1, daysAgo || 90)));
    const before = state.events.length;
    state.events = state.events.filter(function (e) {
      if (e.repeat === 'weekly') return true;                 // 每周重复课保留
      if (e.kind === 'course') return true;                    // 课程保留（可能跨学期）
      return e.date >= cutoff;                                  // 普通日程：删太久以前的
    });
    const n = before - state.events.length;
    if (n) { markDirty('events'); changed({ type: 'event:prune' }); }
    return n;
  }
  /** 归档已完成任务（done 且完成超过 N 天），从任务列表移除，返回删除条数 */
  function archiveDoneTasks(daysAgo) {
    const cutoff = Date.now() - Math.max(1, daysAgo || 30) * U.DAY_MS;
    const before = state.tasks.length;
    state.tasks = state.tasks.filter(function (t) {
      return !(t.done && t.doneAt && t.doneAt < cutoff);
    });
    const n = before - state.tasks.length;
    if (n) { markDirty('tasks'); changed({ type: 'task:archive' }); }
    return n;
  }

  /* ============================ 初始化 ============================ */
  function init() {
    const raw = readRaw();
    state = migrate(raw);
    if (legacyRaw) {
      // 一次性迁移：旧单 key 全量格式 → 拆成分 key 落盘
      try {
        SPLIT_KEYS.forEach(function (k) { localStorage.setItem(splitKey(k), JSON.stringify(state[k])); });
        writeMeta();
      } catch (e) { /* 迁移失败则下次变更再补写 */ }
    }
    // 页面隐藏 / 退出前强制落盘，尽量避免丢数据
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') writeNow();
    });
    global.addEventListener('pagehide', writeNow);
    global.addEventListener('beforeunload', writeNow);
    return state;
  }

  /* ============================ 对外 API ============================ */
  global.Store = {
    init: init,
    on: on,
    emit: emit,
    saveNow: function () { markAllDirty(); writeNow(); },
    get state() { return state; },
    get tasks() { return state.tasks; },
    get events() { return state.events; },
    get settings() { return state.settings; },
    addTask: addTask, updateTask: updateTask, deleteTask: deleteTask,
    toggleTask: toggleTask, moveTask: moveTask, togglePin: togglePin,
    reorderTask: reorderTask, displayOrder: displayOrder,
    addEvent: addEvent, addEventsBulk: addEventsBulk, updateEvent: updateEvent,
    deleteEvent: deleteEvent, deleteEvents: deleteEventsBulk,
    eventsOn: eventsOn, eventsInRange: eventsInRange,
    eventOnDay: eventOnDay, eventOfTask: eventOfTask, normalizeEvent: normalizeEvent,
    addTodo: addTodo, toggleTodo: toggleTodo, deleteTodo: deleteTodo,
    addGoal: addGoal, stepGoal: stepGoal, archiveGoal: archiveGoal, deleteGoal: deleteGoal,
    addMilestone: addMilestone, toggleMilestone: toggleMilestone,
    undo: undo, hasUndo: hasUndo, beginBulkUndo: beginBulkUndo,
    addSession: addSession, setTimer: setTimer, setSetting: setSetting,
    sessionsBetween: sessionsBetween, focusMinutesBetween: focusMinutesBetween,
    pomodoroCountBetween: pomodoroCountBetween, tasksDoneBetween: tasksDoneBetween,
    isCheckinDay: isCheckinDay, streak: streak, totalFocusMinutes: totalFocusMinutes,
    exportJSON: exportJSON, importJSON: importJSON, reset: reset,
    pruneOldEvents: pruneOldEvents, archiveDoneTasks: archiveDoneTasks, beginArchiveUndo: beginArchiveUndo
  };
})(window);
