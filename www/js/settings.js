/* =========================================================================
 * settings.js — 「我的」页：数据总览 + 偏好设置 + 备份
 * ========================================================================= */
(function (global) {
  'use strict';

  const U = global.U;
  const S = global.Store;

  /* ========================= 渲染 ========================= */
  function renderProfile() {
    const el = U.$('#profileCard');
    if (!el) return;
    const total = S.totalFocusMinutes();
    const done = S.tasks.filter(function (t) { return t.done; }).length;
    const st = S.streak();
    el.innerHTML =
      '<div class="profile__name">' + U.greeting() + '，今天也稳稳推进</div>' +
      '<div class="profile__desc">所有数据都只存在这台设备上，不上传、不联网。</div>' +
      '<div class="profile__stats">' +
        '<div class="profile__stat"><b>' + (total >= 60 ? (total / 60).toFixed(1) : Math.round(total)) + '</b>' +
          '<span>' + (total >= 60 ? '累计小时' : '累计分钟') + '</span></div>' +
        '<div class="profile__stat"><b>' + st + '</b><span>连续打卡</span></div>' +
        '<div class="profile__stat"><b>' + done + '</b><span>完成任务</span></div>' +
      '</div>';
  }

  function syncControls() {
    const st = S.settings;
    // 数值步进器
    U.$$('.stepper[data-key]').forEach(function (node) {
      const key = node.dataset.key;
      const val = U.$('.stepper__val', node);
      if (val && st[key] != null) val.textContent = st[key];
    });
    // 开关
    U.$$('.switch[data-key]').forEach(function (node) {
      const key = node.dataset.key;
      node.checked = !!st[key];
    });
    // 主题
    U.$$('#themeSeg .seg__btn').forEach(function (b) {
      b.classList.toggle('is-active', b.dataset.themeVal === st.theme);
    });
    U.$$('#deepThemeSeg .seg__btn').forEach(function (b) {
      b.classList.toggle('is-active', b.dataset.deep === st.deepTone);
    });
  }

  function render() {
    renderProfile();
    syncControls();
  }

  /* ========================= 备份 ========================= */
  /** 生成可读摘要（Markdown），配合 JSON 一起导出（IA-4） */
  function readableSummary() {
    const open = S.tasks.filter(function (t) { return !t.done; });
    const done = S.tasks.filter(function (t) { return t.done; });
    const todoOpen = S.state.todos.filter(function (t) { return !t.done; }).length;
    const goals = S.state.goals.filter(function (g) { return !g.archived; });
    const totalMin = S.totalFocusMinutes();
    const lines = [
      '# Focus 数据摘要',
      '',
      '> 导出时间：' + new Date().toLocaleString(),
      '> 仅作人读概览；完整数据见同名 .json 文件。',
      '',
      '## 概览',
      '- 累计专注：' + U.fmtMinutes(totalMin),
      '- 连续打卡：' + S.streak() + ' 天',
      '- 未完成任务：' + open.length + ' 项，已完成：' + done.length + ' 项',
      '- 待办未完成：' + todoOpen + ' 项，长期目标：' + goals.length + ' 个',
      '- 日程事件：' + S.events.length + ' 条',
      ''
    ];
    if (open.length) {
      lines.push('## 未完成任务');
      U.QUADS.forEach(function (m) {
        const list = open.filter(function (t) { return t.q === m.q; });
        if (!list.length) return;
        lines.push('### ' + m.name);
        list.forEach(function (t) {
          lines.push('- ' + t.title + (t.due ? '（' + U.fmtDue(t.due) + '）' : ''));
        });
      });
      lines.push('');
    }
    if (goals.length) {
      lines.push('## 长期目标');
      goals.forEach(function (g) {
        lines.push('- ' + g.title + '：' + U.clamp(g.progress || 0, 0, 100) + '%');
      });
      lines.push('');
    }
    lines.push('## 换机恢复步骤');
    lines.push('1. 打开 Focus → 我的 → 导入数据；');
    lines.push('2. 粘贴或选择同名 .json 文件内容，确认覆盖即可。');
    return lines.join('\n');
  }

  function doExport() {
    const json = S.exportJSON();
    const summary = readableSummary();

    // 0) 装在手机里（APK）：优先分享「JSON + 摘要」两个文件（走系统面板，可存文件/发微信）
    if (global.AndroidBridge && global.AndroidBridge.shareText) {
      try {
        global.AndroidBridge.shareText('Focus 数据备份 ' + U.dayKey(), summary + '\n\n' + json);
        U.haptic('light');
        return;
      } catch (e) { /* 走下面的兜底 */ }
    }

    // 1) 浏览器环境：JSON 文件 + 摘要文件都下载
    try {
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'focus-backup-' + U.dayKey() + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);

      const sblob = new Blob([summary], { type: 'text/markdown' });
      const surl = URL.createObjectURL(sblob);
      const b = document.createElement('a');
      b.href = surl;
      b.download = 'focus-summary-' + U.dayKey() + '.md';
      document.body.appendChild(b);
      b.click();
      b.remove();
      setTimeout(function () { URL.revokeObjectURL(surl); }, 4000);
    } catch (e) { /* 忽略，走剪贴板 */ }

    // 2) 同时复制到剪贴板（App 内最可靠）
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(json).then(function () {
        U.toast('备份已复制到剪贴板');
      }).catch(function () {
        U.toast('备份已生成');
      });
    } else {
      U.toast('备份已生成');
    }
    U.haptic('light');
  }

  /** 自动备份：退出 / 切后台时把数据写到应用专属目录（PAIN-1） */
  function autoBackup() {
    try {
      const json = S.exportJSON();
      if (global.AndroidBridge && global.AndroidBridge.saveBackup) {
        global.AndroidBridge.saveBackup(json, 'focus-backup-' + U.dayKey() + '.json');
        return;
      }
      // 浏览器：仅在同源且数据非空时尝试写 localStorage 之外的兜底不可行，这里静默跳过
    } catch (e) { /* 自动备份失败不打扰用户 */ }
  }

  function doImport() {
    function apply(text) {
      try {
        const data = JSON.parse(text);
        if (!data || !Array.isArray(data.tasks)) throw new Error('格式不对');
        if (!window.confirm('导入会覆盖当前全部数据，确定继续？')) return;
        S.importJSON(text);
        U.toast('导入成功');
      } catch (e) {
        U.toast('内容不是有效的备份 JSON');
      }
    }
    if (navigator.clipboard && navigator.clipboard.readText) {
      navigator.clipboard.readText().then(function (t) {
        if (t && t.trim().charAt(0) === '{') { apply(t); return; }
        const manual = window.prompt('把备份 JSON 粘贴到这里：');
        if (manual) apply(manual);
      }).catch(function () {
        const manual = window.prompt('把备份 JSON 粘贴到这里：');
        if (manual) apply(manual);
      });
    } else {
      const manual = window.prompt('把备份 JSON 粘贴到这里：');
      if (manual) apply(manual);
    }
  }

  /* ========================= 事件 ========================= */
  function bind() {
    // 步进器
    U.$$('.stepper[data-key]').forEach(function (node) {
      const key = node.dataset.key;
      const min = parseInt(node.dataset.min, 10);
      const max = parseInt(node.dataset.max, 10);
      const step = parseInt(node.dataset.step, 10);
      node.addEventListener('click', function (e) {
        const btn = e.target.closest('button');
        if (!btn) return;
        const next = U.clamp(S.settings[key] + (btn.dataset.act === 'inc' ? step : -step), min, max);
        if (next === S.settings[key]) return;
        S.setSetting(key, next);
        U.haptic('light');
      });
    });

    // 开关
    U.$$('.switch[data-key]').forEach(function (node) {
      node.addEventListener('change', function () {
        S.setSetting(node.dataset.key, node.checked);
        U.haptic('light');
      });
    });

    // 主题
    U.$('#themeSeg').addEventListener('click', function (e) {
      const b = e.target.closest('.seg__btn');
      if (!b) return;
      S.setSetting('theme', b.dataset.themeVal);
      U.haptic('light');
    });
    U.$('#deepThemeSeg').addEventListener('click', function (e) {
      const b = e.target.closest('.seg__btn');
      if (!b) return;
      S.setSetting('deepTone', b.dataset.deep);
      U.haptic('light');
    });

    // 数据
    U.$('#btnExport').addEventListener('click', doExport);
    U.$('#btnImport').addEventListener('click', doImport);
    U.$('#btnClear').addEventListener('click', function () {
      if (!window.confirm('会删除全部任务、待办、目标与专注记录，且不可恢复。建议先导出备份。确定清空？')) return;
      S.reset();
      U.toast('数据已清空');
    });
    // 归档清理（PERF-4）
    const archiveBtn = U.$('#btnArchive');
    if (archiveBtn) {
      archiveBtn.addEventListener('click', function () {
        S.beginArchiveUndo();
        const a = S.archiveDoneTasks(30);
        const b = S.pruneOldEvents(90);
        if (a + b === 0) { U.toast('没有可清理的历史数据'); return; }
        U.toast('已清理 ' + a + ' 项任务、' + b + ' 条日程', 4000, { action: '撤销', onAction: function () { S.undo(); } });
      });
    }
  }

  function init() {
    bind();
    render();
    // 退出 / 切后台自动备份（PAIN-1）：趁数据还在内存里先落一份到本地文件
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') autoBackup();
    });
    global.addEventListener('pagehide', autoBackup);
  }

  global.Settings = { init: init, render: render };
})(window);
