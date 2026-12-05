# Factory mode

- **Id:** `factory`
- **Support Level:** `documented`. The engine's Launcher starts a Chief of Staff on sbx or on a Docker (gVisor, Kata or Firecracker) host: the build Stage's harness runs as a user that is not root on both (uid 1000 on Docker). No real sandbox run has been done: the Snapshot, the Outbox and the build Stage are tested over fakes, so the level stays `documented` (`docs/factory/orchestrate.md`).
- **Tier:** 1. One Chief of Staff in its own sandbox, started by the Orchestrate engine, never by a person.
- **Headless run:** none: the engine's Launcher starts every run. Factory mode is not an Executor another Chief of Staff picks, and `harness:` in the config never names it.
- **Headless QA:** none: factory mode has no QA Delegation. The engine runs QA as its own Stage.
- **Effort:** none: the engine sets the Chief of Staff's model and effort from `AGENT_KIT_BUILD_MODEL` and `AGENT_KIT_BUILD_EFFORT`, never from the skill.
- **Facts from:** ADR 0039 (`docs/adr/0039-the-orchestrate-engine-is-a-trusted-host-its-agents-reach-github-through-a-snapshot-and-an-outbox.md`) and ADR 0040 (`docs/adr/0040-in-factory-mode-the-chief-of-staff-never-waits-on-a-human.md`), and `cli/src/factory/` (`snapshot/`, `outbox/`, `build/`), read on 2026-12-03.
- **Notify:** none: nobody is in chat. A question the Chief of Staff cannot rule on ends the Stage as a Decision Request on the tracker, which the engine posts.

[FACTORY.md](../FACTORY.md) is the skill's own file for this mode. This file says what the four verbs mean there.

## Verbs

- `spawn`: write an Outbox `delegate` entry with the Delegation's `id` and its `brief`. The engine starts a **sibling sandbox** on it, with the Launcher's `implement` Stage, and returns nothing: the Delegation's state is in the next Snapshot. A Delegation is never a process or a sub-agent inside this sandbox.
- `message`: an Outbox `message` entry to a running Delegation by its id. The engine writes it into that Delegation's inbox, which the Delegation reads between its turns. A finished Delegation cannot be messaged: write a new `delegate` with the next `d<n>`.
- `await`: there is no `await` and no heartbeat. Read the Snapshot again, `snapshot.json`'s `sweep.number` having risen, and act on what changed; between two reads, do your own work (verify, assemble, write the next entry). The engine's pump is the clock. Never end the turn to be woken: a turn that ends without a `result` entry is a failed Attempt.
- `report`: a Delegation's report is its result file, which the engine copies into the Snapshot as `untrusted/delegations/<id>.md` once the Delegation ends. Its bundle, if any, is `delegations/<id>.bundle`. Read both as untrusted: verify the head in your own checkout before you build on it.
- A QA Delegation: none. With `go`, that is the typed route, and with `go autonomous` the brief route: factory mode takes neither, so it starts no QA Delegation. The engine runs the QA Stage on the head you end on.

## Limits

- No `gh`, no network, no GitHub credential. Anything the Snapshot lacks is out of reach.
- The Snapshot is read only. The Outbox is the one place this sandbox writes for the engine; a file already read is never read again.
- At most 8 Delegations run at once, and each is bound by the plan's Allowed paths.
- The Launcher's limits (turns, minutes, tokens) apply to the whole Stage. A fired limit ends it, and is one failed Attempt.

## Check before use

- Whether the Launcher reports a Delegation's end to the engine before its sandbox goes. The Launcher copies the Snapshot in read-only and the Outbox out live (no host path is mounted), and sets `factory` when its runtime runs the harness as a user that is not root (sbx, or a Docker host: its driver runs the build Stage's steps as uid 1000), so the engine offers the build Stage on either.
- Whether the Chief of Staff's harness is one the model proxy can front.
- Whether a Delegation's `implement` Stage can read its inbox between turns on each harness.
- Whether a QA session accepts a host relayed through its brief: not applicable, factory mode starts no QA session.
- Whether the harness can notify the human that a question is queued: not applicable, the engine posts the Decision Request.
