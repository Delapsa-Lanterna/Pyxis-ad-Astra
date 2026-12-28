# 写入中断核对

## 定义

写入中断核对模块让桌面和获授权的外部调用方查看上次未结束的项目写入，并在明确确认后恢复写入权限。

## 参考

### 拥有

- `src-tauri/src/commands/write_recovery.rs`：桌面按项目目录提交核对与确认请求。
- `src-tauri/src/services/write_recovery.rs`：绑定目录授权、调用磁盘核对和发布确认通知。
- `src/app/components/WriteRecoveryDialog.vue`：显示整组汇总、逐项状态、摘要、暂存位置与确认动作。
- `src/app/components/WriteRecoveryNotice.vue`：选择有中断记录或核对问题的项目。
- `src/app/composables/use-write-recovery.ts`：窗口监听、分页、重新聚焦核对和关闭协调。
- `src/orchestrators/write-recovery.orchestrator.ts`：按打开代次查询目录与接纳中断提示。
- `src/services/write-recovery.service.ts`：核对命令与确认事件的窗口交接。
- `src/stores/write-recovery.store.ts`：按项目根保存窗口内的摘要、问题和当前选择。

### 消费

- `src-tauri/src/app_data_dir.rs`：解析当前用户的本机核对目录。
- `src-tauri/src/diagnostics.rs`：记录确认后通知交付失败。
- `src-tauri/src/errors.rs`：稳定错误码及诊断。
- `src-tauri/src/io/mod.rs`：物理目录身份与授权读取入口。
- `src-tauri/src/io/paths.rs`：项目目录授权边界。
- `src-tauri/src/io/project_ownership.rs`：物理项目目录身份。
- `src-tauri/src/io/write_recovery.rs`：独占核对记录、写入范围检查与文件状态判定。
- `src-tauri/src/io/write_recovery/review.rs`：对照磁盘逐项读取、复核并确认记录。
- `src-tauri/src/models/write_recovery.rs`：查询、分页、核对结果与确认请求。
- `src-tauri/src/services/project_session.rs`：外部调用的项目描述文件检查。
- `src/app/composables/use-app-feedback.ts`：核对失败与完成提示。
- `src/app/composables/use-window-close-state.ts`：窗口关闭期间的操作边界。
- `src/services/app-log.service.ts`：目录探测异常的日志交接。
- `src/shared/lib/error-messages.ts`：逐项原因码说明。
- `src/shared/lib/errors.ts`：错误码与用户提示转换。
- `src/shared/lib/paths.ts`：目录身份键。
- `src/shared/runtime/command.runtime.ts`：桌面命令传输。
- `src/shared/runtime/event.runtime.ts`：窗口事件订阅和释放。
- `src/shared/runtime/read-request.ts`：异步读取接纳与撤销。
- `src/shared/types/feedback.types.ts`：反馈交接类型。
- `src/shared/types/write-recovery.types.ts`：窗口中断核对协议。
- `src/stores/save-command.store.ts`：关闭前等待明确确认动作结束。

### 装配

- `src-tauri/src/external/entry/desktop.rs`：桌面协作授权与确认交付。
- `src-tauri/src/external/mod.rs`：命令行和 MCP 共享请求分派。
- `src-tauri/src/lib.rs`：应用启动时绑定核对目录解析器并登记命令。
- `src/app/AppContent.vue`：主窗口中断提示。
- `src/app/WindowRuntime.vue`：窗口级对话框。
- `src/app/app-feedback-assembly.ts`：将写入暂停诊断交给对应目录的核对入口。
- `src/orchestrators/workspace-lifecycle.orchestrator.ts`：工作区移除与释放。
- `src/orchestrators/workspace-opening.orchestrator.ts`：手动打开与恢复目录时发起核对。
- `src/orchestrators/workspace-overview.orchestrator.ts`：探测游戏概览中描述文件缺失或损坏的目录。

## 边界

- 应用目录按当前 Windows 用户解析。本机记录位于 `%LOCALAPPDATA%\com.delapsa-lanterna.pyxis-ad-astra\recovery`，独立于工作区和 Java 配置目录。
- 文件读写层持有按物理项目根独占的记录，负责发布、实际摘要、重叠路径保护与清理。服务持有调用方授权的目录身份。
- 窗口存储仅保存待核对的目录、摘要和选择。逐项结果随核对界面释放，原有项目读取与草稿寿命由各自模块维护。
- 桌面、CLI 和 MCP 消费相同的核对结果。外部调用的确认权限由启动时的写入授权确定。
- 明确确认只清除对应核对记录。Mod 中已存在的文件、目录、移交原件和暂存内容保持原样。

## 链路

### 发现与核对

1. 工作区探测或调用方请求核对时，服务解析物理目录，按用户和项目身份定位本机记录。
2. 文件读写层核对格式、项目身份与校验值，读取每项当前路径、原路径及相关移交和暂存位置。
3. 服务交付整组状态、当前页和与整组观测绑定的核对标识。窗口按目录及读取代次接纳结果。
4. 后续写入遇到未结记录时返回对应根的暂停诊断，反馈入口可再次核对。

### 确认

1. 桌面用户或具有写权限的调用方明确提交核对标识与确认意愿。
2. 服务核对授权目录，文件读写层取得项目占用和记录独占权，重新核对整组现状。
3. 确认交接后再次核对，仍匹配时清除该记录并向桌面交付标识。
4. 窗口释放匹配的摘要，后续保存按正常项目校验流程重新执行。

## 规范

- 项目识别以物理目录为准。同卷改名沿用原记录，同一路径的新目录独立核对。外部长期授权一旦识别到目录更换即失效。
- 正文、二进制内容、草稿、撤销栈和访问授权须保持原有进程内寿命。核对记录只保存版本、事务信息、目录身份、方向及逐项位置和摘要。
- 待确认期间项目仍可读取。写入、撤销、重做和部署须服从相同的暂停约束。
- 每项按磁盘现状区分写入前、写入后、两者一致、中间状态、内容变化与无法判定。原件及暂存位置的存在仅表明实际观察结果。
- 翻页和确认须绑定整组结果。任意页、相关原件、暂存内容或核对记录发生变化时须重新核对并重新确认。
- 记录损坏时须提示独立核验并明确确认。格式版本不兼容时保留记录，交由支持该版本的程序处理。
- 关闭提示、退出项目、切换配置或放弃现场恢复均须保留未结记录。并发核对、取消或过期确认不得清除其他批次。
