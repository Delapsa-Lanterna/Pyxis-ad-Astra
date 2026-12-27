# 应用设置与主题

## 定义

应用设置与主题模块管理工具设置、主题和各窗口的设置一致性。

## 参考

### 拥有

- `src-tauri/src/commands/app_settings.rs`：默认设置读取与字体目录 command。
- `src-tauri/src/services/app_settings.rs`：正式快照、revision、串行写盘、目录回调结果接纳及装配传入的运行参数提交动作。
- `src-tauri/src/services/app_settings/`：系统字体枚举及设置所属依赖。
- `src/app/components/SettingsPage.vue`：设置页组件，消费全局历史限制、日志留存与 accent 预设。
- `src/app/composables/settings/use-settings-view-model.ts`：字体与日志读取、页面投影、重置确认，以及主窗口交付的来源切换动作消费。
- `src/app/composables/settings/use-theme-dom-effect.ts`：主题与字体 DOM 副作用，写 root dataset、颜色变量与字体变量。
- `src/domain/settings/`：设置校验、字体、配色与主题令牌纯规则。
- `src/orchestrators/settings-persistence.orchestrator.ts`：设置持久化与镜像，负责保存、接收快照及已提交设置的装配回调。
- `src/services/app-settings.service.ts`：settings 读写、类型化快照通知与 command 参数装配。
- `src/stores/settings.store.ts`：settings 运行态，只持状态、setter 与派生值；初始快照经统一初始化入口注入。

### 消费

- `src-tauri/src/app_data_dir.rs`：正式设置快照持久化的工具私有目录解析。
- `src-tauri/src/models/app_settings.rs`：设置 wire 模型与四项容量的默认值。
- `src-tauri/src/models/cache_limits.rs`：设置持久化消费的缓存预算模型与默认值。
- `src/app/components/java-analysis/JavaAnalysisCard.vue`：设置页通过所属槽位展示 Java 路径和组件管理反馈。
- `src/app/composables/settings/use-app-config-actions.ts`：目录打开动作与错误反馈。
- `src/app/composables/use-app-feedback.ts`：窗口反馈的提供与消费入口。
- `src/app/composables/use-context-menu.ts`：窗口菜单状态、目标操作、事件生命周期与业务根登记。
- `src/app/performance-monitor.ts`：窗口采集装配、批量交付与采集错误状态。
- `src/domain/cache-limits.ts`：缓存预算完整性与数值范围校验。
- `src/services/app-log.service.ts`：日志命令、停写通知、状态读取与维护动作。
- `src/shared/runtime/cache-limits.ts`：正式预算快照、变更通知与缓存订阅释放。
- `src/shared/runtime/event.runtime.ts`：设置通知消费的通用事件传输。
- `src/shared/types/app-settings.types.ts`：完整设置快照、主题及保存请求。
- `src/shared/types/cache-limits.types.ts`：完整设置快照消费的缓存预算协议。
- `src/shared/types/feedback.types.ts`：提示时长设置消费的反馈级别。
- `src/shared/ui/FieldHints.vue`：设置说明、注意与风险的共同展示。
- `src/shared/ui/FieldRow.vue`：设置字段、控件和说明的共同展示。
- `src/test/fixtures/settings.ts`：完整设置快照及独立覆盖的共享测试夹具。
- `src/test/unit/cache-setup.ts`：缓存服务测试消费的完整预算装配。

### 装配

- `src-tauri/src/commands/app_lifecycle.rs`：设置读写 command，绑定目录动作及运行参数提交。
- `src-tauri/src/services/app_lifecycle.rs`：设置加载与保存消费的日志目录解析和准备装配。
- `src/app/AppContent.vue`：主窗口向设置页交付工作区动作中的 SettingsSourceChange。
- `src/app/WindowShell.vue`：唯一窗口壳，main 模式启动设置持久化、child 模式启动设置镜像并挂载主题 effect。

## 边界

- Rust 设置服务拥有正式 revision 与 snapshot，主窗口拥有编辑值和唯一保存队列。
- `appearance` 提供沉浸式固定颜色；设计类型与槽位语义颜色归所属领域投影。
- settings 持久化目标是工具 app-data，私有根由 Tauri 标识 `com.delapsa-lanterna.pyxis-ad-astra` 解析。
- `toastDurations` 随完整快照保存、重置和镜像，成功、信息、警告、错误的默认时长分别为 5、7、7、0 秒，范围为 0–3600 整数秒，0 表示持续显示；`showCoreFeedback` 的四个级别默认开启并沿同一快照交付。
- 唯一主题 effect 拥有 DOM 写入，窗口壳与 Naive provider 消费同一具体颜色。
- 日志目录动作经设置 ViewModel 与持久化编排接纳后端规范化快照。
- 设置持久化拥有正式根判断、完整默认值和提交失败回退；设置页消费主窗口交付的来源切换动作。
- 设置页在配置文件和性能调试之间交付 Java 分析卡片槽位，卡片由主窗口装配。
- 设置和镜像提供请求 editMode，各编辑面拥有实际模式及所属输入交接。
- 设置服务在写盘后调用应用装配交付的运行参数动作；主窗口装配向保存队列交付正式提交后的历史摘要刷新动作。
- `watchFileChanges` 默认开启，随完整设置快照保存、镜像及重置，正式提交后立即应用到已打开的来源。
- 领域拥有输入校验与主题算法，store 持有设置运行态、setter 和派生结果。
- `ignoreEditorWarnings` 默认关闭，随完整设置快照保存、镜像及重置；编辑器按当前值隐藏黄色问题列表并跳过编辑警告确认。
- 领域拥有界面字体、字段字体、文本编辑器字体与画布编辑器字体组合，主题 effect 消费对应派生值，Naive provider 消费界面字体族。

## 链路

### 主窗口设置保存

1. 用户修改任一设置项，store 状态变化。
2. 窗口装配同步当前编辑历史容量，持久化编排侦听快照变化并串行提交设置。
3. 设置服务按单文件变更集发布 `settings.json`，再消费原生应用装配交付的正式运行参数动作。
4. Rust 提交运行参数、revision 与完整 snapshot，通知各窗口并返回同一快照；窗口接纳正式预算并立即清理超额缓存。
5. 保存队列调用装配传入的历史刷新动作，并按会话身份和 revision 接纳摘要。
6. 保存或刷新失败进入所属日志，当前内存设置保持其编辑值。

### 子窗口设置镜像

1. 全部窗口先注册通知，再从设置服务读取正式 snapshot 初始化 store。
2. 子窗口唯一窗口壳先注册设置镜像通知，再读取最新正式快照。
3. 快照按递增 revision 接纳，经校验规则整体替换 store 状态。
4. 窗口装配按镜像中的当前 `editHistoryLimit` 同步 CSV 历史，快照历史消费各自响应式容量。
5. 各输入面按所属输入集合接纳 editMode；确认放弃后替换控件，取消保持当前模式。

### 日志目录保存

1. 设置页 ViewModel 调用持久化编排的日志目录保存。
2. 设置服务调用装配传入的日志目录准备动作，接纳规范路径后写盘并返回完整快照。
3. 返回规范化快照按提交时捕获字段接纳，期间的新编辑继续进入保存队列。
4. Rust 设置服务通知全部窗口，通知失败登记诊断。

### 主题生效

1. 主题 effect 读取系统明暗偏好并监听变化，将系统主题写入 store 运行态。
2. store 按手动主题选择或系统主题派生显示主题，主题或 accent 变化触发主题令牌重算。代码编辑器与独立文本编辑器按强调色分别派生语法文字、选区底色与控件颜色，保留设置中的原色。
3. 主题 effect 把 root dataset 主题名与全部主题变量写入 document。
4. 唯一窗口壳的 Naive provider 消费同一份令牌派生的覆盖对象。

### 字体选择

1. 设置页 ViewModel 通过设置 service 请求本机已安装字体族。
2. 后端 Windows 枚举去重并排序，读取票据接纳所属设置页的字体选项。
3. 用户分别选择界面字体、字段字体、文本编辑器字体与画布编辑器字体的字体族或默认组合，store 发布完整设置快照并派生各自字体族。
4. 主题 effect 发布三种字体变量，普通文字、字段文字与主编辑区正文分别消费所属字体族，Naive provider 消费界面字体族。
5. 默认文字测量消费响应式字体族并更新截断与布局，画布场景消费画布编辑器字体并重绘文字。

### 重置设置

1. 设置页请求危险确认，说明全部设置恢复默认及性能监视重启生效。
2. 持久化编排经 `read_default_settings` 取得完整默认值，比较正式根；根变化时等待主窗口经设置页交付的来源切换，再执行设置提交闭包。
3. 设置提交按原有写盘、运行参数及快照广播流程接纳；所属窗口呈现完成结果并刷新日志状态。

## 规范

- `cacheLimits` 随完整快照持久化与镜像，正式快照接纳后立即应用；条数范围为整数 0–65536，MiB 范围为整数 0–4096，零值关闭相应闲置缓存。
- `cacheLimits.mediaData` 统一表达闲置媒体条数与 MiB，默认值为 2048 与 64；活跃租约独立计量。
- `cacheLimits.fonts.glyphEntriesPerPage` 默认保留每张图集的 1024 个闲置字形，活跃文字独立持有字形；预算订阅随缓存回收或显式释放结束。
- `editHistoryLimit` 与 `fileHistoryLimit` 必须分别控制每个编辑撤销栈及每个 Mod 根的文件保存历史，默认值分别为 250 与 20，整数范围为 1–1000；设置读取和保存共同校验范围。
- `interfaceFont` 必须以 `null` 表达默认字体组合，以非空且不含控制字符的单个字体族名表达选择；默认组合为 Inter、Segoe UI、Microsoft YaHei 和 sans-serif，选择随完整快照持久化及镜像。
- `fieldFont` 必须以 `null` 表达默认字体组合，以非空且不含控制字符的单个字体族名表达选择；默认组合依次为 Cascadia Mono、Consolas、Courier New、Microsoft YaHei UI、Microsoft YaHei 和 monospace，作用于字段文字与窗口悬浮提示，并随完整快照持久化及镜像。
- `textEditorFont` 必须以 `null` 表达默认字体组合，以非空且不含控制字符的单个字体族名表达选择；默认组合依次为 Cascadia Mono、Consolas、Courier New、Microsoft YaHei UI、Microsoft YaHei 和 monospace，作用于文本编辑器与代码编辑器的主编辑区正文，并随完整快照持久化及镜像。
- `canvasEditorFont` 必须以 `null` 表达默认 sans-serif 字体，以非空且不含控制字符的单个字体族名表达选择；作用于画布内文字，并随完整快照持久化、镜像及重置。
- `immersiveFontDirectory` 必须以 `null` 表达游戏字体来源，以绝对目录路径表达指定来源，随完整设置快照持久化、镜像及重置；目录可用性由字体加载流程处理。
- `logBackupCount` 默认为 1，整数范围为 1–20；`logRotationSizeMiB` 默认为 5，整数范围为 1–1024。
- `logLevel` 只允许 debug、info、warning 和 error，默认为 info；正式保存后立即更新当前进程与各窗口的记录级别。
- `performanceMonitorEnabled` 必须是默认关闭的布尔值并随完整快照保存及镜像，正式快照另行交付重启前固定的 `performanceMonitorActive`。
- `preserveStructure` 必须是布尔值；缺省视为 `true`。该设置随完整 snapshot 持久化并镜像到子窗口，结构化 JSON 保存动作在开始时捕获本次使用的值。
- `theme` 必须以 `null` 表示默认跟随系统，以 `light` 或 `dark` 表示手动选择；手动切换持久化明确选择，显示主题由选择与系统运行态派生，系统运行态严禁写入 settings snapshot。
- 子窗口只允许接收完整 settings 镜像，严禁发送设置广播。
- 窗口重新获得焦点时必须补读 Rust 正式设置快照并按 revision 接纳。
- 设置关闭交接必须先等待本轮变更进入保存队列，再完成最新完整快照的写盘；失败保留窗口与当前设置，后续关闭允许重试。
- 设置启动必须在文件读取失败、JSON 语法错误或根结构非法时采用完整默认设置，严禁因设置文件内容阻止窗口打开；读取严禁改写原文件。
- 设置启动必须在磁盘字段缺失、类型错误、枚举非法或范围越界时采用该字段正式默认值，保留其它有效字段；嵌套预算逐叶字段恢复。
- 安装路径表达用户指定的原版覆盖目录；目录打开、扫描与刷新只允许更新所属工作区目录。
- 选择、清除与重置安装路径必须经显式设置动作等待保存、确认草稿、释放旧会话、提交设置并按捕获列表重开 Mod；取消保留原设置与会话，写盘失败按正式设置重开。
- 设置持久化必须独占正式根比较、完整默认值读取、归一化及提交失败回退；来源切换消费主窗口交付的 SettingsSourceChange；设置页将该动作交给设置持久化，正式提交闭包由设置持久化捕获。
- 相同正式根必须直接提交设置；来源切换等待重开及最终工作区快照处理完成后交付动作结果。
- 窗口原版加载与正式来源切换共同消费已提交的安装路径。
- 重置设置必须取得用户确认并消费后端完整默认值，通过正式保存队列提交；工作区记录、Mod 内容和已有日志保留。
- settings 写入工具私有目录，主窗口独占编辑值与保存队列；首次加载及保存由 Rust 串行执行，保存依次确认权限、校验和规范化、写盘、更新运行参数、提交快照、通知并返回同一快照。
- 页面退出必须结束设置快照接纳和焦点刷新，原生窗口监听随窗口销毁回收；初始化失败的监听在所属页面释放。
- `javaExecutable` 必须以 `null` 表达自动游戏 Java 路径，以经过 Java 17 验证的绝对可执行文件路径表达手动选择，随完整设置保存、镜像与重置。
