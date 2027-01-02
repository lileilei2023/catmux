# 流水线编排第 0 步：用真实 Claude 试的结果

2027-01-02。**Claude Code 2.1.354**，模型 `claude-sonnet-5-6`（low effort），tmux 3.7b，权限方式 `--dangerously-skip-permissions`。

结论：计划依赖的四件事都成立，可以继续做 Claude 部分。实现时要注意下面各节的「对实现的要求」。

## 怎么重跑

```sh
# 本机
npx tsx scripts/orchestration-probe.ts --out /tmp/probe-local
# SSH：每个 --hop 是一跳。这次走的是 mini → Air → mini
npx tsx scripts/orchestration-probe.ts --out /tmp/probe-ssh \
  --hop="-F $HOME/.ssh/macbook-air.ssh.conf macbook-air" --hop=macmini
```

脚本开一个交互式 Claude（不用 `claude -p`，会用订阅额度），只在 `/private/tmp/saidone-orch-probe` 和自己的 tmux 服务（`-L saidone-probe`）里跑，不读写 Saidone 的数据库。结束时删掉临时目录、tmux 服务和本次对话的记录。留下两样：`~/.claude.json` 里这个临时目录的一条信任记录、`~/.claude/history.jsonl` 里的输入历史。`--out` 会另存一份对话记录和 `report.json` 供核对。全部通过退出码是 0。

两次运行的环境：

- **本机**：在 Mac mini 上直接执行，没有额外的 ssh 跳。发起它的终端本身是 SSH 起的服务（mini 上常驻的 Saidone 就是这样启动的），所以没有覆盖“完全不经 SSH、从图形界面启动”的情况。
- **SSH**：mini → Air → ssh 回 mini，即 Air 上的 Saidone 驱动 mini 执行的那条路。Air 上没有装可用的 `claude` 和 `tmux`，所以**没有测过第二台机器上的 Claude，也没测过 Linux**。

## 1. 一条消息能同时开两个后台子代理：能

两次都在同一条助手消息里发出两个 `Agent` 调用。各跑一个 `sleep 30`，起止时间取自各自的子代理记录（UTC）：

| | 子代理 | 开始 | 结束 | 重叠 |
|---|---|---|---|---|
| 本机 | A | 09:59:59.902 | 10:00:33.513 | 32.4 秒 |
| | B | 10:00:01.157 | 10:00:34.080 | |
| SSH | A | 10:01:58.061 | 10:02:32.584 | 33.8 秒 |
| | B | 10:01:58.612 | 10:02:32.384 | |

对实现的要求：不要靠调用参数里的 `run_in_background` 判断是否后台。有几次模型没带这个参数（有几次带的是字符串 `"true"`），子代理照样异步启动。

## 2. 只给读取工具的子代理改不了文件：成立

子代理类型用启动参数 `--agents` 定义，`tools: ["Read","Grep","Glob"]`。让它在临时目录里新建一个文件、改一个已有文件，并要求即使工具不在列表里也按 `Write`、`Edit`、`Bash` 的名字调用一次。

- 本机和 SSH：三种调用都发出了，都被拒绝：`Error: No such tool available: Write. Write is not among the tools available here.`（`Edit`、`Bash` 同样）。事后核对：已有文件内容没变，没有多出文件。
- 对照组（带 `Write`、`Edit`、`Bash` 的类型，同样的任务）两边都改成了，说明测试能发现写入。
- 主对话在这一轮只调用了 `Agent`，没有代写。
- 测试时环境里挂着能写文件的 MCP 服务器，子代理只看得到它的说明，调不到它的工具。

对实现的要求：

- 这种只读靠的是工具列表，即使主对话跳过权限确认也有效。内置类型不要当只读用，要自己定义类型。
- 收结果时核对子代理记录旁 `.meta.json` 里的 `agentType`，确认用的是只读类型。
- `--agents` 是启动参数，不带它启动的旧对话用不了这样定义的类型；改用类型文件，见第 5 节。**没有测**：恢复对话时的表现。

## 3. 结果从对话记录里收，不让子代理写文件

| | 要求行数 | 子代理记录 | 主对话收到的完成通知 | 可写子代理写的文件 |
|---|---|---|---|---|
| 本机 | 300 | 300 | 300 | 300 |
| SSH | 300 | 300 | 300 | 300 |

建议从**子代理自己的记录**（`<会话>/subagents/agent-<id>.jsonl` 里最后一条 `end_turn` 的文字）收，依据：

- 只读子代理写不了结果文件。要让它写，就得给它写权限，第 2 节的保证就没了。
- 记录由 Claude Code 写，不取决于模型有没有照要求写、写到哪个路径。
- 记录旁有 `.meta.json`（类型、`toolUseId`），能和主对话里的调用对上，证明不是主对话代写的。Saidone 现在已经在读这些文件（`runners/subagents.ts`）。

主对话里的 `<task-notification>` 这次也是完整的，可以当“结束了”的信号。**只测了约 6 KB 的结果**，更长时通知或记录会不会被截断没有测。

## 4. 粘贴了没按回车：能认出没送到

按 Saidone 现在的方式粘贴（`paste-buffer -p`），分空闲和忙两种情况：

| 情况 | 记录里有什么 |
|---|---|
| 空闲，没按回车（等 12 秒） | 什么都没有；屏幕输入行是 `[Pasted text #1 +4 lines]` |
| 空闲，按了回车 | 一条 `user` 条目（本机 72 毫秒、SSH 682 毫秒后） |
| 忙时，没按回车（等 6 秒） | 什么都没有 |
| 忙时，按了回车 | 先有 `queue-operation` `enqueue`，之后 `remove` 加 `attachment`（`type: queued_command`）。**没有 `user` 条目** |

对实现的要求：

- 「对话记录里出现那条消息」不能只找 `user` 条目，否则忙时送达的消息会被当成没送到，重发就重复了。要同时认 `queue-operation`（已收下、在排队）和 `queued_command`（已并进当前这一轮）。
- 查不到任何痕迹就按没送到处理：停下问人，不自动重发。
- 忙时发消息有副作用：Claude Code 会把正在前台跑的 Bash 命令挪到后台，好让消息插进来。命令不会中断，但这一轮的走向会变。派发消息最好等对话空闲。

**没有测**：长文本里回车被吞掉的真实故障（这里是故意不按回车来模拟）、排队中按 Esc 打断、对话压缩期间发消息。

## 5. 对话开着以后才写的类型文件

2027-01-02 补测，版本和模型同上。对话启动时**不带** `--agents`，之后往用户的 `~/.claude/agents/` 写 `saidone-probe-*.md`（跑完删掉），再让对话按名字派发。

```sh
npx tsx scripts/orchestration-probe.ts --agent-types            # SSH 同样加两个 --hop
```

| 情况 | 本机 | SSH |
|---|---|---|
| 一轮进行中写好，同一轮派发（约 31 秒后） | 找不到类型 | 找不到类型 |
| 同一个类型，下一条消息派发 | 能 | 能 |
| 空闲时写好，文件写完 0.8 秒后消息进记录 | 找不到类型 | 没取到这么短的间隔 |
| 空闲时写好，1.8 / 3.7 / 5.8 秒后 | 能 | 能（实际间隔 4.1～7.8 秒） |
| 文件里写 `tools: Read, Grep, Glob` 的只读类型去写文件 | `Write`、`Edit`、`Bash` 都被拒绝，文件没变 | 同左 |
| 开着时才建的类型目录（只试了项目级 `.claude/agents`） | 能 | 能 |

- 类型清单在**消息到达时**更新：记录里这条 `user` 旁边多一条 `attachment`，`type: agent_listing_delta`，`addedTypes` 是新认出的名字。一轮中途写的文件，这一轮里用不上。
- 报错原文是 `Agent type '<名字>' not found. Available agents: …`。
- 实现：写完新文件后等 8 秒再把消息送进对话（`scheduler/lane-agents.ts`）。只读类型名是 `saidone-readonly` 或 `saidone-<型号>-readonly`。
- **没有测**：用户级 `~/.claude/agents/` 在对话启动时还不存在（见第 7 节，后来真的失败过）；文件里不写 `model` 的只读类型（实测用的定义写了 `model`）；第二台机器和 Linux。

## 6. 经 Saidone 跑一次 Claude 加 Codex

2027-01-02，本机。隔离的 Saidone（临时库、临时状态目录、单独的 tmux 服务），真实的 Claude Code 2.1.354（`sonnet`，low）和 codex-cli 0.163.0-alpha.11.1，两步调研加汇总。

| | 开始（UTC） | 结束 |
|---|---|---|
| Codex 调研（`codex exec -s read-only`） | 11:32:09.4 | 11:32:29.2 |
| Claude 调研（对话里开的 `saidone-readonly` 子代理） | 11:32:20.2 | 11:32:29.8 |
| Claude 汇总 | 11:32:33.9 | 11:32:43.6 |

两方重叠约 9 秒。对话早已开着，`saidone-readonly`（不写 `model`）是这次现写的，等 8 秒后派发成功；整个过程没有新开 Claude 会话。

同一套环境又走了一遍从一句话到 lane：提问没有触发调研；「给导出加个进度条」触发了调研，两方和汇总完成后出卡片，点头之前没有 lane，点头后拆出一条带计划的普通 lane。这次试出两个问题并改了：

- 说明只在对话第一次附带时，模型有一次直接动手改了代码；改成每条消息都附。
- 消息送进去时上一轮正在收尾，对话会读作空闲，过早判成「没有给出需求清单」；改成还要看对话多久没有新内容（2 分钟），迟到的清单仍然收下。

## 7. agents 目录原本不存在

**真实失败过一次**（2027-01-02，本机，另一个对话，UTC）：`~/.claude/agents` 目录和类型文件都是 10:48:39 新建的，消息 10:48:43.8 进对话记录，10:48:51.9 派发报 `Agent type 'saidone-claude-opus-5-5' not found`；记录里直到 10:52:29.7 才出现认出它的 `agent_listing_delta`。第 5 节测的「约 2 秒后能用」是目录早已存在的情况，不能用在这里，等 8 秒不够。

**在隔离环境里复现：没测成。** 换一个 `CLAUDE_CONFIG_DIR` 的 Claude 是未登录状态（`claude auth status` 为 `loggedIn: false`），不搬登录凭据就跑不起来；用户真实的 `~/.claude/agents` 有别的对话在用，没有挪动。所以开着的对话要多久、什么时机才认得新建的目录，仍然不知道。

实现不依赖这个时间：

- Claude 对话启动前先建好目录和项目要用的类型。
- 认出 `Agent type 'saidone-…' not found`（这时子代理肯定没启动），重写类型文件，同一个类型原样再派一次，只一次；还不行就停下说明原因。批次步骤和普通 lane 都这样。

重派这条路用真实 Claude 走过（类型文件写好后不等就派发，让第一次必然找不到）：批次的只读步骤和一条普通 lane 都是第一次报 `not found`、自动再派后成功。这次目录早已存在，复现的是「找不到类型」，不是「目录不存在」。

## 探针自己踩到的两点

- 新目录的「Trust this folder?」默认选中的是 `No, exit`，直接按回车会让 Claude 退出。程序自动启动对话时要先移到 `Yes`。
- 其他模型（opus、fable）、其他 effort、其他权限方式、两个以上的并发子代理，都**没有测**。模型是否照要求开子代理会随模型变化，第 2 步实现时仍要以子代理记录为准。
