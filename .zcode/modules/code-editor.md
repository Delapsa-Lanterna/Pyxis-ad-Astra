# 代码编辑器

## 定义

代码编辑器模块在每个 Mod 或 Core 项目的独立窗口中装配项目浏览、文本文件编辑和 Java 能力。

## 参考

### 拥有

- `src-tauri/src/commands/code_editor.rs`：文件打开、订阅和接纳回执命令。
- `src-tauri/src/services/code_editor.rs`：按窗口持有的文件 FIFO 请求和完成回执。
- `src-tauri/src/services/code_editor/`：正式项目及可引用来源分组查询、文件读取、文件操作预览与修改。
- `src/app/components/code-editor/`：项目工作区布局、来源分组与区域操作。
- `src/app/composables/code-editor/`：所属文件请求、来源浏览实例、Java 和窗口关闭装配。
- `src/services/code-editor.service.ts`：文件请求和接收的类型化传输。

### 消费

- `schemas/settings-exclusions.json`：游戏设置的组合排除项。
- `src-tauri/src/errors.rs`：结构化文件错误。
- `src-tauri/src/io/mod.rs`：所属项目目录的规范路径及边界。
- `src-tauri/src/models/code_editor.rs`：文件打开、交付及结果协议。
- `src-tauri/src/models/window.rs`：所属 Mod 窗口身份和结构化输入。
- `src-tauri/src/parsers/game/document.rs`：草稿的游戏 JSON 与 CSV 精确内容和原文位置。
- `src-tauri/src/parsers/game/text.rs`：按实际字节区分二进制和严格 UTF-8 正文。
- `src-tauri/src/services/java_project.rs`：实际工程源码与依赖描述。
- `src-tauri/src/services/project/query/file_browser.rs`：在授权 Core 根内枚举普通文件。
- `src-tauri/src/services/project/session.rs`：正式就绪会话授权。
- `src-tauri/src/services/project/session/references.rs`：已发布可引用会话顺序和修订。
- `src-tauri/src/services/project/sources/core.rs`：所属项目的 Core 根目录。
- `src-tauri/src/services/system_open.rs`：所属工程或正式来源的系统目录打开和文件定位。
- `src-tauri/src/services/windows.rs`：窗口创建、复用和请求接纳。
- `src/app/components/file-browser/file-tree-renderers.ts`：目录、文件及受限条目的图标和读取状态展示。
- `src/app/components/java-analysis/`：Java 诊断、引用、游戏 API 浏览和修改预览。
- `src/app/components/java-project/`：工程设置、同步与输出展示。
- `src/app/components/text-file-editing/`：文件标签及排序交互。
- `src/app/composables/file-browser/use-file-browser.ts`：窗口独立的浏览状态、全目录文件候选、查询及失效接纳。
- `src/app/composables/java-analysis/`：草稿交接、查询接纳及 Java 界面扩展。
- `src/app/composables/java-project/`：工程设置和同步寿命装配。
- `src/app/composables/text-file-editing/`：文件集合、关联修改、保存与释放。
- `src/app/composables/use-app-feedback.ts`：文件错误和关闭选择。
- `src/app/composables/use-context-menu.ts`：项目目录及活动文本的所属刷新登记。
- `src/app/composables/use-managed-window-requests.ts`：窗口就绪交接。
- `src/app/composables/use-query-read-owner.ts`：配置读取的暂停、恢复和释放。
- `src/app/composables/use-resource-media-registry.ts`：悬停与选中候选的图片租约。
- `src/app/composables/use-window-close-state.ts`：窗口关闭保护。
- `src/app/composables/use-window-shortcuts.ts`：保存和历史快捷键。
- `src/domain/json-composition.ts`：同路径配置的生效值与原始位置。
- `src/domain/json-document.ts`：精确文档业务值和原文范围。
- `src/domain/project/entity-definitions.ts`：实体内容身份字段。
- `src/domain/schema/`：字段结构、脚本标记、表格列、布尔值和多选标签语义。
- `src/orchestrators/project-sync.orchestrator.ts`：来源变化、部署保存及正式内容交接等待。
- `src/orchestrators/window-identity.orchestrator.ts`：部署目标预约与释放。
- `src/services/entity-query.service.ts`：按来源批量读取物理配置记录。
- `src/services/hull-reference.service.ts`：船体及涂装槽位布局。
- `src/services/java-project.service.ts`：成功产物的类型化部署请求。
- `src/services/source-catalog.service.ts`：实体来源、图片目录与所属资源引用。
- `src/services/window.service.ts`：构建前跨窗口保存请求。
- `src/shared/lib/errors.ts`：原始错误和位置转换。
- `src/shared/lib/paths.ts`：文件路径比较及范围。
- `src/shared/lib/row-data.ts`：结构化配置的对象判定。
- `src/shared/lib/starsector/`：表格身份列、业务行判定及游戏单元格编解码。
- `src/shared/runtime/cache-limits.ts`：来源目录的窗口预算。
- `src/shared/runtime/cache.ts`：候选列表和进行中读取的共享与释放。
- `src/shared/runtime/clipboard.runtime.ts`：复制文件位置与 Java 完整类名。
- `src/shared/runtime/read-request.ts`：读取撤销判定。
- `src/shared/runtime/text-content.ts`：文本内容、原始换行与位置换算。
- `src/shared/runtime/text-document.ts`：当前文档、编辑历史与输入状态。
- `src/shared/runtime/text-syntax.ts`：按文件选择的语言、显示名称与分词。
- `src/shared/types/code-editor.types.ts`：多文件请求和单文件结果。
- `src/shared/types/file-content.types.ts`：配置的原文字节区间、键及节点。
- `src/shared/types/text-file-editing.types.ts`：文件打开与逐文件结果。
- `src/shared/ui/TextEditorSurface.vue`：共享活动文本视图与滚动交接。
- `src/stores/file-browser.store.ts`：浏览实例状态工厂。
- `src/stores/save-command.store.ts`：工程同步前的保存等待。
- `src/windows/current.window.ts`：窗口关闭能力。
- `src/windows/window-context.window.ts`：所属 Mod 的只读窗口上下文。

### 装配

- `src-tauri/src/lib.rs`：命令登记及窗口销毁后的队列释放。
- `src-tauri/src/services/project_save.rs`：当前项目的文件操作排队、实际写入与历史交接。
- `src/app/CodeEditorApp.vue`：窗口壳与编辑器内容装配。
- `src/main.ts`：代码编辑器窗口的按需根装载。

## 边界

- 窗口身份属于正式 Mod 或 Core 会话，工作区布局及来源分组归代码编辑器。
- 总览入口固定在文件标签之前，项目统计消费当前文件集合及正式来源，切换总览保留活动文件的编辑状态、工程任务、参数、部署选择与滚动位置。
- 浏览、大纲及结果区域的展开与尺寸状态随所属窗口存活，区域调整保留活动文本视图。
- 原生打开队列持有交付顺序与逐请求完成回执，文本文件编辑持有实际文件打开和标签寿命。
- 文件浏览器持有各来源的浏览实例，窗口装配持有来源顺序、只读身份和分组展开。
- 文本文件编辑交付草稿、标签和保存动作，Java 分析交付语义结果及修改方案。
- 跨文件定位由窗口连接文件打开、普通来源读取与 Java 快照读取。引用和 Core 的普通文件以只读快照接纳，来源刷新时重读，撤销引用时释放。
- 文件、行列、符号与声明跳转共用最近 100 个位置。Alt+左、右方向键后退与前进，恢复调用位置及滚动视图，归档标签展示来源类型。
- 窗口关闭共同等待文件请求、保存、浏览打开与分析请求完成。

## 链路

### 进入与文件打开

1. 导航捕获项目身份，经正式窗口能力创建或聚焦所属窗口。
2. 来源查询取得当前根、正式引用及 Java 源码根，工作区为各来源建立浏览实例。
3. 当前文件交给文本文件编辑打开队列，分析范围内的引用文件经 Java 快照读取，其他外部正文经所属根目录的分批读取交付只读标签。
4. 首次打开所属源码根内的 Java 文件后启动分析，交付当前草稿和查询扩展。
5. 原生文件请求等待文件打开结果，按所属操作键交还完成回执。

### 修改与关闭

1. Java 修改方案经窗口装配交付文本文件编辑，验证预览后共同接纳草稿。
2. 文件保存和标签关闭消费文本文件编辑的正式动作及影响确认。正文组词期间 Ctrl+S 保留当前文件的保存请求，输入完成后捕获全文。
3. 窗口关闭等待所属队列，释放浏览实例、文件集合和分析项目。
4. 原生销毁结束剩余文件回执与 Java 项目登记。

## 规范

- 一个正式项目必须复用一个代码窗口，重复进入保留当前文件与阅读状态。
- 撤销与重做由焦点所在的正文或输入框消费。当前文件保存只交付可见正文，总览提供显式保存全部。Esc 按控件、浮层、结果面板与窗口逐层退出。
- 快速导航共用一个输入框。Ctrl+P 按来源路径、文件名、词首和访问顺序筛选并接纳行列后缀，Ctrl+Shift+P 执行当前可用命令，Ctrl+Shift+O 定位当前文件符号，Ctrl+T 按当前项目、引用、Core 或全部来源定位结构符号，Ctrl+G 定位行列，F2 交付 Java 改名预览输入。
- 路径条件按 Windows 文件名匹配，逗号分隔多项。单段匹配任意层级的名称，路径从项目根开始，`*` 与 `?` 匹配段内字符，`**` 跨任意层级，排除条件优先。项目搜索以显示换行匹配，结果与修改交付原文 UTF-16 区间。
- 游戏候选消费当前工程按来源去重的正式目录。配套表格与文件来源分别保留，查询按实体类型和图片所在目录复用，相关配置草稿或来源变化后释放。物理使用位置复用字段引用规则，按真实键、数组下标和贴图路径定位原文。
- 经 Java 绑定确认的游戏字符串按光标前缀筛选名称、ID 和来源，接纳时替换完整值并保留引号。贴图目录逐级打开。悬停和选中项交付来源、覆盖关系与可用图片的实际尺寸，退出时释放租约。声明跳转交付配置或定位资源文件。
- 当前可编辑 Java 正文只检查核实过的游戏参数。按实体类别或贴图目录合并读取，最多同时检查两组。来源完整且候选与物理记录都无对应值时交付警告。存在性查询、空值与目录范围外格式免于缺失判断。检查与保存独立。
- 脚本引用只采集字段定义标记的类名。表格按来源顺序匹配首层整行并保留重号记录，配置按物理路径及组合层计算字段来源。结果区分生效、被覆盖、后序引用、重复行与组合失败，内部类使用二进制类名。
- 配置索引由引用查看者按需共享。当前代码窗口的合法配置草稿覆盖已接纳记录并交付原文字面量范围；读取或解析失败单列诊断。来源或配置草稿变化结束旧投影，最后一个查看者离开后释放。
- 结构分析只消费当前正文，单次上限 4 MiB。JSON 交付去除文件头标记后的游戏文档与字节区间，CSV 交付原始正文的 UTF-16 行起点与列终点，解析失败对应当前正文的 UTF-16 位置。
- 打开配置后立即检查，输入停顿 160 毫秒后检查最新正文。主动查询复用同一份分析，切换文件、修改正文或来源变化结束旧结果。当前可编辑配置仅核对原文里实际存在的字段和引用，槽位按船体布局区分可安装武器、模块及内置项。存在船体或涂装草稿时明确提示跨文件槽位检查待保存。
- CSV 按项目登记的表格路径匹配列定义。表头独立按逗号分列，数据行使用实际记录边界。注释行保持原文，重复表头按该行最后实际提供的同名列解释。
- 配置补全按光标前缀筛选，接纳时按正文类型替换完整键或值。新增字段选中初始内容，多选列只改当前标签。未完成的键和值通过解析临时副本定位，补全确认只提交一次正文事务。Ctrl+Space 请求候选，Tab 接纳，F12 或 Ctrl+单击定位脚本、游戏实体或贴图。
- 配置字段按实体扩展名或固定 JSON 来源匹配。字段分组、显隐条件与专用定义沿实际原文对象和数组定位；字典名称与条目值分别消费键和值定义，字段建议保留配置的原始层级。
- 文件根和 Java 源码根各自按用途交付。Core 根按实际可用路径单独标识，与已打开会话共用同一路径时复用该会话。检索按窗口所属会话、已发布引用和可用 Core 校验来源，逐项授权相对路径。每批至多 32 项，每份正文上限 4 MiB，累计达到 4 MiB 即交付已处理前缀。二进制、超限与读取错误分别报告。
- Ctrl+Shift+F 和 Ctrl+Shift+H 在项目栏切换全文查找和替换。查找支持大小写、Unicode 全字和可取消正则，正则替换接受编号组、命名组、完整匹配和转义换行。窄窗口保留用户打开的检索区域。分批结果按来源、文件及行列呈现，二进制、超限和失败单列。
- 每次检索最多显示 2,500 处，超过结果上限、预览过大或读取失败时阻止批量替换。仅当前项目可选择修改，预览按处展示前后文并显式确认。查询、草稿与来源变化撤销确认，通过关联草稿共同撤销与保存。
- 项目符号在后台线程按文件语言提取，先交付已打开正文，待改名路径替代原路径，每次保留至多 25,000 项。草稿变化和文件目录失效结束旧结果。符号只提供定位，Java 语义查询以分析服务为准。
- 当前项目支持新建文件和目录、复制、移动、改名、删除。新建包含缺少的父目录，复制和移动以已有目录为目标；同路径的大小写改名保留请求拼写。引用和独立 Core 快照只交付定位与读取。
- 文件操作预览交付全部文件、目录与字节数，单次内容至多 32 MiB，目录内至多 4,096 项。执行时在根事务内复核操作、完整范围与内容，冲突终止写入。实际变化由同一条文件历史交付撤销和重做。
- 文件目录按需读取，重叠源码根按 Windows 路径去重。来源接纳及文件变更结束旧读取，打开与保存继续核对实际文件。
- Ctrl+Tab 按访问顺序切换，Ctrl+PageUp 和 Ctrl+PageDown 按标签顺序切换；中键或 Ctrl+W 关闭文件，Ctrl+Shift+T 按已关闭位置重新读取，Ctrl+Shift+S 保存全部。
- 原生打开请求必须按接纳顺序交付，每项持有所属结果。脚本创建独占一次请求，携带模板、配置字段与原值。取消返回空结果，创建成功交付文件路径与完整类名，窗口释放结束所有待处理请求。
- 表格类别与相对路径来自所属会话已接纳的表格清单，涵盖尚未建立的文件。
- 来源分组必须消费正式引用顺序和实际分析范围。文件查找按项目、已发布引用与可用原版定位，配置组合另行交付原版及前序引用的有序根，当前项目作为本地层。
- 从代码窗口定位配置时，桌面按调用窗口复核项目、已发布引用或可用原版。向主窗口交付会话、记录身份与字段路径；原版定位携带所属项目身份。
- 当前来源可编辑文件与引用只读快照必须通过所属明确动作交付。文件树单击预览，双击或回车正式打开，复用文件保留阅读位置。
- 项目树右键或命令面板交付文件操作，Insert、F2、Delete 在文件树作用域新建文件、改名或请求删除。拖到目录预填移动目标，按住 Ctrl 拖动预填复制目标。修改经影响预览和显式确认，未保存、待接纳或正在保存的目标先处理编辑状态。
- 新建 Java 类型按最近的工程源码根推导包名并预览正文。游戏脚本模板从当前工程的 API 生成，显示扩展点和来源，创建前重新核对类名、正文及来源。战役监听器保留控制永久注册的构造参数，系统 AI 同时提示所需系统字段。复制完整类名以已打开正文或授权来源的实际顶层类型与包声明为准。
- 项目树定位按实际来源根逐层展开并复用目录，自动跟随保留当前搜索。显式定位切回浏览，后续搜索、折叠与选择终止先前定位。
- 文件保存按所属工程、来源目录和实际变化路径分派工程读取、来源刷新及 Java 文档更新。
- 状态栏按当前文件显示语言或所属分析状态、编码、换行与缩进。Java 大纲消费已接纳的分析投影，分析范围外及其他文件以文本结构交付大纲，定位复用原始 UTF-16 范围。
- 命令按当前文件语言和读写身份交付，多光标、选区、注释、行操作、折叠和缩进直接使用正文历史。显示设置独立维护字号、自动换行、空白字符、缩进参考线与缩进方式，显式调整文件缩进保留开头的字节顺序标记。
- API 浏览器与项目文件、项目搜索共用左栏，按包、类型和方法检索当前工程的游戏 API，查看声明、文档、父类型、成员与项目使用位置。声明和调用位置复用正文导航历史。
- 类型引用面板与 API 类型详情共同展示脚本配置引用。游戏参数的 Shift+F12 同时展示物理配置使用位置和对应 Java 调用，按实体类别或贴图路径区分。配置引用按 40 项展开。点击正式记录交付物理字段定位，点击本窗草稿回到对应原文选区。
- Java 声明、预览、引用、实现和调用方分别绑定 F12、Alt+F12、Shift+F12、Ctrl+F12 和 Ctrl+Alt+H。大纲引用数交付该声明的引用，结果面板保留调用与继承关系的实际源码位置。
- 诊断可以按当前文件、已打开文件或显式检查的 Java 项目查看，按严重程度、消息和路径筛选。F8 和 Shift+F8 按文件与原文位置循环定位有效结果。标签、行号与正文概览只显示当前核实的错误与警告。
- Ctrl+. 按当前位置提供 Java 快速修复和成员生成，使用与命令面板相同的选择、取消与焦点交接。生成结果进入修改预览。
- Java 操作可将当前顶层类型移到同一源码根下的已有包，预览列出目标路径和相关 Java 文件，改动进入关联草稿。普通文件移动保持正文。
- 在 Java 方法名称处可调整固定参数顺序，结果面板按参数名和类型移动，核实调用修改后整批接纳。
- Ctrl+Alt+V 和 Ctrl+Alt+M 按连续选区提取 Java 局部变量和方法。名称输入与修改预览绑定原选区和来源，正文变化后需重新选择。
- Ctrl+Alt+O 与 Ctrl+Alt+L 分别预览 Java 导入整理和格式化。修改按原文位置展示上下文，明确接纳后成为可共同撤销的草稿。
- 空窗口和普通文本按需启动分析。首次打开所属 Java 文件、浏览游戏 API 或定位脚本类时使用同一工程。脚本类名通过文件请求队列交付，来源就绪后定位，定位失败和窗口释放将诊断返回请求方。
- 源码根外的 Java 文件必须展示实际分析范围。独立的 `data/**/*.java` 支持大纲和按绑定导航；声明定位先查工程和类路径，再按文件根顺序核对实际脚本的二进制类型名。只在文件缺失时继续查找，读取故障保留来源诊断。当前窗口已打开的原文优先，提交时与实际打开的版本复核。
- 窗口释放必须结束本次浏览、文本、分析和文件请求寿命。
