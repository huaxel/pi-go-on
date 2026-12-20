/**
 * go-on — one-key continuation + "auto" mode for simple conversations.
 *
 * Universal keys (same on every terminal):
 *   - ctrl+alt+n — single nudge: asks for the next useful step.
 *   - ctrl+alt+g — burst: sends that prompt AND arms auto mode in one press
 *     (press again to stop): pi then keeps sending it after every
 *     agent settle until the agent has nothing left to do, and disarms
 *     itself. The second press is the whole toggle (/go-on-mode on|off is
 *     the command fallback). A lighter-weight alternative to /goal when
 *     goal ceremony is overkill.
 *
 * Why this pair works everywhere:
 *   - Ctrl+Alt+letter sends ESC + ctrl-char on every legacy terminal
 *     (ESC \x07 for g, ESC \x0e for n) — macOS included, where plain
 *     Option+letter types Unicode (© for g, ˝ for shift+g) instead of a
 *     key event, so alt+g / alt+shift+g can never fire there. On
 *     kitty-protocol terminals (iTerm2/kitty/WezTerm/Ghostty) the same
 *     chords arrive as CSI-u sequences and match too.
 *   - Some SSH clients (notably Termius) drop the Ctrl bit on Ctrl+Alt
 *     chords and send plain Alt+letter (ESC g / ESC n). The plain-alt
 *     variants are therefore registered as fallbacks with the same
 *     handlers. There is no double-fire: the modifier bitmask differs
 *     (alt=2 vs ctrl+alt=6), so a given sequence matches exactly one.
 *   - alt+shift+enter / alt+enter were rejected: the former needs
 *     Shift+Alt reporting that legacy terminals cannot encode, and the
 *     latter is reserved by pi's app.message.followUp (extensions on that
 *     key are skipped) and bound by terminals themselves (GNOME Terminal
 *     opens a new window, Windows Terminal toggles fullscreen).
 *   - Neither ctrl+alt+n / alt+n nor ctrl+alt+g / alt+g collides with any
 *     pi built-in or common terminal binding (verified by
 *     go-on.keys.test.mjs against pi's real reserved-key logic).
 *
 * Auto-mode stop heuristic, evaluated at each agent_settled:
 *   - stop immediately on user abort or model error (don't burn calls,
 *     never undo an Esc)
 *   - nudge every run that did tool work, or ended mid-work
 *     (stopReason toolUse/length — run stopped between tool calls)
 *   - nudge through up to VERBAL_PASSES purely verbal answers (the classic
 *     "done with step 1" pause) even if they don't ask anything
 *   - stop on the first answer that clearly declares completion
 *     (DONE_PHRASE is end-anchored, so "I'm done with the refactor,
 *     moving to tests" does NOT count — that's a pause, not a wrap-up)
 *   - stop after two consecutive verbal answers with no tool work
 *   - hard cap (MAX_NUDGES) as a safety net against work loops
 *
 * It also disarms when the session or branch changes under an armed burst, so
 * a run of nudges never follows the user into another transcript.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  // Treat each nudge as a bounded autonomy handoff, not an invitation to
  // invent adjacent work. Repeating this prompt should keep the agent anchored
  // to the user's original outcome across long multi-step runs.
  const GO_ON = `Continue autonomously toward the outcome I originally asked for. First check what is already complete and what remains; do not repeat completed work. Choose the single highest-value next step that advances that outcome, and carry it through verification. Treat the outcome and explicit deliverables as requirements, but don't assume the proposed means are; if they seem ineffective, choose a better route within scope. Preserve creative intent. Deepen, don't enlarge: challenge consequential assumptions against primary evidence, use concrete domain-appropriate methods, and seek an independent or reproducible check where useful. Borrow another field's technique only when it addresses a specific weakness; don't role-play experts or add deliverables for their own sake. Keep going within the original scope and constraints. If you can't make further progress without my input, tell me what you need. When the outcome is complete or no useful in-scope step remains, summarize what you did and what remains.`;
  /** Maximum number of automatic continuation prompts per burst. */
  const MAX_NUDGES = 15;
  /** Avoid wedging auto mode if Pi rejects a nudge before agent_start. */
  const NUDGE_START_TIMEOUT_MS = 60_000;
  /** Nudge this many purely verbal answers before declaring the agent done. */
  const VERBAL_PASSES = 1;
  /** Compact before an auto nudge once usage exceeds this share of the context window. */
  const COMPACT_THRESHOLD_RATIO = 0.4;
  /** Fallback token threshold when the context window is unknown. */
  const DEFAULT_COMPACT_THRESHOLD_TOKENS = 400_000;
  const COMPACT_INSTRUCTIONS =
    "Preserve the original goal, explicit deliverables, constraints, decisions, files changed, verification evidence, current state, and the next concrete steps. Keep enough detail to continue the autonomous loop without re-reading everything.";
  type GoOnContext = ExtensionContext | ExtensionCommandContext;

  /** Explicit completion declarations. End-anchored on purpose:
   *  "I'm done with X, now doing Y" is a pause, not a wrap-up. Unqualified
   *  "all set" / "wrapped up" are deliberately absent: subject-qualified
   *  phase statements ("The environment is all set", "Phase one is wrapped
   *  up") would otherwise disarm mid-task. Whole-message "All set." /
   *  "Wrapped up." still count via STANDALONE_DONE_PHRASE below. */
  const DONE_PHRASE =
    /\b(?:all done|all tasks (?:are )?(?:done|complete|completed|finished)|done here|done with everything|everything['’]?s done|task complete|tasks complete|i['’]?m done|i am done|that['’]s (?:it|all)|that is all|nothing (?:else|more|left)(?: to do)?|nothing remains|no further (?:work|tasks|steps)(?: remains?)?|remaining:\s*(?:nothing|none))\b[.!?]*$/i;
  const SUBJECT_DONE_PHRASE =
    /^(?:(?:the|all) )?(?:task|tasks|work|changes|implementation|request|refactor|job|project|goal|deliverable|assignment|everything) (?:(?:is|are|was|were|has been|have been) )?(?:done|complete|completed|finished|all set|wrapped up)[.!?]*$/i;
  const STANDALONE_DONE_PHRASE = /^(?:done|finished|completed|complete|all set|wrapped up)[.!?]*$/i;
  // Keep qualifiers inside the negated phrase: "not done here" and "not
  // done with everything" are unfinished work, not completion declarations.
  // The span stops at commas/semicolons too, so a concessive clause does not
  // negate a later declaration ("It wasn't easy, but I'm done here.")
  const NEGATED_DONE_PHRASE =
    /\b(?:not|never|isn['’]?t|is not|wasn['’]?t|was not|aren['’]?t|are not|weren['’]?t|were not|haven['’]?t|have not|hasn['’]?t|has not|don['’]?t|do not)\b[^.,;!?\n]*\b(?:done(?: here| with everything)?|complete|completed|finished|all set|wrapped up)\b[.!?]*$/i;

  let mode = false;
  let nudges = 0;
  let toolsThisTurn = false; // has the turn in progress executed any tool?
  let verbalStreak = 0; // consecutive settles without tool work
  let idleNudgePending: symbol | undefined; // identity of the idle preflight/startup
  let idleNudgeSent = false; // has that pending request already sent its prompt?
  let idleNudgeTimer: ReturnType<typeof setTimeout> | undefined;
  let compactionBlocked = false; // skip further compaction attempts in this burst after a failure
  let compactionInFlight: Promise<boolean> | undefined;

  const setStatus = (ctx: GoOnContext, text: string | undefined) =>
    ctx.ui.setStatus("go-on-mode", text);

  const notify = (
    ctx: GoOnContext,
    msg: string,
    type: "info" | "warning" | "error" = "info",
  ) => ctx.ui.notify(msg, type);

  function clearIdleNudgePending() {
    idleNudgePending = undefined;
    idleNudgeSent = false;
    if (idleNudgeTimer !== undefined) {
      clearTimeout(idleNudgeTimer);
      idleNudgeTimer = undefined;
    }
  }

  /** Token threshold above which an auto nudge compacts first. `PI_GO_ON_COMPACT_TOKENS=0` disables it. */
  function compactThresholdTokens(contextWindow: number | undefined): number {
    const raw = process.env.PI_GO_ON_COMPACT_TOKENS;
    if (raw !== undefined && raw.trim() !== "") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
    }
    if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
      return Math.floor(contextWindow * COMPACT_THRESHOLD_RATIO);
    }
    return DEFAULT_COMPACT_THRESHOLD_TOKENS;
  }

  /** Compact before a nudge when the context is large, so loops do not keep re-prefilling it. */
  function maybeCompact(ctx: GoOnContext): Promise<boolean> | undefined {
    if (compactionBlocked) return undefined;
    if (compactionInFlight) return compactionInFlight;

    let usage: ReturnType<GoOnContext["getContextUsage"]> | undefined;
    try {
      usage = ctx.getContextUsage?.();
    } catch {
      usage = undefined;
    }
    const tokens = usage?.tokens;
    if (typeof tokens !== "number" || !Number.isFinite(tokens)) return undefined;
    const threshold = compactThresholdTokens(usage?.contextWindow);
    if (threshold <= 0 || tokens <= threshold) return undefined;
    // Compaction aborts an active operation, so only run it while idle.
    if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return undefined;

    const previousStatus = mode ? `go-on: armed (${nudges}/${MAX_NUDGES})` : undefined;
    setStatus(ctx, `go-on: compacting (${Math.round(tokens / 1000)}K)`);
    const request = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const fail = (error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        notify(ctx, `Go-on compaction failed: ${detail}`, "warning");
        finish(false);
      };
      try {
        ctx.compact({
          customInstructions: COMPACT_INSTRUCTIONS,
          onComplete: () => finish(true),
          onError: (error) => fail(error),
        });
      } catch (error) {
        fail(error);
      }
    });
    const tracked = request
      .then((ok) => {
        if (!ok) compactionBlocked = true;
        if (mode) setStatus(ctx, previousStatus ?? "go-on: armed");
        else setStatus(ctx, undefined);
        return ok;
      })
      .finally(() => {
        if (compactionInFlight === tracked) compactionInFlight = undefined;
      });
    compactionInFlight = tracked;
    return tracked;
  }

  /** Send "go on", avoiding overlapping idle prompts and preflighting auth. */
  async function nudge(
    ctx: GoOnContext,
    { requiresMode = false }: { requiresMode?: boolean } = {},
  ): Promise<boolean> {
    if (requiresMode && !mode) return false;

    const startedIdle = ctx.isIdle();
    if (startedIdle) {
      // Pi's public sendUserMessage API is fire-and-forget. Its async
      // preflight can leave isIdle() true long enough for a second prompt to
      // start, so serialize idle nudges locally.
      if (idleNudgePending) return false;
      const request = Symbol("idle-nudge");
      idleNudgePending = request;
      idleNudgeTimer = setTimeout(() => {
        if (idleNudgePending !== request) return;
        clearIdleNudgePending();
        // A nudge that never started the agent leaves auto mode armed-but-dead
        // (no further settles will arrive), so always disarm instead of going quiet.
        if (mode) {
          disarm(ctx, "nudge did not start");
        } else if (!requiresMode) {
          notify(ctx, "Go-on did not start — press again", "warning");
        }
      }, NUDGE_START_TIMEOUT_MS);

      if (!ctx.model) {
        clearIdleNudgePending();
        if (mode) disarm(ctx, "no model selected");
        else notify(ctx, "Go-on unavailable — no model selected", "warning");
        return false;
      }

      // Reading credentials can reject (expired token, provider lookup
      // failure) instead of reporting `{ ok: false }`. Treat that as an auth
      // failure: leaving it uncaught would keep the guard and its watchdog
      // alive for NUDGE_START_TIMEOUT_MS and swallow every later nudge.
      let authed = false;
      let authDetail: string | undefined;
      try {
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
        authed = auth.ok;
      } catch (error) {
        authDetail = error instanceof Error ? error.message : String(error);
      }
      // Cancellation may have been followed by a new request while awaiting
      // auth. Stale completions must neither send nor clear the new guard.
      if (idleNudgePending !== request) return false;
      if (requiresMode && !mode) {
        clearIdleNudgePending();
        return false;
      }
      if (!authed) {
        clearIdleNudgePending();
        const reason = authDetail
          ? `authentication failed (${authDetail})`
          : "authentication unavailable";
        if (mode) disarm(ctx, reason);
        else notify(ctx, `Go-on unavailable — ${reason}`, "warning");
        return false;
      }

      // Another prompt may have started while auth was being resolved. Let
      // that run finish instead of injecting a stale manual/auto nudge into it.
      if (!ctx.isIdle()) {
        clearIdleNudgePending();
        return false;
      }
    }

    try {
      idleNudgeSent = true;
      pi.sendUserMessage(GO_ON, { deliverAs: "steer" });
      return true;
    } catch (error) {
      if (startedIdle) clearIdleNudgePending();
      const detail = error instanceof Error ? error.message : String(error);
      if (mode) disarm(ctx, `could not send (${detail})`);
      else notify(ctx, `Could not send 'go on' (${detail})`, "warning");
      return false;
    }
  }

  async function autoNudge(ctx: GoOnContext): Promise<boolean> {
    if (!mode) return false;
    if (nudges >= MAX_NUDGES) {
      disarm(ctx, `nudge cap reached (${MAX_NUDGES})`);
      return false;
    }

    const pendingCompaction = maybeCompact(ctx);
    if (pendingCompaction) {
      await pendingCompaction;
      if (!mode) return false;
    }

    const sent = await nudge(ctx, { requiresMode: true });
    if (!sent) return false;

    nudges += 1;
    // Show the budget, not just the count: the cap is what stops a burst, so
    // the pill should say how close the next nudge is to it.
    setStatus(ctx, `go-on: armed (${nudges}/${MAX_NUDGES})`);
    return true;
  }

  // Arming records mode + resets counters; the caller sends the first nudge
  // explicitly via autoNudge (both the burst chord and /go-on-mode start
  // immediately, then keep nudging at each settled run).
  function arm(ctx: GoOnContext) {
    // A nudge still waiting on auth belongs to the mode being replaced: drop
    // its guard so it cannot block this burst's first nudge, and so its stale
    // auth failure cannot disarm the burst the user just asked for. A request
    // that already sent keeps its guard, or the burst would send a duplicate.
    if (!idleNudgeSent) clearIdleNudgePending();
    mode = true;
    nudges = 0;
    verbalStreak = 0;
    compactionBlocked = false;
    setStatus(ctx, "go-on: armed");
    notify(ctx, "Go-on mode ON — continuing toward the original outcome until done or blocked");
  }

  /** Drop everything a burst accumulated: counters, pending guard, status. */
  function resetState(ctx: GoOnContext) {
    mode = false;
    nudges = 0;
    toolsThisTurn = false;
    verbalStreak = 0;
    compactionBlocked = false;
    clearIdleNudgePending();
    setStatus(ctx, undefined);
  }

  function disarm(ctx: GoOnContext, reason: string) {
    resetState(ctx);
    notify(ctx, `Go-on mode OFF (${reason})`);
  }

  /** The last assistant message in the current branch, or undefined. */
  function lastAssistantMessage(ctx: ExtensionContext) {
    const entries = ctx.sessionManager.getBranch();
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry?.type === "message" && entry.message?.role === "assistant") {
        return entry.message;
      }
    }
    return undefined;
  }

  function finalText(message: { content: unknown }): string {
    if (typeof message.content === "string") return message.content;
    if (!Array.isArray(message.content)) return "";
    return (message.content as Array<{ type?: string; text?: string }>)
      .filter((c) => c?.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
  }

  /** Drop the list markers, headings, quotes, and emphasis a model commonly
   *  wraps a closing sentence in, so "**All done.**" still reads as one. */
  function stripDecoration(line: string): string {
    return line
      .trim()
      .replace(/^(?:[>#]{1,6}\s*|[-*+•]\s+|\d+[.)]\s+)+/, "")
      .replace(/^[*_~`"'“”‘’]+/, "")
      .replace(/[*_~`"'“”‘’]+$/, "")
      .trim();
  }

  /** The completion phrases are end-anchored, so a wrap-up summary never
   *  matched them: the prompt asks for "what I did / what remains", which puts
   *  the verdict first and the tail last. Test the whole message and its final
   *  line. A verdict that only *opens* the message is deliberately not a
   *  declaration: deciding whether the rest continues the work needs semantics
   *  a word list cannot supply, and "Done. Next: the CLI." stopping the burst
   *  loses work while missing a wrap-up costs one nudge. The canonical summary
   *  shape still stops through its last line ("Remaining: nothing."). */
  function declaresCompletion(text: string): boolean {
    const normalized = text.trim();
    if (!normalized) return false;
    const lines = normalized
      .split("\n")
      .map(stripDecoration)
      .filter((line) => line !== "" && !/^[-*_]{3,}$/.test(line));
    return [normalized, ...lines.slice(-1)].some(
      (candidate) =>
        !NEGATED_DONE_PHRASE.test(candidate) &&
        (DONE_PHRASE.test(candidate) ||
          SUBJECT_DONE_PHRASE.test(candidate) ||
          STANDALONE_DONE_PHRASE.test(candidate)),
    );
  }

  // agent_start confirms that an idle nudge passed Pi's asynchronous
  // preflight. agent_settled clears the same guard before considering the
  // next automatic nudge. Both can also drop a still-pending request's guard
  // when a foreign run starts or settles first; that request then no-ops and
  // the burst resumes at the foreign run's settle — every agent_start is
  // followed by an agent_settled, so auto mode cannot wedge.
  pi.on("agent_start", () => {
    toolsThisTurn = false;
    clearIdleNudgePending();
  });

  // The counters, the pending idle guard, and the status pill all describe one
  // transcript. A new, resumed, forked, or navigated session must not inherit
  // an armed burst from the one the user just left.
  pi.on("session_start", (_event, ctx) => {
    if (mode) disarm(ctx, "session changed");
    else resetState(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    if (mode) disarm(ctx, "branch changed");
    else resetState(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    resetState(ctx);
  });

  pi.on("tool_execution_end", () => {
    toolsThisTurn = true;
  });

  pi.on("agent_settled", async (event, ctx) => {
    clearIdleNudgePending();
    if (!mode) return;

    // Pi reports the abort on the event, not on the message. An Esc pressed
    // before the run wrote an assistant message leaves the *previous* turn's
    // stopReason in the branch, so reading only the message would nudge again
    // and undo the stop.
    if (event.aborted) {
      disarm(ctx, "you stopped the agent");
      return;
    }

    const last = lastAssistantMessage(ctx);
    if (!last) {
      disarm(ctx, "no agent response to continue");
      return;
    }

    const reason = last.stopReason as string | undefined;
    if (reason === "aborted" || reason === "error") {
      disarm(ctx, reason === "aborted" ? "you stopped the agent" : "agent errored");
      return;
    }

    // A clear completion declaration wins even when the run used tools.
    if (declaresCompletion(finalText(last))) {
      disarm(ctx, "agent says it's done");
      return;
    }

    // Work happened (tools ran, or the run stopped mid-tool-use / truncated)?
    const didWork = toolsThisTurn || reason === "toolUse" || reason === "length";

    if (didWork) {
      verbalStreak = 0;
    } else {
      // Nudge through a pause or two, then call it done if nothing happens.
      if (verbalStreak >= VERBAL_PASSES) {
        disarm(ctx, "no work after repeated nudges");
        return;
      }
      verbalStreak += 1;
    }

    toolsThisTurn = false;
    await autoNudge(ctx);
  });

  async function toggle(ctx: GoOnContext, arg?: string) {
    const value = arg?.trim().toLowerCase() ?? "";
    if (value !== "" && value !== "on" && value !== "off") {
      notify(ctx, "Usage: /go-on-mode [on|off]", "warning");
      return;
    }

    const want = value === "on" ? true : value === "off" ? false : !mode;
    if (want === mode) return;
    if (want) {
      arm(ctx);
      await autoNudge(ctx);
    } else disarm(ctx, "toggled off");
  }

  // --- Single nudge ---
  pi.registerShortcut("ctrl+alt+n", {
    description: "Send 'go on' as a user message",
    handler: async (ctx) => {
      await nudge(ctx);
    },
  });
  // Fallback for SSH clients that drop the Ctrl bit (Termius sends ESC n).
  pi.registerShortcut("alt+n", {
    description: "Send 'go on' as a user message (Ctrl+Alt fallback)",
    handler: async (ctx) => {
      await nudge(ctx);
    },
  });

  // --- Auto mode ---
  pi.registerCommand("go-on-mode", {
    description:
      "Toggle go-on auto mode — keeps sending 'go on' until the agent has nothing left to do",
    handler: async (args, ctx) => {
      await toggle(ctx, args);
    },
  });

  // One press = send "go on" (immediate when idle, steer-queued while
  // streaming) + arm the burst; press again to stop it.
  const activateBurst = async (ctx: GoOnContext) => {
    if (!mode) arm(ctx);
    await autoNudge(ctx);
  };

  // Keep the bare /go-on command out of Pi's command list while accepting the
  // explicit mode form as a slash input, arguments included. Anything starting
  // with "/go-on mode" is answered here, so a near miss such as "/go-on mode
  // off now" cannot fall through to the model while auto mode stays armed.
  pi.on("input", async (event, ctx) => {
    const match = /^\/go-on\s+mode\b(.*)$/i.exec(event.text.trim());
    if (!match) return;
    const value = (match[1].trim().split(/\s+/)[0] ?? "")
      .toLowerCase()
      .replace(/[.!?]+$/, "");
    if (value.startsWith("off")) {
      if (mode) disarm(ctx, "toggled off");
      return { action: "handled" };
    }
    if (value !== "" && !value.startsWith("on")) {
      notify(
        ctx,
        `Usage: /go-on mode [on|off]${mode ? " (auto mode is still armed)" : ""}`,
        "warning",
      );
      return { action: "handled" };
    }
    await activateBurst(ctx);
    return { action: "handled" };
  });

  const burstShortcut = async (ctx: GoOnContext) => {
    if (mode) {
      disarm(ctx, "toggled off");
      return;
    }
    await activateBurst(ctx);
  };

  // Ctrl+Alt+G (ESC BEL on legacy terminals, CSI-u on kitty terminals) —
  // the only burst chord that works on every terminal: Shift+Alt cannot be
  // encoded on legacy terminals, and Alt+Enter is reserved by pi and bound
  // by terminals themselves (see header).
  pi.registerShortcut("ctrl+alt+g", {
    description: "Send 'go on' and enable go-on auto mode (press again to stop)",
    handler: burstShortcut,
  });
  // Fallback for SSH clients that drop the Ctrl bit (Termius sends ESC g).
  pi.registerShortcut("alt+g", {
    description: "Send 'go on' and enable go-on auto mode (Ctrl+Alt fallback)",
    handler: burstShortcut,
  });
}
