#!/usr/bin/env node
/* 回归测试（零依赖）：node tests/run.js
 *
 * 覆盖三件事：
 *   1) 房号 / 教室编号必须原样保留字母与数字的组合、大小写和数字位数
 *      （S502 不能变 5502、L501 不能变 L5001）
 *   2) 单节课 110 分钟：10:10 → 12:00、08:00 → 09:50、14:00 → 15:50
 *   3) 周视图日程块高度 = --hour × 分钟/60，不再扣 2px
 *      （整点结束的课，块下边缘要正好压在整点刻度线上）
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/* ---------------- 极简断言 ---------------- */
let pass = 0;
const fails = [];
let group = '';

function describe(name) { group = name; }
function ok(cond, label, extra) {
  if (cond) { pass++; return; }
  fails.push({ group, label, extra });
}

function eq(actual, expected, label) {
  ok(actual === expected, label, '期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual));
}

/* ---------------- 载入被测代码 ---------------- */
// course.js 是浏览器 IIFE，用 window 当全局即可在 node 里跑
global.window = global;
require(path.join(ROOT, 'www/js/course.js'));
const C = global.Course;

const clock = (min) => String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
const digits = (s) => (String(s).match(/\d/g) || []).length;

/* =====================================================================
 * 1. 房号 / 教室
 * ===================================================================== */
describe('房号：字母 + 数字必须原样保留');

const KEEP = [
  ['S502', 'S502'],
  ['s502', 's502'],
  ['S507', 'S507'],
  ['s507', 's507'],
  ['L501', 'L501'],
  ['L502', 'L502'],
  ['l501', 'l501'],
  ['A101', 'A101'],
  ['B8001', 'B8001'],
  ['4号楼1107', '4号楼1107'],
  ['S502 S507', 'S502 S507'],
  ['L501 L502', 'L501 L502'],
  ['[S502]', 'S502'],
  ['Office2010', 'Office2010'],
  ['湖滨校区科技楼 S501', '湖滨校区科技楼 S501'],
  ['4号楼 4105', '4号楼 4105']    // 中文楼栋 + 空格 + 房号不算同一个编号，不合并
];

KEEP.forEach(function (pair) {
  const src = pair[0], want = pair[1];
  const r = C.tidyPlace(src);
  eq(r.text, want, 'tidyPlace(' + JSON.stringify(src) + ')');
  eq(digits(r.text), digits(want), 'tidyPlace(' + JSON.stringify(src) + ') 数字位数不变');
  ok(r.warn === '', 'tidyPlace(' + JSON.stringify(src) + ') 不应提示房号可疑');
});

describe('房号：字母被读成数字时只改那一个字符，不增不减');

const FIX = [
  ['110O7', '1107', '去多字'],    // O 映射成 0 后与左邻的 0 重复 → 多认的字，删掉
  ['L5O01', 'L501', '去多字'],    // 同理，楼栋字母 L 不动
  ['L5O2', 'L502', '数字纠字'],
  ['L5o1', 'L501', '数字纠字'],
  ['S5O2', 'S502', '数字纠字'],   // 开头的 S 是楼栋号，中间的 O 才是误读
  ['20l5', '2015', '数字纠字'],
  ['110l7', '11017', '数字纠字'],  // 位数不变：l 换成 1，不会多也不会少
  ['S 502', 'S502', '合并编号'],   // OCR 把楼栋号拆开了
  ['L 501', 'L501', '合并编号']
];

FIX.forEach(function (t) {
  const r = C.tidyPlace(t[0]);
  eq(r.text, t[1], 'tidyPlace(' + JSON.stringify(t[0]) + ')');
  ok(r.fixes.indexOf(t[2]) >= 0, 'tidyPlace(' + JSON.stringify(t[0]) + ') 应记一笔「' + t[2] + '」',
    '实际 ' + JSON.stringify(r.fixes));
  eq(digits(r.text), digits(t[1]), 'tidyPlace(' + JSON.stringify(t[0]) + ') 数字位数不变');
});

describe('房号：不认识的字母形态一律不动');

['L-501', '教1-201', '5号楼s502', 'S502-1'].forEach(function (src) {
  const r = C.tidyPlace(src);
  eq(r.text, src, 'tidyPlace(' + JSON.stringify(src) + ') 保持原样');
});

/* =====================================================================
 * 2. 单节课 110 分钟
 * ===================================================================== */
describe('时长：单节课默认 110 分钟');

const DUR = [
  [10 * 60 + 10, 12 * 60, '10:10 → 12:00'],
  [8 * 60, 9 * 60 + 50, '08:00 → 09:50'],
  [9 * 60, 10 * 60 + 50, '09:00 → 10:50'],
  [14 * 60, 15 * 60 + 50, '14:00 → 15:50'],
  [16 * 60 + 10, 18 * 60, '16:10 → 18:00'],
  [19 * 60, 20 * 60 + 50, '19:00 → 20:50']
];

DUR.forEach(function (t) {
  const e = C.endOf(t[0], null);
  eq(e, t[1], t[2]);
  eq(e - t[0], 110, t[2] + ' 时长');
});

describe('时长：节次读数只用来「多占一节」才顺延');

eq(C.endOf(10 * 60 + 10, 11 * 60 + 10), 12 * 60, '10:10 起、第二节 11:10 起 → 仍是 12:00');
eq(C.endOf(8 * 60, 9 * 60), 9 * 60 + 50, '08:00 起、第二节 09:00 起 → 09:50');
eq(C.endOf(10 * 60 + 10, 12 * 60 + 10), 13 * 60, '三节连排（第三节 12:10 起）→ 13:00');
eq(C.endOf(10 * 60 + 10, 14 * 60), 12 * 60, '节次读成 14:00（明显串行）→ 忽略，仍 12:00');
eq(C.endOf(8 * 60, 6 * 60), 9 * 60 + 50, '节次比开始还早 → 忽略');

describe('时长：边界');

eq(C.endOf(23 * 60 + 30, null), 24 * 60, '23:30 起 → 截到 24:00');
ok(C.endOf(23 * 60 + 50, null) > 23 * 60 + 50, '临近午夜也不会出现 end ≤ start');
ok(C.endOf(0, null) === 110, '00:00 起 → 01:50');

/* =====================================================================
 * 2b. 课名形近字：OCR 把「英语」读成「喘语 / 喘英」
 * ===================================================================== */
describe('课名：形近字「喘」→「英」');

[['大学喘语', '大学英语'], ['大学喘英', '大学英语'], ['大学喘', '大学英']].forEach(function (t) {
  const r = C.tidyTitle(t[0]);
  eq(r.text, t[1], 'tidyTitle(' + JSON.stringify(t[0]) + ')');
  ok(r.fixes.indexOf('形近字') >= 0, 'tidyTitle(' + JSON.stringify(t[0]) + ') 应记一笔「形近字」');
});
eq(C.tidyTitle('高等数学').text, '高等数学', '正常课名不受影响');
eq(C.tidyTitle('大学英语').text, '大学英语', '已是正确课名不重复改');

/* =====================================================================
 * 3. 接线检查：识别流程必须走这套规则
 * ===================================================================== */
describe('接线：ocr.js 用的是同一套时长常量');

const ocr = fs.readFileSync(path.join(ROOT, 'www/js/ocr.js'), 'utf8');
ok(/const COURSE_MIN = 110/.test(ocr), 'ocr.js 里 COURSE_MIN = 110');
ok(/const PERIOD_MIN = 50/.test(ocr), 'ocr.js 里一节按 50 分钟');
ok((ocr.match(/courseEnd\(/g) || []).length >= 4, 'ocr.js 的色块 / 网格 / 手动加行都走 courseEnd()');
ok(!/s \+ PERIOD_MIN \* span/.test(ocr), '不再用「节数 × 45」估算结束时间');
ok((ocr.match(/courseEnd\(/g) || []).length >= 1 && /rowIdx \* 60/.test(ocr), '默认节次表按 60 分钟一档递推');

/* =====================================================================
 * 4. 接线：周视图日程块高度不再被扣 2px（整点结束要对齐刻度线）
 * ===================================================================== */
describe('接线：schedule.js 日程块高度不再扣 2px');

const sched = fs.readFileSync(path.join(ROOT, 'www/js/schedule.js'), 'utf8');
ok(sched.includes("height:calc(var(--hour) * ' + (durMin / 60).toFixed(4) + ');"),
  '日程块高度 = --hour × 分钟/60，不再 -2px');
ok(!sched.includes("(durMin / 60).toFixed(4) + ' - 2px)"),
  '旧的「- 2px」已移除');
ok(sched.includes("hint.style.height = (dur * ppm()).toFixed(1) + 'px';"),
  '拖拽预览高度与静态块一致（都不扣 2px）');

describe('接线：schedule.js 当前时间线计入 40px 时间轴列');
ok(sched.includes("left:calc(40px + (100% - 40px) * ' + todayIdx + ' / 7)"),
  '时间线 left 用 calc 计入 40px 时间轴列');
ok(sched.includes("width:calc((100% - 40px) / 7)"),
  '时间线 width = 一列宽，右端对齐今天那列右边界');

/* =====================================================================
 * 5. 自然语言录入解析（AI 场景 A，端侧规则）
 * ===================================================================== */
describe('自然语言：时间 + 番茄数解析');

require(path.join(ROOT, 'www/js/util.js'));
const NL = global.U.parseNatural;

// 番茄数
eq(NL('背 200 词，3 个番茄').est, 3, '「3 个番茄」→ est 3');
eq(NL('明晚8点交实验报告').est, null, '无番茄词 → est null');
eq(NL('刷题 ×4').est, 4, '「×4」→ est 4');

// 日期 + 时刻
const now = new Date();
function dueOf(text) {
  const r = NL(text);
  return r && r.due ? new Date(r.due) : null;
}
const t1 = dueOf('明晚8点交实验报告');
ok(t1, '「明晚8点」能解析出时间');
if (t1) {
  eq(t1.getHours(), 20, '「明晚8点」→ 20 点');
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  eq(t1.getDate(), tomorrow.getDate(), '「明晚」→ 明天');
}
const t2 = dueOf('今天下午3点半开会');
ok(t2 && t2.getHours() === 15 && t2.getMinutes() === 30, '「下午3点半」→ 15:30');
const t3 = dueOf('后天中午前背完 200 词');
ok(t3 && t3.getHours() === 12, '「后天中午」→ 12 点');

// 无日期词 → 不解析（不瞎猜）
eq(NL('整理高数错题').due, null, '无时间词 → due null');
eq(NL('整理高数错题').est, null, '无番茄词 → est null');

describe('自然语言：周几解析');
const t4 = dueOf('周五交开题报告');
ok(t4, '「周五」能解析出日期');
if (t4) {
  // 解析出的应是本周五或下周五（未来），星期几=周五(5)
  eq(t4.getDay(), 5, '「周五」→ 星期 5');
  ok(t4.getTime() >= U.startOfDay(), '不会解析到过去（至少是今天之后）');
}

describe('接线：tasks.js 面板接入 parseNatural');
const tasksSrc = fs.readFileSync(path.join(ROOT, 'www/js/tasks.js'), 'utf8');
ok(tasksSrc.includes('U.parseNatural(title)'), 'tasks.js 调用了 parseNatural');
ok(tasksSrc.includes('nat.due && !dueInput.value'), '有时间且未手动填截止时才回填');
ok(tasksSrc.includes('nat.est'), '识别番茄数回填 est');

describe('接线：perf.js 埋点模块存在');
const perfSrc = fs.readFileSync(path.join(ROOT, 'www/js/perf.js'), 'utf8');
ok(perfSrc.includes('boot') && perfSrc.includes('error'), 'perf.js 记录启动耗时与未捕获异常');

/* =====================================================================
 * 6. 任务卡片交互：圆圈完成 / 主体编辑 / 长按拖动，右侧不再有按钮
 * ===================================================================== */
describe('接线：任务卡片交互（圆圈完成 / 主体编辑 / 长按拖动）');
ok(!tasksSrc.includes('data-act="edit"'), '四象限任务项已移除「⋯」编辑按钮');
ok(!tasksSrc.includes('data-act="drag"'), '四象限任务项已移除拖动把手');
ok(!tasksSrc.includes('task__more') && !tasksSrc.includes('task__grip'), '不再渲染右侧编辑/拖动按钮');
ok(tasksSrc.includes("e.target.closest('.task__main')"), '点任务本体进入编辑');
ok(tasksSrc.includes('openEdit(id)'), '点本体调用 openEdit');
ok(tasksSrc.includes('is-completing'), '保留「未完成→完成」动画');
ok(tasksSrc.includes('HOLD_MS'), '触屏长按进入拖动的阈值仍在');
// 清单视图也要应用「只看未完成」
const renderListSrc = tasksSrc.slice(tasksSrc.indexOf('function renderList'), tasksSrc.indexOf('function renderOverview'));
ok(renderListSrc.includes('hideDone'), '清单视图 renderList 应用「只看未完成」过滤');

describe('接线：待办清单「只看未完成」');
const todoSrc = fs.readFileSync(path.join(ROOT, 'www/js/todo.js'), 'utf8');
ok(todoSrc.includes('todoHideDone'), 'todo.js 有 todoHideDone 状态');
ok(todoSrc.includes('recent = recent.filter'), '待办清单按未完成过滤');
const htmlSrc = fs.readFileSync(path.join(ROOT, 'www/index.html'), 'utf8');
ok(htmlSrc.includes('id="todoHideDone"'), 'index.html 有待办「只看未完成」开关');
ok(htmlSrc.includes('id="hideDone"'), '任务页「只看未完成」开关仍在');

/* =====================================================================
 * 7. 日程操作收进顶栏：底部操作条移除，更多按钮位于加号左侧
 * ===================================================================== */
describe('接线：日程操作收进顶栏');
ok(!htmlSrc.includes('id="schedActions"'), '底部操作条 schedActions 已移除');
ok(!htmlSrc.includes('id="btnSchedAdd"'), '底部「新建日程」按钮已移除');
ok(!htmlSrc.includes('id="btnSchedMore"'), '底部「更多」按钮已移除');
ok(htmlSrc.includes('id="btnTopMore"'), '顶栏存在「更多」按钮');
ok(htmlSrc.includes('id="schedMoreMenu"'), '更多菜单（导入任务 / 识别课表）仍在');
ok(htmlSrc.includes('class="topbar__acts"'), '顶栏有操作组容器');
// DOM 顺序：更多按钮必须出现在加号之前（即位于加号左侧）
const iMore = htmlSrc.indexOf('id="btnTopMore"');
const iAdd = htmlSrc.indexOf('id="btnQuickAdd"');
ok(iMore > 0 && iAdd > 0 && iMore < iAdd, '「更多」按钮位于加号左侧');

const schedSrc = fs.readFileSync(path.join(ROOT, 'www/js/schedule.js'), 'utf8');
ok(schedSrc.includes("U.$('#btnTopMore')"), 'schedule.js 绑定顶栏更多按钮');
ok(!schedSrc.includes('#btnSchedAdd'), 'schedule.js 不再绑定底部新建按钮');
ok(schedSrc.includes("closest('#topbarActs')"), '菜单在按钮组外点击时收起');

const appSrc = fs.readFileSync(path.join(ROOT, 'www/js/app.js'), 'utf8');
ok(appSrc.includes('moreBtn.hidden = !onSched'), '更多按钮仅日程页显示');
ok(appSrc.includes('Schedule.closeMore'), '离开日程页时收起更多菜单');

/* ---------------- 「只看未完成」开关记忆 ---------------- */
describe('只看未完成：状态落盘与恢复');
const storeSrc = fs.readFileSync(path.join(ROOT, 'www/js/store.js'), 'utf8');
ok(storeSrc.includes('hideDone: false'), 'DEFAULT_SETTINGS 含 hideDone 默认值');
ok(storeSrc.includes('todoHideDone: false'), 'DEFAULT_SETTINGS 含 todoHideDone 默认值');
ok(tasksSrc.includes("S.setSetting('hideDone'"), '任务页切换开关即时落盘');
ok(todoSrc.includes("S.setSetting('todoHideDone'"), '待办页切换开关即时落盘');
ok(tasksSrc.includes('function syncHideDone'), '任务页提供 syncHideDone 恢复入口');
ok(todoSrc.includes('function syncTodoHideDone'), '待办页提供 syncTodoHideDone 恢复入口');
ok(tasksSrc.includes('S.settings ? S.settings.hideDone'), '任务页从 settings 读取上次状态');
ok(todoSrc.includes('S.settings ? S.settings.todoHideDone'), '待办页从 settings 读取上次状态');
ok(tasksSrc.indexOf('syncHideDone();') < tasksSrc.indexOf('bind();'),
  '任务页在 bind 之前恢复（避免首帧闪回默认态）');
ok(todoSrc.indexOf('syncTodoHideDone();') < todoSrc.indexOf('bind();'),
  '待办页在 bind 之前恢复');
ok(appSrc.includes('function syncViewFlags'), 'app.js 提供视图开关统一同步');
ok(appSrc.includes('Tasks.syncHideDone') && appSrc.includes('Todo.syncTodoHideDone'),
  'syncViewFlags 覆盖两个页面');
const renderAllBlock = appSrc.slice(appSrc.indexOf('const renderAll = U.debounce'));
ok(renderAllBlock.indexOf('syncViewFlags();') > -1 &&
   renderAllBlock.indexOf('syncViewFlags();') < renderAllBlock.indexOf('updateTop();'),
  'renderAll 渲染前先同步开关状态');

/* ---------------- 全局：非输入区域禁用长按选中 ---------------- */
describe('长按选中：CSS 全局关闭 + 输入类放开');
const cssSrc = fs.readFileSync(path.join(ROOT, 'www/css/style.css'), 'utf8');
ok(/html,\s*body\s*\{[^}]*-webkit-user-select:\s*none/.test(cssSrc),
  'html/body 禁止文本选中（含 -webkit- 前缀）');
ok(/html,\s*body\s*\{[^}]*user-select:\s*none/.test(cssSrc),
  'html/body 标准 user-select: none');
ok(cssSrc.includes('-webkit-touch-callout: none'), '屏蔽 WebKit 长按事件菜单');
ok(/input,\s*textarea,\s*select,[\s\S]{0,240}?user-select:\s*text/.test(cssSrc),
  '输入类控件重新放开 user-select: text');
ok(cssSrc.includes('.selectable'), '提供 .selectable 逃生口给需要复制的文本');

describe('长按选中：JS 事件兜底');
const utilSrc = fs.readFileSync(path.join(ROOT, 'www/js/util.js'), 'utf8');
ok(utilSrc.includes('function isEditable'), 'util.js 提供 isEditable 判定');
ok(utilSrc.includes("'contextmenu'"), '拦截 contextmenu（系统复制/分享菜单）');
ok(utilSrc.includes("'selectstart'"), '拦截 selectstart（长按进入选中态）');
ok(utilSrc.includes('isEditable: isEditable'), 'isEditable 已导出');
ok(utilSrc.includes('lockTextSelection: lockTextSelection'), 'lockTextSelection 已导出');
ok(utilSrc.includes('EDITABLE_SEL'), '输入类选择器集中定义，避免各处遗漏');
ok(appSrc.includes('U.lockTextSelection()'), 'app.js 启动时装配全局选中锁');
ok(appSrc.indexOf('U.lockTextSelection()') < appSrc.indexOf('S.init()'),
  '选中锁在数据初始化之前装配（先于任何渲染）');

/* ---------------- 日程时间：滚轮选择替代原生转盘 ---------------- */
describe('时间滚轮：结构（原生 time 输入已移除）');
ok(!/id="evStart"\s+type="time"/.test(htmlSrc), '开始时间不再是原生 time 输入');
ok(!/id="evEnd"\s+type="time"/.test(htmlSrc), '结束时间不再是原生 time 输入');
ok(htmlSrc.includes('id="evStartBtn"'), '开始时间改为可点击胶囊');
ok(htmlSrc.includes('id="evEndBtn"'), '结束时间改为可点击胶囊');
ok(htmlSrc.includes('id="evDur"'), '时间行展示时长');
ok(htmlSrc.includes('id="timePick"'), '滚轮容器存在');
ok(htmlSrc.includes('id="tpHour"') && htmlSrc.includes('id="tpMin"'), '时 / 分两列滚轮');
ok(htmlSrc.includes('id="tpOk"') && htmlSrc.includes('id="tpCancel"'), '滚轮有确定 / 取消');
ok(htmlSrc.includes('type="hidden" id="evStart"'), '开始时间保留隐藏域');
ok(htmlSrc.includes('type="hidden" id="evEnd"'), '结束时间保留隐藏域');
ok(htmlSrc.indexOf('id="timePick"') > htmlSrc.indexOf('id="eventSheet"'), '滚轮位于日程面板之后（可覆盖其上）');

describe('时间滚轮：逻辑');
ok(schedSrc.includes('const TP_ROW = 44'), '行高常量集中定义');
ok(/const TP_MIN_STEP = 5/.test(schedSrc), '分钟步长 5 分钟（沿用 step=300 语义）');
ok(schedSrc.includes('function fillCol') && schedSrc.includes('function bindCol'), '两列滚轮可复填 / 已绑定');
ok(schedSrc.includes('function minuteList'), '分钟候选由 minuteList 生成');
ok(schedSrc.includes('out.indexOf(cur) < 0'), '非 5 倍数的历史分钟会被补进候选，原值不丢');
ok(schedSrc.includes('function setTimes'), '时间写入统一走 setTimes');
ok(schedSrc.includes('function syncTimeChips'), '胶囊文案与时长同步');
ok(schedSrc.includes('function paintTpHint'), '滑动过程实时刷新区间预览');
ok(/if \(end <= v\) \{ end = defaultEndMin\(v\);/.test(schedSrc), '开始时间压过结束时自动顺延 2 小时');
ok(schedSrc.includes("U.toast('结束时间要晚于开始时间')"), '结束早于开始时拦截，不写脏数据');
ok(schedSrc.includes('function closeClock'), '取消 / 遮罩关闭滚轮');
ok(schedSrc.includes('timePickOpen'), '对外暴露滚轮开关状态');
ok(schedSrc.includes('// 防御：上一轮若停在滚轮上'), '打开面板前先收掉残留滚轮');

describe('时间滚轮：样式与返回键');
ok(/\.tpick__col\s*\{[\s\S]*?scroll-snap-type:\s*y mandatory/.test(cssSrc), '滚轮用 scroll-snap 吸附');
ok(cssSrc.includes('.tpick__item.is-on'), '选中行有独立样式');
ok(cssSrc.includes('.tpick__band'), '中间选中带（边框 / 圆角）');
ok(!cssSrc.includes('.field--time'), '旧的 .field--time 样式已移除');
ok(cssSrc.includes('.time-chip'), '时间胶囊样式');
ok(appSrc.includes('Schedule.timePickOpen'), '原生返回键优先关闭滚轮');
ok(appSrc.includes('Schedule.closeTimePick()'), '返回键关闭滚轮后不误关面板');

describe('时间滚轮：识别结果页同款');
const ocrSrc = fs.readFileSync(path.join(ROOT, 'www/js/ocr.js'), 'utf8');
ok(!/type="time"/.test(ocrSrc), '识别结果页不再有原生 time 输入');
ok(ocrSrc.includes('srow__time--pick'), '上课 / 下课时间改为可点击格');
ok(ocrSrc.includes('data-tf="start"') && ocrSrc.includes('data-tf="end"'), '两个时间格带 data-tf 标记');
ok(ocrSrc.includes('function openRowClock'), '结果页时间统一走 openRowClock');
ok(ocrSrc.includes('api.openClock') || ocrSrc.includes('Schedule.openClock'), '复用日程滚轮 openClock');
ok(ocrSrc.includes('function paintRowClock'), '确认后把新时间画回行内');
ok(!ocrSrc.includes("f === 'start'"), '旧的 time 输入分支已移除');
ok(ocrSrc.includes('r.end - r.start === COURSE_MIN'), '默认课时（110 分钟）仍跟着开始时间走');
ok(schedSrc.includes('openClock: openClock'), 'Schedule 导出 openClock 供复用');
ok(cssSrc.includes('.srow__time--pick'), '结果页时间格样式已补齐');

/* ---------------- 输出 ---------------- */
const total = pass + fails.length;
if (fails.length) {
  console.log('');
  fails.forEach(function (f) {
    console.log('  ✗ [' + f.group + '] ' + f.label + (f.extra ? '\n      ' + f.extra : ''));
  });
  console.log('\n' + (total - fails.length) + ' / ' + total + ' 通过，' + fails.length + ' 项失败\n');
  process.exit(1);
}
console.log('全部 ' + total + ' 项断言通过');
