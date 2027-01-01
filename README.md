<p align="center">
  <img src="apps/web/public/icon-512.png" width="112" alt="Saidone">
</p>

<h1 align="center">Saidone</h1>

<p align="center">
  <b>说完，就做好了。</b><br>
  说出一批需求，AI 拆开、同时做、检查好，再合并上线。上线前问不问你，由你定。
</p>

<p align="center"><i>Said. Done.</i> — Say what you want built. Saidone splits it up, has Claude Code, Codex or Antigravity build it in parallel, checks it, and ships it.</p>

<p align="center">
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-black?logo=apple">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A522.13-3fb37f?logo=node.js&logoColor=white">
  <img alt="MIT" src="https://img.shields.io/badge/license-MIT-blue">
</p>

<p align="center">
  <img src="docs/media/saidone/workbench.png" width="900" alt="一句话里的三件事分成三组同时做，顶部看得到每组走到哪一步">
</p>

## 它怎么做事

1. **你说需求。** 一句话里有几件事都行，像平时聊天一样说。
2. **它拆开。** 互不相干的各走一条 lane（一组需求加一个独立的 Git 工作树），同时做，互不影响。
3. **它检查。** 跑项目自己的类型检查和测试；跳过测试、删断言这类做法会被拦下来。没通过就发回去修。
4. **它上线。** 做好的汇成一趟“班车”，合在一起再检查一遍，然后合进主干；配了发布命令就接着发布。

哪一步走到哪了，对话顶部一直看得到。卡住了你可以重试、跳过、换个对话接手、标记完成，合并之后也能撤回。

## 有什么不一样

- **调度不花 token。** 排步骤、跑检查、合并、开 PR 都是普通程序做的。只有写代码、审查和修复会用到 AI。
- **断线不丢。** 对话跑在 tmux 里，合盖、断网、重启 Saidone 都不会打断。
- **用你已有的 CLI。** Claude Code、Codex、Antigravity 都行，跑在本机或任意一台 SSH 机器上，用你自己的账号。
- **额度快用完会等。** 5 小时额度到了你设的百分比，就不开新的活，重置后自动继续；周额度到了会先问你。Claude 和 Codex 报了额度时有效。
- **没有 GitHub 也能用。** 有的话，PR 会自动开好、自动同步。

## 流水线自己定

<img src="docs/media/saidone/pipeline-ai.png" alt="AI 读过项目后给出三条流水线">

- **让 AI 生成：** 它读一遍项目，认出检查命令，给出几条轻重不同的让你选。只花这一次 token，之后照着跑。
- **一句话就能改：** “改数据库时先问我”。改了什么会标出来，你同意才生效。
- **积木和代码两种看法：** 拖拽、开关，或者直接改 YAML，两边同步。
- **存成公共模板：** 别的项目直接用，命令自动换成那个项目自己的。

```yaml
name: 日常
lane:                 # 每组需求各走一遍
  - prepare
  - develop
  - check
  - run: npm run e2e
    name: 端到端测试
    when: "apps/web/**"   # 只在改到这些文件时跑
    on_fail: fix 2        # 没通过就发回去修，最多 2 次
  - merge
train:                # 全部汇合后走一遍
  - check
  - confirm           # 等你点一次；去掉就全自动
  - merge
```

<img src="docs/media/saidone/departure.png" alt="检查都通过后，等你点发车">

## 安装

需要 macOS、Node.js ≥ 22.13、`git`、`python3`，以及至少一个已经登录的 CLI：`claude`、`codex` 或 `agy`。建议装上 `tmux`（断线不丢靠它）和 `gh`（开 PR 用）。

```sh
git clone https://github.com/lileilei2023/saidone.git
cd saidone
npm ci
npm run saidone
```

然后打开 <http://127.0.0.1:48740>，添加一个项目，开始说需求。以后启动用 `npm run relay:start`；更新用 `git pull && npm ci && npm run saidone`。

| 环境变量 | 作用 | 默认 |
|---|---|---|
| `RELAY_PORT` | 端口 | `48740` |
| `RELAY_DB_PATH` | 数据库位置 | `~/.saidone/saidone.sqlite` |

只监听本机 `127.0.0.1`。代码和对话留在你的机器上，模型请求由各个 CLI 用你自己的账号发出。

**为什么有些名字还叫 relay？** Saidone 之前叫 Relay。环境变量、`~/.relay` 目录、`relay/` 分支和提交里的 `Relay-Item` 保持原名，这样已有的对话和分支都能接着用。

## 合上盖子也继续

设置 →「执行器」里可以选 Saidone 跑在哪里，随时切换：

- **轻量模式（默认）：** 跑在你面前的电脑上，通过 SSH 使用其他设备，那边不用装 Saidone。合上盖子后，正在写的这一轮会做完，流水线等你打开再继续。
- **常驻模式：** 跑在你选的设备上，切换时通过 SSH 自动装到那边的 `~/.saidone/resident`。你的电脑可以合上，网址不变，也不用开放端口。那台设备需要 Node.js 22.13 以上，系统和芯片要和你的电脑相同；它重启后，等你的电脑再次连上，Saidone 会自动启动。

## 产物

每个对话有自己的产物目录（环境变量 `RELAY_OUT`）：本机在数据库旁边的 `out/<会话 ID>/`，SSH 机器在 `~/.relay/out/<会话 ID>/`。AI 把给人看的文件放进去，就会出现在右侧的“产物”里。删除对话不会删掉磁盘上的文件，需要自己清理。

## 开发

```sh
npm run relay:typecheck     # 类型检查
npm run relay:test          # 网页和服务端测试
npm run relay:dev:server    # 开发模式的服务端
npm run relay:dev:web       # 开发模式的网页
```

代码在 `apps/server`、`apps/web` 和 `packages/shared`。设计取舍见 [docs/relay-roadmap.md](docs/relay-roadmap.md)。

## 它的前身：Catmux

仓库里还留着最早的 Catmux，一个轻量的远程 tmux 工作台，可以单独安装使用。说明见 [docs/catmux.md](docs/catmux.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。
