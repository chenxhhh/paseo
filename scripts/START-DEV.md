# Paseo Desktop 开发启动脚本（Windows）

本目录下的 `start-paseo-dev.ps1` 与 `start-paseo-dev.bat` 是 **Paseo Desktop 源码模式启动入口**，用于在 Windows 上以真实用户数据启动桌面端（Electron + Metro + 后台 daemon）。

## 启动方式

在 **仓库根目录**（`paseo/`）下执行：

```powershell
.\scripts\start-paseo-dev.bat
```

或直接：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-paseo-dev.ps1
```

> 脚本会自动向上查找 Paseo 仓库根（同时存在根 `package.json` 与 `packages/server/package.json` 的目录），无论从 `scripts/` 内还是从仓库外一份兄弟副本运行时都能正确定位，不会误落到盘符根目录。

## 与官方 `scripts/dev.ps1` 的区别

- `scripts/dev.ps1`：官方入口，使用**临时 HOME**（或按 worktree 派生）、daemon 端口 **6768**、纯 `watch` 模式。
- `scripts/start-paseo-dev.ps1`：**本机源码运行入口**，使用**真实用户 HOME** `~/.paseo`、daemon 端口 **6767**，并聚焦依赖与 `dist` 过期自愈。两者用途不同，不要互相覆盖。

## 脚本做了什么（4 个阶段）

| 阶段                | 动作                                                                                                                                                                                                                            | 解决的坑                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `[1/4]` 依赖就绪    | 检查 `node_modules/.bin/tsc`，缺失则 `npm install`；检查 5 个内部包（protocol/client/highlight/plugin/relay）的 dist 探针文件，缺失则 `npm run build:server-deps`；探针在但 src 比 dist 新的包按依赖序增量重建（protocol 先行） | `'tsc' 不是内部或外部命令`；`Cannot find module '@getpaseo/...'`；git pull 后旧 dist 引发 TS2307/TS2339 |
| `[2/4]` server dist | 比对 server 源码是否有更新，有则重建 `@getpaseo/server`                                                                                                                                                                         | 桌面 daemon 加载的是 `dist` 而非 TS，源码改动后 dist 过期导致 provider 探测失败                         |
| `[3/4]` 端口 6767   | 若 6767 被已打包版或旧源码 daemon 占用，自动停止并重启                                                                                                                                                                          | 开发客户端误连已安装版 daemon、或复用旧 daemon 不加载新 dist                                            |
| `[4/4]` 启动桌面端  | 设定 `PASEO_HOME` 等环境变量后调用 `packages/desktop/scripts/dev.ps1`                                                                                                                                                           | —                                                                                                       |

## 自愈逻辑（防坑）

Metro 异常退出时，启动器会在原端口重试，保留 Electron 和它管理的 daemon。60 秒内最多重试 3 次，间隔为 1、2、4 秒。最近一次退出的时间、退出码和标准错误末尾保存在 `.dev/metro-last-crash.log`，分享前请检查是否含本地路径或敏感内容。

如果 Metro 恢复后页面仍断开，刷新桌面窗口即可。达到重试上限后，保持桌面端打开，在 `packages/app` 下用 PowerShell 单独启动 Metro，将 8081 换成启动时打印的端口。

```powershell
$env:PASEO_WEB_PLATFORM = "electron"
npx expo start --localhost --port 8081
```

首次 clone 或重建 `node_modules` 后，不需要手动预构建 —— 脚本会自动补齐依赖与内部包 dist，直接启动即可。

## 注意

- 仅适用于 Windows 桌面调试；macOS/Linux 请使用仓库内对应脚本。
- 若 6767 端口被其他程序占用且脚本提示确认，请先关闭对应进程再重跑。

## 仓库外快捷入口（符号链接，勿放副本）

如需在仓库外保留快捷入口（例如仓库的父目录），请放**符号链接**而非文件副本，避免出现两份漂移：

```powershell
New-Item -ItemType SymbolicLink -Path <外部目录>\start-paseo-dev.ps1 -Target <仓库根>\scripts\start-paseo-dev.ps1
New-Item -ItemType SymbolicLink -Path <外部目录>\start-paseo-dev.bat -Target <仓库根>\scripts\start-paseo-dev.bat
```

注意：通过符号链接运行时，脚本以**链接所在目录**为 `$PSScriptRoot`（`MyInvocation.MyCommand.Path` 也解析为链接路径而非目标路径），因此定位走「兄弟目录 `<链接目录>\Paseo\paseo`」分支；若布局不满足，设置 `PASEO_ROOT` 环境变量即可。
