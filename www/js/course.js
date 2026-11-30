/* Focus · 课程名纠错与补全
 *
 * 两层能力：
 *   1) tidy()  —— 纯规则纠错：清掉 OCR 的重复字、夹杂符号、数字串里的字母（110O7 → 1107）、
 *                 孤立的前导小写（jPython → Python）、不配对的括号等。可自动应用，并记下改了什么。
 *   2) suggest() —— 拿内置课名表做匹配：OCR 常把「大学英语」读成「大学喘语」、
 *                 或把「大学英语(一)」在截断处读成「大学英语(…」，用 LCS 相似度找回真名。
 *
 * 词典来源：用户所在专业（计算机 / 软件工程）的培养方案，加上常见公共课与教学项目。
 * 词典是纯数据，后续要加课只改 COURSE_DICT。
 */
(function (global) {
  'use strict';

  /* ---------------- 课名词典 ---------------- */
  // 带 (一)..(六) / (上)(下) / (理工类)(信息类) 的会自动识别版本
  const COURSE_DICT = [
    // —— 公共课 ——
    '大学体育(一)', '大学体育(二)', '大学体育(三)', '大学体育(四)', '大学体育(五)', '大学体育(六)',
    '大学英语(一)', '大学英语(二)', '大学英语(三)', '大学英语(四)',
    '中国近现代史纲要', '思想道德与法治', '马克思主义基本原理',
    '毛泽东思想和中国特色社会主义理论体系概论',
    '习近平新时代中国特色社会主义思想概论',
    '形势与政策', '国家安全教育', '军事理论', '军事技能',
    '大学生心理健康教育', '大学生职业生涯规划', '大学生创新创业基础', '大学生就业发展指导',
    '大学语文', '大学计算机基础', '新生英语口语应用能力提升工作坊',
    // —— 学科基础课 ——
    '高等数学(理工类)(上)', '高等数学(理工类)(下)',
    '线性代数(理工类)', '概率论与数理统计(理工类)',
    '大学物理(信息类)', '大学物理实验', '离散数学', '工程经济学',
    '高级语言程序设计', '面向对象程序设计',
    '数据结构与算法', '数据库原理与应用', '计算机网络', '操作系统', '计算机组成原理',
    '计算机工程与技术导论',
    // —— 专业课 ——
    '软件工程', '软件测试技术', '前端页面技术', '前端框架技术',
    'Web应用开发', '移动应用开发', '云应用开发', 'Python人工智能', '国产操作系统',
    // —— 教学项目 ——
    '学生成绩管理系统', '自我认知测评与SWOT分析',
    '职业世界探索与生涯决策行动', '职业规划书整合与模拟大赛展示',
    '寻根润心地方文化课堂',
    // —— 实践环节常见项 ——
    '工程训练', '生产实习', '毕业实习', '毕业设计(论文)', '课程设计', '社会实践'
  ];

  // 简称 / 别名 → 词典里的正式名。只收不会歧义的
  const ALIAS = {
    '高数': '高等数学(理工类)(上)', '高等数学': '高等数学(理工类)(上)',
    '线代': '线性代数(理工类)', '线性代数': '线性代数(理工类)',
    '概率论': '概率论与数理统计(理工类)', '概率统计': '概率论与数理统计(理工类)',
    '概统': '概率论与数理统计(理工类)',
    '大物': '大学物理(信息类)', '大学物理': '大学物理(信息类)',
    '离散': '离散数学',
    '大英': '大学英语(一)', '英语': '大学英语(一)',
    '大体育': '大学体育(一)',
    '史纲': '中国近现代史纲要', '近代史': '中国近现代史纲要',
    '思修': '思想道德与法治', '道法': '思想道德与法治',
    '马原': '马克思主义基本原理',
    '毛概': '毛泽东思想和中国特色社会主义理论体系概论',
    '习概': '习近平新时代中国特色社会主义思想概论',
    '形策': '形势与政策', '形势政策': '形势与政策',
    '军理': '军事理论', '军训': '军事技能',
    '心教': '大学生心理健康教育', '心理健康': '大学生心理健康教育',
    '职规': '大学生职业生涯规划', '职业生涯规划': '大学生职业生涯规划',
    '双创': '大学生创新创业基础', '创新创业': '大学生创新创业基础',
    '就业指导': '大学生就业发展指导',
    '软工': '软件工程', '软测': '软件测试技术',
    '数据结构': '数据结构与算法', '数构': '数据结构与算法',
    '数据库': '数据库原理与应用',
    '计网': '计算机网络', '计组': '计算机组成原理',
    '程设': '高级语言程序设计', '程序设计': '高级语言程序设计',
    '面向对象': '面向对象程序设计', 'OOP': '面向对象程序设计',
    '前端': '前端页面技术', 'Web': 'Web应用开发',
    '移动开发': '移动应用开发', '云开发': '云应用开发',
    '人工智能': 'Python人工智能', '机器学习': 'Python人工智能',
    '毕业设计': '毕业设计(论文)', '毕设': '毕业设计(论文)'
  };

  /* ---------------- 文本工具 ---------------- */
  const FULL2HALF = { '（': '(', '）': ')', '［': '[', '］': ']', '：': ':', '，': ',', '．': '.', '　': ' ' };

  function toHalf(s, keepCJK) {
    let out = String(s || '').replace(/[（）［］]/g, function (c) { return FULL2HALF[c] || c; });
    if (!keepCJK) out = out.replace(/[：，．　]/g, function (c) { return FULL2HALF[c] || c; });
    return out.replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
  }

  // 只留中文、字母、数字（用于比对，不用于显示）
  function base(s) {
    return toHalf(s).replace(/\([^)]*\)/g, '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').toLowerCase();
  }

  // 版本标记：一二三四五六 / 上 下 / 理工类 信息类
  const NUMWORD = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6 };
  function versionOf(s) {
    const t = toHalf(s);
    const m = t.match(/\(\s*([一二三四五六1-6])\s*\)/);
    if (m) return 'n' + NUMWORD[m[1]];
    if (/\(\s*上\s*\)/.test(t)) return 'up';
    if (/\(\s*下\s*\)/.test(t)) return 'down';
    if (/理工/.test(t)) return 'sci';
    if (/信息/.test(t)) return 'info';
    return '';
  }

  // 最长公共子序列长度
  function lcs(a, b) {
    const n = a.length, m = b.length;
    if (!n || !m) return 0;
    let prev = new Array(m + 1).fill(0);
    let cur = new Array(m + 1).fill(0);
    for (let i = 1; i <= n; i++) {
      for (let j = 1; j <= m; j++) {
        cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      }
      const tmp = prev; prev = cur; cur = tmp;
      cur.fill(0);
    }
    return prev[m];
  }

  function sim(a, b) {
    if (!a || !b) return 0;
    return (2 * lcs(a, b)) / (a.length + b.length);
  }

  function commonPrefix(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a[i] === b[i]) i++;
    return i;
  }

  /* ---------------- 1. 规则纠错 ---------------- */

  // 数字串里的字母 → 数字（只在「有足够多位数字」时才敢换，避免把 5G 改成 56）
  const DIGIT_MAP = {
    O: '0', o: '0', D: '0', Q: '0', U: '0',
    I: '1', l: '1', '|': '1', i: '1',
    Z: '2', z: '2', S: '5', s: '5', B: '8', G: '6', b: '6', g: '9', q: '9', T: '7'
  };

  function fixDigitRun(t, fixes) {
    return t.replace(/[0-9OoDQUIl|iZzSsBGbgqT]{3,}/g, function (run) {
      const digits = (run.match(/[0-9]/g) || []).length;
      if (digits < 2) return run;                       // 字母为主，不动
      if (!/[OoDQUIl|iZzSsBGbgqT]/.test(run)) return run;

      const chars = run.split('').map(function (c) {
        return /[0-9]/.test(c) ? { d: c, m: false } : { d: DIGIT_MAP[c], m: true };
      });
      let mapped = false;
      chars.forEach(function (c) { if (c.m) mapped = true; });

      // 多字：字母映射完和左邻同数字，且整串超过 4 位（110O7 → 11007 → 1107）
      let dropped = false;
      while (chars.length > 4) {
        let idx = -1;
        for (let i = 1; i < chars.length; i++) {
          if (chars[i].m && chars[i].d === chars[i - 1].d) { idx = i; break; }
        }
        if (idx < 0) break;
        chars.splice(idx, 1);
        dropped = true;
      }
      const out = chars.map(function (c) { return c.d; }).join('');

      if (dropped) fixes.push('去多字');
      else if (mapped && out !== run) fixes.push('数字纠字');
      return out;
    });
  }

  /** 通用纠错：返回 { text, fixes } */
  function tidy(input, kind) {
    let t = String(input || '');
    const fixes = [];
    const raw = t;
    if (!t) return { text: '', fixes: fixes, raw: raw };

    // 零宽 / 控制字符
    const clean = t.replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '');
    if (clean !== t) { t = clean; fixes.push('隐形字符'); }

    // 全角 → 半角（数字 / 括号；课名里的中文冒号保留）
    const half = toHalf(t, kind === 'title');
    if (half !== t) { t = half; fixes.push('全角转半角'); }

    // 中文之间夹的孤立符号（| ¦ 丨 ~ ^ 等）；多跑两轮处理「大|学|英」这种连续夹
    for (let k = 0; k < 3; k++) {
      const noJunk = t.replace(/([\u4e00-\u9fa5])[|¦丨~^`_\\/]+([\u4e00-\u9fa5])/g, '$1$2');
      if (noJunk === t) break;
      t = noJunk;
      if (fixes.indexOf('清夹符号') < 0) fixes.push('清夹符号');
    }

    // 同一个字连续 3 次以上 → 1 次（"会会议" 这种两次的可能是真词，不动）
    const dedup = t.replace(/([\u4e00-\u9fa5])\1{2,}/g, '$1');
    if (dedup !== t) { t = dedup; fixes.push('去重复字'); }

    // 前导孤立字母（jPython → Python、S学生成绩… → 学生成绩…）
    let lead = t.replace(/^[a-z](?=[A-Z])/, '');
    lead = lead.replace(/^[A-Za-z](?=[\u4e00-\u9fa5])/, '');
    if (lead !== t) { t = lead; fixes.push('去前导字母'); }

    // 数字串纠字
    if (kind === 'place' || kind === 'title') t = fixDigitRun(t, fixes);

    // 截断符：喜鹊儿把长课名截成「大学英语(…」，末尾的 … 和半个括号要去掉
    const cut = t.replace(/[.…·]+$/, '').replace(/[(（\[]+$/, '').trim();
    if (cut !== t) { t = cut; fixes.push('去截断符'); }

    // 括号配对：有左无右 → 补；有多余右括号 → 删
    const open = (t.match(/\(/g) || []).length;
    const close = (t.match(/\)/g) || []).length;
    if (open > close) {
      t = t + ')'.repeat(open - close);
      fixes.push('补括号');
    } else if (close > open) {
      let extra = close - open;
      t = t.replace(/\)+/g, function (m) {
        if (extra <= 0) return m;
        const keep = Math.max(0, m.length - extra);
        extra -= (m.length - keep);
        return ')'.repeat(keep);
      });
      fixes.push('删多余括号');
    }

    // 尾部残渣：孤立的单字母 / 单符号 / 半个括号
    let tail = t.replace(/[\s,.;:·\-—_~^|]+$/g, '');
    tail = tail.replace(/([\u4e00-\u9fa5])[a-zA-Z]$/, '$1');
    if (tail !== t) { t = tail; fixes.push('去尾部残渣'); }

    t = t.replace(/\s{2,}/g, ' ').trim();
    if (t !== raw && !fixes.length) fixes.push('整理空格');
    return { text: t, fixes: fixes, raw: raw };
  }

  /** 地点专用：搂→楼、苷→馆 等形近字，以及「4号楼1107」的切分 */
  const PLACE_CHAR = {
    '搂': '楼', '棱': '楼', '褛': '楼', '苷': '馆', '舘': '馆', '馆': '馆',
    '校匹': '校区', '教空': '教室', '窒': '室', '冈': '网', '厂': '场',
    '湖演': '湖滨', '滨': '滨'
  };

  function tidyPlace(input) {
    const r = tidy(input, 'place');
    let t = r.text;
    const fixes = r.fixes;
    const before = t;
    Object.keys(PLACE_CHAR).forEach(function (k) {
      if (t.indexOf(k) >= 0) { t = t.split(k).join(PLACE_CHAR[k]); }
    });
    if (t !== before) fixes.push('形近字');

    // [1107] / 1107 之类的房号：统一成不带括号的纯数字，前面补空格
    t = t.replace(/[[【]\s*([0-9A-Za-z\-]{2,8})\s*[\]】]/g, function (m, code) {
      return ' ' + fixDigitRun(code, fixes);
    });
    t = t.replace(/\s{2,}/g, ' ').trim();

    // 房号怀疑值：数字里夹了单个字母（110O7 那种没纠干净的情况）
    const warn = /\d[A-Za-z](?=\d|$)/.test(t) ? '房号可能读错，请核对' : '';
    return { text: t, fixes: fixes, raw: r.raw, warn: warn };
  }

  /* ---------------- 2. 课名匹配 ---------------- */

  // 预处理词典：base / version
  const INDEX = COURSE_DICT.map(function (name) {
    return { name: name, base: base(name), ver: versionOf(name) };
  });
  // 同名不同版本的归组，用于判歧义
  const BY_BASE = {};
  INDEX.forEach(function (e) { (BY_BASE[e.base] = BY_BASE[e.base] || []).push(e); });

  const ALIAS_KEYS = Object.keys(ALIAS).sort(function (a, b) { return b.length - a.length; });

  /**
   * 返回三种结果：
   *   null                                    —— 无需建议（已经是原名 / 差太远）
   *   { name, score, kind }                   —— 建议改成 name（kind: exact 截断补全 / alias 简称 / fuzzy 形近）
   *   { ambiguous: true, options: [name...] } —— 有多个学期版本，让用户自己选
   */
  function suggest(title) {
    const cur = String(title || '').trim();
    const cb = base(cur);
    if (cb.length < 2) return null;

    // 1) 已经是词典里的原名
    for (let i = 0; i < INDEX.length; i++) {
      if (INDEX[i].name === cur) return null;
    }

    // 2) base 完全相同：被截断 / 少了括号
    if (BY_BASE[cb]) {
      const group = BY_BASE[cb];
      if (group.length === 1) {
        return group[0].name === cur ? null : { name: group[0].name, score: 1, kind: 'exact' };
      }
      const v = versionOf(cur);
      if (v) {
        for (let i = 0; i < group.length; i++) {
          if (group[i].ver === v && group[i].name !== cur) {
            return { name: group[i].name, score: 0.98, kind: 'exact' };
          }
        }
      }
      return { ambiguous: true, options: group.map(function (e) { return e.name; }), score: 1 };
    }

    // 3) 别名 / 简称
    const curNoParen = cur.replace(/[（(].*?[)）]/g, '').replace(/[\s·\-—_]/g, '');
    for (let i = 0; i < ALIAS_KEYS.length; i++) {
      const k = ALIAS_KEYS[i];
      if (curNoParen === k || cb === base(k)) {
        const target = ALIAS[k];
        if (target !== cur) return { name: target, score: 0.9, kind: 'alias' };
      }
    }

    // 4) 形近 / 前缀截断：按「同一 base 的版本组」打分
    const v = versionOf(cur);
    let bestBase = '', bestScore = 0, bestVerMatch = false;
    Object.keys(BY_BASE).forEach(function (b) {
      let s = sim(cb, b);
      if (b.indexOf(cb) === 0 && cb.length >= 3) s = Math.max(s, 0.78 + 0.12 * (cb.length / b.length));
      else {
        // OCR 读错一个字但仍能对上开头，比如「寻根润心笃」→ 寻根润心地方文化课堂
        const cp = commonPrefix(cb, b);
        if (cp >= 4 && cp / cb.length >= 0.6) s = Math.max(s, 0.70);
      }
      const group = BY_BASE[b];
      let verMatch = false;
      if (v) {
        for (let i = 0; i < group.length; i++) if (group[i].ver === v) verMatch = true;
        if (verMatch) s += 0.06;
      }
      if (s > bestScore) { bestScore = s; bestBase = b; bestVerMatch = verMatch; }
    });
    if (!bestBase || bestScore < 0.62) return null;

    const group = BY_BASE[bestBase];
    if (group.length === 1) {
      return group[0].name === cur ? null : { name: group[0].name, score: bestScore, kind: 'fuzzy' };
    }
    if (v && bestVerMatch) {
      for (let i = 0; i < group.length; i++) {
        if (group[i].ver === v) {
          return group[i].name === cur ? null : { name: group[i].name, score: bestScore, kind: 'fuzzy' };
        }
      }
    }
    return { ambiguous: true, options: group.map(function (e) { return e.name; }), score: bestScore };
  }

  /** 从「大学英语(二)」里取出「二」作为按钮标签 */
  function verLabel(name) {
    const t = toHalf(name);
    let m = t.match(/\(\s*([一二三四五六])\s*\)/);
    if (m) return m[1];
    if (/\(\s*上\s*\)/.test(t)) return '上';
    if (/\(\s*下\s*\)/.test(t)) return '下';
    if (/理工/.test(t)) return '理工';
    if (/信息/.test(t)) return '信息';
    m = t.match(/\(([^)]{1,4})\)/);
    if (m) return m[1];
    return name.length > 6 ? name.slice(-4) : name;
  }

  /** 一次性把一行纠正好 */
  function fixRow(title, place) {
    const t = tidy(title, 'title');
    const p = tidyPlace(place || '');
    const out = {
      title: t.text,
      place: p.text,
      titleFixes: t.fixes,
      placeFixes: p.fixes,
      fixes: t.fixes.concat(p.fixes),
      rawTitle: t.text !== String(title || '').trim() ? String(title || '').trim() : '',
      rawPlace: p.text !== String(place || '').trim() ? String(place || '').trim() : '',
      warn: p.warn || '',
      sug: null
    };
    const s = suggest(out.title);
    if (s) out.sug = s;
    return out;
  }

  global.Course = {
    DICT: COURSE_DICT,
    ALIAS: ALIAS,
    tidy: tidy,
    tidyPlace: tidyPlace,
    suggest: suggest,
    fixRow: fixRow,
    sim: sim,
    base: base,
    verLabel: verLabel
  };
})(window);
