# libmpv（LGPL 构建）随包说明

本目录存放 HASHITA 内嵌播放器运行时使用的 `libmpv-2.dll` 及其许可证、构建信息。

## 文件

| 文件 | 说明 |
| --- | --- |
| `libmpv-2.dll` | 64 位 Windows LGPL 构建，`mpv v0.42.0`，SHA-256 `94fb87247732c59915cd59808bc582e843a71c22214b7b6c1e5563aa8149cef4` |
| `LICENSE.LGPL` | GNU LGPL v2.1 许可证正文（mpv 自身） |
| `LICENSE.LGPL-3.0` | GNU LGPL v3 许可证正文（内嵌 FFmpeg 使用 `--enable-version3`） |
| `ffmpeg-configuration.txt` | 从 DLL 读取到的 FFmpeg 构建参数（`ffmpeg-version: git-2026-11-04-baa68e6`） |

## 来源与许可证

- **mpv**：`mpv v0.42.0`，来自上游发布的
  `libmpv-v0.42.0-x86_64-w64-mingw32-lgpl.zip` 预构建包。
  查询 DLL 内 `mpv-configuration` 可见 `-Dgpl=false`，即未启用 GPL 组件，
  按 **LGPL-2.1-or-later** 分发。源码：<https://github.com/mpv-player/mpv/releases/tag/v0.42.0>。
- **FFmpeg**：`git-2026-11-04-baa68e6`（上游快照，源码：<https://git.ffmpeg.org/ffmpeg.git>，
  GitHub 镜像 <https://github.com/FFmpeg/FFmpeg>）。内嵌构建参数见
  `ffmpeg-configuration.txt`：未启用 `--enable-gpl` / `--enable-nonfree`，启用了
  `--enable-version3`，因此按 **LGPL-3.0-or-later** 分发。
- DLL 的 PE 导入表只含 Windows 系统 DLL（UCRT / Win32 / Direct2D / DirectWrite 等），
  没有额外的 MinGW 运行时 DLL 依赖；FFmpeg 等库静态编入 `libmpv-2.dll`。

## 动态链接与替换（LGPL 义务）

HASHITA 通过 `LoadLibrary` 在运行时加载 DLL（默认搜索 exe 同级的
`libmpv\libmpv-2.dll`、`libmpv-2.dll` 或 `resources\libmpv\libmpv-2.dll`，
也可用环境变量 `HASHITA_LIBMPV` 指定），不把 libmpv 静态链接进主程序。
安装目录中的 `libmpv\libmpv-2.dll` 可由用户自行替换为兼容的修改版本。

随安装包一并分发 `THIRD-PARTY-NOTICES.md`、上述许可证正文与 FFmpeg 构建参数。
如果需要与二进制对应的完整源码或构建脚本，请通过 HASHITA 仓库联系维护者，
或直接使用上面列出的 mpv / FFmpeg 上游源码与 `ffmpeg-configuration.txt` 中的参数构建。
