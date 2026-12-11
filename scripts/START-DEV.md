# 在 Windows 启动 Paseo Desktop 开发版

在当前检出目录安装依赖后，运行 `scripts\start-paseo-dev.bat`。脚本构建服务端，再启动 Electron 和 Metro。

开发 daemon 监听 `127.0.0.1:6768`，状态保存在当前检出的 `.dev/paseo-home`。首次启动会在该目录生成 `config.json`。如果已有配置，把其中的 `daemon.listen` 设为 `127.0.0.1:6768`。如果端口已被其他服务占用，先在该服务自己的终端中结束它。

关闭启动脚本所在的终端即可结束桌面开发进程。其他开发命令见 [开发文档](../docs/development.md)。
