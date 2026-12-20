// Behavioral tests for index.ts. Run: npm test (from the repo root).
// Mocks the pi extension API; no pi install or model credentials needed.
import goOn from "../index.ts";

const harnesses = [];
// Ensure watchdog timers are cleared even when the suite fails: harness
// shutdown handlers are synchronous, so they still run on process exit.
process.on("exit", () => {
  for (const h of harnesses) h.events.get("session_shutdown")({}, h.ctx);
});

function makeHarness({ model = {}, auth = { ok: true }, getAuth = async () => auth, contextUsage, compactImpl } = {}) {
  const events = new Map();
  const shortcuts = new Map();
  const commands = new Map();
  const sent = [];
  const statuses = [];
  const notifications = [];
  const compactCalls = [];
  const order = [];
  let usage = contextUsage;
  let branch = [];
  let idle = true;
  const pi = {
    sendUserMessage: (...args) => { order.push("send"); sent.push(args); },
    on: (name, handler) => events.set(name, handler),
    registerShortcut: (name, options) => shortcuts.set(name, options.handler),
    registerCommand: (name, options) => commands.set(name, options.handler),
  };
  const ctx = {
    isIdle: () => idle,
    model,
    modelRegistry: { getApiKeyAndHeaders: getAuth },
    sessionManager: { getBranch: () => branch },
    getContextUsage: () => (typeof usage === "function" ? usage() : usage),
    compact: (options) => {
      compactCalls.push(options);
      order.push("compact");
      if (compactImpl) return compactImpl(options);
      options?.onComplete?.({});
    },
    ui: {
      setStatus: (key, value) => statuses.push([key, value]),
      notify: (message, type) => notifications.push([message, type]),
    },
  };
  goOn(pi);
  const harness = { events, shortcuts, commands, sent, statuses, notifications, compactCalls, order, ctx, setBranch: (value) => { branch = value; }, setIdle: (value) => { idle = value; }, setContextUsage: (value) => { usage = value; } };
  harnesses.push(harness);
  return harness;
}

const BURST = "ctrl+alt+g"; // the one burst key on every platform
const NUDGE = "ctrl+alt+n"; // the one nudge key on every platform
const BURST_ALT = "alt+g"; // fallback for SSH clients that drop the Ctrl bit
const NUDGE_ALT = "alt+n";
const CONTINUATION_PROMPT = "Continue autonomously toward the outcome I originally asked for.";
const assistant = (text, stopReason = "stop") => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason } });
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const assertContinuationPrompt = (prompt, message) => {
  assert(prompt.startsWith(CONTINUATION_PROMPT), `${message}: missing goal anchor`);
  for (const requirement of [
    "do not repeat completed work",
    "carry it through verification",
    "Treat the outcome and explicit deliverables as requirements",
    "choose a better route within scope",
    "Preserve creative intent",
    "Deepen, don't enlarge",
    "challenge consequential assumptions against primary evidence",
    "use concrete domain-appropriate methods",
    "seek an independent or reproducible check where useful",
    "Borrow another field's technique only when it addresses a specific weakness",
    "don't role-play experts",
    "Keep going within the original scope and constraints",
    "If you can't make further progress without my input, tell me what you need",
  ]) {
    assert(prompt.includes(requirement), `${message}: missing ${requirement}`);
  }
};

// Four keys are registered: nudge + burst, each with a plain-alt fallback.
{
  const h = makeHarness();
  const keys = [...h.shortcuts.keys()].sort();
  assert(
    keys.length === 4 &&
      keys.includes(NUDGE) &&
      keys.includes(BURST) &&
      keys.includes(NUDGE_ALT) &&
      keys.includes(BURST_ALT),
    `unexpected key set: ${keys.join(", ")}`,
  );
  // Fallbacks must behave identically to their primary chord.
  const hBurst = makeHarness();
  await hBurst.shortcuts.get(BURST_ALT)(hBurst.ctx);
  assert(hBurst.sent.length === 1, "alt+g fallback did not send its burst nudge");
  const hNudge = makeHarness();
  await hNudge.shortcuts.get(NUDGE_ALT)(hNudge.ctx);
  assert(hNudge.sent.length === 1, "alt+n fallback did not send its nudge");
}

// Plain toggle (command) arms AND sends an initial nudge, like the burst key;
// the burst key pressed while armed is the toggle-off.
{
  const h = makeHarness();
  await h.commands.get("go-on-mode")("on", h.ctx);
  assert(h.sent.length === 1, "toggle did not send its continuation prompt");
  assertContinuationPrompt(h.sent[0][0], "toggle prompt");
  assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "toggle did not arm");
  await h.shortcuts.get(BURST)(h.ctx);
  assert(h.statuses.at(-1)?.[1] === undefined, "burst key did not disarm when armed");
}

// Bare toggle with no argument turns mode on with a nudge, and again to turn off.
{
  const h = makeHarness();
  await h.commands.get("go-on-mode")("", h.ctx);
  assert(h.sent.length === 1, "bare toggle did not send its initial nudge");
  await h.commands.get("go-on-mode")("", h.ctx);
  assert(h.statuses.at(-1)?.[1] === undefined, "second bare toggle did not disarm");
  assert(h.sent.length === 1, "toggle-off sent a nudge");
}

// /go-on mode: nudge + arm, without registering a bare /go-on command.
{
  const h = makeHarness();
  assert(!h.commands.has("go-on"), "bare /go-on command was registered");
  const input = h.events.get("input");
  const result = await input({ text: "/go-on mode" }, h.ctx);
  assert(result?.action === "handled", "/go-on mode input was not handled");
  assert(h.sent.length === 1, "/go-on mode did not send its continuation prompt");
  assertContinuationPrompt(h.sent[0][0], "/go-on mode prompt");
  assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "/go-on mode did not arm");
  h.events.get("agent_start")({}, h.ctx);
  await input({ text: "/go-on mode" }, h.ctx);
  assert(h.sent.length === 2, "repeating /go-on mode did not send another nudge");
  assert(h.statuses.at(-1)?.[1] === "go-on: armed (2/15)", "repeating /go-on mode toggled mode off");
}

// Plain /go-on is not intercepted and has no action.
{
  const h = makeHarness();
  const result = await h.events.get("input")({ text: "/go-on" }, h.ctx);
  assert(result === undefined, "plain /go-on was intercepted");
  assert(h.sent.length === 0 && h.statuses.length === 0 && h.notifications.length === 0, "plain /go-on acted");
}

// Burst from idle: nudge + arm; second press disarms.
{
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  assert(h.sent.length === 1, "burst did not send an initial nudge");
  assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "burst did not arm");
  await h.shortcuts.get(BURST)(h.ctx);
  assert(h.statuses.at(-1)?.[1] === undefined, "second burst press did not disarm");
}

// Completion is honored even after tool work.
{
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  h.events.get("tool_execution_end")({}, h.ctx);
  h.setBranch([assistant("All done.")]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 1, "tool-free completion should not receive another nudge");
}

// Completion suffixes are not mistaken for completion declarations.
{
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  h.setBranch([assistant("The task is incomplete.")]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 2, "incomplete was incorrectly treated as complete");
}

// Generic phase completion and natural negation do not stop the burst.
for (const text of ["The first phase is complete.", "The work is not yet complete.", "Not everything is complete."]) {
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  h.setBranch([assistant(text)]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 2, `${text} was incorrectly treated as overall completion`);
}

// Subject-qualified "all set"/"wrapped up" are NOT overall completion.
for (const text of ["The environment is all set.", "Phase one is wrapped up.", "The first phase is wrapped up"]) {
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  h.setBranch([assistant(text)]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 2, `${text} was incorrectly treated as overall completion`);
}

// Overall-task subject or standalone "all set"/"wrapped up" DO complete.
for (const text of ["The task is all set.", "All set.", "Wrapped up."]) {
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  h.setBranch([assistant(text)]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 1, `${text} was not treated as completion`);
}

const positive = makeHarness();
await positive.shortcuts.get(BURST)(positive.ctx);
positive.setBranch([assistant("The work is done.")]);
await positive.events.get("agent_settled")({}, positive.ctx);
assert(positive.sent.length === 1, "subject-based completion was missed");

// Concurrent idle nudges collapse to one request.
{
  const h = makeHarness();
  await Promise.all([h.shortcuts.get(NUDGE)(h.ctx), h.shortcuts.get(NUDGE)(h.ctx)]);
  assert(h.sent.length === 1, "concurrent idle nudges overlapped");
}

// The nudge key sends a single "go on" and can nudge again after agent_start.
{
  const h = makeHarness();
  await h.shortcuts.get(NUDGE)(h.ctx);
  assert(h.sent.length === 1, "nudge did not send its continuation prompt");
  assertContinuationPrompt(h.sent[0][0], "single nudge prompt");
  // The real pi fires agent_start when the prompt starts, clearing the
  // idle-pending guard; simulate it so the second press can nudge again.
  h.events.get("agent_start")({}, h.ctx);
  await h.shortcuts.get(NUDGE)(h.ctx);
  assert(h.sent.length === 2, "nudge did not send a second nudge after agent_start");
}

// Invalid mode arguments are rejected.
{
  const h = makeHarness();
  await h.commands.get("go-on-mode")("typo", h.ctx);
  assert(h.sent.length === 0, "invalid mode argument sent a nudge");
  assert(h.notifications.at(-1)?.[1] === "warning", "invalid mode argument lacked warning");
}

// Missing model disarms the burst rather than leaving mode armed.
{
  const h = makeHarness({ model: null });
  await h.shortcuts.get(BURST)(h.ctx);
  assert(h.sent.length === 0, "missing model sent a nudge");
  assert(h.statuses.at(-1)?.[1] === undefined, "missing model left mode armed");
}

// Keys that must stay unregistered: alt+enter is reserved by pi,
// alt+shift chords cannot be encoded on legacy terminals, ctrl+alt+o is
// unused, and alt+g / alt+n are deliberate Termius fallbacks (SSH clients
// drop the Ctrl bit on Ctrl+Alt chords), so they are NOT banned.
{
  const h = makeHarness();
  for (const banned of ["alt+enter", "alt+shift+enter", "alt+shift+g", "ctrl+alt+o"]) {
    assert(!h.shortcuts.has(banned), `go-on still registers banned key ${banned}`);
  }
}

// User abort and model errors disarm immediately — never undo an Esc or burn calls.
for (const reason of ["aborted", "error"]) {
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  h.events.get("tool_execution_end")({}, h.ctx);
  h.setBranch([assistant("Working on it.", reason)]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 1, `${reason} did not disarm the burst`);
  assert(h.statuses.at(-1)?.[1] === undefined, `${reason} left mode armed`);
}

// Runs that stopped mid-tool-use or were truncated get nudged even without a
// tool_execution_end in the window.
for (const reason of ["toolUse", "length"]) {
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  h.events.get("agent_start")({}, h.ctx);
  h.setBranch([assistant("Continuing.", reason)]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 2, `${reason} was not nudged`);
}

// Two consecutive purely verbal answers end the burst: the first is treated
// as a pause, the second as done.
{
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  h.events.get("agent_start")({}, h.ctx);
  h.setBranch([assistant("Done with step 1.")]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 2, "first verbal pause was not nudged");
  h.events.get("agent_start")({}, h.ctx);
  h.setBranch([assistant("Still just talking.")]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 2, "second verbal answer did not end the burst");
  assert(h.statuses.at(-1)?.[1] === undefined, "verbal streak left mode armed");
}

// The nudge cap disarms runaway bursts.
{
  const h = makeHarness();
  await h.shortcuts.get(BURST)(h.ctx);
  for (let i = 0; i < 20; i++) {
    h.events.get("agent_start")({}, h.ctx);
    h.events.get("tool_execution_end")({}, h.ctx);
    h.setBranch([assistant(`Still working ${i}.`)]);
    await h.events.get("agent_settled")({}, h.ctx);
  }
  assert(h.sent.length === 15, `cap did not hold at 15 nudges total (sent ${h.sent.length})`);
  assert(h.statuses.at(-1)?.[1] === undefined, "cap left mode armed");
  assert(h.notifications.some(([m]) => m.includes("nudge cap reached")), "cap gave no notice");
}

// Auth failure during an armed burst disarms instead of wedging mode on.
{
  const h = makeHarness({ auth: { ok: false } });
  await h.shortcuts.get(BURST)(h.ctx);
  assert(h.sent.length === 0, "failed auth sent a nudge");
  assert(h.statuses.at(-1)?.[1] === undefined, "failed auth left mode armed");
  assert(h.notifications.some(([m]) => m.includes("authentication unavailable")), "failed auth gave no notice");
}

// Shutdown clears the status pill so it cannot linger into the next session.
{
  const h = makeHarness();
  await h.commands.get("go-on-mode")("on", h.ctx);
  assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "toggle did not arm");
  await h.events.get("session_shutdown")({}, h.ctx);
  assert(h.statuses.at(-1)?.[1] === undefined, "shutdown left a stale status");
  h.setBranch([assistant("Hello.")]);
  await h.events.get("agent_settled")({}, h.ctx);
  assert(h.sent.length === 1, "shutdown left mode armed");
}

// Off/on invalidates the old auth request, regardless of resolution order or
// auth outcome. A stale request must not send, disarm, or clear the new guard.
for (const oldFirst of [true, false]) {
  for (const oldOk of [true, false]) {
    const resolvers = [];
    const h = makeHarness({ getAuth: () => new Promise((resolve) => resolvers.push(resolve)) });
    try {
      const first = h.commands.get("go-on-mode")("on", h.ctx);
      await h.commands.get("go-on-mode")("off", h.ctx);
      const second = h.commands.get("go-on-mode")("on", h.ctx);
      if (oldFirst) {
        resolvers[0]({ ok: oldOk });
        await first;
        assert(h.sent.length === 0, "cancelled request sent before the new auth resolved");
        assert(h.statuses.at(-1)?.[1] === "go-on: armed", "stale auth disarmed the new burst");
        const duplicate = h.shortcuts.get(NUDGE)(h.ctx);
        assert(resolvers.length === 2, "stale auth cleared the new pending guard");
        await duplicate;
        resolvers[1]({ ok: true });
        await second;
      } else {
        resolvers[1]({ ok: true });
        await second;
        resolvers[0]({ ok: oldOk });
        await first;
      }
      assert(h.sent.length === 1, "off/on during auth sent more than one surviving nudge");
      assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "stale auth changed the new burst state");
    } finally {
      await h.events.get("session_shutdown")({}, h.ctx);
    }
  }
}

// Cancellation without rearming also prevents a pending request from sending.
for (const cancel of ["off", "shutdown"]) {
  let resolveAuth;
  const h = makeHarness({ getAuth: () => new Promise((resolve) => { resolveAuth = resolve; }) });
  const pending = h.commands.get("go-on-mode")("on", h.ctx);
  if (cancel === "off") await h.commands.get("go-on-mode")("off", h.ctx);
  else await h.events.get("session_shutdown")({}, h.ctx);
  resolveAuth({ ok: true });
  await pending;
  assert(h.sent.length === 0, `${cancel} did not cancel pending auth`);
  assert(h.statuses.at(-1)?.[1] === undefined, `${cancel} restored a stale status`);
}

// Negation applies to the entire completion phrase, including its qualifiers.
for (const text of ["I'm not done with everything.", "I'm not done here.", "I am not yet done here.", "We aren't done here.", "They weren't done with everything."]) {
  const h = makeHarness();
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    h.setBranch([assistant(text)]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.sent.length === 2, `${text} incorrectly disarmed unfinished work`);
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// Qualified completion still stops; a preceding negative sentence does not
// negate the final declaration.
for (const text of ["I'm done here.", "I'm done with everything.", "It wasn't easy. I'm done here.", "It wasn't easy, but I'm done here."]) {
  const h = makeHarness();
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    h.setBranch([assistant(text)]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.sent.length === 1, `${text} did not stop completed work`);
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// Pi shuts down session resources; do the same for every mock so pending
// start-watchdog timers do not keep the test process alive for 60 seconds.
for (const h of harnesses) await h.events.get("session_shutdown")({}, h.ctx);

// A foreign agent_start while an auto nudge is still awaiting auth clears
// the pending guard; the stale request no-ops, and the burst resumes at that
// run's settle instead of wedging in the armed state.
{
  const resolvers = [];
  const h = makeHarness({ getAuth: () => new Promise((resolve) => resolvers.push(resolve)) });
  try {
    const pending = h.shortcuts.get(BURST)(h.ctx);
    while (resolvers.length === 0) await Promise.resolve(); // let the async chain reach auth
    h.events.get("agent_start")({}, h.ctx);
    resolvers[0]({ ok: true });
    await pending;
    assert(h.sent.length === 0, "superseded request sent its nudge");
    h.events.get("tool_execution_end")({}, h.ctx);
    h.setBranch([assistant("Still working.")]);
    const settled = h.events.get("agent_settled")({}, h.ctx);
    resolvers[1]({ ok: true });
    await settled;
    assert(h.sent.length === 1, "burst did not resume after the foreign run settled");
    assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "burst state wrong after resume");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// Escape before the run wrote an assistant message disarms on the event's
// abort flag. Reading only the branch would see the previous turn's
// stopReason and nudge the user straight back into work they just stopped.
{
  const h = makeHarness();
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    h.setBranch([assistant("Working on it.")]);
    await h.events.get("agent_settled")({ type: "agent_settled", aborted: true }, h.ctx);
    assert(h.sent.length === 1, "aborted settle nudged again");
    assert(h.statuses.at(-1)?.[1] === undefined, "aborted settle left mode armed");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A new, resumed, forked, or navigated session must not inherit an armed
// burst: its counters, pending guard, and status pill belong to the old one.
for (const event of ["session_start", "session_tree"]) {
  const h = makeHarness();
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    await h.events.get(event)({ type: event }, h.ctx);
    assert(h.statuses.at(-1)?.[1] === undefined, `${event} left the status pill armed`);
    h.events.get("tool_execution_end")({}, h.ctx);
    h.setBranch([assistant("Still working.")]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.sent.length === 1, `${event} let the burst keep nudging`);
    await h.commands.get("go-on-mode")("on", h.ctx);
    assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", `${event} did not reset the nudge counter`);
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A credential lookup that rejects is an auth failure, not a 60-second wedge:
// the guard is released and the next press works.
{
  let fail = true;
  const h = makeHarness({
    getAuth: async () => {
      if (fail) throw new Error("token expired");
      return { ok: true };
    },
  });
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.sent.length === 0, "throwing auth sent a nudge");
    assert(h.statuses.at(-1)?.[1] === undefined, "throwing auth left mode armed");
    assert(h.notifications.some(([m]) => m.includes("token expired")), "throwing auth was not reported");
    fail = false;
    await h.shortcuts.get(NUDGE)(h.ctx);
    assert(h.sent.length === 1, "throwing auth wedged the idle guard");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A wrap-up still counts: markdown decoration, subject-qualified verdicts, and
// the summary shape the nudge prompt itself asks for ("what I did / what
// remains"), whose verdict is caught by the closing line.
for (const text of [
  "**All done.**",
  "- Done.",
  "## Summary\n\nWrapped up.",
  "The task is complete.\n\nWhat I did:\n- wired the loader\n\nRemaining: nothing.",
  "All tasks completed.",
  "Implementation finished.",
  "No further work remains.",
  "Nothing remains.",
  "## Summary\n\nAll done.\n\n---",
]) {
  const h = makeHarness();
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    h.setBranch([assistant(text)]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.sent.length === 1, `${JSON.stringify(text)} was not treated as completion`);
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A verdict that only opens a message is not a declaration, however the tail is
// phrased. Recognising "continues the work" would need a word list that keeps
// growing, and every gap stops a run that has work left, so the classifier
// accepts that price and keeps going instead.
for (const text of [
  "## Next\n\nNow I'll work on the tests.",
  "The work is done in the sense that only the docs remain.",
  "**Done.**\n\nNext: wire the CLI, then run the full suite.",
  "## Done\n\n- parser refactor\n\n## Next\n\n- CLI wiring",
  "Done.\n\nNext up: the CLI.",
  "- Done.\n- Next: hooks.",
  "All done.\n\nWait, the docs still need updating.",
  "The implementation is complete.\n\nNow I'll add the tests.",
  "## Done\n\n- parser refactor\n- CLI wiring\n\n## Pending\n\n- docs",
  "**Done.**\n\nThe docs need updating.",
  "Finished.\n\nExcept the CLI flags.",
  "All tasks are done.\n\nI should also update the README.",
  "Done.\n\nAlso the changelog entry.",
  "The implementation is complete.\n\nThe CLI crashes on empty input.",
  "**Done.**\n\nOne caveat: the loader mishandles BOM input.",
  "Done. The loader, CLI, and docs are all in place.",
]) {
  const h = makeHarness();
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    h.setBranch([assistant(text)]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.sent.length === 2, `${JSON.stringify(text)} was incorrectly treated as completion`);
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// /go-on mode takes the on|off arguments the README documents, and every
// spelling is handled locally. A near miss must never reach the model as prose
// while auto mode stays armed.
{
  const h = makeHarness();
  try {
    const input = h.events.get("input");
    await input({ text: "/go-on mode on" }, h.ctx);
    assert(h.sent.length === 1, "/go-on mode on did not nudge");
    await input({ text: "/go-on mode off" }, h.ctx);
    assert(h.statuses.at(-1)?.[1] === undefined, "/go-on mode off did not disarm");
    assert(h.sent.length === 1, "/go-on mode off reached the model as a user message");
    const result = await input({ text: "/go-on mode sideways" }, h.ctx);
    assert(result?.action === "handled", "invalid /go-on mode argument fell through");
    assert(h.notifications.at(-1)?.[0].includes("Usage: /go-on mode"), "invalid argument gave no usage note");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A nudge still waiting on auth must not swallow the burst that replaces it,
// and its late failure must not disarm the burst the user just asked for.
{
  const resolvers = [];
  const h = makeHarness({ getAuth: () => new Promise((resolve) => resolvers.push(resolve)) });
  try {
    const pendingNudge = h.shortcuts.get(NUDGE)(h.ctx);
    const pendingBurst = h.shortcuts.get(BURST)(h.ctx);
    assert(resolvers.length === 2, "burst did not reach its own auth preflight");
    resolvers[0]({ ok: false });
    await pendingNudge;
    resolvers[1]({ ok: true });
    await pendingBurst;
    assert(h.sent.length === 1, "burst did not send its first nudge");
    assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "stale auth changed the burst state");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A nudge that already sent keeps its guard: pressing the burst key before
// agent_start arrives must not send the same prompt twice.
{
  const resolvers = [];
  // Only the first lookup is held open; later ones resolve, so the burst can
  // nudge after the manual prompt starts.
  const h = makeHarness({
    getAuth: () =>
      resolvers.length === 0
        ? new Promise((resolve) => resolvers.push(resolve))
        : Promise.resolve({ ok: true }),
  });
  try {
    const pendingNudge = h.shortcuts.get(NUDGE)(h.ctx);
    resolvers[0]({ ok: true });
    await pendingNudge;
    assert(h.sent.length === 1, "manual nudge did not send");
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.sent.length === 1, "burst sent a duplicate prompt");
    assert(h.statuses.at(-1)?.[1] === "go-on: armed", "burst did not arm beside the sent nudge");
    // Once the prompt starts, the burst's own nudges resume as normal.
    h.events.get("agent_start")({}, h.ctx);
    h.events.get("tool_execution_end")({}, h.ctx);
    h.setBranch([assistant("Working on it.")]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.sent.length === 2, "burst did not resume after the sent nudge started");
    assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "burst counter wrong after resume");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// The sent flag must be cleared with the guard. If it goes sticky, a later
// preflighting nudge no longer counts as supersede-able, and the burst that
// replaces it ends up armed with no nudge of its own.
{
  let hold = false;
  const resolvers = [];
  const h = makeHarness({
    getAuth: () =>
      hold ? new Promise((resolve) => resolvers.push(resolve)) : Promise.resolve({ ok: true }),
  });
  try {
    await h.shortcuts.get(NUDGE)(h.ctx); // a real send, so the flag gets set
    assert(h.sent.length === 1, "manual nudge did not send");
    h.events.get("agent_start")({}, h.ctx);
    h.setBranch([assistant("Working.")]);
    await h.events.get("agent_settled")({}, h.ctx);
    hold = true;
    const pendingNudge = h.shortcuts.get(NUDGE)(h.ctx);
    const pendingBurst = h.shortcuts.get(BURST)(h.ctx);
    assert(resolvers.length === 2, "burst did not supersede the preflighting nudge");
    resolvers[0]({ ok: false });
    await pendingNudge;
    resolvers[1]({ ok: true });
    await pendingBurst;
    assert(h.sent.length === 2, "burst did not send its own nudge");
    assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "burst state wrong after supersede");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A stop-looking typo must say that auto mode is still armed, so the only cue
// that the user's stop attempt did not stop anything can't vanish.
{
  const h = makeHarness();
  try {
    await h.commands.get("go-on-mode")("on", h.ctx);
    const result = await h.events.get("input")({ text: "/go-on mode stop" }, h.ctx);
    assert(result?.action === "handled", "/go-on mode stop fell through to the model");
    assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "/go-on mode stop disarmed the burst");
    assert(
      h.notifications.at(-1)?.[0].includes("auto mode is still armed"),
      "usage note did not say auto mode stayed armed",
    );
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A burst armed mid-turn still sees the tools that run already executed, so its
// settle counts as work instead of spending the verbal allowance.
{
  const h = makeHarness();
  try {
    h.setIdle(false);
    h.events.get("tool_execution_end")({}, h.ctx); // the running turn used a tool
    await h.shortcuts.get(BURST)(h.ctx); // arm mid-turn and steer the first nudge
    assert(h.sent.length === 1, "mid-turn burst did not send");
    h.setBranch([assistant("Wrote the parser; the CLI is next.")]);
    await h.events.get("agent_settled")({}, h.ctx);
    // A verbal settle reaches these same numbers, so only the third assertion
    // below distinguishes this fix; these two guard the surrounding flow.
    assert(h.sent.length === 2, "settle did not nudge");
    assert(h.statuses.at(-1)?.[1] === "go-on: armed (2/15)", "status wrong after the first settle");
    // The arming turn's tool work counted, so a purely verbal settle still gets
    // its own nudge rather than ending the burst one step early.
    h.setBranch([assistant("Still thinking about it.")]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.sent.length === 3, "verbal allowance was spent by the arming turn");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// Every /go-on mode spelling is answered locally: trailing words and a stray
// period must not reach the model, and must not leave auto mode armed.
{
  const h = makeHarness();
  try {
    const input = h.events.get("input");
    await input({ text: "/go-on mode" }, h.ctx);
    assert(h.sent.length === 1, "/go-on mode did not nudge");
    const handledOff = await input({ text: "/go-on mode off now" }, h.ctx);
    assert(handledOff?.action === "handled", "/go-on mode off now fell through to the model");
    assert(h.statuses.at(-1)?.[1] === undefined, "/go-on mode off now did not disarm");
    await input({ text: "/go-on mode on." }, h.ctx);
    assert(h.sent.length === 2, "/go-on mode on. did not nudge");
    const handledDot = await input({ text: "/go-on mode off." }, h.ctx);
    assert(handledDot?.action === "handled", "/go-on mode off. fell through to the model");
    assert(h.statuses.at(-1)?.[1] === undefined, "/go-on mode off. did not disarm");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// The start watchdog: an idle nudge whose agent_start never arrives would
// leave auto mode armed with no further settles to come, so it must disarm.
// Mocked timers keep the 60-second deadline out of the test runtime.
{
  const { mock } = await import("node:test");
  try {
    mock.timers.enable({ apis: ["setTimeout"] });
    let resolveAuth;
    const h = makeHarness({ getAuth: () => new Promise((resolve) => { resolveAuth = resolve; }) });
    const pending = h.shortcuts.get(BURST)(h.ctx);
    assert(typeof resolveAuth === "function", "burst did not reach the auth preflight");
    mock.timers.tick(60_000);
    assert(
      h.notifications.some(([m]) => m.includes("nudge did not start")),
      "watchdog did not disarm the burst",
    );
    assert(h.statuses.at(-1)?.[1] === undefined, "watchdog left mode armed");
    // The stale-send guard itself is covered by the off/on cancellation tests;
    // here mode is already off, so a send count would prove nothing.
    resolveAuth({ ok: true });
    await pending;
    await h.events.get("session_shutdown")({}, h.ctx);
  } finally {
    mock.timers.reset();
  }
}

// Compaction runs before an auto nudge once usage crosses 40% of the window.
{
  const h = makeHarness({ contextUsage: { tokens: 100_000, contextWindow: 1_000_000, percent: 10 } });
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.compactCalls.length === 0, "below-threshold burst compacted");
    assert(h.sent.length === 1, "below-threshold burst did not nudge");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

{
  const h = makeHarness({ contextUsage: { tokens: 500_000, contextWindow: 1_000_000, percent: 50 } });
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.compactCalls.length === 1, "above-threshold burst did not compact");
    assert(h.sent.length === 1, "above-threshold burst did not nudge after compaction");
    assert(h.order.join(",") === "compact,send", `compaction did not run before the nudge: ${h.order.join(",")}`);
    assert(h.compactCalls[0].customInstructions.includes("original goal"), "compaction instructions lacked goal anchor");
    assert(h.statuses.at(-1)?.[1] === "go-on: armed (1/15)", "status wrong after compaction nudge");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// Compaction also runs before a loop nudge after the context grows.
{
  const h = makeHarness({ contextUsage: { tokens: 100_000, contextWindow: 1_000_000, percent: 10 } });
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.compactCalls.length === 0, "initial small burst compacted");
    h.events.get("agent_start")({}, h.ctx);
    h.setContextUsage({ tokens: 600_000, contextWindow: 1_000_000, percent: 60 });
    h.setBranch([assistant("Wrote the parser; the CLI is next.")]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.compactCalls.length === 1, "loop settle did not compact above threshold");
    assert(h.sent.length === 2, "loop settle did not nudge after compaction");
    assert(h.order.join(",") === "send,compact,send", `loop compaction order wrong: ${h.order.join(",")}`);
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// A delayed onComplete still blocks the nudge until compaction finishes.
{
  const h = makeHarness({
    contextUsage: { tokens: 500_000, contextWindow: 1_000_000, percent: 50 },
    compactImpl: (options) => { setTimeout(() => options.onComplete({}), 10); },
  });
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.sent.length === 1, "delayed compaction did not nudge after completion");
    assert(h.order.join(",") === "compact,send", `delayed compaction order wrong: ${h.order.join(",")}`);
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// PI_GO_ON_COMPACT_TOKENS=0 disables compaction; an explicit threshold overrides the ratio.
{
  const h = makeHarness({ contextUsage: { tokens: 500_000, contextWindow: 1_000_000, percent: 50 } });
  const previous = process.env.PI_GO_ON_COMPACT_TOKENS;
  try {
    process.env.PI_GO_ON_COMPACT_TOKENS = "0";
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.compactCalls.length === 0, "PI_GO_ON_COMPACT_TOKENS=0 still compacted");
    assert(h.sent.length === 1, "disabled compaction blocked the nudge");
    await h.events.get("session_shutdown")({}, h.ctx);

    process.env.PI_GO_ON_COMPACT_TOKENS = "600000";
    const h2 = makeHarness({ contextUsage: { tokens: 500_000, contextWindow: 1_000_000, percent: 50 } });
    try {
      await h2.shortcuts.get(BURST)(h2.ctx);
      assert(h2.compactCalls.length === 0, "explicit threshold ignored");
    } finally {
      await h2.events.get("session_shutdown")({}, h2.ctx);
    }
  } finally {
    if (previous === undefined) delete process.env.PI_GO_ON_COMPACT_TOKENS;
    else process.env.PI_GO_ON_COMPACT_TOKENS = previous;
  }
}

// A compaction failure warns once, still nudges, and does not retry in the same burst.
{
  const h = makeHarness({
    contextUsage: { tokens: 500_000, contextWindow: 1_000_000, percent: 50 },
    compactImpl: (options) => options.onError(new Error("boom")),
  });
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.sent.length === 1, "compaction failure blocked the nudge");
    assert(h.notifications.some(([m]) => m.includes("compaction failed: boom")), "compaction failure did not warn");
    h.events.get("agent_start")({}, h.ctx);
    h.setBranch([assistant("Working on it.")]);
    await h.events.get("agent_settled")({}, h.ctx);
    assert(h.compactCalls.length === 1, "failed compaction retried within the burst");
    assert(h.sent.length === 2, "burst did not continue after compaction failure");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

// Unknown usage (null tokens right after compaction) skips compaction safely.
{
  const h = makeHarness({ contextUsage: { tokens: null, contextWindow: 1_000_000, percent: null } });
  try {
    await h.shortcuts.get(BURST)(h.ctx);
    assert(h.compactCalls.length === 0, "unknown usage triggered compaction");
    assert(h.sent.length === 1, "unknown usage blocked the nudge");
  } finally {
    await h.events.get("session_shutdown")({}, h.ctx);
  }
}

console.log("go-on behavioral checks passed");
