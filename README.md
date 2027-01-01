<p align="center">
  <img src="web/icon-512.png" width="128" alt="Catmux">
</p>

<h1 align="center">Catmux</h1>

<p align="center">
  <b>远程的 Claude，本地的体验。</b><br>
  Claude Code / Codex 跑在你的服务器上，Mac 上一个窗口管住所有机器；合盖、断网回来，还是原来那一行。
</p>

<p align="center">
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-black?logo=apple">
  <img alt="zero dependencies" src="https://img.shields.io/badge/npm%20install-不需要-f0703a">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A518-3fb37f?logo=node.js&logoColor=white">
  <img alt="MIT" src="https://img.shields.io/badge/license-MIT-blue">
</p>

<p align="center">
  <img src="docs/media/hero.gif" width="880" alt="Catmux：左边设备与会话，中间真实 tmux 终端，右边文件与逐文件 diff">
</p>

```zsh
curl -fsSL https://raw.githubusercontent.com/lileilei2023/catmux/main/install.sh | bash
```

---

## 为什么做 Catmux

把 Claude Code 放到 Mac mini、GPU 机、云主机上跑很香：不占笔记本、合盖也不停。
但真这么用起来，每天都在忍这三件事：

| 痛点 | 用 Catmux |
|---|---|
| **远程用 Claude，不像在本机**：截图传不过去、复制不出来、看不到它改了哪些文件 | 粘贴截图自动传到那台服务器、插入远端路径；tmux 里复制的内容直达 Mac 剪贴板；不闪屏；右侧就是服务器上的文件树、编辑和逐文件 diff |
| **好几台服务器、十几个会话**，ssh 窗口切到崩溃 | `~/.ssh/config` 里的设备和本机排在左侧，一屏看全；Claude、Codex 都能管；后台会话有新输出会亮起来 |
| **一断线就慌**：合盖、换 Wi-Fi、刷新页面，任务还在不在？ | Claude 一直在服务器自己的 tmux 里跑，Catmux 只负责“看”；重连就回到**原来那个会话、原来那一行**，断多久都行 |

而且服务器上**什么都不用装**：只要 `tmux` 和 `python3`，用的就是原生 `claude` / `codex` 命令，不换启动方式、不装 wrapper、不经过任何中转服务器；已经在跑的 tmux 会话可以直接导入。

## 功能

### 断线不丢，回到原来那一行

- 每个会话都是那台设备上的一个 tmux 会话，关掉 Catmux、关掉浏览器、笔记本合盖，都不影响它在服务器上继续跑。
- 网络恢复后自动重连到**同一个**会话，画面和滚动历史都在；可选 `tssh` UDP 连接，换网络也不掉。
- 新建会话时选好设备和目录，或者把已有的 tmux 会话导入进来。

### 三栏工作台

<img src="docs/media/workbench.png" alt="三栏工作台">

- **左**：按设备分组的会话，`＋` 在任意设备上新建；右键连接、重命名、复制附着命令。
- **中**：真实的远端 tmux 终端（xterm.js），字体、专注模式、`⌘B` / `⌘⌥B` 随手收起两侧。
- **右**：远端项目的文件 / Git 变更 / **终端**。文件结构一次加载并缓存，刷新页面瞬间出现；“终端”页签在会话所在目录（任务的 worktree）开一个 shell，跑测试、看日志不用另开窗口，同样断线不丢；右键“新建文件夹”。

### 每个任务一个独立 worktree，收尾一键开 PR

<table>
<tr>
<td width="50%"><img src="docs/media/create.png" alt="新建任务"></td>
<td width="50%"><img src="docs/media/end-task.png" alt="结束任务并开 PR"></td>
</tr>
<tr>
<td>新建任务：<code>~/</code> 路径补全（目录还不存在就一键在那台设备上创建）、选起点分支（每个项目可设默认，比如 <code>develop</code>）、选权限模式（默认 / 自动编辑 / 完全权限）并可透传任意参数。</td>
<td>结束任务：先告诉你还有几个提交没 push、有没有未提交改动、PR 是否合并；推送并用 <code>gh</code> 开 PR，或在 PR 合并后清理 worktree 和分支。</td>
</tr>
</table>

- 不是 Git 仓库也能用：自动取消 worktree，直接在该目录运行 Codex / Claude。
- 清理只在**确认已合并**时才允许：GitHub 显示 PR 为 MERGED（兼容 squash），或 git 证明分支内容已进入目标分支（适用于 Gitee / GitLab / 本地合并）。
- 从不 `--force`，从不自动提交；有未提交改动会先列出来让你决定。
- 主仓库在外置盘而盘没挂上时，给出“磁盘未挂载”的明确提示，而不是一串 git 报错。

### 看得见 agent 在改什么

<img src="docs/media/files.png" alt="文件树、语法高亮预览与编辑">

- 语法高亮预览、显式进入编辑、`⌘S` 保存；保存前校验远端版本，agent 同时改了就提示冲突，**绝不覆盖**；原文件私有备份。
- 可以切换浏览“Agent worktree / 原项目 / 跟随终端当前目录”。
- 图片直接预览；右键插入或复制远端绝对路径、scp 地址。

### 终端里那些细节

- **不闪烁**：tmux 以 `sync` 能力输出，前端按帧绘制。
- **能复制**：⌥ 拖动选择；tmux 复制模式经 OSC 52 直达 Mac 剪贴板；右键“复制最近输出 / 在右侧查看终端历史”。
- **鼠标不卡**：Claude Code 等开启的“鼠标移动上报”会被合并，不会把输入挤到排队。
- **能漫游**：可选 `tssh` UDP 连接，换网络、合盖回来接着用。

## 和其他方案有什么不同

| | Catmux | 官方 Remote Control | 手机端（如 Happy） | 本机并行工具（如 Conductor） | ssh + tmux |
|---|---|---|---|---|---|
| 会话跑在哪 | 你的任意服务器 | 开着终端的那台机器 | 运行 wrapper 的机器 | 本机 | 服务器 |
| 多台服务器一屏管 | ✅ | — | — | — | — |
| 断线后回到原会话 | ✅ 无超时 | 断网约 10 分钟超时 | ✅ | — | ✅ 需手动 attach |
| 服务器上要装什么 | `tmux` + `python3` | Claude Code 自带 | wrapper + 同步服务器 | — | `tmux` |
| 远端文件树 / diff / 截图上传 | ✅ | — | — | 仅本机 | — |
| 手机上用 | — | ✅ | ✅ | — | 用 SSH App |

Catmux 定位是**桌面上的主力工作台**，不是手机遥控器；想在手机上看一眼，可以和上面的工具一起用，互不冲突。

## 安装

```zsh
curl -fsSL https://raw.githubusercontent.com/lileilei2023/catmux/main/install.sh | bash
```

访问不了 `raw.githubusercontent.com`（国内网络常见）时，用 git 克隆后运行安装脚本，效果相同：

```zsh
git clone git@github.com:lileilei2023/catmux.git ~/.local/share/catmux/app
~/.local/share/catmux/app/install.sh
```

- 需要 Node.js ≥ 18、`python3`、`git`、`ssh`。**不需要 `npm install`**，前端依赖随仓库提供。
- 可选：`tmux`（使用“本机”设备）、`tssh`（`brew install trzsz-ssh`，UDP 漫游）、`gh`（查 PR / 开 PR）。
- **远端设备什么都不用装**，只要有 `tmux` 和 `python3`。

装好之后：

```zsh
catmux open                 # 启动并打开窗口（也可以双击 应用程序 → Catmux，或固定到 Dock）
catmux status | logs        # 状态 / 日志
catmux update               # 更新到最新版
catmux autostart on|off     # 登录后自动启动（默认关）
catmux icon cat|robot|cloud|classic
catmux doctor               # 检查依赖
catmux uninstall            # 移除命令 / 服务 / 启动器（不动数据与各设备上的会话）
```

在 Chrome 打开 <http://127.0.0.1:48731> 后点地址栏右侧“安装”，就是一个独立窗口的 App。

### 在页面里添加远程设备

终端反复显示 `open terminal failed: not a terminal` 时，表示 tmux 的终端附着失败，不等于任务已丢失。页面会停止对此类错误自动重试。右键原会话，选择 **“使用 SSH TCP 重新连接（不重建任务）”**：保留任务 ID、目录和远端 tmux，仅切换并保存该任务的连接方式。不要先创建副本或重建任务；若普通 SSH 也失败，再检查远端终端环境。

右键任务选择 **“检查 / 清理终端连接（保留任务）”**，可查看连接数并确认断开所列客户端。正在查看该任务的其他窗口也会断开，但不会停止 tmux 会话或 agent。新版本记录自己附着的客户端 PID，在断开、传输退出、后端重启时核对并释放该客户端，不会按任务名批量清理其他人的连接。网络不可达时清理可能失败，页面会提示，此时待网络恢复后手动检查。

推荐使用页面顶部的 **“脚本接入”**，不用手动复制公钥：

1. 打开“管理设备 · 添加 SSH 主机”，选择**远程设备的系统**（不是浏览器所在设备的系统）。
2. 选择运行 Catmux 的 Mac 上的 SSH 密钥。没有密钥时，点击创建专用密钥并确认：生成 `~/.ssh/id_ed25519_catmux`，不覆盖已有文件。该专用密钥不设口令，私钥权限为 0600；需要口令保护时请用下面的手动方式生成，并加载到 Agent。
3. 下载对应脚本，传到远端，以计划用于 SSH 登录的用户执行。脚本只携带 **公钥**，没有私钥或密码。会先请求授权；已有公钥不会被清空，重复执行不会重复添加。安装软件、开启服务和防火墙需要额外确认及管理员权限。

macOS：在远端“终端”进入下载目录，执行：

```sh
bash ./catmux-setup-macos.sh
```

Linux（包括 WSL）：以目标用户运行，不要使用 `sudo bash`，脚本会在需要时请求 sudo：

```sh
bash ./catmux-setup-linux.sh
```

Windows：用目标本地账号打开**管理员 Windows PowerShell**，进入脚本目录：

```powershell
Unblock-File -LiteralPath .\catmux-setup-windows.ps1
& .\catmux-setup-windows.ps1
```

如组织策略禁止执行脚本，请向管理员申请，不要绕过策略。Windows 目前只支持普通本地账号；管理员账号使用的授权文件可能被多个管理员共享，脚本会再次要求确认。原生 Windows 只能测试 SSH 认证，**不能运行 Catmux 的 tmux 任务**；运行任务请在 WSL 内执行 Linux 脚本，连接 WSL 的 SSH 服务。

4. 将输出中从 `CATMUX_DEVICE_BEGIN` 到 `CATMUX_DEVICE_END` 的完整块粘回页面，点“导入连接结果”。选择 Catmux 主机能访问的地址（跨网络可能需 VPN、端口转发或手动填写公网地址），确认结果来自刚执行的脚本，然后保存。
5. 在 Catmux 所在 Mac 的终端执行页面给出的 `ssh <设备别名>`，将首次连接提示中的 SHA256 主机指纹与页面展示的脚本指纹核对；一致才接受。退出后点击“测试 SSH 连接”。保存后设备出现在下拉框中，不需要重启。

脚本执行成功不代表网络一定可达；仍需 SSH 服务、正确端口和防火墙放行。配对结果在生成后 24 小时或 Catmux 后端重启时失效，失效后重新下载执行。导入不会自动保存设备或信任主机密钥，也不会关闭密码认证。自定义 SSH 授权路径请采用手动配置。

#### 手动配置（已有 SSH 登录时也可直接使用）

1. 打开左侧 **“管理设备 · 添加 SSH 主机”**。
2. 粘贴 `ssh ubuntu@192.168.1.10 -p 22` 后点“填入”，或填写设备别名、主机地址、用户名和端口。命令只用于解析，不会执行；支持 `-p` 和 `-i`，不支持任意 shell 命令。
3. 选择 **SSH Agent / 系统默认密钥**，或指定运行 Catmux 的这台 Mac 上的私钥路径，例如 `~/.ssh/id_ed25519`。常见密钥文件有候选列表，**不会读取、上传私钥内容**；不要选择 `.pub` 公钥。
4. 新任务默认使用 **SSH TCP**，无需安装 tssh。可选 **tssh UDP**：本机需有 tssh、远端需有 tsshd，并且网络支持 UDP；两者共用 SSH 配置与认证。修改默认值不改变已有任务。
5. 点 **“保存并加入设备列表”**，设备立即进入左侧和新建任务的下拉框，无需重启。点“测试 SSH 连接”可检查认证和远端工具路径；测试不创建 tmux 或 agent。

展开页面的 **“手动连接准备”**，会根据你填写的地址、端口和密钥生成实际命令，每条命令有“复制命令”按钮。这些手动准备命令都在**运行 Catmux 的本机 Mac 的“终端”App**中执行，不要粘贴到页面的 SSH 命令输入框或 agent 对话中。

以下以 `ubuntu@192.168.1.10`、端口 `22`、新密钥 `~/.ssh/id_ed25519_catmux` 为例：

**第一步：本机 Mac，准备密钥。** 已有文件时跳过生成，不覆盖；生成时按提示设置口令，再加载到 Agent。

```zsh
mkdir -p "$HOME/.ssh"
if [ -e "$HOME/.ssh/id_ed25519_catmux" ] || [ -e "$HOME/.ssh/id_ed25519_catmux.pub" ]; then
  printf '%s\n' '密钥文件已存在，跳过生成，不覆盖'
else
  ssh-keygen -t ed25519 -f "$HOME/.ssh/id_ed25519_catmux" -C 'catmux'
fi
ssh-add --apple-use-keychain "$HOME/.ssh/id_ed25519_catmux"
```

**第二步：仍在本机 Mac，把公钥安装到远端。** 首次登录先向管理员核对指纹；一致才输入 `yes`。服务器登录密码在终端输入，Catmux 不会保存它。

```zsh
ssh-copy-id -i "$HOME/.ssh/id_ed25519_catmux.pub" -p 22 ubuntu@192.168.1.10
```

显示 `Number of key(s) added` 表示成功。没有 `ssh-copy-id` 时，使用页面展开的备用命令；它只传输 `.pub` 公钥，追加到远端 `authorized_keys`，不覆盖原有公钥。没有服务器登录权限时，请将公钥交给管理员安装。

**第三步：本机 Mac，验证密钥登录。**

```zsh
ssh -p 22 -i "$HOME/.ssh/id_ed25519_catmux" ubuntu@192.168.1.10
```

出现远端 shell 提示符即登录成功。输入 `exit` 回到本机。页面点“将引导中的密钥用于上方连接配置”，再点“保存并加入设备列表”与“测试 SSH 连接”。保存后页面还会显示 `ssh <实际别名>` 命令。

首次连接未知设备，请在本机终端运行 `ssh <设备别名>`，向管理员核对主机指纹后确认，再回页面测试。指纹发生变化时先核实原因；Catmux 不会关闭校验或自动信任扫描到的密钥。

远端用户的 `~/.ssh/authorized_keys` 需包含对应公钥。加密私钥先加载到 SSH Agent：

```zsh
ssh-add --apple-use-keychain ~/.ssh/id_ed25519  # macOS：交互解锁密钥
ssh dev-server                              # 首次核对并信任主机指纹
```

**本版本不支持页面输入或保存 SSH 密码**。页面只在明确确认后生成专用密钥；公钥安装需要你在远端执行脚本，或按上述终端步骤操作。不要把密码写进 SSH config。若后端以后部署在另一台机器，密钥和 Agent 也应配置在那台机器，而不是浏览器所在的机器。

配置保存方式：

- 页面创建的设备保存在 `~/.ssh/catmux_hosts`（0600），在 `~/.ssh/config` 顶部加入 `Include "~/.ssh/catmux_hosts"`。首次修改已有 config 前生成 `config.catmux-backup.<UUID>` 备份，原主机配置不被覆盖。
- 左侧选择“页面管理”的设备可以编辑；别名不可改，避免已有任务失去设备引用。已有 SSH config 主机只展示，不在页面改写；高级 `ProxyJump` 等配置仍由 SSH config 管理。
- 新设备不能复用已有别名。暂不提供页面删除功能；不要删除正在被任务使用的别名。
- 没装 tssh 也会读取普通 SSH 主机。OpenSSH 回退发现支持常用 Host 和 Include（含文件名通配符）；复杂配置建议使用 tssh 的解析器。

## 安全设计

- 只监听本机 `127.0.0.1`，带 CSRF / Origin 校验；页面不能执行任意命令。
- 所有远端操作走普通 SSH：严格主机密钥校验、不转发任何东西；同一设备复用一条连接。
- 远端用到的协议脚本按 SHA-256 缓存在 `~/.local/share/ai-hub/agent/`，**每次执行前校验哈希**，被改过就重新下发、绝不执行。
- 不读取任何模型配置、登录状态或对话记录；停止只结束对应的 tmux 会话。

## 常见问题

**会影响 Codex / Claude 账号的风控吗？**
Catmux 不代理、也不发起任何模型请求。CLI 就运行在你选的那台设备上，模型请求从那台设备、以它原本的网络发出，和你直接 ssh 上去运行没有区别。

**和直接 ssh + tmux 有什么区别？**
底层就是 ssh + tmux，所以会话和你手动 attach 的是同一个。Catmux 加上的是：多设备一屏管理、断线自动重连到同一会话、远端文件 / diff / 编辑、任务 worktree 与 PR 收尾、截图上传、复制与不闪烁这些体验。

**支持 Linux 远端吗？**
支持，远端只需要 `tmux` 和 `python3`（macOS 用 `zsh -lc`，Linux 用 `bash -lc`）。Catmux 本身目前只在 macOS 上安装。

**会话名为什么是 `aihub-…`？**
Catmux 的前身叫 AI Hub。为了让升级前创建的会话、任务分支（`aihub/<id>`）和设备上的目录继续可用，这些内部名字保持不变。

## 开发

```zsh
npm test                                    # 单元测试：真实 git / tmux / Python，远端在本机模拟
npm run test:web                            # 真实 Chrome 端到端（需要 Playwright；远端为模拟）
CATMUX_LIVE_HOST=<ssh 别名> npm run test:live   # 对真实设备的只读检查
```

截图与宣传视频都来自演示模式下的真实界面（数据全部虚构）：`node promo/capture.js` 截图，`promo/video` 是 Remotion 项目。

第三方前端文件（xterm.js、highlight.js）的许可证见 [`web/vendor/LICENSES.md`](web/vendor/LICENSES.md)。

## Relay 对话产物

每个对话有自己的 `RELAY_OUT`：本机位于 Relay 数据库旁的 `out/<会话 ID>/`，SSH 位于执行机的 `~/.relay/out/<会话 ID>/`（可通过服务端的 `RELAY_STATE_DIR` 改变远端基目录）。把供人查看的文件放在这里，Relay 会自动登记。归档保留文件和登记；删除对话撤销登记和预览权限，磁盘文件保留，需在该执行机上自行清理。

## 许可证

MIT，见 [LICENSE](LICENSE)。
