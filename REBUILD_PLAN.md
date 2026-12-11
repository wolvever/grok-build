# Grok Build desktop rebuild plan

## Goal

Rebuild the Grok Build 3.32.25 desktop product with the official Rust agent
runtime and as much of the recovered Cursor UI as practical.

The new product must not need Cursor accounts, Cursor model services, or the
Cursor agent-host daemon for its core workflow.

## Fixed bases

- Desktop reference: Cursor 3.32.25, VS Code 1.147.0, branded Grok Build.
- Desktop evidence: `~/work/ssd/ide/cursor/grokbuild-3.32.25/`.
- Frozen desktop application copy: `/Volumes/T7/tmp/grokbuild-app-3.32.25/app`.
- Rust source base: `2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8`.
- Rust monorepo source revision: `559751fdcec02d413e4c57c8832ab275e4f44980`.
- ACP crate: `agent-client-protocol` 0.10.4 with `unstable`.
- Work: an isolated worktree and build outputs on T7.

## Current status — 2026-12-11

R0 is complete:

- `cargo check -p xai-acp-lib -p xai-grok-agent` passed.
- All 19 baseline `xai-acp-lib` tests passed.
- `cargo check -p xai-grok-test-support` passed.
- `cargo build -p xai-grok-pager-bin` passed.
- The baseline build retains two existing float-literal warnings in
  `xai-grok-tools/src/implementations/web_search/client.rs`.

R1 is accepted by the independent judge. The ACP process bridge and real
initialize probe are complete. Verification evidence:

- All 25 ACP adapter tests pass, including real sandboxed initialize, nested
  process cleanup, probe signals, and caller-data preservation.
- Five consecutive full suites passed 125/125 tests. Two concurrent full
  suites passed 50/50 tests with no leftover homes.
- The delayed-`ps` fast-root regression passed 20 consecutive focused runs.
- The event-driven nested-Rust timeout case passed 20 consecutive runs.
- Standalone initialize returns protocol version 1. Standalone SIGINT exits
  with code 130, closes Rust, and removes this run's home.
- Decoy credentials and endpoint overrides produce zero HTTP requests.
- All eight findings from the fresh production review were independently
  verified as closed. The remaining delayed-`ps` issue was test scheduling and
  was fixed without a production-code change.
- JavaScript syntax, patch whitespace, non-ASCII, temporary-home, and leftover
  process checks pass.

Residual R1 limits: enforced network isolation requires macOS `sandbox-exec`;
`ps lstart` has timestamp precision limits; processes outside the tracked
family can escape cleanup; if `ps` fails only direct-child cleanup is
guaranteed; Windows uses direct-child cleanup; prompt callers must use
`timeoutMs: 0`; the probe does not authenticate or run a model turn.

## Architecture

```text
Recovered Cursor workbench and extensions
                  |
        Cursor compatibility adapter
        Node only at the UI boundary
                  |
       ACP JSON-RPC over child stdio
                  |
      grok agent --no-leader stdio
                  |
    Official Rust sessions, turn loop,
    tools, providers, permissions,
    checkpoints, MCP, and storage
```

Use one Rust child for each Cursor window or workspace. Keep the child working
directory at the workspace root. Keep stderr separate from ACP stdout.

Do not create a second turn loop in Node. Do not copy tool or provider behavior
into the adapter. Change the official Rust code only when ACP lacks behavior
required by the Cursor UI.

## Cursor preservation rules

1. Reuse the recovered workbench, composer views, model picker, approval UI,
   diff views, rules, skills, and extension mechanisms before writing new UI.
2. Keep the existing VS Code shell and extension host while the adapter proves
   the required protocol surface.
3. Translate Cursor session events to ACP at the smallest possible boundary.
4. Keep tool execution in the Rust child. Do not enable reverse ACP filesystem
   or terminal capabilities in the first slices.
5. Record every Cursor feature that ACP cannot represent. Add an explicit ACP
   extension only after a UI test requires it.
6. Do not require the recovered Cursor backend. Use the official Rust provider
   configuration and credentials.

## Cursor adapter contract for R2–R4

Implement a TypeScript ACP provider inside the recovered `cursor-agent-host`
extension. Register it with `loop: "local-loop"`, `hostProcess: "ext_host"`,
`ownRequestContext: false`, and no daemon checkpoint capabilities. Do not start
the old JavaScript agent loop for ACP-backed sessions.

Use the session-oriented `agent.v1.AgentHostService` concepts. Do not implement
the older bidirectional `agent.v1.AgentService/Run` service.

The first provider surface is:

- `createSession`: initialize one Rust child and create an ACP session.
- `sendAction`: start `session/prompt` in the background and return its turn id
  immediately. Waiting for prompt completion here can deadlock the workbench.
- `attachSession`: replay events after `lastEventId`, then stream live events
  with strictly increasing per-session event ids.
- `watchSessionInteractions` and `respondToInteraction`: mirror ACP permission
  requests into the existing Cursor approval UI.
- `watchSessionTurnLifecycle`: emit `ready` before turn events and `finished`
  before the final settled event. This stream is required for UI completion.
- `interruptTurn`: send `session/cancel` and settle the turn as interrupted.
- Session list, delete, workspace list, and an empty background-work snapshot.

Start with new, plain-text chats. Reject non-empty Cursor `initialHistory`
instead of dropping it. Keep renderer-owned file checkpoints. Do not fabricate
Cursor `conversationState` checkpoints from ACP events.

Map ACP tool records into Cursor's concrete read, shell, edit, list, and grep
variants so the existing native cards render them. Keep one merged record for
each ACP tool call id. Support Allow Once, Reject Once, and Cancel before
persistent permission synchronization.

Source anchors:

- Provider registration: `cursor-agent-host/dist/main.js:341540-341545` and
  `:342019-342023` in the recovered 3.32.25 tree.
- Workbench send sequence: `workbench.desktop.main/chunk-011.js:24563-24578`.
- Lifecycle wait: `workbench.desktop.main/chunk-011.js:22923-22949` and
  `:23169-23173`.
- Cursor checkpoint provider decision:
  `workbench.desktop.main/chunk-010.js:17034-17063`.

## Round sequence

### R0 — Baseline and design

- Inventory the Rust ACP and test surfaces.
- Inventory the Cursor UI protocol and event requirements.
- Run targeted Rust checks and baseline ACP tests.
- Build the official Rust agent binary.

Exit: the baseline results and first vertical slice are recorded.

### R1 — ACP process bridge

- Add a small Node ACP stdio client and process owner.
- Prove JSON-RPC framing, initialize, response routing, notification routing,
  errors, cancellation, and child cleanup against a mock engine.
- Run initialize against the real Rust binary without authentication.
- Keep the adapter free of agent behavior.

Exit: mock tests and the real initialize probe pass.

### R2 — One scripted chat

- Start one child in an isolated workspace and engine home.
- Use the official mock inference server for tests.
- Implement `initialize`, noninteractive `authenticate`, `session/new`,
  `session/prompt`, `session/cancel`, and `session/load`.
- Map assistant text, reasoning, tool calls, tool updates, permission requests,
  and stop reasons to neutral adapter events.
- Honor replay metadata so reload does not duplicate history.

Exit: one scripted prompt streams text and tool activity, then reloads exactly
once after a child restart.

### R3 — Edit approval and diff

- Forward one permission request to the adapter caller.
- Support allow once, reject once, and cancel.
- Convert ACP edit diffs to the Cursor approval and diff models.
- Verify the file change in an isolated workspace.

Exit: the UI-side fixture shows the approval, accepts an edit, and renders the
same old and new text as the Rust engine.

### R4 — Minimal Cursor chat

- Connect the adapter to the recovered Cursor workbench.
- Start with one chat in one local workspace.
- Render streaming text, reasoning, tool activity, approvals, and completion.
- Support cancel and reload.
- Add no Glass or cloud behavior in this round.

Exit: a user can run a scripted local turn in the recovered Cursor UI without
Cursor model services.

### R5 — Local product workflow

- Add model selection and plan, ask, and agent modes.
- Add session history and durable resume.
- Add rules, skills, hooks, MCP, and sub-agent event mapping.
- Add plan documents and checkpoint restore.

Exit: the core local coding workflow passes isolated integration tests and a
manual desktop smoke test.

### Later parity work

Choose the next round from measured UI gaps. Expected candidates are rich
terminal state, task and sub-agent views, context usage, plan execution,
checkpoint restore, worktrees, canvas content, and the Glass window.

Cloud agents, Cursor account features, and Cursor backend routing are out of
scope. Do not promise them as part of the rebuild.

## Verification

Each round needs checks at its own boundary:

- Rust targeted `cargo check` and tests for changed Rust crates.
- Node tests for adapter framing, events, process lifetime, and errors.
- Mock inference for deterministic turn behavior.
- Real binary probes without real model calls.
- Fresh homes and workspaces for integration tests.
- No access to real user credentials or application profiles.
- Desktop checks only after the headless tests pass.

Compare normalized events, not random IDs, timestamps, temporary paths, or live
model text.

## Round pipeline

Every round uses separate sub-agents where practical:

1. **Design:** read the relevant Rust and Cursor source and name the smallest
   vertical slice with source anchors.
2. **Code:** implement only that slice.
3. **Review:** read the diff independently and report correctness problems.
4. **Test:** run focused tests and negative cases; add missing checks when
   needed.
5. **Judge:** compare the diff, review, and test evidence with the round exit
   criteria. Reject unsupported claims.
6. **Land:** commit and push only after the judge accepts the evidence.

Coding and test agents request `minimax m4`; other agents use the session
model. If the Agent tool rejects a requested model, record the rejection and
the actual model used. All task agents run at xhigh effort.

Keep commits free of AI attribution trailers. Keep build outputs and scratch on
T7. Remove disposable scratch after each round. Do not delete another session's
files.
