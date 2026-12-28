# 外部调用运行环境

## 定义

外部调用运行环境管理无窗口进程的项目访问范围、业务能力与会话寿命。

## 参考

### 拥有

- `src-tauri/src/external/catalog.rs`：公开业务名称、参数约束和权限登记。
- `src-tauri/src/external/desktop.rs`：向已打开项目的桌面端转交协作请求并接收回执。
- `src-tauri/src/external/java.rs`：Java 工程与分析能力登记、启动授权和生命周期。
- `src-tauri/src/external/mod.rs`：启动授权、项目范围、外部调用和会话释放。
- `src-tauri/src/external/output.rs`：标准输出交付、换行与刷新失败时的提交状态诊断。

### 消费

- `src-tauri/src/errors.rs`：正式诊断。
- `src-tauri/src/models/project_identity.rs`：来源角色与项目身份。
- `src-tauri/src/models/project_session.rs`：已接纳项目清单。
- `src-tauri/src/models/write_recovery.rs`：中断核对查询、确认参数和文件状态。
- `src-tauri/src/services/code_editor/headless.rs`：本地文件列表、文本读取和检索。
- `src-tauri/src/services/java_analysis/headless.rs`：实际分析组件状态和源码绑定查询。
- `src-tauri/src/services/java_project/headless.rs`：独立工程配置、构建和部署准备。
- `src-tauri/src/services/misc_config.rs`：配置文件的正式类别清单、字段生效值及来源。
- `src-tauri/src/services/project/mod.rs`：正式会话及有序引用能力的交付。
- `src-tauri/src/services/project/query/csv_validation/records.rs`：表和文档的字段说明与正式校验。
- `src-tauri/src/services/project/query/external_records.rs`：授权记录的筛选、读取和比较。
- `src-tauri/src/services/project/query/relations.rs`：字段来源、引用关系、影响与有上限的图片原文读取。
- `src-tauri/src/services/project/query/variant_evaluation.rs`：装配费用评估和比较。
- `src-tauri/src/services/project/session.rs`：项目的实际内容摘要。
- `src-tauri/src/services/project/session/references.rs`：有序引用及其位置。
- `src-tauri/src/services/project/sources/core.rs`：原版数据根和授权项目范围核对。
- `src-tauri/src/services/project/sources/roots.rs`：游戏安装目录核对。
- `src-tauri/src/services/project_save/change_plan.rs`：修改计划、已审阅部署及写后复核。
- `src-tauri/src/services/project_session.rs`：正式项目范围解析。
- `src-tauri/src/services/project_sync.rs`：会话完整释放。
- `src-tauri/src/services/project_sync/source_changes.rs`：来源监听和外部会话打开。
- `src-tauri/src/services/write_recovery.rs`：按物理项目身份核对中断记录和接纳确认。

### 装配

- `src-tauri/src/external/entry.rs`：应用入口接入 CLI 与 MCP 适配器。
- `src-tauri/src/external/entry/desktop.rs`：桌面端复核项目与窗口保护并交付请求结果。

## 边界

- 当前进程只持有一组启动授权。
- 业务服务拥有项目正式内容和查询规则。
- 能力清单同时交付命令名和工具名。
- 独立模式由调用方指定项目、游戏和引用目录。桌面模式使用该窗口已接纳的项目与来源顺序。
- 引用项目作为有序输入参与来源解释。

## 链路

### 启动与访问

1. 进程识别运行方式并解析启动参数。
2. 适配器查询权限范围内的能力和参数。
3. 首次需要正式内容的调用打开实际项目并登记引用顺序。
4. 共同执行入口核对能力与请求后调用正式服务。
5. 结束时释放已打开会话和来源监听。

### 写入中断核对

1. `recovery_status` 核对当前项目的文件与本机记录。独立模式可在解析项目前绑定实际目录，桌面模式连接同一目录的已打开会话。核对和确认仅取当前项目，引用来源等待同步时仍可处理。
2. 调用方查看文件状态。读取下一页时保留 `reviewId`，将 `nextOffset` 作为 `offset` 传回。记录损坏 (`damaged`) 时须独立核对文件，版本不支持 (`unsupported`) 时须改用兼容版本。
3. 调用方明确确认后，以 `apply` 权限调用 `recovery_acknowledge`，传入本次 `reviewId` 与 `confirm: true`。
4. 服务复核当前磁盘状态和项目身份，确认成功后释放写入限制。桌面协作在释放前还须确认客户端仍接受调用，完成后通知窗口。

### 桌面协作

1. 调用方选择 `--context desktop` 后，首次项目调用绑定物理 Mod 目录。后续调用按同一身份连接，可接入该项目重开的窗口。
2. 桌面端复核会话占用身份、能力、参数与写入范围，按实时引用顺序使用磁盘已接纳的正式内容。
3. 修改项目文件前取得相关窗口保护，再次检查存活会话、计划和实际删除范围。
4. 提交前由原调用方确认请求仍有效，随后检查窗口保护是否仍然生效。
5. 将结果交付桌面和调用方，释放占用。

## 规范

- 独立进程必须在桌面单实例及窗口初始化前分流。
- 默认权限为提案，调用参数只允许使用启动时的能力。
- CLI 和 MCP 必须使用同一份业务清单和执行入口。
- 帮助与版本查询必须独立于项目打开。
- 项目打开部分失败时必须释放全部已取得的会话。
- 单次命令和常驻会话按同一授权工作。当前项目、显式引用与 Core 的物理目录须互不覆盖。
- 读取和审阅只使用已保存内容。查询引用身份时必须取得当前清单。独立运行时持有的引用索引随项目会话释放。
- 中断核对和内容查询须绑定同一物理项目。仅当本机有对应的中断记录时，核对入口才可接受缺少 `mod_info.json` 的目录。当前授权发现项目目录被替换后持续过期。
- 核对状态对只读调用方开放。确认仅清除对应的中断记录，保留项目文件与编辑输入。`originalPath` 和 `stagedPath` 如有返回，分别指出原件和暂存内容相对 Mod 目录的位置，确认后均保留在原处。
- 核对结果过期须重新查询，确认后的新写入仍须按原权限和实际内容单独审阅。
- 提案交接时须携带计划标识和原操作数组。可审阅的常驻进程仅在内存中保留最近八份计划的操作，允许在同一进程用标识查看多页。提交时消费该标识的快捷调用资格，提交本身须有写入权限。单次命令与桌面转交请求均须携带原操作数组。
- 提案中的 `operations` 和分页查询去掉 `cursor` 或 `offset` 后的参数，按紧凑 UTF-8 JSON 计算均最多 8,384,512 字节。8 MiB 请求中至少留出 4,096 字节用于后续调用。
- 提案还须为最长的文件路径与成员名组合和 1,024 字节的其余交接参数留足空间。返回的 `budget` 给出本次提案的实际操作上限和余量，超过上限时返回 `external.plan_too_large`。
- 正文、换行或刷新失败时，标准错误以 `external.output_failed` 报告交付失败。已提交的结果保留计划标识、提交阶段与复核状态，调用方用提案文件执行 `change_verify`。
- 默认的 `propose` 仅允许查询和审阅，`read` 仅允许查询。写入需要在进程启动时选择 `apply`，额外授予删除、覆盖、构建和部署的权限由具体业务独立复核。
- 启动参数中的路径只表示本机目录或文件。外部诊断保留错误代码、字段与相对位置，将已识别的启动路径标作所属来源。
- 桌面协作只连接当前项目的已打开会话，失联或拒绝后必须把结果交给外部调用方处理。
- Java 构建或部署须在独立模式明确授权。构建任务失败时保留任务阶段与上次成功产物，调用方按失败处理。
