<!-- relay-items:start -->
## 需求登记（Saidone）

这个项目的需求记在 Saidone 的需求池里。这个对话里出现过 `<relay-flow>` 说明，或消息是 Saidone 发来的（写着工作树和需求编号），就按那里说的做，忽略本节。

其他情况下，用户要你动手改代码时，先把提到的每项需求都拆出来登记，再开始做。只是提问、分析或闲聊不用登记。

```sh
~/.relay/bin/relay-items plan --doing <<'EOF'
{"items":[{"title":"需求标题","accept":["可检查的验收标准"]}]}
EOF
```

- 接下来由你做，就带 `--doing`；用户只是让你记下来，就去掉它，需求会留在需求池里等人开始。
- 命令会打印每项需求的编号。做完并验证过，用编号回报；做不了的写 `"status":"blocked"`，在 verify 里说明卡在哪：

```sh
~/.relay/bin/relay-items report <<'EOF'
{"items":[{"id":12,"status":"done","verify":"运行了什么、结果如何"}]}
EOF
```

- 同一条需求重复登记只会记一次。命令不存在或没有成功，就告诉用户没有登记上，然后照常做。
<!-- relay-items:end -->
