# Session Teamwork

[简体中文](../README.md) · [User guide](DETAIL.en.md) · [Changelog](CHANGELOG.en.md) · [Attribution](#attribution)

Hand off tasks between DeepSeek Harness sessions, share a blackboard, and follow progress on a read-only canvas. Each session in the same [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) process keeps its own history and can continue separately.

## Installation

In **Plugins → Add plugin**, enter `@lostgost/dsh-session-teamwork`, then install and enable it. Do not enable the upstream `dsh-call-session` alongside it: both register tools with the same names.

Version `0.2.1` · [npm](https://www.npmjs.com/package/@lostgost/dsh-session-teamwork) · [GitHub Releases](https://github.com/lostgost888/dsh-session-teamwork/releases) · [Requirements and verification scope](DETAIL.en.md#environment)

## Example

Suppose you have two sessions, Writer and Reviewer. In Writer, ask:

> Send this paragraph to Reviewer. Ask it to check the dates and numbers and send back a list of corrections.

To ask another session to do something, send it a direct message (a unicast call). Put material that several sessions need on the public blackboard. Posting there does not notify them.

## Canvas

Switch to **Canvas** in the conversation view to see top-level sessions, blackboard posts, and call connections grouped by workspace. Hover to highlight related items, or double-click a node for details. You can't send tasks from the canvas. **Delivery doesn't mean completion.** Check the matching reply or report for the outcome.

## Session reference

To give your current model context from another conversation, type `@` in the composer, choose a workspace, then select a session to insert a reference chip. This doesn't wake the other session or grant additional read access. It's separate from an agent using `session_read` to retrieve a specific delivery's reply. See [reading conditions](DETAIL.en.md#reading-a-reply).

## Data and costs

If Writer is in an error state, Reviewer's report text may be saved to the public blackboard in Reviewer's workspace, where other authorized sessions may see it. The post is valid for one hour; expiration does not mean permanent erasure. Saving a report there does not deliver it. See [task reports](DETAIL.en.md#task-reports).

Session and blackboard searches default to the current workspace, but the canvas can show more than one workspace. Check what's visible before sharing your screen. The plugin doesn't connect to another DSH host. DSH may send messages, references, and retrieved material to the relevant model provider. Waking a session may incur extra costs. Uninstalling leaves the local blackboard in place. See [cleanup](DETAIL.en.md#cleanup).

## Attribution

Session Teamwork is an independently maintained adaptation of [popu2do/dsh-call-session](https://github.com/popu2do/dsh-call-session) at [commit 4336f9a](https://github.com/popu2do/dsh-call-session/commit/4336f9adf0b33e65c4a4b58a296bf58c0ab2759d). It retains the original **Copyright (c) 2026 dsh-call-session Contributors** and [MIT license](../LICENSE).

Key changes include queueing, waiting, and reading replies by delivery; stricter workspace identity and authorization checks; separate blackboard storage; and changes to the canvas and session references.

The design for creating sessions, sending messages, waiting, and reading replies draws on [919703505hackiv-boop/dsh-session-dispatch](https://github.com/919703505hackiv-boop/dsh-session-dispatch). Session Teamwork neither depends on it nor implements its `conversation_*` interface. The Antigravity channel uses [Agy Link](https://github.com/amlyczz/dsh-agy-link) to check whether task reports are supported; other channels don't need it.
