# 会话协作 · Session Teamwork

[English](docs/README.en.md) · [使用详情](docs/DETAIL.md) · [更新记录](CHANGELOG.md) · [来源与许可](#来源)

在 DeepSeek Harness 会话之间交接任务、共享黑板，并用只读看板查看进度。各会话在同一个 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 进程内各自保留对话历史，可以单独继续。

## 安装

在 **插件 → 添加插件** 中输入 `@lostgost/dsh-session-teamwork`，安装并启用。不要与上游 `dsh-call-session` 同时启用，两者会注册同名工具。

版本 `0.2.3` · [npm](https://www.npmjs.com/package/@lostgost/dsh-session-teamwork) · [GitHub 发行包](https://github.com/lostgost888/dsh-session-teamwork/releases) · [宿主要求与验证范围](docs/DETAIL.md#环境)

## 示例

假设你有「撰写」和「校对」两个会话。在「撰写」中说：

> 把这段话发给「校对」，请它检查日期和数字，回复一份勘误表。

要请另一个会话做事，可以向它发消息（**单播调用**）。要让多个会话查阅同一份资料，可以贴到**公共黑板**；发布条目不会通知它们。

## 看板

在对话视图切换到 **看板**，按工作区查看顶层会话、黑板条目和调用连线。悬停查看关联，双击节点打开详情。看板不能派发任务。**送达不等于完成**，请查看对应回复或汇报。

## 引用

想让当前模型参考另一段对话时，在输入框键入 `@`，先选工作区，再选会话，插入引用图元。引用不唤醒对方，也不会扩大读取权限。它和智能体通过 `session_read` 自动读取指定投递的回复是两种操作。[读取条件](docs/DETAIL.md#读取)

## 数据

如果「撰写」会话出现错误，「校对」提交的汇报正文可能转存到「校对」所在工作区的公共黑板，其他有权限的会话也可能看到。条目有效期一小时，到期不等于永久擦除，转存也不等于送达。[汇报规则](docs/DETAIL.md#汇报)

会话和黑板默认在当前工作区查找，但看板可能显示多个工作区的信息。共享屏幕前请检查可见内容。插件不会连接另一台 DSH 宿主；消息、引用和查到的资料可能随 DSH 请求发给相应的模型供应商，唤醒会话可能额外计费。卸载不会清除本机黑板。[清理方法](docs/DETAIL.md#清理)

## 来源

会话协作基于 [popu2do/dsh-call-session](https://github.com/popu2do/dsh-call-session) 的[提交 4336f9a](https://github.com/popu2do/dsh-call-session/commit/4336f9adf0b33e65c4a4b58a296bf58c0ab2759d) 改编，独立维护。保留上游版权 **Copyright (c) 2026 dsh-call-session Contributors** 和 [MIT 许可原文](LICENSE)。

主要改动包括按投递排队、等待和读取回复，收紧工作区身份与权限校验，以及分离黑板存储和调整看板、会话引用。

会话创建、发送、等待和读取参考了 [919703505hackiv-boop/dsh-session-dispatch](https://github.com/919703505hackiv-boop/dsh-session-dispatch)，不依赖它，也不提供它的 `conversation_*` 接口。Antigravity 通道的汇报检查使用 [Agy Link](https://github.com/amlyczz/dsh-agy-link)，其他通道不需要安装它。
