# OpenAI Codex Desktop

- **Id:** `codex-desktop`
- **Support Level:** `tried`. The 2026-11-30 Desktop run for #557 and #558 reached merged PRs [#584](https://github.com/mnaimfaizy/agent-kit/pull/584) and [#586](https://github.com/mnaimfaizy/agent-kit/pull/586); its local Activity Log is `tmp/orchestrate/2026-11-30-557-558/activity.md`. Its Run Record did not derive; #586's independent re-gate was stopped by the human. QA was not exercised.
- **Tier:** 1.
- **Headless run:** none: Desktop chats are app-owned, not CLI headless runs.
- **Headless QA:** none: a Desktop chat is not a headless run.
- **Effort:** `thinking=<effort>` on the Desktop `create_thread` app tool; it is an app argument, not a headless flag. The tool validates levels for the selected model.
- **Facts from:** Codex Desktop run `2026-11-30-557-558`; app tools available in that session, 2026-11-30. Tool availability and authorization are checked each run.
- **Executors:** building and QA, a Desktop chat explicitly requested by the human; analysis, a sub-agent when the active session permits it, else a chat explicitly requested by the human.
- **Notify:** none known; a question is shown in the Chief of Staff's chat and on the board.

## Verbs

- `spawn`: only when the human explicitly requests a separate chat, use the app's `list_projects`, then `create_thread` with the approved project. Supply a model only if the human explicitly requested that model; otherwise omit the model override and use the tool's default. Supply effort only when supported and authorized. The human's explicit request to create a chat is distinct from a generic plan approval. If chat creation is not authorized or unavailable, ask the human to start a session on the brief. Record the returned thread and host ids. The tested tool starts in the project checkout, not an arbitrary existing worktree: name the prepared worktree and branch in the prompt and require the session to verify both before it edits. Stop if it cannot use that checkout.
- `message`: use `send_message_to_thread` only with the human's explicit authorization to message that chat; otherwise provide the text for the human to send. A message sent while a turn is active was not confirmed to be delivered before it ended. Check delivery; never assume it.
- `await`: use `wait_threads` with the saved host id and cursor. It wakes for completion or attention, not every progress message. Use a bounded wait no longer than the active session permits, as the foreground heartbeat; on each timeout inspect every running or waiting row, its files and CI, then re-arm. A timeout with no change is logged once, not narrated as progress. The human can steer or stop the active turn.
- `report`: read the report and decisions files in the run folder; a chat that cannot write them returns them as its final message for the Chief of Staff to save.

- A QA Delegation: with `go`, that is the typed route: the human starts the explicitly requested QA chat and types `/qa-plan` and `/manual-qa` there. With `go autonomous`, the approved chat follows its brief on a `stack` or `url` target, including any host relayed through the brief. QA on Desktop was not exercised in the cited run; check the browser and host handling before use.

## Limits

- A Desktop chat is user-owned and visible in the sidebar. Creation and follow-up messaging require the app tool's explicit user authorization. A change from a planned executor needs a revised Dispatch Plan.
- `workspace-write` can restrict `.git`, network and paths outside the chat's workspace. Use individual approval requests or configured narrow rules; do not assume the plan grants broad bypass. The attempted `codex exec --approve-for-me` launch in the cited run was rejected by automatic approval review as broader than the intended Git and `gh` permissions.
- On Windows, Linux Git could not use the Windows-created worktree's Git metadata. The cited run used Linux-created scratch checkouts, Node 24 and task-local `jq`; the re-gate preflight in [CONFIG.md](../CONFIG.md#re-gate-preflight) checks the environment before a full run.
- The cited run's initial brief used invalid `--start-route spawn`; Desktop chat creation used `direct` and `live-session`. Validate the exact start command as [BRIEF.md](../BRIEF.md) requires.

## Check before use

- Whether a message reaches an active Desktop chat before the active turn ends.
- Whether a QA session accepts a host relayed through its brief: check it again with `adapter.mjs host` before sign-in and hold scenarios if it refuses; also check the required browser. No Desktop QA ran in the cited run.
- Whether the app exposes a notification mechanism for a queued question.
