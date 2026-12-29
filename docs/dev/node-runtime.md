# bridge 用哪个 Node

macOS 上，bridge 用自己的一份 Node：`~/.local/lib/lark-channel-node/bin/node`，来自 nodejs.org，由 `bin/bridge-node-update` 自动更新，和 Homebrew 的 node 无关。没有这份时退回 Homebrew 的（`src/daemon/launchd.ts` 的 `STABLE_NODE_PATHS`）。

## 为什么不用 Homebrew 的

- macOS 把「桌面文件夹」这类授权绑在程序的代码签名上。Homebrew 的 node 是 ad-hoc 签名，每升一次级就是一个新程序，要有人在屏幕上点「允许」；bridge 的代码在桌面目录下，没点之前起不来。2026-12-29 清晨因此离线 2 小时 37 分。
- nodejs.org 的 node 由 Node.js Foundation 签名。在同一路径原地替换，授权继续有效：12-29 实测 26.15.0 授权一次，换成 26.15.1 没有弹窗。
- 必须是真实文件，不能是指向带版本号目录的软链：授权记在解析后的路径上。
- 弹窗出现时进程不报错也不退出，launchd 仍显示「在运行」。只看进程在不在发现不了，要看 `~/.lark-channel/ha-duty` 还在不在更新（bridge 不管当不当班都每 5 秒写一次）。

## 其他要读桌面目录的定时任务

launchd 直接拉起的程序，凡是要读「桌面 / 文稿 / 下载」，都用这份 node 带起来（`node -e 'spawnSync(...)'`），授权算在它头上。不要直接用 Homebrew 的 node 或 python3：它们都是 ad-hoc 签名，升级后同样会卡在弹窗。现在这样跑的有 `com.occam.ext-libs`、`com.occam.ext-libs-peers`、`com.occam.standby-feed`。

改 plist 用 Python 的 `plistlib`，改完回读核对：`plutil -replace ProgramArguments.0` 是在数组里插入一项，不是替换。

## 自动更新

launchd 任务 `com.occam.bridge-node-update` 每天 02:30 跑 `~/.local/bin/bridge-node-update`（launchd 读不了桌面目录，所以用复制过去的一份；改了 `bin/` 里的要重新复制）：

1. 只跟当前大版本，只取发布满 3 天的版本；校验 SHA-256 和 Node.js Foundation 签名。
2. 等 bridge 空闲（最多 90 分钟，等不到就第二天再来），停 bridge、换文件、启动。
3. 150 秒内没有正常工作并稳定 30 秒，就把 node 和 plist 都退回原样再启动，并私聊告警；这个版本不再重试。

换大版本要人来定：手工放一份新的大版本到上面的路径，之后自动跟新的大版本。

`bridge-node-update --check` 只看不动。日志：`~/.local/state/bridge-node-update.log`。

## 换一台机器或重新授权

第一次在新机器上用这份 node 时会弹一次「桌面文件夹」，点「允许」。辅助功能、屏幕录制也按程序授权，要用到读屏、点击的功能时，在系统设置里给这个路径各开一次。
