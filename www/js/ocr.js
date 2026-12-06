/* =========================================================================
 * ocr.js — 课表截图识别（本机离线）
 *
 * 路线 A（主）：色块分割
 *   1) 按「近白且低饱和」判背景，从四边泛洪，得到「非背景」连通域
 *      —— 每个彩色课程块就是一个连通域，块里的白字被封闭在内部也算进来
 *   2) 用色块坐标拟合网格：列距 = 相邻块左边距的最小间隔，行距 = 左侧节次栏读数
 *   3) 左侧节次栏整条 OCR 拿「每节开始时间」，表头按列拼一条拿「星期」
 *   4) 每块整体 OCR（背景色中位数 → 与背景的距离 → Otsu 二值化），
 *      再按 @ / 方括号把课程名与教室拆开
 *
 * 路线 B（兜底）：像素找网格线 → 逐格 OCR，适配没有底色的纯表格截图
 *
 * 引擎：Tesseract.js（chi_sim），模型与 worker 都在 vendor/ocr，不发网络请求。
 * ========================================================================= */
(function (global) {
  'use strict';

  const U = global.U;
  const S = global.Store;

  const OCR_DIR = 'vendor/ocr/';
  // 一节 50 分钟、课间 10 分钟；一门课默认连排两节 = 110 分钟（10:10 → 12:00）
  const PERIOD_MIN = 50;
  const COURSE_MIN = 110;
  const DEFAULT_PERIODS = [
    [8 * 60, 8 * 60 + 50], [9 * 60, 9 * 60 + 50],
    [10 * 60 + 10, 11 * 60], [11 * 60 + 10, 12 * 60],
    [14 * 60, 14 * 60 + 50], [15 * 60, 15 * 60 + 50],
    [16 * 60 + 10, 17 * 60], [17 * 60 + 10, 18 * 60],
    [19 * 60, 19 * 60 + 50], [20 * 60, 20 * 60 + 50]
  ];
  const DAY_CHAR = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 };

  let enginePromise = null;
  let worker = null;
  let running = false;
  let lastMode = 'block';
  let weekOffset = 0;          // 导入目标周：相对本周的偏移（0 = 本周）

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

  /* ========================= 小工具 ========================= */
  function median(arr) {
    if (!arr || !arr.length) return 0;
    const s = arr.slice().sort(function (a, b) { return a - b; });
    return s[Math.floor(s.length / 2)];
  }

  function cleanText(t) {
    return String(t || '')
      .replace(/[|丨¦]/g, '')
      .replace(/[\s\u3000]+/g, '')
      .trim();
  }

  function rgbHex(r, g, b) {
    const h = function (v) { return ('0' + Math.max(0, Math.min(255, Math.round(v))).toString(16)).slice(-2); };
    return '#' + h(r) + h(g) + h(b);
  }

  function prepCanvas(img, maxW) {
    const s = Math.min(1, maxW / img.naturalWidth);
    const W = Math.round(img.naturalWidth * s);
    const H = Math.round(img.naturalHeight * s);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(img, 0, 0, W, H);
    return c;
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

  /* ========================= 路线 A：色块分割 ========================= */
  /** 背景泛洪 + 连通域，返回原图坐标下的色块矩形 */
  function detectBlocks(canvas) {
    const W = canvas.width, H = canvas.height;
    const step = W >= 900 ? 3 : (W >= 420 ? 2 : 1);
    const w = Math.max(1, Math.floor(W / step));
    const h = Math.max(1, Math.floor(H / step));
    const tmp = document.createElement('canvas');
    tmp.width = w; tmp.height = h;
    const tc = tmp.getContext('2d');
    tc.imageSmoothingEnabled = true;
    tc.imageSmoothingQuality = 'high';
    tc.drawImage(canvas, 0, 0, w, h);
    const px = tc.getImageData(0, 0, w, h).data;

    const bg = new Uint8Array(w * h);
    let bgCount = 0;
    for (let i = 0, j = 0; i < px.length; i += 4, j++) {
      const r = px[i], g = px[i + 1], b = px[i + 2];
      const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const lum = 0.3 * r + 0.59 * g + 0.11 * b;
      const sat = mx ? (mx - mn) / mx : 0;
      if (lum >= 224 && sat <= 0.13) { bg[j] = 1; bgCount++; }
    }
    if (bgCount / (w * h) < 0.2) return { ok: false, blobs: [] };   // 不是浅色背景，别硬套

    // 从四边泛洪，标记「外部背景」
    const out = new Uint8Array(w * h);
    const stack = new Int32Array(w * h);
    let sp = 0;
    function seed(i) { if (bg[i] && !out[i]) { out[i] = 1; stack[sp++] = i; } }
    for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
    while (sp > 0) {
      const p = stack[--sp];
      const x = p - ((p / w) | 0) * w;
      if (x > 0) seed(p - 1);
      if (x < w - 1) seed(p + 1);
      if (p >= w) seed(p - w);
      if (p + w < w * h) seed(p + w);
    }

    const mask = new Uint8Array(w * h);
    for (let i = 0; i < mask.length; i++) if (!out[i]) mask[i] = 1;

    // 连通域（四邻域，迭代栈）
    const seen = new Uint8Array(w * h);
    const st2 = new Int32Array(w * h);
    const minArea = Math.round(w * h * 0.0025);
    const raw = [];
    for (let start = 0; start < w * h; start++) {
      if (!mask[start] || seen[start]) continue;
      let top = 0;
      st2[top++] = start; seen[start] = 1;
      let minx = w, maxx = -1, miny = h, maxy = -1, n = 0;
      let sr = 0, sg = 0, sb = 0;
      while (top > 0) {
        const p = st2[--top]; n++;
        const x = p - ((p / w) | 0) * w;
        const y = (p / w) | 0;
        if (x < minx) minx = x;
        if (x > maxx) maxx = x;
        if (y < miny) miny = y;
        if (y > maxy) maxy = y;
        const di = p * 4;
        sr += px[di]; sg += px[di + 1]; sb += px[di + 2];
        if (x > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; st2[top++] = p - 1; }
        if (x < w - 1 && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; st2[top++] = p + 1; }
        if (y > 0 && mask[p - w] && !seen[p - w]) { seen[p - w] = 1; st2[top++] = p - w; }
        if (y < h - 1 && mask[p + w] && !seen[p + w]) { seen[p + w] = 1; st2[top++] = p + w; }
      }
      if (n < minArea) continue;
      const bw = maxx - minx + 1, bh = maxy - miny + 1;
      const fill = n / (bw * bh);
      if (fill < 0.55) continue;   // 不规则形状（文字、图标）不要
      raw.push({
        x0: minx * step, y0: miny * step,
        x1: Math.min(W, (maxx + 1) * step), y1: Math.min(H, (maxy + 1) * step),
        color: rgbHex(sr / n, sg / n, sb / n)
      });
    }

    // 尺寸过滤：排除顶栏、底部导航图标、细长装饰
    let blobs = raw.filter(function (b) {
      const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
      return bw >= W * 0.05 && bw <= W * 0.42 &&
        bh >= H * 0.025 && bh <= H * 0.85 &&
        bh / bw >= 0.4;
    });
    if (blobs.length >= 3) {
      const hMed = median(blobs.map(function (b) { return b.y1 - b.y0; }));
      const wMed = median(blobs.map(function (b) { return b.x1 - b.x0; }));
      blobs = blobs.filter(function (b) {
        return (b.y1 - b.y0) >= hMed * 0.5 && (b.x1 - b.x0) >= wMed * 0.6;
      });
    }
    blobs.sort(function (a, b) { return a.y0 - b.y0 || a.x0 - b.x0; });
    return { ok: blobs.length >= 2, blobs: blobs, bgRatio: bgCount / (w * h) };
  }

  /** 拟合列：返回列距与首列左边界 */
  function fitColumns(blobs) {
    const xs = blobs.map(function (b) { return b.x0; }).sort(function (a, b) { return a - b; });
    const cu = [];
    xs.forEach(function (v) {
      if (!cu.length || v - cu[cu.length - 1] > 14) cu.push(v);
      else cu[cu.length - 1] = Math.round((cu[cu.length - 1] + v) / 2);
    });
    const wMed = median(blobs.map(function (b) { return b.x1 - b.x0; }));
    if (cu.length < 2) return { pitch: 0, minX: cu[0] || 0 };

    // 主估计：最左到最右的跨度 ÷ 跨越的列数（块宽≈列宽，所以列数≈跨度/块宽）
    const span = cu[cu.length - 1] - cu[0];
    const k = Math.max(1, Math.round(span / wMed));
    const cand = [span / k];
    // 备选：相邻间隔的最小值（连续两列时最准）
    const diffs = [];
    for (let i = 1; i < cu.length; i++) diffs.push(cu[i] - cu[i - 1]);
    const minD = Math.min.apply(null, diffs);
    for (let j = 1; j <= 4; j++) cand.push(minD / j);

    let best = null, bestErr = 1e9;
    cand.forEach(function (p) {
      if (p < wMed * 0.9 || p > wMed * 1.9) return;
      let err = 0;
      for (let i = 0; i < cu.length; i++) {
        const t = (cu[i] - cu[0]) / p;
        const f = Math.abs(t - Math.round(t));
        if (f > 0.3) { err = 1e9; break; }
        err += f;
      }
      if (err < bestErr) { bestErr = err; best = p; }
    });
    return { pitch: best || 0, minX: cu[0] };
  }

  /** 从识别结果里摊平行（tesseract.js 不同版本结构不同，这里都兼容一下） */
  function collectLines(data) {
    const out = [];
    if (!data) return out;
    function walk(node) {
      if (!node) return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.text != null && node.bbox) out.push({ text: node.text, box: node.bbox });
      if (node.lines) walk(node.lines);
      if (node.paragraphs) walk(node.paragraphs);
      if (node.blocks) walk(node.blocks);
    }
    if (data.lines && data.lines.length) walk(data.lines);
    else if (data.blocks) walk(data.blocks);
    return out;
  }

  async function ocrCanvas(eng, c) {
    try {
      const res = await eng.recognize(c, {}, { blocks: true, text: true });
      return res && res.data ? res.data : null;
    } catch (e) {
      try {
        const res = await eng.recognize(c);
        return res && res.data ? res.data : null;
      } catch (e2) {
        return null;
      }
    }
  }

  /** 左侧节次栏：单行识别，返回这一行的开始时间（分钟） */
  async function readGutterRow(eng, canvas, x1, y0, y1) {
    const H = canvas.height;
    const cy = Math.max(0, Math.round(y0));
    const chh = Math.min(H, Math.round(y1)) - cy;
    if (chh < 10 || x1 < 10) return null;
    // 先按 3 倍试，失败再换一档（细长图 Tesseract 对缩放很敏感）
    const tries = [U.clamp(300 / x1, 2.2, 3.4), U.clamp(250 / x1, 1.9, 3.0)];
    for (let k = 0; k < tries.length; k++) {
      const strip = cropToCanvas(canvas, 0, cy, x1, chh, tries[k], false);
      const data = await ocrCanvas(eng, strip);
      if (!data) continue;
      const v = pickClock(data);
      if (v != null) return v;
    }
    return null;
  }

  /** 从 OCR 结果里抠出「HH:MM」，兼容 O/0、I/1 混淆与节次数字粘连 */
  function pickClock(data) {
    const norm = function (t) {
      return String(t || '')
        .replace(/[OoＯ〇Q]/g, '0')
        .replace(/[Il|]/g, '1')
        .replace(/[：.]/g, ':')
        .replace(/\s+/g, '');
    };
    const grab = function (txt) {
      const t = norm(txt);
      const all = t.match(/(\d{1,2}):(\d{2})/g) || [];
      for (let i = all.length - 1; i >= 0; i--) {
        const m = all[i].match(/(\d{1,2}):(\d{2})/);
        const hh = +m[1], mm = +m[2];
        if (hh >= 5 && hh <= 23 && mm <= 59) return hh * 60 + mm;
      }
      // 冒号被吃掉时（如 4 节 11:10 被读成「21110」），取最后 4 位数字
      const digits = t.replace(/\D/g, '');
      if (digits.length >= 4) {
        const s = digits.slice(-4);
        const hh = +s.slice(0, 2), mm = +s.slice(2);
        if (hh >= 6 && hh <= 22 && mm <= 59 && mm % 5 === 0) return hh * 60 + mm;
      }
      return null;
    };
    const lines = collectLines(data);
    if (lines.length) {
      const cand = [];
      lines.forEach(function (ln) {
        const v = grab(ln.text);
        if (v != null) cand.push({ v: v, y: ln.box.y0 });
      });
      if (cand.length) {
        cand.sort(function (a, b) { return a.y - b.y; });
        return cand[0].v;
      }
    }
    return grab(data.text);
  }

  /** 表头：逐列识别星期（每列一小块，比拼一条更稳） */
  async function readHeaderDays(eng, canvas, colX, cellW, y0, y1) {
    const out = {};
    const dbg = [];
    for (let i = 0; i < colX.length; i++) {
      const h = Math.max(14, y1 - y0);
      const x = Math.max(0, Math.round(colX[i]));
      const w = Math.min(canvas.width - x, Math.round(cellW));
      if (w < 12 || h < 12) { dbg.push(''); continue; }
      const scale = U.clamp(180 / w, 1.6, 3);
      const strip = cropToCanvas(canvas, x, y0, w, h, scale, false);
      const data = await ocrCanvas(eng, strip);
      const text = data ? String(data.text || '').replace(/\s+/g, '') : '';
      dbg.push(text.slice(0, 20));
      const m = text.match(/周\s*([一二三四五六日天])/g);
      if (m && m.length) {
        const last = m[m.length - 1].replace(/[^一二三四五六日天]/g, '');
        if (DAY_CHAR[last] != null) out[i] = DAY_CHAR[last];
      }
    }
    out.__dbg = dbg;
    return out;
  }

  /** 块内文字二值化：背景色取中位色，算像素与背景的距离，再 Otsu 切 */
  function binBlock(canvas, box, scale) {
    const pad = Math.max(3, Math.round((box.x1 - box.x0) * 0.05));
    const x = box.x0 + pad, y = box.y0 + pad;
    const w0 = Math.max(6, box.x1 - box.x0 - pad * 2);
    const h0 = Math.max(6, box.y1 - box.y0 - pad * 2);
    const c = document.createElement('canvas');
    c.width = Math.max(10, Math.round(w0 * scale));
    c.height = Math.max(10, Math.round(h0 * scale));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas, x, y, w0, h0, 0, 0, c.width, c.height);
    const id = ctx.getImageData(0, 0, c.width, c.height);
    const d = id.data;
    const cw = c.width, chh = c.height;
    const n = cw * chh;

    // 中位色 ≈ 背景色
    const hr = new Uint32Array(32), hg = new Uint32Array(32), hb = new Uint32Array(32);
    for (let i = 0; i < d.length; i += 16) {
      hr[d[i] >> 3]++; hg[d[i + 1] >> 3]++; hb[d[i + 2] >> 3]++;
    }
    const binMed = function (hist) {
      let acc = 0, half = 0;
      for (let i = 0; i < 32; i++) half += hist[i];
      half /= 2;
      for (let i = 0; i < 32; i++) {
        acc += hist[i];
        if (acc >= half) return i * 8 + 4;
      }
      return 128;
    };
    const br = binMed(hr), bgc = binMed(hg), bb = binMed(hb);

    // 与背景的距离
    const dist = new Uint8Array(n);
    const hist = new Uint32Array(256);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) {
      const v = ((Math.abs(d[i] - br) + Math.abs(d[i + 1] - bgc) + Math.abs(d[i + 2] - bb)) / 3) | 0;
      dist[j] = v > 255 ? 255 : v;
      hist[dist[j]]++;
    }
    // Otsu
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = -1, thr = 40;
    for (let i = 0; i < 256; i++) {
      wB += hist[i];
      if (!wB) continue;
      const wF = n - wB;
      if (!wF) break;
      sumB += i * hist[i];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = i; }
    }
    // 文字占比很小时 Otsu 会贴着背景一侧切，阈值偏低导致笔画断裂，
    // 这里用「显著距离」的下限兜一下：取距离分布 97% 分位，阈值不低于它的 1/3
    let acc2 = 0, p97 = 255;
    for (let i = 0; i < 256; i++) {
      acc2 += hist[i];
      if (acc2 >= n * 0.97) { p97 = i; break; }
    }
    if (p97 < 16) return null;                    // 几乎一片纯色，没有字
    thr = U.clamp(Math.max(thr, Math.round(p97 * 0.33)), 10, 190);

    const rowOn = new Uint16Array(chh);
    const colOn = new Uint16Array(cw);
    for (let yy = 0; yy < chh; yy++) {
      for (let xx = 0; xx < cw; xx++) {
        const j = yy * cw + xx;
        const on = dist[j] > thr;
        const i4 = j * 4;
        d[i4] = d[i4 + 1] = d[i4 + 2] = on ? 0 : 255;
        d[i4 + 3] = 255;
        if (on) { rowOn[yy]++; colOn[xx]++; }
      }
    }
    ctx.putImageData(id, 0, 0);
    // 去掉整行/整列的黑线（块边框残留）
    const id2 = ctx.getImageData(0, 0, cw, chh);
    const d2 = id2.data;
    for (let yy = 0; yy < chh; yy++) {
      if (rowOn[yy] > cw * 0.85) {
        for (let xx = 0; xx < cw; xx++) {
          const i4 = (yy * cw + xx) * 4;
          d2[i4] = d2[i4 + 1] = d2[i4 + 2] = 255;
        }
      }
    }
    for (let xx = 0; xx < cw; xx++) {
      if (colOn[xx] > chh * 0.85) {
        for (let yy = 0; yy < chh; yy++) {
          const i4 = (yy * cw + xx) * 4;
          d2[i4] = d2[i4 + 1] = d2[i4 + 2] = 255;
        }
      }
    }
    ctx.putImageData(id2, 0, 0);
    return c;
  }

  /** 把一块里的文本拆成 课程名 / 教室 */
  function parseBlock(text) {
    let t = String(text || '')
      .split(/\r?\n/)
      .map(function (s) { return s.replace(/[\s\u3000]+/g, '').trim(); })
      .filter(Boolean)
      .join('');
    t = t.replace(/[丨¦|_]/g, '');
    if (!t) return { title: '', place: '' };

    let title = t, place = '';
    const at = t.search(/[@＠]/);
    if (at >= 0) {
      title = t.slice(0, at);
      place = t.slice(at + 1);
    } else {
      const br = t.search(/[[【]/);
      if (br > 0) { title = t.slice(0, br); place = t.slice(br); }
    }
    // 教室里的括号去掉，留中间内容
    place = place
      .replace(/[[【]/g, ' ')
      .replace(/[\]】]/g, ' ')
      .replace(/[(),，。]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/(\d)[jJ]$/, '$1');   // 右方括号被读成 j 的情况
    // 课程名尾部常见残渣：… / ( / （ / 冒号
    title = title
      .replace(/[，。、,.;:：·\-—]+$/g, '')
      .replace(/[.…]+$/g, '')
      .replace(/[(（[]+$/g, '')
      .replace(/[)）\]】]+$/g, '')
      .trim();
    return { title: title.slice(0, 30), place: place.slice(0, 28) };
  }

  /** 组装一行结果：先跑规则纠错，再挂上「补全建议」 */
  function makeRow(f) {
    const C = global.Course;
    const r = {
      day: f.day, start: f.start, end: f.end, q: f.q,
      title: f.title || '', place: f.place || '',
      color: f.color || ''
    };
    if (C && r.title) {
      const fx = C.fixRow(r.title, r.place);
      r.title = fx.title || r.title;
      r.place = fx.place || r.place;
      r.fixes = fx.fixes;
      r.titleFixes = fx.titleFixes;
      r.placeFixes = fx.placeFixes;
      r.rawTitle = fx.rawTitle;
      r.rawPlace = fx.rawPlace;
      r.warn = fx.warn;
      r.sug = fx.sug;
    }
    return r;
  }

  /**
   * 结束时间：单节课一律按 110 分钟算（10:10 → 12:00、08:00 → 09:50、14:00 → 15:50）。
   * 只有在节次读数显示这门课多占了一节时，才按最后一节的下课时间顺延；
   * 节次读数离谱（间隔超过两个节次）时不信它，仍用 110 分钟。
   */
  function courseEnd(start, lastPeriodStart) {
    const C = global.Course;
    if (C && C.endOf) return C.endOf(start, lastPeriodStart);
    let e = start + COURSE_MIN;
    if (lastPeriodStart != null && lastPeriodStart - start > 0 && lastPeriodStart - start <= 130) {
      const atLeast = lastPeriodStart + PERIOD_MIN;
      if (atLeast > e + 10) e = atLeast;
    }
    return U.clamp(e, start + 20, 24 * 60);
  }

  async function analyzeBlocks(canvas, blobs, onProgress) {
    const H = canvas.height;
    const col = fitColumns(blobs);
    const hMed = median(blobs.map(function (b) { return b.y1 - b.y0; }));
    const wMed = median(blobs.map(function (b) { return b.x1 - b.x0; }));
    const minX = col.minX;
    const colPitch = col.pitch || wMed * 1.04;
    const rowPitchEst = Math.max(20, hMed / 2);      // 一块通常两节
    const minY0 = Math.min.apply(null, blobs.map(function (b) { return b.y0; }));

    blobs.forEach(function (b) {
      b.col = U.clamp(Math.round((b.x0 - minX) / colPitch), 0, 11);
    });

    const eng = await getEngine(onProgress);

    /* --- 表头星期：逐列识别 --- */
    onProgress && onProgress(0.18, '读取星期…');
    const colIdxList = [];
    blobs.forEach(function (b) { if (colIdxList.indexOf(b.col) < 0) colIdxList.push(b.col); });
    colIdxList.sort(function (a, b) { return a - b; });
    const cellW = Math.round(Math.min(colPitch * 0.96, wMed * 1.12));
    const colX = colIdxList.map(function (c) {
      const cx = minX + c * colPitch + wMed / 2;
      return Math.round(cx - cellW / 2);
    });
    const hy1 = Math.max(6, minY0 - 3);
    const hy0 = Math.max(0, minY0 - U.clamp(rowPitchEst * 0.46, 26, 200));
    const dayMap = await readHeaderDays(eng, canvas, colX, cellW, hy0, hy1);
    const dayOfCol = {};
    colIdxList.forEach(function (c, i) {
      if (dayMap && dayMap[i] != null) dayOfCol[c] = dayMap[i];
    });
    let dayBase = 0;
    const offsets = [];
    Object.keys(dayOfCol).forEach(function (c) { offsets.push(dayOfCol[c] - (+c)); });
    if (offsets.length) {
      const cnt = {};
      offsets.forEach(function (o) { cnt[o] = (cnt[o] || 0) + 1; });
      let bestN = 0;
      Object.keys(cnt).forEach(function (o) { if (cnt[o] > bestN) { bestN = cnt[o]; dayBase = +o; } });
    }

    /* --- 节次时间：按块分组，逐行读左栏 --- */
    const groups = [];
    blobs.slice().sort(function (a, b) { return a.y0 - b.y0; }).forEach(function (b) {
      const g = groups[groups.length - 1];
      if (g && Math.abs(b.y0 - g.y0) < rowPitchEst * 0.4) {
        g.y1 = Math.max(g.y1, b.y1);
      } else {
        groups.push({ y0: b.y0, y1: b.y1 });
      }
    });
    const groupOf = function (b) {
      for (let i = 0; i < groups.length; i++) {
        if (Math.abs(b.y0 - groups[i].y0) < rowPitchEst * 0.4) return i;
      }
      return 0;
    };
    const gTimes = {};
    const gx1 = Math.max(20, minX - 4);
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const nRows = Math.max(1, Math.round((g.y1 - g.y0) / rowPitchEst));
      const stepH = (g.y1 - g.y0) / nRows;
      const list = [];
      for (let r = 0; r < nRows; r++) {
        onProgress && onProgress(0.22 + 0.12 * (i + r / nRows) / groups.length, '读取节次时间…');
        const v = await readGutterRow(eng, canvas, gx1, g.y0 + stepH * r, g.y0 + stepH * (r + 1));
        list.push(v);
      }
      gTimes[i] = list;
    }

    /* --- 逐块 OCR --- */
    const rows = [];
    const total = blobs.length;
    for (let i = 0; i < total; i++) {
      const b = blobs[i];
      const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
      onProgress && onProgress(0.34 + 0.6 * i / total, '识别第 ' + (i + 1) + ' / ' + total + ' 门课…');

      let title = '', place = '';
      const crop = binBlock(canvas, b, U.clamp(290 / bw, 1.4, 1.85));
      if (crop) {
        const data = await ocrCanvas(eng, crop);
        if (data) {
          const p = parseBlock(data.text);
          title = p.title;
          place = p.place;
        }
      }
      if (!title || title.length < 2) continue;   // 空白块 / 认不出，宁可不导

      const ts = (gTimes[groupOf(b)] || []).filter(function (v) { return v != null; });
      let s, last = null, extra = 0;
      if (ts.length) {
        s = ts[0];
        last = ts.length > 1 ? ts[ts.length - 1] : null;
      } else {
        const rowIdx = Math.max(0, Math.round((b.y0 - minY0) / rowPitchEst));
        s = DEFAULT_PERIODS[rowIdx] ? DEFAULT_PERIODS[rowIdx][0] : 8 * 60 + rowIdx * 60;
        // 没有节次读数：用色块高度估「占了几节」，仍以 110 分钟为基准，超过两节才往上加
        const span = Math.max(1, Math.round((bh + rowPitchEst * 0.04) / rowPitchEst));
        extra = Math.max(0, span - 2) * 60;
      }
      const e = Math.min(1440, courseEnd(s, last) + extra);

      const day = U.clamp(dayOfCol[b.col] != null ? dayOfCol[b.col] : b.col + dayBase, 0, 6);
      rows.push(makeRow({
        day: day,
        start: s,
        end: Math.min(1440, e),
        title: title,
        place: place,
        q: 2,
        color: b.color
      }));
    }

    rows.sort(function (a, b) { return a.day - b.day || a.start - b.start; });
    onProgress && onProgress(1, '识别完成');
    return {
      rows: rows,
      mode: 'block',
      blocks: blobs.length,
      cols: colIdxList.length,
      debug: {
        colPitch: Math.round(colPitch), wMed: Math.round(wMed), hMed: Math.round(hMed),
        colX: colX, cellW: cellW, headerBand: [Math.round(hy0), Math.round(hy1)],
        dayMap: dayMap, dayOfCol: dayOfCol, dayBase: dayBase,
        gutter: groups.map(function (g, i) { return { y: g.y0 + '-' + g.y1, t: gTimes[i] }; }),
        headerRaw: dayMap && dayMap.__dbg
      }
    };
  }

  /* ========================= 路线 B：网格线（兜底） ========================= */
  function grayOf(canvas) {
    const c = canvas.getContext('2d');
    const d = c.getImageData(0, 0, canvas.width, canvas.height).data;
    const g = new Float32Array(canvas.width * canvas.height);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) {
      g[j] = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
    }
    return g;
  }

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

  function thin(list, minGap) {
    const out = [];
    list.forEach(function (v) {
      if (!out.length || v - out[out.length - 1] >= minGap) out.push(v);
      else out[out.length - 1] = v;
    });
    return out;
  }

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

  function isPlace(line) {
    return /@/.test(line) ||
      /(教|楼|室|馆|场|中心|机房|校区|实验|操场|报告厅)/.test(line) ||
      /^[A-Za-z]?\d{2,4}[A-Za-z]?$/.test(line) ||
      (line.length <= 12 && /\d{3,4}/.test(line));
  }

  function parseCell(text) {
    const lines = String(text || '').split(/\n/).map(cleanText).filter(Boolean);
    let place = '';
    const rest = [];
    lines.forEach(function (l) {
      if (!place && isPlace(l) && l.length <= 18) place = l.replace(/^[@＠]/, '').slice(0, 24);
      else rest.push(l);
    });
    const title = rest.join('').replace(/[，。、,.;:：·]+$/g, '');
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

  async function analyzeGrid(canvas, onProgress) {
    const W = canvas.width, H = canvas.height;
    onProgress && onProgress(0.12, '正在定位课表网格…');
    const g = grayOf(canvas);
    let xs = detectLines(g, W, H, 'x', 8, 0.32).filter(function (v) { return v > 2; });
    let ys = detectLines(g, W, H, 'y', 8, 0.3).filter(function (v) { return v > 2; });
    xs = thin(xs, Math.max(28, W / 22));
    ys = thin(ys, Math.max(24, H / 30));

    let cols = [];
    let gutter = null;
    if (xs.length >= 3) {
      const gaps = [];
      for (let i = 1; i < xs.length; i++) gaps.push(xs[i] - xs[i - 1]);
      const med = median(gaps);
      const startIdx = gaps.length >= 2 && gaps[0] < med * 0.68 ? 1 : 0;
      if (startIdx === 1) gutter = [xs[0], xs[1]];
      else if (xs[0] > med * 0.45) gutter = [0, xs[0]];
      for (let i = startIdx; i < xs.length - 1; i++) cols.push([xs[i], xs[i + 1]]);
    }
    let rowBands = [];
    for (let i = 0; i < ys.length - 1; i++) rowBands.push([ys[i], ys[i + 1]]);

    let headerBand = null;
    if (rowBands.length >= 3) {
      const hs = rowBands.map(function (b) { return b[1] - b[0]; });
      const medRow = median(hs);
      if (rowBands[0][1] - rowBands[0][0] < medRow * 0.62) headerBand = rowBands.shift();
    }

    if (cols.length < 2 || rowBands.length < 2) {
      cols = [];
      rowBands = [];
      const left = Math.round(W * 0.12), right = W - 2;
      const top = Math.round(H * 0.1), bottom = H - Math.round(H * 0.08);
      const cw = (right - left) / 7, rh = (bottom - top) / 10;
      for (let i = 0; i < 7; i++) cols.push([left + cw * i, left + cw * (i + 1)]);
      for (let i = 0; i < 10; i++) rowBands.push([top + rh * i, top + rh * (i + 1)]);
      gutter = [0, left];
    }

    const maxRows = Math.min(rowBands.length, 14);
    const maxCols = Math.min(cols.length, 8);
    if (cols.length > 8) cols = cols.slice(0, 8);

    const w = await getEngine(onProgress);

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
    for (let i = 1; i < times.length; i++) {
      if (times[i] != null && times[i - 1] != null && times[i] <= times[i - 1]) times[i] = null;
      if (times[i] != null && times[i] > 22 * 60 + 30) times[i] = null;
    }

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
        if (st.sd < 7) continue;
        try {
          const crop = cropToCanvas(canvas, x0 + 4, y0 + 4, iw, ih, 3.2, st.mean < 118);
          const res = await w.recognize(crop);
          const parsed = parseCell(res.data.text || '');
          if (skipHeaderWord.test(parsed.title)) continue;
          if (parsed.title && parsed.title.length >= 2 && /[\u4e00-\u9fa5A-Za-z]/.test(parsed.title)) {
            cells.push({ col: c, row: r, title: parsed.title, place: parsed.place });
          }
        } catch (e) { /* 跳过单格异常 */ }
        if (done % 2 === 0) onProgress && onProgress(0.34 + 0.6 * done / total, '识别第 ' + (r + 1) + ' 行…');
      }
    }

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

    const rows = merged.map(function (m) {
      const s = times[m.rowFrom] != null ? times[m.rowFrom]
        : (DEFAULT_PERIODS[m.rowFrom] ? DEFAULT_PERIODS[m.rowFrom][0] : 8 * 60 + m.rowFrom * 60);
      // 与色块模式一致：单节课 110 分钟；确实占了三节以上才顺延
      const extra = Math.max(0, (m.rowTo - m.rowFrom + 1) - 2) * 60;
      const e = Math.min(1440, courseEnd(s, m.rowTo > m.rowFrom ? times[m.rowTo] : null) + extra);
      return makeRow({
        day: U.clamp((m.col + dayOffset) % 7, 0, 6),
        start: s,
        end: Math.min(1440, e),
        title: m.title,
        place: m.place,
        q: 2
      });
    });

    rows.sort(function (a, b) { return a.day - b.day || a.start - b.start; });
    onProgress && onProgress(1, '识别完成');
    return { rows: rows, mode: 'grid', blocks: merged.length };
  }

  /* ========================= 对外主入口 ========================= */
  async function analyze(img, onProgress) {
    const canvas = prepCanvas(img, 1600);
    onProgress && onProgress(0.1, '正在查找课程色块…');
    let res = null;
    try {
      const det = detectBlocks(canvas);
      if (det.ok) {
        // 让浏览器有机会把进度条画出来
        await new Promise(function (r) { setTimeout(r, 30); });
        res = await analyzeBlocks(canvas, det.blobs, onProgress);
      }
    } catch (e) {
      console.warn('[ocr] 色块识别失败，改用网格方式', e);
      res = null;
    }
    if (!res || !res.rows.length) {
      res = await analyzeGrid(canvas, onProgress);
      res.fallback = true;
    }
    lastMode = res.mode;
    return res;
  }

  /* ========================= 面向页面的向导 ========================= */
  const DAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  let step = 'intro';
  let rows = [];
  let imgEl = null;
  let bound = false;
  let hint = '';

  function $(sel) { return U.$(sel); }

  function setStep(name) {
    step = name;
    $('#scanIntro').hidden = name !== 'intro';
    $('#scanRun').hidden = name !== 'run';
    $('#scanResult').hidden = name !== 'result';
    const wb = $('#scanWeekBar');
    if (wb) wb.hidden = name === 'run';   // 识别中收起，不占地方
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

  /* ------------------- 导入目标周（课表每周不同） ------------------- */
  function weekStartOf(off) {
    return U.shiftKey(U.dayKey(U.startOfWeek()), off * 7);
  }
  function mdOf(key) {
    const p = String(key).split('-');
    return (+p[1]) + '/' + (+p[2]);
  }
  function weekRangeText(ws) {
    return mdOf(ws) + ' – ' + mdOf(U.shiftKey(ws, 6));
  }
  /** 落在这周里的课程：不重复的直接比日期；重复的看区间，且星期要对得上 */
  function coursesInWeek(ws) {
    const we = U.shiftKey(ws, 6);
    return (S.events || []).filter(function (e) {
      if (e.kind !== 'course') return false;
      if (e.repeat !== 'weekly') return e.date >= ws && e.date <= we;
      if (e.date > we) return false;
      if (e.until && e.until < ws) return false;
      if (e.skip && e.skip.length) {
        for (let i = 0; i < 7; i++) {
          if (U.weekdayOf(e.date) === i && (e.skip.indexOf(U.shiftKey(ws, i)) < 0)) return true;
        }
        return false;
      }
      return true;
    });
  }
  function repeatCourses() {
    return (S.events || []).filter(function (e) { return e.kind === 'course' && e.repeat === 'weekly'; });
  }
  /** 这一周里，只有非重复的课会被本次导入覆盖 */
  function plainCoursesInWeek(ws) {
    const we = U.shiftKey(ws, 6);
    return (S.events || []).filter(function (e) {
      return e.kind === 'course' && e.repeat !== 'weekly' && e.date >= ws && e.date <= we;
    });
  }

  function sumToText() {
    const ws = weekStartOf(weekOffset);
    const idx = global.Schedule && global.Schedule.termWeekNo ? global.Schedule.termWeekNo(ws) : 0;
    return '导入到 ' + (idx ? '第' + idx + '周' : '这一周') + ' · ' + weekRangeText(ws);
  }

  function renderWeekNav() {
    const ws = weekStartOf(weekOffset);
    const idx = global.Schedule && global.Schedule.termWeekNo ? global.Schedule.termWeekNo(ws) : 0;
    const lab = $('#scanWeekLab'), rng = $('#scanWeekRange');
    if (lab) {
      if (idx) lab.textContent = '第' + idx + '周';
      else if (weekOffset === 0) lab.textContent = '本周';
      else lab.textContent = weekOffset > 0 ? weekOffset + ' 周后' : (-weekOffset) + ' 周前';
    }
    if (rng) rng.textContent = weekRangeText(ws) + (weekOffset === 0 ? '（本周）' : '');
    const to = $('#scanTo');
    if (to) to.textContent = sumToText();
  }

  /** 结果页顶部的「会覆盖 / 重复课」提示 */
  function renderConflict() {
    const box = $('#scanConflict');
    if (!box) return;
    const ws = weekStartOf(weekOffset);
    const plain = plainCoursesInWeek(ws);
    const reps = repeatCourses();
    const bits = [];
    if (plain.length) {
      bits.push('<span class="scan-conflict__txt">这一周已有 <b>' + plain.length + '</b> 节课，导入会覆盖掉它们</span>');
    }
    if (reps.length) {
      bits.push('<span class="scan-conflict__txt">另有 <b>' + reps.length + '</b> 节课设了「每周重复」，会一直铺到学期末</span>' +
        '<button class="scan-conflict__btn" id="scanDropRepeat" type="button">清掉</button>');
    }
    if (!bits.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.innerHTML = bits.join('');
    box.hidden = false;
  }

  function openWizard() {
    bind();
    rows = [];
    imgEl = null;
    hint = '';
    weekOffset = 0;
    const rep = $('#scanRepeat');
    if (rep) rep.checked = false;
    const opts = $('#scanRepeatOpts');
    if (opts) opts.hidden = true;
    if ($('#scanTermStart')) $('#scanTermStart').value = S.settings.termStart || weekStartOf(0);
    if ($('#scanUntil')) $('#scanUntil').value = global.Schedule.termEndKey();
    renderWeekNav();
    renderConflict();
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
      hint = res.fallback || res.mode !== 'block'
        ? '（这张图没找到彩色课程块，已按表格线识别，请核对时间）'
        : '';
      renderRows();
      setStep('result');
      if (!rows.length) {
        U.toast('没读到课程，可以换张清晰些的截图，或手动添加');
      } else {
        U.haptic('success');
        U.toast('识别到 ' + rows.length + ' 门课，确认后导入');
      }
    } catch (err) {
      console.error('[ocr]', err);
      rows = [{ day: 0, start: 8 * 60, end: courseEnd(8 * 60, null), title: '', place: '', q: 2 }];
      renderRows();
      setStep('result');
      U.toast('自动识别没跑起来，可以先手动填一节课');
    } finally {
      running = false;
    }
  }

  /** 一行里附带的「纠错 / 建议」小字区 */
  function noteHtml(r, i) {
    const parts = [];

    const tf = (r.titleFixes || []).filter(function (f, k, a) { return a.indexOf(f) === k; });
    const pf = (r.placeFixes || []).filter(function (f, k, a) { return a.indexOf(f) === k; });
    if (tf.length || pf.length) {
      const what = [];
      if (tf.length) what.push('课名 ' + tf.join('·'));
      if (pf.length) what.push('教室 ' + pf.join('·'));
      parts.push('<button class="srow__fix" data-restore="' + i + '" type="button">已纠正 ' +
        U.escapeHtml(what.join(' / ')) + ' · 还原</button>');
    }
    if (r.warn) parts.push('<span class="srow__warn">' + U.escapeHtml(r.warn) + '</span>');

    const s = r.sug;
    if (s && s.name) {
      const kindTxt = s.kind === 'alias' ? '简称' : (s.kind === 'fuzzy' ? '疑似' : '补全');
      parts.push('<span class="srow__sug">' +
        '<span class="srow__sugtag">' + kindTxt + '</span>' +
        '<button class="sugbtn" data-sug="' + i + '" type="button">' + U.escapeHtml(s.name) + '</button>' +
        '</span>');
    } else if (s && s.ambiguous && s.options && s.options.length > 1) {
      const C = global.Course;
      parts.push('<span class="srow__sug">' +
        '<span class="srow__sugtag">多个版本</span>' +
        s.options.map(function (n) {
          return '<button class="sugbtn sugbtn--v" data-ver="' + i + '" data-name="' +
            U.escapeHtml(n) + '" type="button" title="' + U.escapeHtml(n) + '">' +
            U.escapeHtml(C ? C.verLabel(n) : n) + '</button>';
        }).join('') +
        '</span>');
    }
    if (!parts.length) return '';
    return '<div class="srow__note">' + parts.join('') + '</div>';
  }

  function renderRows() {
    const box = $('#scanRows');
    const sum = $('#scanSum');
    if (!box) return;
    if (!rows.length) {
      box.innerHTML =
        '<div class="imp__guide">' +
          '<b>没读到课程，可能是截图不合要求</b>' +
          '<ul>' +
            '<li>请截取「完整的一周课表」，别只截某一天或半屏；</li>' +
            '<li>避免斜拍、反光、阴影遮挡，尽量正对屏幕；</li>' +
            '<li>把截图裁掉无关的页眉页脚，只留课程表区域。</li>' +
          '</ul>' +
          '<p>也可以直接点下面的「手动加一节」，逐条填进来。</p>' +
        '</div>' +
        '<p class="imp__empty">还没有识别到内容。可以点下面的「手动加一节」，或换一张截图重试。</p>';
      if (sum) sum.textContent = '';
      setStep('result');
      return;
    }
    box.innerHTML = rows.map(function (r, i) {
      const stripe = r.color
        ? '<span class="srow__src" style="background:' + r.color + '"></span>'
        : '';
      return '<div class="srow' + (r.color ? ' srow--src' : '') + '" data-row="' + i + '">' + stripe +
        '<div class="srow__top">' +
          '<select class="srow__day" data-f="day">' +
            DAYS.map(function (d, j) { return '<option value="' + j + '"' + (j === r.day ? ' selected' : '') + '>' + d + '</option>'; }).join('') +
          '</select>' +
          '<button class="srow__time srow__time--pick" type="button" data-tf="start" data-i="' + i + '" aria-label="选择上课时间">' + U.fmtHM(r.start) + '</button>' +
          '<span class="srow__dash">–</span>' +
          '<button class="srow__time srow__time--pick" type="button" data-tf="end" data-i="' + i + '" aria-label="选择下课时间">' + U.fmtHM(r.end) + '</button>' +
          '<button class="srow__del" data-del="' + i + '" type="button" aria-label="删除">' +
            '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>' +
          '</button>' +
        '</div>' +
        '<div class="srow__mid">' +
          '<input class="srow__title" type="text" data-f="title" maxlength="30" value="' + U.escapeHtml(r.title) + '" placeholder="课程名称">' +
          '<input class="srow__place" type="text" data-f="place" maxlength="28" value="' + U.escapeHtml(r.place || '') + '" placeholder="教室">' +
        '</div>' +
        noteHtml(r, i) +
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
    const nSug = rows.filter(function (r) { return r.sug && r.sug.name; }).length;
    const nFix = rows.filter(function (r) { return r.fixes && r.fixes.length; }).length;
    if (sum) {
      sum.innerHTML = '识别到 ' + rows.length + ' 节课 · 覆盖 ' + Object.keys(days).length + ' 天' +
        (nFix ? ' · 自动纠正 ' + nFix + ' 条' : '') + ' · 可逐条修改' + U.escapeHtml(hint) +
        '<span class="scan-sum__to" id="scanTo">' + sumToText() + '</span>';
    }
    renderConflict();
    const bar = $('#scanFixBar');
    const btn = $('#scanFixAll');
    if (bar && btn) {
      if (nSug > 0) {
        bar.hidden = false;
        btn.textContent = '补全 ' + nSug + ' 条';
      } else {
        bar.hidden = true;
      }
    }
    setStep('result');
  }

  /** 把滚轮结果画回那一行的两个时间按钮上 */
  function paintRowClock(i) {
    const row = U.$('.srow[data-row="' + i + '"]');
    const r = rows[i];
    if (!row || !r) return;
    const s = U.$('.srow__time--pick[data-tf="start"]', row);
    const e = U.$('.srow__time--pick[data-tf="end"]', row);
    if (s) s.textContent = U.fmtHM(r.start);
    if (e) e.textContent = U.fmtHM(r.end);
  }

  /**
   * 结果页的上课 / 下课时间：复用日程的滚轮（Schedule.openClock）。
   * 与原来手输的规则保持一致 —— 结束时间还是「开始 + 110」的自动值时，跟着开始一起走。
   */
  function openRowClock(i, which) {
    const r = rows[i];
    const api = global.Schedule;
    if (!r || !api || !api.openClock) return;
    api.openClock({
      target: which,
      title: which === 'start' ? '上课时间' : '下课时间',
      min: which === 'start' ? r.start : r.end,
      start: r.start,
      end: r.end,
      onOk: function (ns, ne) {
        const auto = r.end - r.start === COURSE_MIN;
        if (which === 'start') {
          r.start = ns;
          r.end = (auto || ne <= ns) ? courseEnd(ns, null) : ne;
        } else {
          r.end = ne;
        }
        paintRowClock(i);
        renderConflict();
        U.haptic('light');
      }
    });
  }

  function bind() {
    if (bound) return;
    bound = true;

    $('#scanFile').addEventListener('change', onPickFile);

    // 切换导入目标周（结果页也能改，改完冲突提示跟着变）
    const nav = $('#scanWeekBar');
    if (nav) {
      nav.addEventListener('click', function (e) {
        const b = e.target.closest('[data-wk]');
        if (!b) return;
        weekOffset = U.clamp(weekOffset + parseInt(b.dataset.wk, 10), -30, 30);
        renderWeekNav();
        renderConflict();
        U.haptic('light');
      });

      const rep = $('#scanRepeat');
      if (rep) {
        rep.addEventListener('change', function () {
          const opts = $('#scanRepeatOpts');
          if (opts) opts.hidden = !rep.checked;
          if (rep.checked && $('#scanUntil') && !$('#scanUntil').value) {
            $('#scanUntil').value = global.Schedule.termEndKey();
          }
          U.haptic('light');
        });
      }

      const ts = $('#scanTermStart');
      if (ts) {
        ts.addEventListener('change', function () {
          if (!ts.value) return;
          S.setSetting('termStart', ts.value);   // 影响「第 N 周」编号
          renderWeekNav();
        });
      }
    }

    // 「清掉重复课」：把之前按周铺满学期的课一次性删掉
    const conflict = $('#scanConflict');
    if (conflict) {
      conflict.addEventListener('click', function (e) {
        if (!e.target.closest('#scanDropRepeat')) return;
        const ids = repeatCourses().map(function (ev) { return ev.id; });
        if (!ids.length) return;
        if (!window.confirm('删掉这 ' + ids.length + ' 节「每周重复」的课？删掉后只保留你逐周导入的课。')) return;
        S.deleteEvents(ids);
        renderConflict();
        U.haptic('success');
        U.toast('已清掉 ' + ids.length + ' 节重复课');
      });
    }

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
      if (f === 'day') {
        rows[i].day = parseInt(e.target.value, 10);
      } else {
        rows[i][f] = e.target.value;
      }
    });

    $('#scanRows').addEventListener('click', function (e) {
      // 上课 / 下课时间：走日程那套滚轮，不再弹系统转盘
      const pick = e.target.closest('.srow__time--pick');
      if (pick) { openRowClock(parseInt(pick.dataset.i, 10), pick.dataset.tf); return; }

      const del = e.target.closest('[data-del]');
      if (del) {
        rows.splice(parseInt(del.dataset.del, 10), 1);
        renderRows();
        return;
      }
      const sug = e.target.closest('[data-sug]');
      if (sug) {
        const i = parseInt(sug.dataset.sug, 10);
        const r = rows[i];
        if (r && r.sug && r.sug.name) {
          if (!r.rawTitle) r.rawTitle = r.title;      // 留着原文，方便还原
          r.title = r.sug.name;
          r.sug = null;
          renderRows();
          U.haptic('light');
        }
        return;
      }
      const ver = e.target.closest('[data-ver]');
      if (ver) {
        const i = parseInt(ver.dataset.ver, 10);
        const r = rows[i];
        if (r) {
          if (!r.rawTitle) r.rawTitle = r.title;
          r.title = ver.dataset.name;
          r.sug = null;
          renderRows();
          U.haptic('light');
        }
        return;
      }
      const back = e.target.closest('[data-restore]');
      if (back) {
        const i = parseInt(back.dataset.restore, 10);
        const r = rows[i];
        if (r) {
          if (r.rawTitle) r.title = r.rawTitle;
          if (r.rawPlace) r.place = r.rawPlace;
          r.rawTitle = ''; r.rawPlace = ''; r.fixes = []; r.titleFixes = []; r.placeFixes = []; r.warn = '';
          r.sug = global.Course ? global.Course.suggest(r.title) : null;
          renderRows();
          U.toast('已还原成识别原文');
        }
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

    // 手改课名 / 教室后，重新算一次建议（离开输入框时，避免打字时被打断）
    $('#scanRows').addEventListener('change', function (e) {
      const f = e.target.dataset.f;
      if (f !== 'title' && f !== 'place') return;
      const row = e.target.closest('.srow');
      if (!row) return;
      const i = parseInt(row.dataset.row, 10);
      const r = rows[i];
      if (!r) return;
      r.fixes = [];
      r.titleFixes = [];
      r.placeFixes = [];
      r.rawTitle = '';
      r.rawPlace = '';
      r.warn = '';
      r.sug = global.Course ? global.Course.suggest(r.title) : null;
      renderRows();
    });

    const fixAll = $('#scanFixAll');
    if (fixAll) {
      fixAll.addEventListener('click', function () {
        let n = 0;
        rows.forEach(function (r) {
          if (r.sug && r.sug.name) {
            if (!r.rawTitle) r.rawTitle = r.title;
            r.title = r.sug.name;
            r.sug = null;
            n++;
          }
        });
        if (!n) return;
        renderRows();
        U.haptic('success');
        U.toast('已补全 ' + n + ' 条课名');
      });
    }

    $('#scanAddRow').addEventListener('click', function () {
      const last = rows[rows.length - 1];
      const start = last ? Math.min(21 * 60, last.end + 30) : 8 * 60;
      rows.push({
        day: last ? last.day : 0,
        start: start,
        end: courseEnd(start, null),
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
    const valid = rows.filter(function (r) { return (r.title || '').trim(); });
    if (!valid.length) { U.toast('还没有填课程名'); return; }

    const ws = weekStartOf(weekOffset);
    const repeat = !!($('#scanRepeat') && $('#scanRepeat').checked);
    let until = null;

    if (repeat) {
      const ts = $('#scanTermStart') ? $('#scanTermStart').value : '';
      if (ts) S.setSetting('termStart', ts);
      until = ($('#scanUntil') && $('#scanUntil').value) || global.Schedule.termEndKey();
    }

    const list = valid.map(function (r) {
      return {
        title: r.title.trim(),
        q: r.q,
        date: U.shiftKey(ws, U.clamp(r.day, 0, 6)),
        start: r.start,
        end: r.end,
        place: (r.place || '').trim(),
        kind: 'course',
        repeat: repeat ? 'weekly' : null,
        until: repeat ? until : null
      };
    });

    // 同一周重识别 → 覆盖那一周的非重复课，避免同一节课叠成两份
    const drop = plainCoursesInWeek(ws).map(function (ev) { return ev.id; });
    S.beginBulkUndo();                       // 覆盖导入前拍快照，导入后可一键回滚
    if (drop.length) S.deleteEvents(drop);

    S.addEventsBulk(list);
    global.Sheet.close('#scanSheet');
    global.Schedule.setView('week');
    global.Schedule.goTo(weekOffset === 0 ? U.dayKey() : U.shiftKey(ws, 2));
    U.haptic('success');

    const idx = global.Schedule.termWeekNo ? global.Schedule.termWeekNo(ws) : 0;
    const where = (idx ? '第' + idx + '周' : (weekOffset === 0 ? '本周' : '这一周')) + '（' + weekRangeText(ws) + '）';
    const pending = rows.filter(function (r) { return r.sug && r.sug.ambiguous; }).length;
    U.toast('已导入 ' + list.length + ' 节课到' + where +
      (repeat ? '，每周重复到 ' + until : '') +
      (pending ? '；' + pending + ' 条课名还没选版本' : ''),
      5600, { action: '撤销', onAction: function () { S.undo(); } });
  }

  global.Ocr = {
    openWizard: openWizard,
    analyze: analyze,
    get running() { return running; },
    get mode() { return lastMode; },
    // 仅供开发期调试（不参与界面逻辑）
    _dev: {
      prepCanvas: prepCanvas,
      detectBlocks: detectBlocks,
      fitColumns: fitColumns,
      binBlock: binBlock,
      parseBlock: parseBlock,
      ocrCanvas: ocrCanvas,
      collectLines: collectLines,
      readGutterRow: readGutterRow,
      readHeaderDays: readHeaderDays,
      getEngine: getEngine,
      cropToCanvas: cropToCanvas
    }
  };
})(window);
