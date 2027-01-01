export type NavigationOutcome = "arrived" | "cancelled" | "unavailable" | "timed-out";

/** A bounded retry job. Capture listeners cannot catch a bubbling initiating key. */
export function runNavigationJob(
  step: () => boolean | "unavailable",
  onFinish: (outcome: NavigationOutcome) => void = () => {},
  timeoutMs = 3000,
) {
  let finished = false;
  let raf = 0;
  const deadline = performance.now() + timeoutMs;
  const finish = (outcome: NavigationOutcome) => {
    if (finished) return;
    finished = true;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    for (const event of events)
      window.removeEventListener(event, onUserEvent, true);
    onFinish(outcome);
  };
  const isEditableOrComposerEvent = (event: Event) => {
    const nodes: EventTarget[] =
      typeof event.composedPath === "function"
        ? event.composedPath()
        : event.target
          ? [event.target]
          : [];
    if (nodes.length === 0 && event.target) nodes.push(event.target);
    for (const node of nodes) {
      if (!(node instanceof Element)) continue;
      if (
        node.matches(
          'input, textarea, select, [contenteditable="true"], [data-pending-comment]',
        ) ||
        node.closest("[data-pending-comment]")
      ) {
        return true;
      }
    }
    return false;
  };
  const onUserEvent = (event: Event) => {
    if (event.type === "keydown" && isEditableOrComposerEvent(event)) return;
    finish("cancelled");
  };
  const cancel = () => finish("cancelled");
  const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
  for (const event of events) {
    window.addEventListener(event, onUserEvent, {
      capture: true,
      passive: true,
    });
  }
  // A background tab may stop producing frames altogether.
  const timer = setTimeout(() => finish("timed-out"), timeoutMs);
  const tick = () => {
    if (finished) return;
    if (performance.now() >= deadline) return finish("timed-out");
    const result = step();
    if (result === "unavailable") finish("unavailable");
    else if (result) finish("arrived");
    else if (!finished) raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return cancel;
}
