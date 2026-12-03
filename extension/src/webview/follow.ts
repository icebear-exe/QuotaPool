// Keeps a scrolling box (chat log, terminal, activity list) at its newest content, like a
// terminal does, until the user scrolls up to read; scrolling back to the end resumes it.
//
// Done with observers rather than "scroll after each append" so it can't be missed:
// - a MutationObserver catches every change (new lines, streamed text, trimmed history);
// - only real user input (wheel, touch, keys, scrollbar drag) can stop the following, so
//   scroll events the browser fires by itself (trimming, layout) never unpin it;
// - it scrolls synchronously (requestAnimationFrame doesn't run in a background webview)
//   and again when the panel is shown, resized or focused.

export interface Follower {
  /** Scroll to the end and follow again (e.g. "Jump to latest"). */
  pin(): void;
  /** Follow again unless the user touched the box in the last `ms` (e.g. a new command started). */
  pinIfIdle(ms: number): void;
  readonly following: boolean;
}

export function follow(
  box: HTMLElement,
  o: {
    /** Inner scrolling blocks (e.g. a command's output) that should show their tail. */
    inner?: string;
    /** Called when new content arrives while the user is reading further up. */
    onMissed?(): void;
    /** Called when following resumes. */
    onFollow?(): void;
  } = {},
): Follower {
  let following = true;
  let lastInput = 0;
  box.style.overflowAnchor = 'none';

  const atEnd = () => box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const toEnd = () => {
    if (!following) return;
    box.scrollTop = box.scrollHeight;
    // The newest inner block shows its tail; older ones stay where the user left them.
    const inner = o.inner ? [...box.querySelectorAll<HTMLElement>(o.inner)].pop() : undefined;
    if (inner) inner.scrollTop = inner.scrollHeight;
  };

  const userInput = () => (lastInput = Date.now());
  for (const ev of ['wheel', 'touchmove', 'pointerdown', 'keydown']) box.addEventListener(ev, userInput, { passive: true });
  // Scrolling up stops following at once, without waiting for the scroll event.
  const stop = () => {
    if (box.scrollHeight > box.clientHeight) following = false;
  };
  box.addEventListener('wheel', (e) => e.deltaY < 0 && stop(), { passive: true });
  box.addEventListener('keydown', (e) => ['ArrowUp', 'PageUp', 'Home'].includes(e.key) && stop());
  // Only scrolling *up* by the user unpins: content growing between our scroll and the
  // browser's scroll event must not look like the user leaving the end.
  let lastTop = 0;
  box.addEventListener('scroll', () => {
    const up = box.scrollTop < lastTop - 2;
    lastTop = box.scrollTop;
    if (atEnd()) {
      if (!following) {
        following = true;
        o.onFollow?.();
      }
    } else if (up && Date.now() - lastInput < 1500) following = false;
  });

  new MutationObserver(() => {
    if (!following) return o.onMissed?.();
    toEnd();
    // Once more after layout (long output can wrap and grow after the first measure).
    setTimeout(toEnd, 50);
  }).observe(box, { childList: true, subtree: true, characterData: true });
  new ResizeObserver(toEnd).observe(box);
  window.addEventListener('focus', toEnd);
  document.addEventListener('visibilitychange', toEnd);

  return {
    pin() {
      following = true;
      toEnd();
      o.onFollow?.();
    },
    pinIfIdle(ms: number) {
      if (!following && Date.now() - lastInput > ms) this.pin();
    },
    get following() {
      return following;
    },
  };
}
