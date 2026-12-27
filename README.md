<p align="center">
  <img src="showcase/icon.ico" width="80" height="80" alt="星界罗盘图标" />
</p>

<h1 align="center">星界罗盘 [Pyxis ad Astra]</h1>

<p align="center">
  面向 Starsector Mod 作者的 Windows 桌面配置工具。<br />
  从舰船与武器，到装配、表格与势力配置，在可视界面中完成编辑。
</p>

<p align="center">
  <a href="https://delapsa-lanterna.github.io/Pyxis-ad-Astra/">在线体验</a>
  &nbsp; · &nbsp;
  <a href="#开始使用">使用说明</a>
</p>

## 创作工作台

### 表格与数据

在表格中编辑舰船、武器等数据，通过名称、引用与贴图辨认条目，衔接对应的专用编辑器。

![完整 Polaris Prime 项目的舰船数据表格与记录详情](showcase/polaris-table.png)

### 可视化编辑

![Polaris Prime 子午线舰船的引擎画布与属性编辑](showcase/polaris-ship.png)

在舰船信息中查看外观、战斗与后勤参数，结合可视画布编辑槽位、引擎与护盾。

### 武器与开火

编辑武器与弹体规格，在开火预览中观察射击、弹道与尾迹效果。

![Polaris Prime 拓扑态激发管的开火预览与播放控制](showcase/polaris-weapon.png)

### 装配与装备

围绕舰船配置武器、战机联队与船体插件，查看装配点数、幅能和武器分组。

![Polaris Prime 子午线突击装配的武器、战机与插件配置](showcase/polaris-variant.png)

### 表单与配置

通过字段表单编辑势力名称、旗帜、舰队与装备配置；同一工作区也提供 Mod 信息、战役、皮肤等配置入口。

![Polaris Prime 北极星势力的旗帜、徽章与字段编辑](showcase/polaris-faction.png)

### 文件与工作区

按目录浏览 Mod 文件，搜索并打开文本；通过顶部页签切换多个 Mod，沿用各自的编辑内容与保存历史。

![Polaris Prime 真实项目的舰船规格文件目录](showcase/polaris-files.png)

## 开始使用

1. 下载 Windows 可执行文件并运行，或自行编译并运行。
2. 在总览页打开 Starsector 游戏目录，选择要编辑的 Mod；也可以直接打开 Mod 根目录。
3. 从左侧导航进入舰船、武器、装配、表格或配置页面，选择具体条目开始编辑。
4. 保存当前编辑内容，使用撤销、重做与文件历史管理修改。

使用原版资源与引用时，配置本机 Starsector 游戏目录。资源查询优先使用当前 Mod，并从原版补全。

编辑前请备份 Mod；反馈问题时附上操作步骤、版本与报错信息。

[在线体验](https://delapsa-lanterna.github.io/Pyxis-ad-Astra/) 提供固定样本，编辑结果保留在当前页面会话中，刷新后恢复样本。

## CLI 与 MCP

桌面、命令行和 MCP 共用一个 `pyxis-ad-astra.exe`。在主窗口打开工作区菜单，点击 "关于" 下方的 **复制 MCP 提示词**，粘贴给能启动本地进程的 AI 助手。提示词包含程序的实际路径，目标 Mod 由你指定。

在 PowerShell 中可以直接查看命令和检查项目。将示例路径换成包含 `mod_info.json` 的目录。

```powershell
$pyxis = '.\pyxis-ad-astra.exe'
& $pyxis cli --help | Out-Host
& $pyxis cli project inspect --project 'D:\mods\Example' --access read --json | ConvertFrom-Json
& $pyxis cli entity get --help --json | ConvertFrom-Json
```

MCP 客户端以本地子进程运行程序，通过标准输入输出 (stdio) 通信。按客户端格式填写以下启动参数，路径使用本机绝对路径。

```json
{
  "command": "D:\\Tools\\pyxis-ad-astra.exe",
  "args": ["mcp", "--project", "D:\\mods\\Example", "--access", "propose"]
}
```

- 独立运行时可用 `--game` 指定游戏目录、重复使用 `--reference` 指定引用 Mod。若项目已在桌面打开，从第一次读取起加 `--context desktop`，沿用桌面的已保存内容和来源顺序。桌面会保护与本次写入冲突的未保存输入。
- `read` 用于查询，默认的 `propose` 还可用 `change_plan` 生成改动清单。由调用方展示差异、确认授权。受信任务在同一范围以 `--access apply` 启动，将 `planId` 和原来的 `operations` 交给 `change_apply`。删除、批量替换或覆盖、Java 构建和部署需要各自的额外授权。
- 单次请求上限为 8 MiB。用紧凑 UTF-8 JSON 计算，分页查询去掉 `cursor` 或 `offset` 后的参数和提案的 `operations` 各自最多 8,384,512 字节。文件或目录成员的路径很长时，程序会为查看变动预留更多空间。用提案的 `budget` 核对实际操作上限和余量。收到 `external.plan_too_large` 时，缩小本次修改范围，保持有关联的操作在同一份提案内。
- 记录、装配、校验与配置查询按紧凑 JSON 计算，每页业务结果上限为 256 KiB。MCP 另外封装协议字段、文本和结构化内容。返回 `nextCursor` 时，保留原参数，带上 `cursor` 继续读取。遇到 `chunk` 时按顺序拼接 `chunk.text`，凑齐 `totalBytes` 个 UTF-8 字节再解析该页 JSON。来源变化时重新读取第一页。
- 等待写入回复，再用 `change_verify` 核对提案中的 `files` 并回读目标。收到冲突、连接中断或提交阶段错误时先确认磁盘状态，避免重复执行。可用工具及其参数以当前程序的 `cli --help --json` 或 MCP 的 `tools/list` 为准。

### 在 Codex 中接入

把路径换成程序和已授权 Mod 的绝对路径。在受信任项目的 `.codex/config.toml` 中加入以下配置，所有项目共用时可放入 `~/.codex/config.toml`。用 `codex mcp list` 检查配置，在 Codex 终端界面用 `/mcp` 查看连接。详见 [Codex 的 MCP 配置](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)。

```toml
[mcp_servers.pyxis]
command = 'D:\Tools\pyxis-ad-astra.exe'
args = ['mcp', '--project', 'D:\mods\Example', '--access', 'propose']
```

可以向 Codex 提交下面的请求。

> 用 pyxis 的 `project_inspect` 核对项目，查出本地武器 atlas 的 OPs。若当前为 6，拟改成 8，用 `change_inspect` 展示修改前后的内容，交付原始 `operations`、`planId` 和 `files` 供我审阅。

同一次 MCP 会话可以凭 `planId` 取回已保存的提案。换进程时，审阅和发布都要带上原始 `operations`。只在确认后给发布进程 `apply` 权限。

### 审阅和发布一次修改

下面的 PowerShell 示例使用同一个授权项目，每条 CLI 命令都启动新进程。将路径和武器 ID 替换为自己的数据。示例只处理已有的 UTF-8 武器表，先显示提案和完整文件，再询问是否发布。项目已在桌面打开时，在 `$scope` 数组中追加 `'--context', 'desktop'`，并给上面的 MCP 参数加上同一对值。

```powershell
$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$pyxis = 'D:\Tools\pyxis-ad-astra.exe'
$scope = @('--project', 'D:\mods\Example')
$id = 'atlas'

function Invoke-Pyxis($group, $command, $body, $access = 'read') {
    $json = ConvertTo-Json -InputObject $body -Depth 20 -Compress
    $reply = $json | & $pyxis cli $group $command @scope --access $access --stdin --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $null -eq $reply) { throw "Pyxis $group $command ($LASTEXITCODE)" }
    return $reply
}

$catalog = & $pyxis cli --help @scope --access propose --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw '无法读取命令目录' }
$catalog.tools.command | Out-Host
Invoke-Pyxis project inspect @{} | Select-Object modId, modRoot | Format-List | Out-Host
$query = @{ kind = 'weapon'; ids = @($id); fields = @('id', 'name', 'OPs') }
$current = Invoke-Pyxis entity get $query
if ($current.records.Count -ne 1 -or $current.records[0].fields.OPs -ne '6') { throw '请核对武器和当前值' }

$operations = @(@{ operation = 'set_field'; kind = 'weapon'; id = $id; field = 'OPs'; expected = '6'; value = '8' })
$plan = Invoke-Pyxis change plan @{ operations = $operations } propose
$reviewed = @{ planId = $plan.planId; operations = $operations }
$plan | ConvertTo-Json -Depth 20 | Out-Host
if ($plan.files.Count -ne 1 -or $plan.files[0].path -ne 'data/weapons/weapon_data.csv') { throw '请核对修改范围' }
foreach ($side in 'before', 'after') {
    Write-Host $side
    $offset = 0
    do {
        $page = Invoke-Pyxis change inspect ($reviewed + @{ path = $plan.files[0].path; side = $side; offset = $offset }) propose
        if ($null -eq $page.text) { throw '请单独核对文件编码和原始字节' }
        Write-Host $page.text -NoNewline
        $offset = $page.nextOffset
    } while ($null -ne $offset)
    Write-Host
}

function Test-PyxisResult {
    $check = Invoke-Pyxis change verify @{ files = @($plan.files) }
    $saved = Invoke-Pyxis entity get $query
    $check | ConvertTo-Json -Depth 20 | Out-Host
    $saved.records.fields | ConvertTo-Json | Out-Host
    if (-not $check.verified -or $saved.records[0].fields.OPs -ne '8') { throw '请人工核对实际文件和武器数据' }
}

if ((Read-Host '核对项目、目标和全部差异后，输入 APPLY 发布') -ceq 'APPLY') {
    $receipt = Invoke-Pyxis change apply $reviewed apply
    $receipt | ConvertTo-Json -Depth 20 | Out-Host
    Test-PyxisResult
}
```

### 按结果恢复

CLI 的错误信息写入标准错误，MCP 工具错误查看 `structuredContent`。保留提案的 `files` 和当前 PowerShell 会话，按错误状态处理。

| 状态                                | 处理                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `plan.stale`                        | 重新读取项目来源和目标值，重新生成提案，核对新的差异和 `planId` 后再授权。                                    |
| `project.busy`                      | 等待正在进行的保存或构建完成。桌面项目先处理未保存的输入，刷新后以相同上下文重新读取和审阅。                  |
| `committedStage=receipt`            | 写入已经提交。只执行 `Test-PyxisResult`，用提案里的文件摘要和回读值核对结果。                                 |
| `external.output_failed` 或连接中断 | 保留收到的 `planId`、`committed` 和 `verified`。先运行 `Test-PyxisResult`，按实际磁盘状态决定是否需要新提案。 |

## 从源码运行

开发环境：Windows、Node.js `26.15.1`、npm `12.2.3`、Rust `1.101.0` 与 MSVC C++ 构建工具。
Rust 版本由 [rust-toolchain.toml](rust-toolchain.toml) 固定，依赖与命令见 [package.json](package.json)。

安装依赖并启动桌面开发模式：

```powershell
npm install
npm.cmd run tauri -- dev
```

构建 Windows 可执行文件前请先保存编辑内容。构建会强制结束所有同名桌面、CLI 和 MCP 进程。

```powershell
npm.cmd run tauri -- build --no-bundle
```

构建包含前端类型检查与生产资源打包，生成文件位于：

```text
src-tauri\target\release\pyxis-ad-astra.exe
```

项目基于 Tauri 2、Vue 3、TypeScript、Rust、Pinia、Naive UI 与 Canvas 2D 构建。
开发流程与验证命令见 [贡献指南](CONTRIBUTING.md)。

## 交流与贡献

欢迎通过 [Issues](https://github.com/Delapsa-Lanterna/Pyxis-ad-Astra/issues) 反馈问题或提出想法，也欢迎提交 Pull Request。
参与开发请阅读 [贡献指南](CONTRIBUTING.md)；版本信息见 [更新日志](CHANGELOG.md)。

## 许可

项目采用 [GPL-3.0](LICENSE) 许可。
