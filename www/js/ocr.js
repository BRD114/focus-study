/* =========================================================================
 * ocr.js — 课表截图识别（本机离线）
 *  1) 像素找网格线 → 得到「星期 × 节次」的格子
 *  2) 表头识别星期、左侧栏识别节次时间
 *  3) 逐格 OCR 课程名 / 教室 → 合并同门课跨节 → 可编辑确认
 *  引擎：Tesseract.js（chi_sim），模型与 worker 都在 vendor/ocr，不发网络请求。
 * ========================================================================= */
(function (global) {
  'use strict';

  const U = global.U;
  const S = global.Store;

  const OCR_DIR = 'vendor/ocr/';
  const DEFAULT_PERIODS = [
    [8 * 60, 8 * 60 + 45], [8 * 60 + 55, 9 * 60 + 40],
    [10 * 60, 10 * 60 + 45], [10 * 60 + 55, 11 * 60 + 40],
    [14 * 60, 14 * 60 + 45], [14 * 60 + 55, 15 * 60 + 40],
    [16 * 60, 16 * 60 + 45], [16 * 60 + 55, 17 * 60 + 40],
    [19 * 60, 19 * 60 + 45], [19 * 60 + 55, 20 * 60 + 40]
  ];

  let enginePromise = null;
  let worker = null;
  let running = false;

  /* ========================= 引擎加载 ========================= */
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (global.Tesseract) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('识别组件加载失败')); };
      document.head.appendChild(s);
    });
  }

  function getEngine(onProgress) {
    if (enginePromise) return enginePromise;
    enginePromise = loadScript(OCR_DIR + 'tesseract.min.js').then(function () {
      return global.Tesseract.createWorker('chi_sim', 1, {
        workerPath: OCR_DIR + 'worker.min.js',
        corePath: OCR_DIR + 'tesseract-core-simd-lstm.wasm.js',
        langPath: OCR_DIR,
        gzip: true,
        workerBlobURL: false,
        logger: function (m) {
          if (!onProgress) return;
          if (m.status === 'loading language traineddata' || m.status === 'initializing api') {
            onProgress(0.04 + (m.progress || 0) * 0.1, '正在准备识别引擎…');
          }
        }
      });
    }).then(function (w) {
      worker = w;
      return w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '0' }).then(function () { return w; });
    }).catch(function (e) {
      enginePromise = null;
      throw e;
    });
    return enginePromise;
  }

  /* ========================= 图像 → 网格 ========================= */
  function grayOf(canvas) {
    const c = canvas.getContext('2d');
    const d = c.getImageData(0, 0, canvas.width, canvas.height).data;
    const g = new Float32Array(canvas.width * canvas.height);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) {
      g[j] = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
    }
    return g;
  }

  /** 长边缘检测：返回候选直线坐标（已是“连续贯穿”的线，文字边缘很难达到这个比例） */
  function detectLines(g, W, H, axis, thr, minFrac) {
    const n = axis === 'x' ? W : H;
    const m = axis === 'x' ? H : W;
    const score = new Float32Array(n);
    for (let b = 1; b < n; b++) {
      let cnt = 0;
      for (let a = 0; a < m; a += 1) {
        const i = axis === 'x' ? a * W + b : b * W + a;
        const j = axis === 'x' ? a * W + b - 1 : (b - 1) * W + a;
        if (Math.abs(g[i] - g[j]) > thr) cnt++;
      }
      score[b] = cnt / m;
    }
    const pick = [];
    for (let b = 1; b < n - 1; b++) {
      if (score[b] >= minFrac && score[b] >= score[b - 1] && score[b] >= score[b + 1]) pick.push(b);
    }
    const merged = [];
    pick.forEach(function (x) {
      const last = merged[merged.length - 1];
      if (last != null && x - last <= 12) {
        if (score[x] > score[last]) merged[merged.length - 1] = x;
      } else merged.push(x);
    });
    return merged;
  }

  function cropToCanvas(src, x, y, w, h, scale, invert) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, x, y, w, h, 0, 0, c.width, c.height);
    if (invert) {
      const id = ctx.getImageData(0, 0, c.width, c.height);
      for (let i = 0; i < id.data.length; i += 4) {
        id.data[i] = 255 - id.data[i];
        id.data[i + 1] = 255 - id.data[i + 1];
        id.data[i + 2] = 255 - id.data[i + 2];
      }
      ctx.putImageData(id, 0, 0);
    }
    return c;
  }

  /** 平均亮度 + 方差：用来判断空格子 / 深色底 */
  function cellStats(src, x, y, w, h) {
    const c = src.getContext('2d');
    const iw = Math.max(1, Math.min(w, src.width - x));
    const ih = Math.max(1, Math.min(h, src.height - y));
    const d = c.getImageData(Math.round(x), Math.round(y), Math.round(iw), Math.round(ih)).data;
    let sum = 0, sum2 = 0;
    const n = d.length / 4;
    for (let i = 0; i < d.length; i += 4) {
      const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
      sum += l; sum2 += l * l;
    }
    const mean = sum / n;
    return { mean: mean, sd: Math.sqrt(Math.max(0, sum2 / n - mean * mean)) };
  }

  /* ========================= 文本解析 ========================= */
  function cleanText(t) {
    return String(t || '')
      .replace(/[|丨¦]/g, ' ')
      .replace(/[ \t]+/g, '')
      .replace(/[\u3000]/g, '')
      .trim();
  }

  function isPlace(line) {
    return /@/.test(line) ||
      /(教|楼|室|馆|场|中心|机房|校区|实验|操场|报告厅)/.test(line) ||
      /^[A-Za-z]?\d{2,4}[A-Za-z]?$/.test(line) ||
      (line.length <= 12 && /\d{3,4}/.test(line));
  }

  function cleanPlace(line) {
    return cleanText(line)
      .replace(/^[@＠]/, '')
      .replace(/^(上课地点|地点|教室)[:：]?/, '')
      .slice(0, 24);
  }

  function parseCell(text) {
    const lines = String(text || '').split(/\n/).map(cleanText).filter(Boolean);
    let place = '';
    const rest = [];
    lines.forEach(function (l) {
      if (!place && isPlace(l) && l.length <= 18) place = cleanPlace(l);
      else rest.push(l);
    });
    let title = rest.join('').replace(/[，。、,.;:：·]+$/g, '');
    // 全是单字碎片时也拼起来，交给用户改
    return { title: title.slice(0, 30), place: place };
  }

  function similar(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const A = a.replace(/\s/g, ''), B = b.replace(/\s/g, '');
    if (A.indexOf(B) >= 0 || B.indexOf(A) >= 0) return true;
    let hit = 0;
    for (let i = 0; i < B.length; i++) if (A.indexOf(B[i]) >= 0) hit++;
    return hit / Math.max(A.length, B.length) >= 0.7;
  }

  /* ========================= 识别主流程 ========================= */
  async function analyze(img, onProgress) {
    const maxW = 1500;
    const scale0 = Math.min(1, maxW / img.naturalWidth);
    const W = Math.round(img.naturalWidth * scale0);
    const H = Math.round(img.naturalHeight * scale0);
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(img, 0, 0, W, H);

    onProgress && onProgress(0.12, '正在定位课表网格…');
    const g = grayOf(canvas);
    let xs = detectLines(g, W, H, 'x', 8, 0.32);
    let ys = detectLines(g, W, H, 'y', 8, 0.3);

    // 图片最外圈常常被识别成一条“线”，先去掉，否则表头会被当成一节
    // 只丢掉最左/最上的那一条边（通常是图片边框），右侧/底部要保留，
    // 否则最后一列会被切掉，出现“周日没有课”的漏识别
    xs = xs.filter(function (v) { return v > 2; });
    ys = ys.filter(function (v) { return v > 2; });

    // 去掉过密的线（噪声）：保留最大的一组等距主线
    xs = thin(xs, Math.max(28, W / 22));
    ys = thin(ys, Math.max(24, H / 30));

    let cols = [];
    let gutter = null;
    if (xs.length >= 3) {
      const gaps = [];
      for (let i = 1; i < xs.length; i++) gaps.push(xs[i] - xs[i - 1]);
      const med = gaps.slice().sort(function (a, b) { return a - b; })[Math.floor(gaps.length / 2)];
      const startIdx = gaps.length >= 2 && gaps[0] < med * 0.68 ? 1 : 0;
      if (startIdx === 1) {
        gutter = [xs[0], xs[1]];
      } else if (xs[0] > med * 0.45) {
        // 左边还有一段空白区（节次栏），但没有被线分隔出来
        gutter = [0, xs[0]];
      }
      for (let i = startIdx; i < xs.length - 1; i++) cols.push([xs[i], xs[i + 1]]);
    }
    let rowBands = [];
    for (let i = 0; i < ys.length - 1; i++) rowBands.push([ys[i], ys[i + 1]]);

    // 表头（周一…周日）比正文行矮很多：单独拿出来做星期识别，不当成课程行
    let headerBand = null;
    if (rowBands.length >= 3) {
      const hs = rowBands.map(function (b) { return b[1] - b[0]; }).sort(function (a, b) { return a - b; });
      const medRow = hs[Math.floor(hs.length / 2)];
      if (rowBands[0][1] - rowBands[0][0] < medRow * 0.62) headerBand = rowBands.shift();
    }

    if (cols.length < 2 || rowBands.length < 2) {
      // 兜底：等分成最常见的 7 列，行按 10 节估
      cols = [];
      rowBands = [];
      const left = Math.round(W * 0.12), right = W - 2, top = Math.round(H * 0.1), bottom = H - Math.round(H * 0.08);
      const cw = (right - left) / 7, rh = (bottom - top) / 10;
      for (let i = 0; i < 7; i++) cols.push([left + cw * i, left + cw * (i + 1)]);
      for (let i = 0; i < 10; i++) rowBands.push([top + rh * i, top + rh * (i + 1)]);
      gutter = [0, left];
    }

    const maxRows = Math.min(rowBands.length, 14);
    const maxCols = Math.min(cols.length, 8);
    if (cols.length > 8) cols = cols.slice(0, 8);

    const w = await getEngine(onProgress);

    /* --- 表头：判断第一列是周几 --- */
    onProgress && onProgress(0.2, '读取星期表头…');
    let dayOffset = 0;
    try {
      const band = headerBand || [Math.max(0, ys[0] - Math.round(H * 0.07)), ys.length ? ys[0] : Math.round(H * 0.08)];
      const strip = cropToCanvas(canvas, cols[0][0], band[0] + 2,
        cols[maxCols - 1][1] - cols[0][0], Math.max(20, band[1] - band[0] - 4), 2.4, false);
      const r = await w.recognize(strip);
      const t = cleanText(r.data.text);
      const first = t.search(/[一二三四五六日天]/);
      if (first >= 0) {
        const ch = t[first];
        dayOffset = ch === '一' ? 0 : ch === '二' ? 1 : ch === '三' ? 2 : ch === '四' ? 3 :
          ch === '五' ? 4 : ch === '六' ? 5 : 6;
      }
    } catch (e) { /* 表头读不到就按周一开始 */ }

    /* --- 左侧节次时间 --- */
    onProgress && onProgress(0.26, '读取节次时间…');
    const times = [];
    for (let i = 0; i < maxRows; i++) {
      times.push(null);
      if (!gutter) continue;
      const [y0, y1] = rowBands[i];
      try {
        const c = cropToCanvas(canvas, gutter[0] + 2, y0 + 2, gutter[1] - gutter[0] - 4, y1 - y0 - 4, 2.4, false);
        const r = await w.recognize(c);
        const m = cleanText(r.data.text).match(/(\d{1,2})\s*[:：.]\s*(\d{2})/);
        if (m) times[i] = U.clamp(+m[1], 0, 23) * 60 + U.clamp(+m[2], 0, 59);
      } catch (e) { /* 单行失败不影响整体 */ }
      onProgress && onProgress(0.26 + 0.08 * (i + 1) / maxRows, '读取节次时间…');
    }

    // 节次时间必须递增且合理，OCR 读错的个别行直接丢弃，回落到默认作息
    for (let i = 1; i < times.length; i++) {
      if (times[i] != null && times[i - 1] != null && times[i] <= times[i - 1]) times[i] = null;
      if (times[i] != null && times[i] > 22 * 60 + 30) times[i] = null;
    }

    /* --- 逐格识别 --- */
    const cells = [];
    const total = maxRows * maxCols;
    const skipHeaderWord = /^周[一二三四五六日天]$|^星期[一二三四五六日天]$|^(一|二|三|四|五|六|日|天)$/;
    let done = 0;
    for (let r = 0; r < maxRows; r++) {
      for (let c = 0; c < maxCols; c++) {
        done++;
        const [x0, x1] = cols[c];
        const [y0, y1] = rowBands[r];
        const iw = x1 - x0 - 8, ih = y1 - y0 - 8;
        if (iw < 14 || ih < 14) continue;
        const st = cellStats(canvas, x0 + 4, y0 + 4, iw, ih);
        if (st.sd < 7) continue;   // 纯色空格
        try {
          const crop = cropToCanvas(canvas, x0 + 4, y0 + 4, iw, ih, 3.2, st.mean < 118);
          const res = await w.recognize(crop);
          const text = res.data.text || '';
          const parsed = parseCell(text);
          if (skipHeaderWord.test(parsed.title)) continue;
          if (parsed.title && parsed.title.length >= 2 && /[\u4e00-\u9fa5A-Za-z]/.test(parsed.title)) {
            cells.push({ col: c, row: r, title: parsed.title, place: parsed.place, raw: cleanText(text) });
          }
        } catch (e) { /* 跳过单格异常 */ }
        if (done % 2 === 0) {
          onProgress && onProgress(0.34 + 0.6 * done / total, '识别第 ' + (r + 1) + ' 行…');
        }
      }
    }

    /* --- 合并同一列上下相邻的同名课程 --- */
    cells.sort(function (a, b) { return a.col - b.col || a.row - b.row; });
    const merged = [];
    cells.forEach(function (cur) {
      const prev = merged[merged.length - 1];
      if (prev && prev.col === cur.col && cur.row === prev.rowTo + 1 && similar(prev.title, cur.title)) {
        prev.rowTo = cur.row;
        if (!prev.place && cur.place) prev.place = cur.place;
        return;
      }
      merged.push({ col: cur.col, rowFrom: cur.row, rowTo: cur.row, title: cur.title, place: cur.place });
    });

    /* --- 组装成行 --- */
    const rows = merged.map(function (m) {
      const s = times[m.rowFrom] != null ? times[m.rowFrom] : (DEFAULT_PERIODS[m.rowFrom] ? DEFAULT_PERIODS[m.rowFrom][0] : 8 * 60 + m.rowFrom * 60);
      // 单格的一节课按 45 分钟算；跨多格的用下一节的开始时间收尾
      let e = s + 45;
      if (m.rowTo > m.rowFrom) {
        if (times[m.rowTo + 1] != null) e = times[m.rowTo + 1];
        else if (DEFAULT_PERIODS[m.rowTo]) e = DEFAULT_PERIODS[m.rowTo][1];
        else e = s + 45 * (m.rowTo - m.rowFrom + 1);
      }
      if (e <= s) e = s + 45;
      if (e - s > 240) e = s + 45;   // 一次课不可能超过 4 小时，防 OCR 串行
      const day = U.clamp((m.col + dayOffset) % 7, 0, 6);   // 0=周一
      return {
        day: day,
        start: s,
        end: Math.min(1440, e),
        title: m.title,
        place: m.place,
        q: 2
      };
    });

    rows.sort(function (a, b) { return a.day - b.day || a.start - b.start; });
    onProgress && onProgress(1, '识别完成');
    return { rows: rows, columns: maxCols, rowBands: maxRows, cells: merged.length };
  }

  /** 去掉过密的候选线 */
  function thin(list, minGap) {
    const out = [];
    list.forEach(function (v) {
      if (!out.length || v - out[out.length - 1] >= minGap) out.push(v);
      else out[out.length - 1] = v;
    });
    return out;
  }

  /* ========================= 面向页面的向导 ========================= */
  const DAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  let step = 'intro';
  let rows = [];
  let imgEl = null;
  let bound = false;

  function $(sel) { return U.$(sel); }

  function setStep(name) {
    step = name;
    $('#scanIntro').hidden = name !== 'intro';
    $('#scanRun').hidden = name !== 'run';
    $('#scanResult').hidden = name !== 'result';
    const back = $('#scanBack'), go = $('#scanGo');
    if (name === 'intro') {
      back.textContent = '取消';
      go.textContent = '选择截图';
      go.disabled = false;
    } else if (name === 'run') {
      back.textContent = '取消';
      go.textContent = running ? '识别中…' : '开始识别';
      go.disabled = running;
    } else {
      back.textContent = '重新识别';
      go.textContent = rows.length ? '导入 ' + rows.length + ' 节' : '没有可导入的内容';
      go.disabled = !rows.length;
    }
  }

  function setProgress(p, text) {
    const bar = $('#scanBar');
    if (bar) bar.style.width = Math.round(U.clamp(p, 0, 1) * 100) + '%';
    if (text) $('#scanStatus').textContent = text;
  }

  function openWizard() {
    bind();
    rows = [];
    imgEl = null;
    $('#scanTermStart').value = S.settings.termStart || U.dayKey(U.startOfWeek());
    global.Stepper.set($('#scanWeeks'), S.settings.termWeeks || 18);
    setStep('intro');
    setProgress(0, '准备识别…');
    global.Sheet.open('#scanSheet');
  }

  function onPickFile(e) {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const url = URL.createObjectURL(f);
    const img = new Image();
    img.onload = function () {
      imgEl = img;
      const prev = $('#scanImg');
      if (prev) prev.src = url;
      setStep('run');
      startRun();
    };
    img.onerror = function () {
      U.toast('这张图片打不开，换一张试试');
    };
    img.src = url;
  }

  async function startRun() {
    if (!imgEl || running) return;
    running = true;
    setStep('run');
    setProgress(0.02, '正在准备识别引擎…');
    try {
      const res = await analyze(imgEl, setProgress);
      rows = res.rows;
      renderRows();
      setStep('result');
      if (!rows.length) {
        U.toast('没读到课程，可以换张清晰些的截图，或手动添加');
      } else {
        U.haptic('success');
        U.toast('识别到 ' + rows.length + ' 节，确认后导入');
      }
    } catch (err) {
      console.error('[ocr]', err);
      // 识别引擎起不来时，退化成「手动填一节」，功能不至于完全不可用
      rows = [{ day: 0, start: 8 * 60, end: 8 * 60 + 45, title: '', place: '', q: 2 }];
      renderRows();
      setStep('result');
      U.toast('自动识别没跑起来，可以先手动填一节课');
    } finally {
      running = false;
    }
  }

  function renderRows() {
    const box = $('#scanRows');
    const sum = $('#scanSum');
    if (!box) return;
    if (!rows.length) {
      box.innerHTML = '<p class="imp__empty">还没有识别到内容。可以点下面的「手动加一节」，或换一张截图重试。</p>';
      if (sum) sum.textContent = '';
      setStep('result');
      return;
    }
    box.innerHTML = rows.map(function (r, i) {
      return '<div class="srow" data-row="' + i + '">' +
        '<div class="srow__top">' +
          '<select class="srow__day" data-f="day">' +
            DAYS.map(function (d, j) { return '<option value="' + j + '"' + (j === r.day ? ' selected' : '') + '>' + d + '</option>'; }).join('') +
          '</select>' +
          '<input class="srow__time" type="time" step="300" data-f="start" value="' + U.fmtHM(r.start) + '">' +
          '<span class="srow__dash">–</span>' +
          '<input class="srow__time" type="time" step="300" data-f="end" value="' + U.fmtHM(r.end) + '">' +
          '<button class="srow__del" data-del="' + i + '" type="button" aria-label="删除">' +
            '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="srow__mid">' +
          '<input class="srow__title" type="text" data-f="title" maxlength="30" value="' + U.escapeHtml(r.title) + '" placeholder="课程名称">' +
          '<input class="srow__place" type="text" data-f="place" maxlength="24" value="' + U.escapeHtml(r.place || '') + '" placeholder="教室">' +
        '</div>' +
        '<div class="srow__q">' +
          U.QUADS.map(function (q) {
            return '<button class="srow__dot q' + q.q + (r.q === q.q ? ' is-on' : '') + '" data-q="' + q.q + '" type="button" title="' + q.name + '"></button>';
          }).join('') +
          '<span class="srow__qname">' + U.quad(r.q).name + '</span>' +
        '</div>' +
      '</div>';
    }).join('');
    const days = {};
    rows.forEach(function (r) { days[r.day] = 1; });
    if (sum) sum.textContent = '识别到 ' + rows.length + ' 节 · 覆盖 ' + Object.keys(days).length + ' 天 · 点色点可改象限';
    setStep('result');
  }

  function bind() {
    if (bound) return;
    bound = true;

    $('#scanFile').addEventListener('change', onPickFile);

    $('#scanBack').addEventListener('click', function () {
      if (step === 'intro') { global.Sheet.close('#scanSheet'); return; }
      rows = [];
      setStep('intro');
      setProgress(0, '准备识别…');
    });

    $('#scanGo').addEventListener('click', function () {
      if (step === 'intro') { $('#scanFile').click(); return; }
      if (step === 'run') { startRun(); return; }
      confirmImport();
    });

    $('#scanRows').addEventListener('input', function (e) {
      const row = e.target.closest('.srow');
      if (!row) return;
      const i = parseInt(row.dataset.row, 10);
      const f = e.target.dataset.f;
      if (!rows[i] || !f) return;
      if (f === 'start' || f === 'end') {
        const v = U.parseClock(e.target.value);
        if (v != null) rows[i][f] = v;
      } else if (f === 'day') {
        rows[i].day = parseInt(e.target.value, 10);
      } else {
        rows[i][f] = e.target.value;
      }
    });

    $('#scanRows').addEventListener('click', function (e) {
      const del = e.target.closest('[data-del]');
      if (del) {
        rows.splice(parseInt(del.dataset.del, 10), 1);
        renderRows();
        return;
      }
      const q = e.target.closest('[data-q]');
      if (q) {
        const row = q.closest('.srow');
        const i = parseInt(row.dataset.row, 10);
        rows[i].q = parseInt(q.dataset.q, 10);
        U.$$('[data-q]', row).forEach(function (b) {
          b.classList.toggle('is-on', parseInt(b.dataset.q, 10) === rows[i].q);
        });
        const name = U.$('.srow__qname', row);
        if (name) name.textContent = U.quad(rows[i].q).name;
        U.haptic('light');
      }
    });

    $('#scanAddRow').addEventListener('click', function () {
      const last = rows[rows.length - 1];
      rows.push({
        day: last ? last.day : 0,
        start: last ? Math.min(21 * 60, last.end + 30) : 8 * 60,
        end: last ? Math.min(22 * 60, last.end + 75) : 9 * 60,
        title: '', place: '', q: last ? last.q : 2
      });
      renderRows();
      const all = U.$$('#scanRows .srow');
      const lastRow = all[all.length - 1];
      if (lastRow) {
        U.$('.srow__title', lastRow).focus();
        lastRow.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function confirmImport() {
    const termStart = $('#scanTermStart').value || U.dayKey(U.startOfWeek());
    const weeks = parseInt(U.$('.stepper__val', $('#scanWeeks')).textContent, 10) || 18;
    S.setSetting('termStart', termStart);
    S.setSetting('termWeeks', weeks);
    const until = global.Schedule.termEndKey();

    const valid = rows.filter(function (r) { return (r.title || '').trim(); });
    if (!valid.length) { U.toast('还没有填课程名'); return; }

    const list = valid.map(function (r) {
      // 学期第一周的对应星期几，作为这一门课的首次日期
      const date = U.shiftKey(termStart, U.clamp(r.day, 0, 6));
      return {
        title: r.title.trim(),
        q: r.q,
        date: date,
        start: r.start,
        end: r.end,
        place: (r.place || '').trim(),
        kind: 'course',
        repeat: 'weekly',
        until: until
      };
    });

    S.addEventsBulk(list);
    global.Sheet.close('#scanSheet');
    global.Schedule.setView('week');
    global.Schedule.goToday();
    U.haptic('success');
    U.toast('已导入 ' + list.length + ' 门课，按周铺到本学期');
  }

  global.Ocr = {
    openWizard: openWizard,
    analyze: analyze,
    get running() { return running; }
  };
})(window);
