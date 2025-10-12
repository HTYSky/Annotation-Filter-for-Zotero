# 插件功能完整分析 - 从安装到运行的全流程

## 📋 目录

1. [插件概览](#插件概览)
2. [安装阶段](#安装阶段)
3. [启动阶段](#启动阶段)
4. [运行时功能](#运行时功能)
5. [关闭阶段](#关闭阶段)
6. [完整操作时序图](#完整操作时序图)

---

## 插件概览

### 基本信息
- **插件名称**: Annotation Filter for Zotero
- **插件ID**: `annotationfilter@htysky.com`
- **目标版本**: Zotero 6.999 - 8.*
- **类型**: Bootstrap插件（支持热加载/卸载）
- **主要功能**: 在PDF阅读器的注释侧边栏中添加自定义筛选按钮

### 架构类型
```
Bootstrap插件架构
├── 无需重启即可安装/卸载
├── 自主管理生命周期
└── 事件驱动响应式设计
```

---

## 安装阶段

### 1. 文件解压与注册

当用户将 `.xpi` 文件拖入Zotero时：

```
Zotero → 解压XPI → 读取manifest.json → 注册插件
```

**manifest.json 关键配置**:
```json
{
  "manifest_version": 2,
  "name": "Annotation Filter for Zotero",
  "version": "1.0.0",
  "applications": {
    "zotero": {
      "id": "annotationfilter@htysky.com",
      "strict_min_version": "6.999",
      "strict_max_version": "8.*"
    }
  }
}
```

### 2. Bootstrap入口

Zotero调用 `addon/bootstrap.js` 中的生命周期函数：

```javascript
install(data, reason)  // 插件首次安装
   ↓
startup(data, reason)  // 插件启动
```

**bootstrap.js 做了什么**:
1. 注册Chrome URI: `chrome://annotationfilter/content/`
2. 加载主脚本: `content/scripts/annotationfilter.js` (编译后的产物)
3. 创建全局上下文: `ctx._globalThis`
4. 调用插件的 `onStartup()` 钩子

---

## 启动阶段

### Phase 1: 核心初始化 (0-1秒)

**文件**: `src/index.ts` → `src/addon.ts`

```typescript
// 创建插件实例
_globalThis.addon = new Addon();

// 注册到Zotero全局命名空间
Zotero.AnnotationFilter = addon;
```

**Addon类初始化数据**:
```typescript
{
  alive: true,              // 插件存活状态
  config: {...},            // package.json配置
  env: "production",        // 环境变量
  initialized: false,       // 初始化标志
  ztoolkit: ZToolkit,       // 工具集实例
  locale: {...},            // 多语言支持
  prefs: {...}              // 首选项管理
}
```

### Phase 2: 等待Zotero就绪 (1-3秒)

**文件**: `src/hooks.ts` - `onStartup()`

```typescript
await Promise.all([
  Zotero.initializationPromise,  // Zotero核心初始化
  Zotero.unlockPromise,          // 数据库解锁
  Zotero.uiReadyPromise,         // UI渲染完成
]);
```

### Phase 3: 功能模块注册 (3-5秒)

**核心功能注册顺序**:

```
1. initLocale()                              // 加载语言文件
   ├── 中文: addon/locale/zh-CN/*.ftl
   └── 英文: addon/locale/en-US/*.ftl

2. BasicExampleFactory.registerPrefs()      // 注册首选项面板
   └── 添加设置界面到 编辑→首选项→高级→插件

3. BasicExampleFactory.registerNotifier()   // 注册全局事件监听
   └── 监听: tab/item/file 事件

4. KeyExampleFactory.registerShortcuts()    // 注册快捷键
   ├── Shift+L: 放大
   └── Shift+S: 缩小

5. UIExampleFactory 注册UI组件
   ├── registerExtraColumn()                 // 文献列表额外列
   ├── registerExtraColumnWithCustomCell()   // 自定义单元格列
   ├── registerItemPaneCustomInfoRow()       // 条目详情额外行
   ├── registerItemPaneSection()             // 条目详情新区块
   └── registerReaderItemPaneSection()       // 阅读器侧边栏区块

6. ⭐ ReaderAnnotationFilterFactory.registerCustomFilterButton()
   └── **核心功能**: 注册PDF阅读器注释筛选按钮
```

### Phase 4: 主窗口加载 (同步进行)

**文件**: `src/hooks.ts` - `onMainWindowLoad(win)`

```typescript
// 为每个主窗口执行
Zotero.getMainWindows().forEach(win => {
  
  // 1. 创建窗口专用的ztoolkit实例
  addon.data.ztoolkit = createZToolkit();
  
  // 2. 加载FTL语言文件
  win.MozXULElement.insertFTLIfNeeded('annotationfilter-mainWindow.ftl');
  
  // 3. 显示启动进度窗口
  ProgressWindow
    .createLine({ text: "插件加载中", progress: 0 })
    .show();
  
  // 4. 注册窗口级UI组件
  UIExampleFactory.registerStyleSheet(win);           // 注入CSS
  UIExampleFactory.registerRightClickMenuItem();      // 右键菜单项
  UIExampleFactory.registerRightClickMenuPopup(win);  // 右键弹出菜单
  UIExampleFactory.registerWindowMenuWithSeparator(); // 窗口菜单
  
  // 5. 注册命令示例
  PromptExampleFactory.registerNormalCommandExample();
  PromptExampleFactory.registerAnonymousCommandExample(win);
  PromptExampleFactory.registerConditionalCommandExample();
  
  // 6. 更新进度: 100%
  ProgressWindow.changeLine({ progress: 100, text: "插件已就绪" });
  
  // 7. 5秒后自动关闭进度窗口
  ProgressWindow.startCloseTimer(5000);
});
```

**可见效果**:
```
Zotero右下角弹出通知:
┌─────────────────────────────┐
│ Annotation Filter for Zotero│
├─────────────────────────────┤
│ [30%] 插件加载中...          │
│ [100%] 插件已就绪 ✓          │
└─────────────────────────────┘
```

---

## 运行时功能

### 🎯 核心功能 1: PDF阅读器注释筛选按钮

**触发场景**:
- 用户打开任何PDF文件
- 用户重启Zotero（已打开PDF标签页）

#### 工作流程详解

**Step 1: 检测已打开的Reader标签页**

```typescript
// 文件: src/modules/readerAnnotationFilter.ts
ReaderAnnotationFilterFactory.registerCustomFilterButton()
  ↓
_processExistingReaderTabs()  // 处理已存在的标签页
```

**执行策略**: 多次重试机制
```
T+0ms    : 立即检查  (捕获已完全加载的Reader)
T+500ms  : 重试1     (捕获正在初始化的Reader)
T+1500ms : 重试2     (捕获慢速加载的Reader)
T+3000ms : 重试3     (最后兜底检查)
```

**API调用**:
```typescript
// 使用Zotero_Tabs内部API
const zoteroTabs = Zotero.getMainWindow()?.Zotero_Tabs;
const allTabs = zoteroTabs._tabs || [];

// 筛选Reader类型标签页
const readerTabs = allTabs.filter(tab => 
  tab.type === 'reader' || 
  tab.tab?.dataset?.type === 'reader'
);

// 为每个Reader启动观察器
readerTabs.forEach(tab => {
  _setupReaderObserver(tab.id);
});
```

**Step 2: 监听新打开的Reader标签页**

```typescript
_monitorReaderTabs()  // 注册Notifier监听器
```

**监听事件类型**:
```typescript
Zotero.Notifier.registerObserver({
  notify: (event, type, ids, extraData) => {
    if (type === "tab") {
      switch(event) {
        case "select":  // 用户选中标签页
        case "load":    // 标签页加载完成
          if (tabData.type === "reader" || 
              tabData.type === "reader-loading" ||
              tabData.type === "reader-unloaded") {
            // 延迟启动观察器
            setTimeout(() => {
              _setupReaderObserver(tabID);
            }, 100-500ms);
          }
          break;
        
        case "close":   // 标签页关闭
          _cleanupObserver(tabID);  // 清理资源
          break;
      }
    }
  }
}, ["tab"]);
```

**Step 3: 轮询检测注释侧边栏**

```typescript
_setupReaderObserver(tabID)  // 为特定Reader设置观察器
```

**轮询逻辑** (每500ms一次):
```typescript
setInterval(() => {
  // 1. 获取Reader实例
  const reader = Zotero.Reader.getByTabID(tabID);
  if (!reader) return; // 等待Reader对象创建
  
  // 2. 获取Reader的iframe窗口
  const iframeWindow = reader._iframeWindow;
  if (!iframeWindow) return; // 等待iframe加载
  
  // 3. 获取iframe文档
  const doc = iframeWindow.document;
  if (!doc) return; // 等待文档就绪
  
  // 4. 查找注释筛选容器 #selector
  const filterContainer = doc.querySelector("#selector");
  if (!filterContainer) return; // 等待筛选区域渲染
  
  // 5. 检查按钮是否已存在
  if (filterContainer.querySelector(".annotation-filter-test-button")) {
    clearInterval(intervalId); // 已存在,停止轮询
    return;
  }
  
  // 6. 注入按钮!
  _injectButton(doc, filterContainer, reader);
  clearInterval(intervalId); // 成功注入,停止轮询
  
}, 500);
```

**超时保护**: 20秒后自动停止轮询

**Step 4: 注入TEST按钮**

```typescript
_injectButton(doc, filterContainer, reader)
```

**注入流程**:

1. **检查首选项**:
```typescript
const showButton = getPref("showTestButton");
if (!showButton) return; // 用户在设置中禁用了按钮
```

2. **注入CSS样式**:
```typescript
_injectStyles(doc);  // 仅首次注入
```

CSS样式定义:
```css
.annotation-filter-test-button {
  appearance: none;
  flex-shrink: 0;
  border-radius: 4px;
  margin: 0 4px 4px 0;
  background-color: transparent;
  border: 1px solid var(--material-border20);
  padding: 2px 8px;
  font-size: 11px;
  color: var(--fill-secondary);
  cursor: pointer;
  transition: all 0.15s ease;
}

.annotation-filter-test-button:hover {
  background-color: var(--fill-quinary);
  border-color: var(--material-border40);
}

.annotation-filter-test-button:active,
.annotation-filter-test-button.active {
  background-color: var(--accent-blue);
  color: white;
  border-color: var(--accent-blue);
}
```

3. **创建按钮元素**:
```typescript
const testButton = doc.createElement("button");
testButton.className = "annotation-filter-test-button";
testButton.textContent = "TEST";
testButton.title = "自定义测试筛选按钮";
```

4. **绑定点击事件**:
```typescript
testButton.addEventListener("click", () => {
  // 显示成功通知
  new ztoolkit.ProgressWindow("Annotation Filter for Zotero")
    .createLine({
      text: "TEST 按钮已点击！",
      type: "success",
      progress: 100,
    })
    .show();
  
  // 日志记录
  ztoolkit.log("TEST filter button clicked in reader:", reader.itemID);
});
```

5. **插入到DOM**:
```typescript
// 插入到筛选容器最前面
filterContainer.insertBefore(testButton, filterContainer.firstChild);
```

**最终UI效果**:
```
PDF阅读器注释侧边栏顶部:
┌─────────────────────────────────┐
│ 注释 (23)                   ⚙️   │
├─────────────────────────────────┤
│ [TEST] [🟡] [🔵] [🟢] [#标签]   │  ← TEST按钮在这里!
├─────────────────────────────────┤
│ 📌 这是一条高亮注释...           │
│ 📝 这是一条笔记...               │
└─────────────────────────────────┘
```

#### 点击TEST按钮的效果

**用户操作**: 点击TEST按钮

**系统响应**:
1. 触发点击事件处理器
2. 在Zotero右下角显示通知:
```
┌─────────────────────────────────┐
│ Annotation Filter for Zotero    │
├─────────────────────────────────┤
│ ✓ TEST 按钮已点击！              │
└─────────────────────────────────┘
```
3. 在调试输出日志记录点击信息
4. 5秒后通知自动消失

**当前状态**: 
- ✅ 按钮成功注入
- ⚠️ 实际筛选功能尚未实现（这是模板示例）
- 💡 开发者可在此基础上实现真实的注释筛选逻辑

---

### 🔧 功能 2: 首选项设置面板

**访问路径**: `编辑` → `首选项` → `高级` → `Annotation Filter for Zotero`

**配置文件**: `addon/prefs.js`
```javascript
pref("enable", true);              // 启用插件
pref("input", "This is input");    // 示例输入
pref("showTestButton", true);      // 显示TEST按钮
```

**UI界面**: `addon/content/preferences.xhtml`

```
┌─────────────────────────────────────────┐
│ Annotation Filter for Zotero           │
├─────────────────────────────────────────┤
│ ☑ 开启                                  │
│ ☑ 在阅读器注释筛选区域显示 TEST 按钮     │
│                                         │
│ 输入: [This is input         ]         │
│                                         │
│ ┌─────────────────────────────────┐    │
│ │ 标题            │ 详情            │    │
│ ├─────────────────────────────────┤    │
│ │ (示例表格)                       │    │
│ └─────────────────────────────────┘    │
│                                         │
│ Annotation Filter for Zotero           │
│ Build 1.0.0 2025-10-12                 │
└─────────────────────────────────────────┘
```

**功能说明**:
- **开启**: 总开关（示例，当前未关联实际功能）
- **显示TEST按钮**: 控制是否在Reader中注入TEST按钮
- **输入**: 示例文本框（可作为用户配置扩展点）
- **表格**: 示例虚拟化表格（可存储筛选规则等）

---

### 📚 功能 3: 文献库额外列

**位置**: 主窗口文献列表

**注册代码**:
```typescript
UIExampleFactory.registerExtraColumn()
```

**效果**: 在文献列表中添加一个新列

```
文献列表视图:
┌────────┬──────────────┬─────┬─────────┬──────────┐
│ 标题   │ 创建者       │ 年份│ 插件列  │ 附件     │
├────────┼──────────────┼─────┼─────────┼──────────┤
│ Paper1 │ Zhang et al. │ 2024│ [示例]  │ 📎       │
│ Paper2 │ Li et al.    │ 2023│ [示例]  │ 📎📎     │
└────────┴──────────────┴─────┴─────────┴──────────┘
                                   ↑
                              插件添加的列
```

**用途**: 可显示自定义数据（注释数量、筛选标记等）

---

### 🎨 功能 4: 条目详情面板扩展

**位置**: 右侧条目详情面板

**注册代码**:
```typescript
UIExampleFactory.registerItemPaneSection()
UIExampleFactory.registerItemPaneCustomInfoRow()
```

**效果**: 在条目信息中添加新区块

```
条目详情面板:
┌─────────────────────────────────┐
│ 📄 信息                         │
│ 标题: Example Paper             │
│ 作者: Zhang, Li                 │
│ 年份: 2024                      │
│ ──────────────────────────      │
│ [插件自定义行]: Value            │  ← 新增行
│                                 │
│ 📦 插件模板区块                 │  ← 新增区块
│ (自定义内容区域)                 │
│                                 │
│ 📝 笔记                         │
│ ...                             │
└─────────────────────────────────┘
```

---

### ⌨️ 功能 5: 快捷键

**注册代码**:
```typescript
KeyExampleFactory.registerShortcuts()
```

**可用快捷键**:
| 快捷键      | 功能 | 说明                                             |
| ----------- | ---- | ------------------------------------------------ |
| `Shift + L` | 放大 | 示例快捷键（调用exampleShortcutLargerCallback）  |
| `Shift + S` | 缩小 | 示例快捷键（调用exampleShortcutSmallerCallback） |

**提示**: 插件启动时会显示通知 "Example Shortcuts: Alt+L/S/C"

---

### 🖱️ 功能 6: 右键菜单

**注册代码**:
```typescript
UIExampleFactory.registerRightClickMenuItem()
UIExampleFactory.registerRightClickMenuPopup(win)
```

**效果**: 在文献列表右键菜单中添加项目

```
右键菜单:
┌────────────────────────────┐
│ 添加到收藏                  │
│ 移动到废纸篓                │
│ ─────────────────────      │
│ 插件模板: 帮助工具样例  →   │  ← 新增菜单项
│   └─ 插件模板: 弹出菜单     │  ← 子菜单
│   └─ 插件模板: 子菜单       │
└────────────────────────────┘
```

---

### 📋 功能 7: 窗口顶部菜单

**注册代码**:
```typescript
UIExampleFactory.registerWindowMenuWithSeparator()
```

**效果**: 在窗口菜单栏添加菜单项

```
菜单栏:
文件  编辑  视图  前往  工具  窗口  帮助
                              ↓
┌────────────────────────────────┐
│ 最小化                          │
│ 缩放                            │
│ ──────────────────────────     │
│ 插件模板: 文件菜单               │  ← 新增
└────────────────────────────────┘
```

---

### 📊 功能 8: 阅读器侧边栏区块

**注册代码**:
```typescript
UIExampleFactory.registerReaderItemPaneSection()
```

**位置**: PDF阅读器右侧条目信息面板

**效果**:
```
阅读器侧边栏:
┌─────────────────────────────────┐
│ 📄 条目信息                     │
│ ...                             │
│                                 │
│ 📦 阅读器标签                   │  ← 插件添加
│ (自定义内容)                     │
│                                 │
│ 📝 笔记                         │
│ ...                             │
└─────────────────────────────────┘
```

---

### 🔔 功能 9: 事件通知系统

**注册代码**:
```typescript
BasicExampleFactory.registerNotifier()
```

**监听的事件**:
```typescript
Zotero.Notifier.registerObserver(callback, [
  "tab",   // 标签页事件: 打开/关闭/切换
  "item",  // 条目事件: 添加/修改/删除
  "file"   // 文件事件: 附件操作
]);
```

**触发回调**:
```typescript
hooks.onNotify(event, type, ids, extraData)
```

**示例行为**: 当选中Reader标签页时，显示通知 "Open Tab Detected!"

---

### 🎨 功能 10: 全局样式注入

**注册代码**:
```typescript
UIExampleFactory.registerStyleSheet(win)
```

**作用**: 注入插件的CSS样式文件到主窗口

**文件位置**: 
- `addon/content/zoteroPane.css` (主界面样式)
- `addon/content/readerAnnotationFilter.css` (阅读器样式)

---

### 💬 功能 11: 命令提示示例

**注册代码**:
```typescript
PromptExampleFactory.registerNormalCommandExample()
PromptExampleFactory.registerAnonymousCommandExample(win)
PromptExampleFactory.registerConditionalCommandExample()
```

**功能**: 演示如何在Zotero中注册和使用命令系统（用于搜索栏、快速启动等）

---

## 关闭阶段

### 用户关闭Zotero或禁用插件时

**触发顺序**:

```
用户操作 (关闭Zotero / 禁用插件)
    ↓
bootstrap.js: shutdown(data, reason)
    ↓
hooks.ts: onShutdown()
```

### 清理操作详解

**文件**: `src/hooks.ts` - `onShutdown()`

```typescript
function onShutdown() {
  // 1. 注销所有注册的UI组件和事件监听器
  ztoolkit.unregisterAll();
  
  // 2. 关闭插件对话框窗口（如果有）
  addon.data.dialog?.window?.close();
  
  // 3. ⭐ 清理Reader注释筛选按钮
  ReaderAnnotationFilterFactory.unregisterCustomFilterButton();
  
  // 4. 标记插件为非存活状态
  addon.data.alive = false;
  
  // 5. 从Zotero全局命名空间删除插件实例
  delete Zotero.AnnotationFilter;
}
```

### 详细清理流程

#### 1. `ztoolkit.unregisterAll()`

清理所有通过ztoolkit注册的资源:
- 移除注入的CSS样式表
- 注销快捷键监听器
- 移除额外的UI列
- 注销右键菜单项
- 移除窗口菜单项
- 注销命令提示
- 清理ItemPane和ReaderPane的自定义区块

#### 2. `ReaderAnnotationFilterFactory.unregisterCustomFilterButton()`

**文件**: `src/modules/readerAnnotationFilter.ts`

```typescript
static unregisterCustomFilterButton() {
  // 1. 清理所有轮询定时器
  _observerIntervals.forEach((intervalId, tabID) => {
    clearInterval(intervalId);
    ztoolkit.log(`Cleared interval for tab ${tabID}`);
  });
  _observerIntervals.clear();
  
  // 2. 清理开始时间记录
  _observerStartTimes.clear();
  
  // 3. 注销Zotero Notifier监听器
  if (_notifierID) {
    Zotero.Notifier.unregisterObserver(_notifierID);
    _notifierID = null;
  }
  
  // 4. 清理调试日志追踪
  _debugLogged.clear();
}
```

**清理效果**:
- ✅ 停止所有Reader标签页的轮询检测
- ✅ 注销标签页事件监听
- ✅ 释放所有定时器资源
- ⚠️ 已注入的TEST按钮保留在DOM中（直到Reader标签页关闭）

#### 3. Chrome资源清理

**文件**: `addon/bootstrap.js`

```javascript
if (chromeHandle) {
  chromeHandle.destruct();  // 注销Chrome URI注册
  chromeHandle = null;
}
```

**效果**: `chrome://annotationfilter/content/` URI变为不可用

---

## 完整操作时序图

### 从安装到卸载的完整生命周期

```mermaid
sequenceDiagram
    participant User as 用户
    participant Zotero as Zotero主程序
    participant Bootstrap as bootstrap.js
    participant Hooks as hooks.ts
    participant Filter as ReaderAnnotationFilter
    participant Reader as PDF阅读器

    %% 安装阶段
    User->>Zotero: 拖入XPI文件
    Zotero->>Bootstrap: install()
    Zotero->>Bootstrap: startup()
    Bootstrap->>Hooks: onStartup()
    
    %% 启动阶段
    Note over Hooks: 等待Zotero就绪 (1-3s)
    Hooks->>Hooks: initLocale()
    Hooks->>Hooks: registerPrefs()
    Hooks->>Hooks: registerNotifier()
    Hooks->>Hooks: registerUI组件
    Hooks->>Filter: registerCustomFilterButton()
    
    %% Reader注册
    Filter->>Filter: _processExistingReaderTabs()
    Note over Filter: 检查已打开的Reader (立即+3次重试)
    Filter->>Filter: _monitorReaderTabs()
    Note over Filter: 注册Notifier监听器
    
    %% 主窗口加载
    Hooks->>Hooks: onMainWindowLoad()
    Note over Hooks: 显示"插件加载中"通知
    Hooks->>Hooks: 注册窗口级UI
    Note over Hooks: 显示"插件已就绪"通知
    
    %% 用户打开PDF
    User->>Zotero: 打开PDF
    Zotero->>Filter: Notifier.notify("select", "tab")
    Filter->>Filter: _setupReaderObserver(tabID)
    
    loop 每500ms轮询
        Filter->>Reader: 检查iframe和#selector
        Reader-->>Filter: 未就绪 / 已就绪
    end
    
    Filter->>Reader: _injectButton()
    Note over Reader: TEST按钮注入成功!
    
    %% 用户点击按钮
    User->>Reader: 点击TEST按钮
    Reader->>Filter: click事件
    Filter->>Zotero: 显示通知"TEST按钮已点击"
    
    %% 用户关闭PDF
    User->>Zotero: 关闭PDF标签页
    Zotero->>Filter: Notifier.notify("close", "tab")
    Filter->>Filter: _cleanupObserver(tabID)
    Note over Filter: 清理定时器和资源
    
    %% 卸载阶段
    User->>Zotero: 禁用插件 / 退出Zotero
    Zotero->>Bootstrap: shutdown()
    Bootstrap->>Hooks: onShutdown()
    Hooks->>Filter: unregisterCustomFilterButton()
    Note over Filter: 清理所有观察器和监听器
    Hooks->>Hooks: ztoolkit.unregisterAll()
    Note over Hooks: 清理所有UI组件
    Hooks->>Hooks: delete Zotero.AnnotationFilter
    Bootstrap->>Bootstrap: chromeHandle.destruct()
    Note over Bootstrap: 注销Chrome URI
```

### 关键时间点

| 时间     | 事件                | 说明                           |
| -------- | ------------------- | ------------------------------ |
| T+0s     | 安装XPI             | Zotero解压并注册插件           |
| T+0.1s   | bootstrap.startup() | 加载主脚本                     |
| T+0.2s   | Addon实例创建       | 初始化插件数据结构             |
| T+1s     | 等待Zotero就绪      | 等待数据库和UI初始化           |
| T+3s     | 注册核心功能        | 注册Notifier、UI、快捷键等     |
| T+3.5s   | 注册Reader按钮      | 开始检测和监听Reader标签页     |
| T+5s     | 显示"插件已就绪"    | 启动完成通知（5秒后自动关闭）  |
| T+?      | 用户打开PDF         | 检测到Reader标签页             |
| T+?+0.5s | 开始轮询            | 每500ms检查#selector元素       |
| T+?+2s   | 注入按钮            | TEST按钮成功插入DOM            |
| 卸载时   | 清理资源            | 注销监听器、清理定时器、移除UI |

---

## 技术架构总结

### 设计模式

```
1. Bootstrap模式
   └── 支持热加载/卸载，无需重启Zotero

2. Factory模式
   ├── BasicExampleFactory (基础功能工厂)
   ├── UIExampleFactory (UI组件工厂)
   ├── KeyExampleFactory (快捷键工厂)
   ├── PromptExampleFactory (命令提示工厂)
   ├── HelperExampleFactory (辅助工具工厂)
   └── ReaderAnnotationFilterFactory (核心功能工厂)

3. Observer模式
   ├── Zotero.Notifier (监听Zotero事件)
   └── setInterval (轮询DOM状态)

4. Hook模式
   ├── onStartup (启动钩子)
   ├── onShutdown (关闭钩子)
   ├── onMainWindowLoad (窗口加载钩子)
   ├── onMainWindowUnload (窗口卸载钩子)
   ├── onNotify (事件通知钩子)
   ├── onPrefsEvent (首选项事件钩子)
   ├── onShortcuts (快捷键钩子)
   └── onDialogEvents (对话框事件钩子)
```

### 关键技术点

| 技术                     | 用途       | 说明                          |
| ------------------------ | ---------- | ----------------------------- |
| **Zotero.Notifier**      | 事件监听   | 监听tab/item/file等事件       |
| **Zotero_Tabs API**      | 标签页管理 | 访问和管理Reader标签页        |
| **Reader._iframeWindow** | DOM访问    | 获取PDF阅读器的iframe文档     |
| **ztoolkit**             | 工具库     | 提供UI、日志、快捷键等工具    |
| **FTL本地化**            | 多语言     | Fluent格式的语言文件          |
| **XUL/HTML混合**         | UI构建     | XUL界面+HTML元素              |
| **CSS变量**              | 主题适配   | 使用Zotero的CSS变量保持一致性 |
| **setInterval轮询**      | 状态检测   | 异步等待DOM元素就绪           |
| **Promise.all**          | 并发等待   | 同时等待多个初始化完成        |

---

## 用户可见的所有操作总结

### 启动时

1. ✅ 右下角显示通知："插件加载中" → "插件已就绪"
2. ✅ 编辑→首选项中新增插件配置面板
3. ✅ 文献列表新增自定义列
4. ✅ 右键菜单新增插件菜单项
5. ✅ 窗口菜单新增插件菜单项
6. ✅ 条目详情面板新增自定义区块和信息行

### PDF阅读时

7. ✅ 注释侧边栏顶部出现 `[TEST]` 按钮
8. ✅ 点击TEST按钮显示通知："TEST按钮已点击！"

### 任何时候

9. ✅ 快捷键 Shift+L / Shift+S 触发示例功能
10. ✅ 选中Reader标签页时显示通知："Open Tab Detected!"

### 关闭时

11. ✅ 所有UI组件和菜单项被移除
12. ✅ 停止所有后台轮询和监听

---

## 扩展建议

当前插件是一个功能完整的模板，实际的注释筛选功能可以在此基础上实现：

### 可实现的功能示例

1. **按颜色筛选**: 点击TEST按钮时，根据高亮颜色过滤注释
2. **按关键词筛选**: 输入关键词，只显示包含该词的注释
3. **按标签筛选**: 根据注释标签分类显示
4. **批量操作**: 全选、导出、删除筛选出的注释
5. **自定义筛选规则**: 支持正则表达式、日期范围等高级筛选

### 实现方式

修改 `_handleTestButtonClick()` 方法:
```typescript
private static _handleTestButtonClick(reader: any) {
  // 获取当前Reader的所有注释
  const annotations = reader._item.getAnnotations();
  
  // 应用筛选逻辑
  const filtered = annotations.filter(annotation => {
    // 你的筛选条件
    return annotation.annotationColor === "yellow";
  });
  
  // 更新UI显示筛选结果
  // ... 实现筛选逻辑
}
```

---

## 文档版本

- **版本**: 1.0
- **日期**: 2025年10月12日
- **作者**: HTYSky
- **项目**: https://github.com/HTYSky/Annotation-Filter-for-Zotero
