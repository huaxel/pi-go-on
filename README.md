# pi-go-on

Goal-aware autonomous continuation for [Pi](https://github.com/earendil-works/pi). A single nudge or bounded auto burst asks Pi to keep advancing the user's original outcome, rather than treating "go on" as an open-ended request to invent more work.

## Install

```bash
pi install npm:@juanbenjumea/pi-go-on
```

The extension does not start background work on its own. You explicitly start continuation with a shortcut or command.

## Controls

| Control | Action |
|---|---|
| `Ctrl+Alt+N` (`Alt+N` fallback) | Send one goal-aware continuation prompt |
| `Ctrl+Alt+G` (`Alt+G` fallback) | Start/stop auto mode; it nudges after each settled run |
| `/go-on mode [on|off]` | Start or continue auto mode, or stop it with `off` |
| `/go-on-mode [on|off]` | Explicitly control auto mode |

Press the burst shortcut again, run `/go-on-mode off`, or interrupt the active run to stop. Auto mode also disarms on completion, errors, aborts, repeated no-progress verbal turns, or after 15 nudges.

## Continuation policy

Each nudge asks Pi to inspect what is complete, select one high-value next step toward the original outcome, and verify it. It treats the outcome and explicit deliverables as requirements without assuming the proposed means are; a better in-scope route is welcome, while creative intent should be preserved. It encourages deeper—not broader—work: check consequential assumptions against primary evidence, use concrete domain-appropriate methods, and seek independent or reproducible validation where useful. Cross-field techniques should address a specific weakness, not become role-play or extra deliverables. A nudge leaves the original scope and constraints unchanged. It asks Pi to keep working and to say what it needs from you if it can’t make further progress.

Auto mode is intentionally bounded and heuristic. The extension's completion detection is phrase-based; the model still decides whether the task is actually complete or blocked. It deliberately errs toward continuing: stopping early abandons work the agent just announced, while missing a wrap-up only costs one extra nudge, so a verdict that merely opens a summary ("Done. Next: the CLI.") does not stop the burst, and a closing "Remaining: nothing." does. The status pill reads `go-on: armed (n/15)` so you can see how many nudges the burst has used against its cap. Keep the burst limit and user-visible stop control in mind for long runs.

## Context compaction

Before an automatic nudge, auto mode checks `ctx.getContextUsage()`. When context exceeds 40% of the model's context window (400K tokens on a 1M model), it compacts the session and waits for completion before sending the nudge. This keeps long autonomous loops from repeatedly re-prefilling a 400K-700K context. Single nudges (`Ctrl+Alt+N`) never compact, and an already-running turn is not interrupted.

Compaction uses Pi's manual `ctx.compact()` path, so it works even when automatic threshold compaction is disabled in settings. It costs one summarization pass over the summarized history. Set `PI_GO_ON_COMPACT_TOKENS` to an absolute token threshold to override the 40% ratio, or `0` to disable compaction. After a compaction failure the burst warns once and continues without retrying compaction until the next burst.

## Known limits

- **Completion detection is a heuristic, not a protocol.** It reads the final line of a reply, plus the whole reply. It errs toward continuing, so a wrap-up it does not recognise costs one or two extra nudges before the burst gives up; stopping early would abandon work instead. A reply that only opens with a verdict ("Done. Next: the CLI.") does not stop the burst.
- **A nudge can be counted without starting a run.** If Pi is compacting when the burst shortcut is pressed, the prompt is rejected before it reaches the session and the extension has no delivery signal to notice; auto mode stays armed with no run until the next settled turn resumes it. A nudge steered into a run that is already streaming is counted immediately and never confirmed, because the start watchdog only covers prompts sent from idle.

## Migrating from a standalone file copy

If this extension is already loaded from a file path — for example an `extensions` entry in your Pi settings — remove that entry when you install the package. Pi tolerates the duplicate rather than failing: it disambiguates the command names (`go-on-mode:1`, `go-on-mode:2`) and reports no error. Both copies nevertheless stay active, registering the same shortcuts and both writing the `go-on-mode` status, so a burst can be armed twice. Enable exactly one copy.

## Development

```bash
npm ci
npm test
npm run typecheck
./scripts/verify-load.sh   # uses node_modules/.bin/pi after npm ci
VERIFY_FROM_TARBALL=1 ./scripts/verify-load.sh   # what consumers install
./scripts/verify-release.sh   # verify a published release (needs network)
./scripts/verify-shortcuts.sh   # presses the keys in a real TUI (needs model auth)
```

`npm test` mocks the extension API. `scripts/verify-load.sh` is the end-to-end counterpart: it starts a real Pi in RPC mode (the CLI bundled with the SDK dev dependency, or `$PI_BIN`/`pi` on PATH), loads this package through its manifest with an isolated agent directory and no network, and fails unless the `/go-on-mode` command is registered. With `VERIFY_FROM_TARBALL=1` it first packs the package and loads the extracted tarball instead of the working tree, so a wrong `files` list or manifest cannot ship. CI runs both, and the publish workflow runs them again before `npm publish`.

`scripts/verify-release.sh [version]` checks a published release the way a consumer meets it: registry metadata, provenance attestation, downloaded tarball bytes against the registry shasum, working-tree parity, and a real runtime load of the published artifact. Run it after each release; maintainers can use it to confirm a release without trusting the build log.

`scripts/verify-shortcuts.sh` covers the hop none of the others can reach: it runs a real TUI in a PTY and presses the chords, then asserts what reached the session. Each chord gets its own run, because one prompt per press cannot say which key produced it and the burst chord arms auto mode, which nudges on its own. The nudge run must deliver a continuation prompt without arming auto mode; the burst run must arm it. It needs a selected model with working credentials, so it is a local check rather than a CI job.

For the one-time npm bootstrap and trusted-publishing setup, see [RELEASING.md](https://github.com/huaxel/pi-go-on/blob/main/RELEASING.md) and run `./scripts/npm-release-setup.sh` from a checkout. The wizard asks for confirmation before the initial irreversible npm publish and never stores credentials.

## License

MIT
