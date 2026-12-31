# Relay 执行器对照记录

以下是可以重复运行的记录回放、CLI 替身和受控本机/SSH 测试，不是联网调用模型的实测。对照对象是 Claude Code 原生会话，不是 Claude API SDK。

## Codex：交互会话与独立 lane

| 场景 | Claude Code 会话 | 交互 Codex | 独立 `codex exec` |
| --- | --- | --- | --- |
| 发消息 | 原生终端输入；Relay 保存用户消息 | 终端送入整段消息，回读 JSONL 时去掉回显，不重复存储 | brief 作为 job 输入；后续任务可以按 Codex session ID resume，不向交互 pane 输入 |
| 过程 | Claude JSONL 文本、工具及结果；hooks 提供额外事件 | 已落盘的 commentary、工具调用及输出进入时间线；Relay 未接入逐 token 的结构化流 | `--json` 输出与独立 run 日志；用量归属于 job |
| 权限等待 | 可解析 Claude PermissionRequest hook 的工具及参数 | 识别已知终端菜单并展示选项；JSONL 路径没有可供 Relay 使用的等价 hook，不保证未知菜单能识别 | 固定非交互沙箱策略；不等聊天中的审批 |
| 成功或失败 | 答复与 Stop hook 协作；终端退出单独处理 | `task_complete` 结束回合；`error` 提示原因；idle 表示可继续输入，不等同任务成功 | 根据进程退出与结构化结果判断 job；缺 CLI/授权或失败进入 lane 阻塞，不转交其他模型 |
| 中断与重连 | 回合与进程不同；原生会话可重新接入 | Esc/中断结束当前回合；CLI 退出可按原 ID resume；tmux 接入按游标回放，已有消息不重复 | 失败/中断后重试只派未完成项；重新 resume 不把历史用量计入本次 |
| Relay 回报 | 接收 plan/report，验证提交后上车 | 同一处理链；进度、idle、失败不代替 report | job 的结构化输出进入 lane 结算，同样经过验证 |

**确认的 Relay 回归**：交互记录中 `turn_aborted` 后紧接 `task_complete`，此前会发出两种结束原因。补测要求保留中断，不把收尾事件当成功；下一轮仍能完成和回报。

复现：

```sh
npm --workspace=@relay/server test -- agents-flow codex-transcript conversation-flow context-and-permissions codex-exec codex-lane
```

- `agents-flow` 跨三执行器检查发送参数、plan 去重和 report 上车；Codex 记录回放检查进度 → 中断/错误 → 仍未上车 → 显式回报上车。
- `codex-transcript` 包含终端菜单样本、伪 CLI 的本机 PTY/tmux 与 SSH、停止回合、进程退出、续接和回显去重。
- `codex-exec` 与 `codex-lane` 用独立 job、临时 Git worktree 与可控结果检查故障、续跑、用量和回报。
