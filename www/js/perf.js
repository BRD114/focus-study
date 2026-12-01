/* =========================================================================
 * perf.js — 本地轻量埋点（PERF-5）
 *  纯本地记录：启动耗时、关键操作耗时、未捕获异常。不联网、不上传。
 *  仅存最近 50 条，供「我的」页诊断与后续真机调优用。
 * ========================================================================= */
(function (global) {
  'use strict';

  const KEY = 'focus.perf.v1';
  const MAX = 50;
  let bootStart = 0;

  function read() {
    try { return JSON.parse(localStorage.getItem(KEY) || '[]'); }
    catch (e) { return []; }
  }
  function write(list) {
    try { localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX))); }
    catch (e) { /* 埋点写失败不影响主流程 */ }
  }

  /** 记录一次事件：{ t: 时间, k: 类型, v: 值(ms), note: 附注 } */
  function mark(kind, value, note) {
    const list = read();
    list.push({ t: Date.now(), k: kind, v: value, n: note || '' });
    write(list);
  }

  /** 记录一次操作耗时（开始计时由调用方传 ts） */
  function dur(kind, fromTs) {
    if (fromTs) mark(kind, Math.round(Date.now() - fromTs));
  }

  function readAll() { return read(); }

  // 启动耗时：脚本执行到此记录一次总耗时（配合 app.js 里的 boot 结束点）
  function startBoot() { bootStart = Date.now(); }
  function endBoot() {
    if (bootStart) mark('boot', Math.round(Date.now() - bootStart));
  }

  // 未捕获异常兜底
  global.addEventListener('error', function (e) {
    mark('error', 0, String(e && e.message || e).slice(0, 120));
  });
  global.addEventListener('unhandledrejection', function (e) {
    const r = e && e.reason;
    mark('reject', 0, String(r && r.message || r).slice(0, 120));
  });

  global.Perf = {
    startBoot: startBoot, endBoot: endBoot,
    mark: mark, dur: dur, readAll: readAll
  };
})(window);
