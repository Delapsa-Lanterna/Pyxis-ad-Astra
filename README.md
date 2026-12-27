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

- 独立运行时可用 `--game` 指定游戏目录、重复使用 `--reference` 指定引用 Mod。若项目已在桌面打开，从第一次读取起加 `--context desktop`，沿用桌面的已保存内容和来源顺序。存在未保存的输入时，桌面会保护草稿并拒绝写入。
- `read` 用于查询，默认的 `propose` 还可用 `change_plan` 生成改动清单。由调用方展示差异、确认授权。受信任务在同一范围以 `--access apply` 启动，将 `planId` 和原来的 `operations` 交给 `change_apply`。删除、批量替换或覆盖、Java 构建和部署需要各自的额外授权。
- 等待写入回复，再用 `change_verify` 核对提案中的 `files` 并回读目标。收到冲突、连接中断或提交阶段错误时先确认磁盘状态，避免重复执行。可用工具及其参数以当前程序的 `cli --help --json` 或 MCP 的 `tools/list` 为准。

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
