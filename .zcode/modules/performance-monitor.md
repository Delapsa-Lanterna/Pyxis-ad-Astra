# 性能监视

## 定义

性能监视模块采集正式应用执行与浏览器事件并提供独立时间线报告及 CPU 采样。

## 参考

### 拥有

- `scripts/performance/app-log.mjs`：日志队列编译、受控负载与统计采样。
- `scripts/performance/profile.mjs`：连接已运行应用的 DevTools endpoint，采集并导出 CPU profile。
- `src-tauri/command-macros/`：命令声明与登记的计时调用生成。
- `src-tauri/src/commands/performance_monitor.rs`：批量交付及状态、重置、导出命令。
- `src-tauri/src/services/performance_monitor.rs`：命令计时、环形缓冲与报告导出。
- `src-tauri/src/services/performance_monitor/`：浏览器跟踪事件的解析、区间聚合与时间线输出。
- `src-tauri/src/services/project/performance.rs`：ProjectSession 阶段计时。
- `src/app/performance-monitor.ts`：窗口采集装配、批量交付与采集错误状态。
- `src/services/performance-monitor.service.ts`：性能监视命令参数装配。

### 消费

- `src-tauri/src/app_data_dir.rs`：性能报告持久化的工具私有目录解析。
- `src-tauri/src/models/performance_monitor.rs`：性能采样与报告状态协议。
- `src-tauri/src/parsers/tool_json.rs`：浏览器跟踪内容的标准 JSON 读取。
- `src/shared/runtime/cache-limits.ts`：当前窗口缓存预算登记、释放与分类用量快照。
- `src/shared/runtime/cache.ts`：查询缓存的就绪与在途条目计量。
- `src/shared/runtime/performance.ts`：运行开关、区间计时与采样接收入口。
- `src/shared/runtime/resident-cache.ts`：驻留缓存的活跃与闲置条目、预算字节和逐出计数。
- `src/shared/types/cache-limits.types.ts`：按缓存名称交付数值指标的窗口快照。
- `src/shared/types/performance-monitor.types.ts`：批量交付与状态协议。

### 装配

- `src-tauri/src/commands/app_lifecycle.rs`：正式设置接纳与运行开关固定。
- `src-tauri/src/lib.rs`：统一命令登记与计时调用装配、窗口销毁通知。
- `src-tauri/src/services/app_lifecycle.rs`：接纳正式运行开关并交付原生媒体用量读取能力，启用时向项目同步提供计时与记录能力。
- `src-tauri/src/services/project_sync/delivery.rs`：保存结果的编码、分窗发送与队列发布耗时。
- `src/app/components/SettingsPage.vue`：日志分组下方的性能调试入口。
- `src/app/composables/use-app-lifecycle-assembly.ts`：正常关闭时交付所属尾批。
- `src/main.ts`：业务挂载前的监视装配。
- `src/services/project-sync.service.ts`：有序通道交付的保存消息解码计时。
- `src/services/query-cache.service.ts`：查询等待及命中状态采集。
- `src/shared/runtime/command.runtime.ts`：IPC 往返采集与请求身份 header。

## 边界

- 前后端共享本次运行的有效开关，由正式设置首次接纳固定；保存的修改在重启后生效。
- 前端拥有所属窗口的采集设施和待交付记录，后端拥有共享缓冲及报告文件。
- 前端窗口缓冲容量为 2048 条，每秒交付，每批最多 512 条；后端容量为 50000 条。缓冲保留最近记录并累计覆盖数量，交付失败保留待交付记录。
- 性能文件位于工具 app-data 的 performance-monitor 目录；业务状态与保存接纳仍归所属 owner。
- 报告按来源及名称分别统计，包含标准完整区间事件、缓存计数器、环境信息、窗口最后交付时间与覆盖数量。重置以新的开始时间过滤旧区间。

## 链路

### 自动采集

1. 正式设置交付已保存及本次运行开关，启用窗口在业务挂载前装配采集设施。
2. IPC、查询与 action 在共同入口计时；Rust 由命令生成调用取得名称、窗口与请求身份，在参数接纳后开始并在实际执行结束时交付耗时。
3. 每轮交付按窗口预算登记采集一次当前缓存用量，同名实例合并数值；记录、覆盖计数或缓存变化触发交付。受控关闭经窗口关闭握手在销毁前交付性能尾批。

### 报告导出

1. 设置动作先交付当前窗口记录，再请求后端导出。
2. 后端生成已收集数据的时间线与统计，写入 JSON 文件并返回实际路径。
3. `queryOutcomes` 按窗口、查询、命中方式和结束状态列出次数及累计毫秒数。`windows` 按窗口实例维护 `environment.caches` 的当前用量及 `cachePeaks` 的逐项采样峰值。
4. 缓存变化作为独立计数器进入有界时间线，实例释放时交付归零记录。查询缓存计量条目和在途数，驻留缓存计量活跃与闲置条目、预算字节和逐出次数。
5. `backendMedia` 记录导出时的后端媒体占用。`windowCaches` 汇总仍打开的窗口，`crossWindowDuplicates` 按 data URL 和解码图像分别统计同内容跨窗口的额外副本与字节，每种内容在每个窗口计一次；`bytesAtClose` 记录销毁时最后交付的预算字节。
6. `saveDeliveries` 按 `request` 关联各窗的 `save.send` 和 `save.decode` 及项目的 `save.publish`。发送记录交付状态、UTF-8 JSON 字节与包含全部文本时的字节，解码记录前端解析时间和实际接收字节。发布区间覆盖共享队列锁内的结果登记和发送，`encodeMs` 单独记录锁外编码耗时。来源刷新仅在产生会话更新时进入交付统计。项目合计仅计算通道发送成功的消息，`repeatedTextBytes` 按同一批文件正文的额外副本累计原文 UTF-8 字节。

### 外部 CPU 采样

1. 采样脚本连接已运行应用的 DevTools endpoint，定位所属页面。
2. 开启 Profiler，按指定时长采集 CPU profile。
3. 导出 cpuprofile，关闭采样及所属连接。

## 规范

- IPC、后端执行与界面完成的计时必须分别表达所属阶段。
- 子窗口销毁前必须经关闭握手完成性能尾批交付；交付失败保留监视错误并继续关闭。
- 性能监视必须默认关闭；关闭时严禁建立采集设施、读取采样时钟或组装采样字段。
- 性能记录严禁写入应用日志，请求与响应正文严禁进入基础采样。
- 批量交付必须保持单次在途；采集设施随所属窗口释放。媒体内容指纹只在采集时随成员变化交付，报告只保留汇总统计，销毁移除窗口指纹。重置从仍打开窗口的最近用量开始计量。
- 观测严禁改变业务、查询或展示语义；新增 command、查询与 action 必须由共同入口自动采集。
- 项目命令必须使用共同 command 声明与 generate_handler 登记；原函数保留业务签名，异步计时覆盖实际等待，运行时严禁启用 tauri/tracing。
