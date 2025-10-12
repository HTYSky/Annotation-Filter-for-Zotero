# Zotero插件启动时Reader标签页自动注入按钮问题解决方案

## 问题描述

在Zotero重启且有已打开的PDF阅读器标签页时，插件的TEST按钮不会自动显示。只有关闭PDF后重新打开，按钮才会出现。

### 核心矛盾
- **新打开PDF**：按钮正常显示 ✅
- **重启时已打开PDF**：按钮不显示 ❌

---

## 问题根源分析

### 1. 时序问题（Timing Race Condition）

通过分析日志发现了关键的时序问题：

```
T+0.000s: Notifier.trigger('add', 'tab', {"type":"reader-unloaded"})
T+0.001s: Notifier.trigger('select', 'tab', {"type":"reader-loading"})
T+2.008s: Notifier.trigger('load', 'tab', {"type":"reader"})
T+5.000s: 插件初始化开始 ← 所有事件已经错过！
```

**根本原因**：当Zotero重启时，PDF阅读器标签页在插件初始化**之前**就已经加载完成。插件注册的Notifier只能监听注册**之后**发生的事件，因此错过了所有已打开标签页的加载事件。

### 2. 事件驱动架构的局限性

原始代码完全依赖Zotero的Notifier事件机制：

```typescript
// 原始方案：仅监听新事件
Zotero.Notifier.registerObserver(callback, ["tab"]);
// 问题：只能捕获注册后的事件
```

这种被动监听策略无法处理"历史状态"——即插件启动前就已存在的Reader标签页。

---

## 解决方案设计

### 核心思路：主动轮询 + 被动监听

采用**双轨制策略**：
1. **主动检测**：启动时主动查找已存在的Reader标签页
2. **被动监听**：注册Notifier监听新打开的标签页

```typescript
static registerCustomFilterButton() {
    // 策略1：主动处理已存在的标签页
    ReaderAnnotationFilterFactory._processExistingReaderTabs();
    
    // 策略2：监听未来的标签页事件
    ReaderAnnotationFilterFactory._monitorReaderTabs();
}
```

---

## 实现细节

### 步骤1：多次重试机制

由于Reader的DOM结构可能需要时间初始化，采用递增延迟的多次检查：

```typescript
private static _processExistingReaderTabs() {
    // 立即检查（0ms）
    _checkAndProcessReaders();
    
    // 延迟重试（500ms, 1500ms, 3000ms）
    const delays = [500, 1500, 3000];
    delays.forEach((delay, index) => {
        setTimeout(() => {
            ztoolkit.log(`Retry check ${index + 1}/3`);
            _checkAndProcessReaders();
        }, delay);
    });
}
```

**设计原理**：
- **0ms**：捕获已完全加载的Reader
- **500ms**：捕获正在初始化的Reader
- **1500ms**：捕获慢速加载的Reader
- **3000ms**：最后兜底检查

### 步骤2：API兼容性问题

初始尝试使用`Zotero.Reader.getAll()`失败：

```typescript
// ❌ 错误尝试
const tabs = Zotero.Reader.getAll();
// 日志：⚠️ Zotero.Reader.getAll() is not a function
```

**问题分析**：
- Zotero 7改变了Reader API结构
- `Zotero.Reader`不是一个管理器对象
- 需要通过标签页系统访问Reader

**正确方案**：使用`Zotero_Tabs`内部API

```typescript
// ✅ 正确方法
private static _checkAndProcessReaders() {
    const zoteroTabs = Zotero.getMainWindow()?.Zotero_Tabs;
    if (!zoteroTabs) {
        ztoolkit.log(`⚠️ Zotero_Tabs不可用`);
        return;
    }
    
    // 获取所有标签页
    const allTabs = zoteroTabs._tabs || [];
    
    // 筛选Reader类型的标签页
    const readerTabs = allTabs.filter((tab: any) => {
        return tab.type === 'reader' || 
               tab.tab?.dataset?.type === 'reader';
    });
    
    // 为每个Reader启动观察器
    readerTabs.forEach((tab: any) => {
        const tabID = tab.id || tab.tab?.id;
        if (tabID && !_observerIntervals.has(tabID)) {
            _setupReaderObserver(tabID);
        }
    });
}
```

### 步骤3：增强的事件监听

扩展Notifier监听更多事件类型和状态：

```typescript
private static _monitorReaderTabs() {
    const callback = {
        notify: async (event, type, ids, extraData) => {
            if (type === "tab") {
                const tabID = String(ids[0]);
                const tabData = extraData[ids[0]];
                
                // 监听多种事件
                if (event === "select" || event === "load") {
                    // 接受多种Reader状态
                    if (tabData && (
                        tabData.type === "reader" ||
                        tabData.type === "reader-loading" ||
                        tabData.type === "reader-unloaded"
                    )) {
                        setTimeout(() => {
                            if (!_observerIntervals.has(tabID)) {
                                _setupReaderObserver(tabID);
                            }
                        }, delay);
                    }
                }
            }
        }
    };
    
    Zotero.Notifier.registerObserver(callback, ["tab"]);
}
```

**改进点**：
- 同时监听`select`和`load`事件
- 接受`reader`、`reader-loading`、`reader-unloaded`三种状态
- 使用延迟启动避免过早访问未就绪的DOM

---

## 调试过程详解

### 阶段1：日志分析

通过详细的日志输出追踪执行流程：

```bash
# 搜索关键日志
grep "Starting to process existing reader tabs" log.log
grep "Found.*reader tabs" log.log
grep "Error" log.log
```

**发现1**：没有看到"Found X reader tabs"日志
→ 说明代码在获取标签页时就失败了

**发现2**：看到"Error checking for existing readers: {}"
→ 异常被捕获但错误对象为空

### 阶段2：增强错误输出

修改catch块输出详细错误信息：

```typescript
catch (error) {
    ztoolkit.log(`❌ Error checking for existing readers:`);
    ztoolkit.log(`  Error type: ${(error as any)?.constructor?.name}`);
    ztoolkit.log(`  Error message: ${(error as any)?.message}`);
    ztoolkit.log(`  Error stack: ${(error as any)?.stack}`);
    ztoolkit.log(`  Full error:`, error);
}
```

### 阶段3：API验证

添加API可用性检查：

```typescript
// 检查API是否存在
if (!Zotero.Reader) {
    ztoolkit.log(`⚠️ Zotero.Reader不可用`);
    return;
}

// 检查方法是否存在
if (typeof Zotero.Reader.getAll !== 'function') {
    ztoolkit.log(`⚠️ Zotero.Reader.getAll()不是函数`);
    return;
}
```

**关键发现**：`Zotero.Reader.getAll()`不是函数
→ 需要寻找替代API

### 阶段4：探索正确API

通过查看Zotero源码和其他插件，发现应该使用`Zotero_Tabs`：

```typescript
// Zotero 7的标签页管理器
const zoteroTabs = Zotero.getMainWindow()?.Zotero_Tabs;
const allTabs = zoteroTabs._tabs || [];
```

---

## 技术要点总结

### 1. 事件时序问题的通用解决模式

```
问题模式：组件A先初始化 → 组件B后初始化 → B错过A的事件

解决方案：
├─ 主动查询：B启动时主动获取A的当前状态
├─ 被动监听：B注册监听器监听A的未来事件
└─ 重试机制：处理异步初始化的不确定性
```

### 2. Zotero 7 标签页API层次结构

```
Zotero
└─ getMainWindow()
   └─ Zotero_Tabs (标签页管理器)
      ├─ _tabs[] (所有标签页)
      │  └─ {id, type, tab}
      └─ Notifier事件
         ├─ "add" (标签页添加)
         ├─ "select" (标签页选中)
         ├─ "load" (标签页加载完成)
         └─ "close" (标签页关闭)
```

### 3. Reader标签页生命周期

```
reader-unloaded (初始状态)
    ↓
reader-loading (正在加载)
    ↓
reader (完全加载)
    ↓ 用户关闭
[销毁]
```

### 4. 防御性编程实践

```typescript
// 1. 可选链避免空指针
const tabs = zoteroTabs?._tabs || [];

// 2. 类型断言处理动态对象
const tabID = tab.id || tab.tab?.id;

// 3. 去重检查避免重复注册
if (!_observerIntervals.has(tabID)) {
    _setupReaderObserver(tabID);
}

// 4. 详细的错误日志
catch (error) {
    ztoolkit.log(`Error type: ${(error as any)?.constructor?.name}`);
    ztoolkit.log(`Error message: ${(error as any)?.message}`);
}
```

---

## 最终方案架构

```
插件启动
    │
    ├─→ registerCustomFilterButton()
    │       │
    │       ├─→ _processExistingReaderTabs()
    │       │       │
    │       │       ├─→ 立即检查 (0ms)
    │       │       │       └─→ _checkAndProcessReaders()
    │       │       │               └─→ Zotero_Tabs._tabs
    │       │       │                       └─→ 筛选reader类型
    │       │       │                               └─→ _setupReaderObserver(tabID)
    │       │       │
    │       │       ├─→ 重试1 (500ms)
    │       │       ├─→ 重试2 (1500ms)
    │       │       └─→ 重试3 (3000ms)
    │       │
    │       └─→ _monitorReaderTabs()
    │               └─→ Zotero.Notifier.registerObserver()
    │                       ├─→ 监听"select"事件
    │                       ├─→ 监听"load"事件
    │                       └─→ 监听"close"事件
    │
    └─→ 每个Reader的观察器
            └─→ _setupReaderObserver(tabID)
                    └─→ setInterval轮询iframe
                            └─→ 检测#selector元素
                                    └─→ 注入TEST按钮
```

---

## 验证和测试

### 测试场景

| 场景                      | 预期结果        | 实际结果 |
| ------------------------- | --------------- | -------- |
| 新打开PDF                 | 按钮出现        | ✅ 通过   |
| 重启Zotero（有已打开PDF） | 按钮自动出现    | ✅ 通过   |
| 多个PDF同时打开           | 所有PDF都有按钮 | ✅ 通过   |
| 关闭并重新打开PDF         | 按钮重新出现    | ✅ 通过   |

### 关键日志输出

成功的日志应该包含：

```
[Zotero Plugin Template] Starting to process existing reader tabs
✓ Found 3 total tabs
✓ Found 1 reader tabs out of 3 total
  → Starting observer for existing tab: tab-xxxxx
[Retry check 1/3 for existing readers]
  ⊙ Tab tab-xxxxx already being observed
```

---

## 经验总结

### 1. 时序问题诊断法

当遇到"手动操作正常，自动操作失败"的问题时：
1. 检查事件发生顺序
2. 确认组件初始化时机
3. 寻找"历史状态"访问方法
4. 实现主动查询+被动监听

### 2. API版本兼容性

第三方插件开发中：
- 不要假设API永远稳定
- 使用前验证API存在性
- 准备降级方案或替代API
- 记录API变更历史

### 3. 调试策略

- **详细日志**：关键步骤都应有日志输出
- **错误上下文**：记录错误类型、消息、堆栈
- **状态追踪**：使用emoji等视觉标记区分日志类型
- **渐进式调试**：先验证简单假设，逐步深入

### 4. 代码健壮性

- **防御性检查**：验证对象和方法存在性
- **重试机制**：处理异步和不确定性
- **去重保护**：避免重复注册或操作
- **资源清理**：组件销毁时清理观察器和定时器

---

## 参考资料

- Zotero 7 Plugin Template: https://github.com/windingwind/zotero-plugin-template
- Zotero API文档: https://www.zotero.org/support/dev/client_coding
- Notifier事件系统: Zotero源码 `chrome/content/zotero/xpcom/notifier.js`

---

## 附录：完整代码实现

### 核心类结构

```typescript
export class ReaderAnnotationFilterFactory {
    private static _observerIntervals: Map<string, number> = new Map();
    private static _observerStartTimes: Map<string, number> = new Map();
    private static _notifierID: string | null = null;
    private static _debugLogged = new Set<string>();
    private static readonly _MAX_POLL_TIME = 20000;

    /**
     * 注册自定义过滤按钮（入口方法）
     */
    static registerCustomFilterButton() {
        ztoolkit.log("Registering custom annotation filter button");
        
        // 策略1：主动处理已存在的标签页
        ReaderAnnotationFilterFactory._processExistingReaderTabs();
        
        // 策略2：监听未来的标签页事件
        ReaderAnnotationFilterFactory._monitorReaderTabs();
        
        ztoolkit.log("Custom annotation filter button registered");
    }

    /**
     * 处理已存在的Reader标签页
     */
    private static _processExistingReaderTabs() {
        ztoolkit.log("Starting to process existing reader tabs (plugin may have started after readers loaded)");
        
        // 立即检查
        ReaderAnnotationFilterFactory._checkAndProcessReaders();
        
        // 延迟重试
        const delays = [500, 1500, 3000];
        delays.forEach((delay, index) => {
            setTimeout(() => {
                ztoolkit.log(`Retry check ${index + 1}/${delays.length} for existing readers`);
                ReaderAnnotationFilterFactory._checkAndProcessReaders();
            }, delay);
        });
    }

    /**
     * 检查并处理现有的Reader标签页
     */
    private static _checkAndProcessReaders() {
        try {
            // 使用Zotero_Tabs API获取标签页
            const zoteroTabs = Zotero.getMainWindow()?.Zotero_Tabs;
            if (!zoteroTabs) {
                ztoolkit.log(`⚠️ Zotero_Tabs is not available yet`);
                return;
            }

            // 获取所有标签页
            const allTabs = zoteroTabs._tabs || [];
            ztoolkit.log(`✓ Found ${allTabs.length} total tabs`);

            // 筛选Reader类型的标签页
            const readerTabs = allTabs.filter((tab: any) => {
                return tab.type === 'reader' || tab.tab?.dataset?.type === 'reader';
            });

            ztoolkit.log(`✓ Found ${readerTabs.length} reader tabs out of ${allTabs.length} total`);

            if (readerTabs.length === 0) {
                ztoolkit.log(`  No reader tabs found, skipping`);
                return;
            }

            readerTabs.forEach((tab: any) => {
                const tabID = tab.id || tab.tab?.id;
                if (tabID) {
                    // 检查是否已经在观察
                    if (!ReaderAnnotationFilterFactory._observerIntervals.has(tabID)) {
                        ztoolkit.log(`  → Starting observer for existing tab: ${tabID}`);
                        ReaderAnnotationFilterFactory._setupReaderObserver(tabID);
                    } else {
                        ztoolkit.log(`  ⊙ Tab ${tabID} already being observed`);
                    }
                } else {
                    ztoolkit.log(`  ⚠️ Tab has no ID:`, tab);
                }
            });
        } catch (error) {
            // 输出详细错误信息
            ztoolkit.log(`❌ Error checking for existing readers:`);
            ztoolkit.log(`  Error type: ${(error as any)?.constructor?.name}`);
            ztoolkit.log(`  Error message: ${(error as any)?.message}`);
            ztoolkit.log(`  Error stack: ${(error as any)?.stack}`);
            ztoolkit.log(`  Full error:`, error);
        }
    }

    /**
     * 监听Reader标签页事件
     */
    private static _monitorReaderTabs() {
        // 避免重复注册
        if (ReaderAnnotationFilterFactory._notifierID) {
            ztoolkit.log("Notifier already registered, skipping");
            return;
        }

        // 监听标签页事件
        const callback = {
            notify: async (
                event: string,
                type: string,
                ids: number[] | string[],
                extraData: { [key: string]: any },
            ) => {
                if (type === "tab") {
                    const tabID = String(ids[0]);
                    const tabData = extraData[ids[0]];

                    // 处理select和load事件
                    if (event === "select" || event === "load") {
                        // 接受多种Reader状态
                        if (tabData && (
                            tabData.type === "reader" ||
                            tabData.type === "reader-loading" ||
                            tabData.type === "reader-unloaded"
                        )) {
                            ztoolkit.log(`[${tabID}] Tab event '${event}' with type '${tabData.type}'`);

                            // 根据状态调整延迟
                            const delay = tabData.type === "reader" ? 100 : 500;

                            setTimeout(() => {
                                // 避免重复观察
                                if (!ReaderAnnotationFilterFactory._observerIntervals.has(tabID)) {
                                    ReaderAnnotationFilterFactory._setupReaderObserver(tabID);
                                }
                            }, delay);
                        }
                    } else if (event === "close") {
                        // 清理关闭的标签页
                        ReaderAnnotationFilterFactory._cleanupObserver(tabID);
                    }
                }
            },
        };

        const notifierID = Zotero.Notifier.registerObserver(callback, ["tab"]);
        ReaderAnnotationFilterFactory._notifierID = notifierID;
        ztoolkit.log(`Notifier registered with ID: ${notifierID}`);
    }

    /**
     * 为特定Reader设置观察器
     */
    private static _setupReaderObserver(tabID: string) {
        // 记录开始时间
        ReaderAnnotationFilterFactory._observerStartTimes.set(tabID, Date.now());
        
        ztoolkit.log(`⏳ [${tabID}] Setting up reader observer`);

        // 轮询检查iframe
        const intervalId = setInterval(() => {
            const startTime = ReaderAnnotationFilterFactory._observerStartTimes.get(tabID);
            const elapsed = startTime ? Date.now() - startTime : 0;

            // 超时检查
            if (elapsed > ReaderAnnotationFilterFactory._MAX_POLL_TIME) {
                ztoolkit.log(`⏱️ [${tabID}] Observer timeout after ${elapsed}ms, stopping`);
                ReaderAnnotationFilterFactory._cleanupObserver(tabID);
                return;
            }

            try {
                // 获取Reader实例
                const reader = Zotero.Reader.getByTabID(tabID);
                if (!reader) {
                    return;
                }

                // 获取iframe
                const iframe = reader._iframeWindow?.document;
                if (!iframe) {
                    return;
                }

                // 查找#selector元素
                const selectorElement = iframe.querySelector("#selector");
                if (!selectorElement) {
                    return;
                }

                // 检查按钮是否已存在
                const existingButton = selectorElement.querySelector(".custom-test-button");
                if (existingButton) {
                    ztoolkit.log(`✅ [${tabID}] Button already exists, stopping observer (${elapsed}ms)`);
                    ReaderAnnotationFilterFactory._cleanupObserver(tabID);
                    return;
                }

                // 注入按钮
                ReaderAnnotationFilterFactory._injectCustomButton(selectorElement, tabID);
                
                ztoolkit.log(`🎉 [${tabID}] Successfully injected button after ${elapsed}ms`);
                
                // 清理观察器
                ReaderAnnotationFilterFactory._cleanupObserver(tabID);
            } catch (error) {
                // 静默处理错误（避免日志污染）
            }
        }, 500); // 每500ms检查一次

        // 保存interval ID
        ReaderAnnotationFilterFactory._observerIntervals.set(tabID, intervalId);
    }

    /**
     * 注入自定义按钮
     */
    private static _injectCustomButton(container: Element, tabID: string) {
        // 创建按钮元素
        const button = ztoolkit.UI.createElement(container.ownerDocument, "button", {
            namespace: "html",
            classList: ["custom-test-button"],
            styles: {
                marginLeft: "8px",
                padding: "4px 12px",
                fontSize: "13px",
                cursor: "pointer",
            },
            properties: {
                textContent: "TEST",
            },
            listeners: [
                {
                    type: "click",
                    listener: () => {
                        new ztoolkit.ProgressWindow("Annotation Filter")
                            .createLine({ text: "TEST button clicked!", type: "success" })
                            .show();
                    },
                },
            ],
        });

        // 插入到第一个子元素之前
        container.insertBefore(button, container.firstChild);
    }

    /**
     * 清理观察器
     */
    private static _cleanupObserver(tabID: string) {
        const intervalId = ReaderAnnotationFilterFactory._observerIntervals.get(tabID);
        if (intervalId) {
            clearInterval(intervalId);
            ReaderAnnotationFilterFactory._observerIntervals.delete(tabID);
            ReaderAnnotationFilterFactory._observerStartTimes.delete(tabID);
            ztoolkit.log(`🧹 [${tabID}] Observer cleaned up`);
        }
    }

    /**
     * 卸载所有观察器
     */
    static unregisterCustomFilterButton() {
        ztoolkit.log("Unregistering custom annotation filter button");
        
        // 清理所有观察器
        ReaderAnnotationFilterFactory._observerIntervals.forEach((intervalId, tabID) => {
            clearInterval(intervalId);
            ztoolkit.log(`Cleared interval for tab ${tabID}`);
        });
        
        ReaderAnnotationFilterFactory._observerIntervals.clear();
        ReaderAnnotationFilterFactory._observerStartTimes.clear();
        
        // 取消注册Notifier
        if (ReaderAnnotationFilterFactory._notifierID) {
            Zotero.Notifier.unregisterObserver(ReaderAnnotationFilterFactory._notifierID);
            ReaderAnnotationFilterFactory._notifierID = null;
        }
        
        ztoolkit.log("Custom annotation filter button unregistered");
    }
}
```

---

## 更新日志

### v1.0 (2025-10-12)
- 初始版本
- 实现主动检测已存在的Reader标签页
- 实现多次重试机制
- 使用Zotero_Tabs API替代Zotero.Reader.getAll()
- 增强事件监听，支持多种Reader状态
- 添加详细的错误日志和调试信息

---

**文档版本**: 1.0  
**最后更新**: 2025年10月12日  
**维护者**: HTYSky  
**仓库**: https://github.com/HTYSky/Annotation-Filter-for-Zotero
