# Session Teamwork guide

[Overview](README.en.md) · [简体中文](DETAIL.md) · [Changelog](CHANGELOG.en.md) · [Attribution](README.en.md#attribution)

## Choosing a tool

For a self-contained task, use a built-in DSH subagent. Use a peer session when you want to keep a conversation going, check it separately or contact it again. The plugin does not connect to a DSH instance running on another machine.

| Goal | Tools | Important behavior |
| --- | --- | --- |
| Find or create a peer session | `session_query`, `session_create` | Searches default to the current workspace. Two sessions can use the same folder without belonging to the same workspace. If you already have a new session ID, check its state before trying again. |
| Hand off work | `session_call` | Send to one session at a time. Check who will receive it and what they can see. Tasks also require permissions both ways and a confirmed way to send back a report. |
| Check a delivery | `session_wait`, `session_read` | Neither tool wakes the other session or reports on its behalf. A timeout ends the wait, not the task. |
| Share material | `board_post`, `board_list`, `board_clear` | Find posts by topic or ID. Posts expire by default and can be archived or deleted. |

## Delivery

`auto` chooses how to send the message based on the recipient's state. `followup` queues it for a later turn. `steer` only inserts it into a turn confirmed to be running. `wait_ms` lets you briefly check whether the recipient started processing, not wait for an answer. If you aren't sure delivery succeeded, check before retrying to avoid starting the same work twice.

- `notice` sends a notification without asking for a reply.
- `task_soft` (the default) assigns a task and asks for a report. The recipient gets a reminder after it starts processing, but the turn can end without a report.
- `task_hard` only requires a report once the recipient starts processing. If it hasn't reported, the plugin briefly stops the turn from ending and sends a reminder. Each session gets at most three reminders per turn. This doesn't guarantee the task will succeed.
- `task_report` sends a task report to the session that assigned the work. For each pair of sessions, reports close tasks in the order they were assigned, one task per report. A report settles its task once the assigning session receives it; if it is withdrawn first, the task and its reminder come back and nothing is resent automatically.

## Task reports

If the recipient is in an error state—for example, if Reviewer submits a report while Writer is in an error state—the plugin tries to save the report text as a `report:fallback` post on the public blackboard in Reviewer's workspace. Other authorized sessions may see it. The post is valid for one hour, but expiration doesn't mean permanent erasure. Saving a report there does not deliver it. Don't include account credentials or material that must not be shared.

On the Antigravity channel, the plugin checks the [Agy Link](https://github.com/amlyczz/dsh-agy-link) tool bridge and allowlist. If it can't confirm that reports can reach the session that assigned the task, it doesn't send tasks that require a report. Other channels don't need Agy Link.

## Reading a reply

To check a delivery, pass the returned `deliveryId` as `delivery_id` alongside the full `target_session_id`. A delivery identifier lasts at most 15 minutes; restarting the host or evicting the identifier when storage fills can invalidate it sooner. It isn't an account credential and doesn't grant permission to read the reply.

When you wait on a specific delivery or read its reply, both sessions must be in the same workspace and keep the same live instances from delivery to lookup. The tools must be authorized, and the plugin must be able to verify the Standard or PTC preset. A recreated session instance isn't the original one, even if the host never restarted.

To read the reply, the caller must also have created the target session during the current plugin lifetime. The delivery must match exactly one completed turn, without user takeover or other input mixed in. The tool returns only eligible public assistant text and may truncate it. A session ID alone can't retrieve arbitrary history. Manually selecting a session with `@` in the composer is separate from automatic tool reads and doesn't grant additional access.

## Cleanup

The default blackboard file is `<DSH home>/dsh-session-teamwork/board.json`, with a `board.json.bak` backup in the same directory. If `DSH_HOME` isn't set, DSH uses `~/.dsh`. The plugin doesn't automatically import the blackboard from the upstream plugin's directory.

Workspaces under the same DSH home can share these files. Filtering by workspace doesn't isolate the files. The browser stores your preference for showing canvas connections. Pending tasks and delivery identifiers are kept in memory, so finish outstanding work before restarting.

Uninstalling leaves the blackboard in place. To clean up one post, use `board_clear`, which archives by default; specify `purge` to remove it from the current store. To clear the entire blackboard, check that no one else uses it, quit all hosts sharing that DSH home, and remove only the blackboard file and backup the plugin actually uses. Don't delete the entire DSH home. Clearing the blackboard doesn't recall sent content or erase session history.

## Environment

**Host requirements.** Use Node.js 20 or later and meet DSH's own runtime requirements. The declared DSH range is `>=0.3.0-rc.2 <0.4.0-0 || >=0.4.0-rc.1 <0.4.1-0`. The host must provide session, workspace, and tool services. The canvas and session references also need the corresponding UI services.

**Verification scope.** Offline tests ran on Windows x64 with Node.js 26.15.0. We checked tool registration, task delivery, and reporting in the DSH Desktop 0.3.0-rc.5 runtime. For 0.2.2, rejected and requeued deliveries and withdrawn reports ran on the real session loop of DSH Desktop 0.4.0-rc.2 without calling a model. We did not test every DSH version or model provider.
