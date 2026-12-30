# Session Teamwork changelog

[Overview](README.en.md) · [简体中文](../CHANGELOG.md) · [User guide](DETAIL.en.md)

## `0.2.3`

- Reminders resume for unreported tasks after the caller recovers from a temporary error. No need to send the task again.
- When sending a message or creating a peer session, a rejected or cancelled message is no longer reported as a session crash.
- The canvas now shows which sessions cannot receive tasks and why. Permissions are unchanged.

No data migration is needed. Open tasks are held in memory, so finish them before restarting.

## `0.2.2`

- A task report now settles its task only after the caller receives it. If the report is withdrawn first, the task and its reminder come back; nothing is resent automatically. `session_call` returns `reportSettlement` to show whether a report is awaiting receipt or matched no task.
- When a target rejects or clears a task it had already claimed, that task ends and no longer blocks later ones. Anyone waiting on the delivery is told at once. A task returned to the queue after an error stays queued.
- A message counts as started only when the target takes up that message, not when the target makes other progress. If the turn handling it fails to start, the cause is reported, with a warning not to resend while the message is still queued.
- Sessions created by retracting a message, and side conversations, are still listed but marked as unavailable for dispatch, with a reason. Listing, sending and receiving now apply the same rule.

Upgrading from `0.2.1` needs no data migration. Open tasks are held in memory, so finish them before restarting.

## Initial release

`0.2.1` is the first independent release of Session Teamwork.

- Find or create peer sessions in one DSH process and hand off a task to a specific session. You can wait on a particular delivery and read the reply if you have permission and the delivery meets the reading conditions.
- Share material on the public blackboard and see top-level sessions and call connections on the read-only canvas. Use `@` in the composer to reference another session without waking it.
- Task handoffs check the workspace, permissions, and whether a report can get back. See [task reports](DETAIL.en.md#task-reports), [host requirements](DETAIL.en.md#environment), and [attribution](README.en.md#attribution).
