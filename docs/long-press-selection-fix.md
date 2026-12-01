# 全局禁用「非输入区域」长按选中 —— 变更说明

> 版本：v1.2.5 · 触发问题：长按页面标题 / 说明文案 / 空状态 / 统计数字 / 任务卡片时，
> 出现蓝色选区、左右选择手柄，并弹出系统「复制 / 分享 / 全选 / AI 写作」菜单。

## 一、根因

| 层 | 现象 | 原因 |
| --- | --- | --- |
| 浏览器/WebView 默认 | 任何文本都可被长按选中 | 全局从未设置 `user-select`，默认 `auto` |
| 局部样式 | 只有 `.task`、`.deep__inner` 各自写了 `-webkit-touch-callout: none` | 属于**碎片化补丁**，覆盖不到 `.page-tip`、`.empty-hint`、`.stat` 等大量展示文字 |
| 原生层 | `MainActivity` 早已有 `web.setLongClickable(false)` | 该 API 只影响「View 级长按」，**不阻止 Chromium 文本选择**，所以没解决问题 |

结论：这不是某个组件的 bug，而是缺少一条**全局统一约束**。修在公共层，一次性覆盖所有页面，
以后新增的组件不用再各自打补丁。

## 二、改动的文件（4 个源码文件 + 测试 + 版本）

### 1. `www/css/style.css` —— 公共样式，主修复

在 reset 区（`[hidden]` 规则之后）新增「长按文本选中策略」段落：

```css
/* 默认全站不可选中 */
html,
body {
  -webkit-user-select: none;
  -moz-user-select: none;
  user-select: none;
  -webkit-touch-callout: none;   /* WebKit：屏蔽长按弹出的事件菜单 */
  -webkit-user-drag: none;
}

/* 输入类控件 + 显式逃生口：保留系统选中与编辑菜单 */
input,
textarea,
select,
[contenteditable="true"],
[contenteditable=""],
.selectable,
.selectable * {
  -webkit-user-select: text;
  -moz-user-select: text;
  user-select: text;
  -webkit-touch-callout: default;
  -webkit-user-drag: auto;
}
```

为什么选择器写在 `html, body` 上而不是 `*`：
- 写在容器上会**被继承**，输入框再用元素选择器覆盖，优先级相同但顺序在后 → 稳妥生效；
- 用 `*` 会给每个元素加一层声明，且容易被后续组件样式反向覆盖。

### 2. `www/js/util.js` —— 公共交互兜底

新增一个集中定义的选择器 + 两个函数，放在「导出」段落之前：

```js
const EDITABLE_SEL =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], .selectable';

function isEditable(el) { /* 由事件目标向上 closest 判定 */ }

function lockTextSelection() {
  // 1) 系统长按菜单：复制 / 分享 / 全选 / AI 写作…
  document.addEventListener('contextmenu', function (e) {
    if (!isEditable(e.target)) e.preventDefault();
  }, { passive: false });
  // 2) 拖选 / 长按进入选中态
  document.addEventListener('selectstart', function (e) {
    if (!isEditable(e.target)) e.preventDefault();
  }, { passive: false });
}
```

导出新增 `isEditable`、`lockTextSelection`。

> 兜底存在的意义：个别 OEM 定制 WebView 对 `user-select: none` 响应不完整，
> 仍可能触发 `contextmenu` 或进入选中态，这两道事件拦截能补上。

### 3. `www/js/app.js` —— 装配时机

`boot()` 第一行（早于 `S.init()` 与任何渲染）：

```js
if (U.lockTextSelection) U.lockTextSelection();
```

放在最前是因为监听挂在 `document` 上，只装一次即可；越早装，越不会被早期渲染出的
节点漏掉（虽然事件委托本身不依赖节点存在，但避免首屏期间的竞态更稳）。

### 4. `tests/run.js` —— 防回归断言

新增 13 条：
- CSS：`html/body` 有 `user-select: none`（含 `-webkit-`）、有 `-webkit-touch-callout: none`、
  输入类选择器组内有 `user-select: text`、存在 `.selectable` 逃生口；
- JS：`isEditable` / `lockTextSelection` 存在且已导出、`EDITABLE_SEL` 集中定义、
  `contextmenu` 与 `selectstart` 都被拦截；
- 装配：`app.js` 调用了 `U.lockTextSelection()`，且调用位置早于 `S.init()`。

### 5. 版本文件

`scripts/build_apk.sh`、`android/.../AndroidManifest.xml`（versionCode 23 / versionName 1.2.5）、
`www/sw.js`（`focus-shell-v18`）。

## 三、为什么不改 Android 原生层

`MainActivity` 里已有 `web.setLongClickable(false)`，保留不动。若要更硬地封死，
可以加 `web.setOnLongClickListener(v -> true)`，但它会**连带吃掉输入框内的长按**
（长按移动光标、长按选词），与「保证输入体验」的目标冲突，因此不采用。
`user-select` 是 Chromium 选择命中测试的开关，在它上面关掉才是既彻底又不伤输入的做法。

## 四、验证

无头 Chromium（390×844）实测：

| 检查项 | 结果 |
| --- | --- |
| `body` / `.page-tip` / `.empty-hint` / `.topbar__title` 的 computed `user-select` | `none` |
| `#todoInput`（textarea）、`#evTitle`（input）的 computed `user-select` | `text` |
| 在展示文字上派发 `contextmenu` | `defaultPrevented = true` |
| 在 `input` 上派发 `contextmenu` | `defaultPrevented = false`（放行系统菜单） |
| 在展示文字上派发 `selectstart` | `defaultPrevented = true` |
| 在 `textarea` 上派发 `selectstart` | `defaultPrevented = false` |
| 输入框聚焦并写入文本 | 正常（`activeElement` 命中、value 保持 `测试输入`） |
| 底部导航切页 | 正常（切到「专注」页成功） |
| 任务卡片长按 300ms | 仍进入拖拽（`is-press` → `.drag-ghost` → `is-dragging`，松手清理） |
| 点圆圈完成任务 / 点主体打开编辑 | 正常，完成还有「撤销」toast |
| `node tests/run.js` | **171 项断言全通过**（原 158 + 新增 13） |

## 五、使用约定（给后续开发）

- 新增展示组件：什么都不用做，默认就不可选中。
- 确实需要让用户复制的内容（如错误详情、恢复码、导出摘要）：给容器加 `class="selectable"`。
- 新增输入控件：用 `input` / `textarea` / `select` / `contenteditable`，自动放行；
  自定义富文本容器务必带 `contenteditable="true"`，否则会被判定为不可选中。
