/**
 * Saves that wait a moment before they write (a rating, a tag, a block moved on the Home): each
 * store debounces its own, and registers it here so that all of them can be written at once when
 * waiting would lose them: the library closing, another one opening, the window closing. Without
 * this, a rating pressed and ⌘Q a quarter second later was gone.
 */
export interface PendingSave {
  /** Write now what waits, if anything; cancels the timer. False when the write failed (what waited is kept, to be tried again). */
  flush(): Promise<boolean | void>;
  /** Drop what waits without writing (the library it belonged to is no longer open). */
  cancel(): void;
}

const saves = new Map<string, PendingSave>();

/** A store's pending save, by a name of its own; registering again replaces. */
export function registerPending(name: string, save: PendingSave) {
  saves.set(name, save);
}

/**
 * Every waiting save written, each on its own so one failing doesn't stop the rest. The names of
 * those that couldn't be written (kept, to be tried again): none, everything is saved.
 */
export async function flushAll(): Promise<string[]> {
  const done = await Promise.all([...saves].map(([name, s]) => s.flush().then((ok) => (ok === false ? name : null), () => name)));
  return done.filter((n): n is string => n !== null);
}

/** Every waiting save dropped (nothing written): for when the saves would go to the wrong library. */
export function cancelAll() {
  for (const s of saves.values()) s.cancel();
}

/** How a save that failed is said (the store's toast); set once, at start. */
let tell: (text: string) => void = () => {};
export function sayFailedSaves(say: (text: string) => void) {
  tell = say;
}

/** What the backend says when another device (or another copy of the app) opened the library since this one did. */
const CHANGED_ELSEWHERE = "changed on another device";

/**
 * Set once a save was refused for that: no save can succeed from then on and what this window holds
 * is stale. Nothing is tried again or said again (the one lasting message is the store's), and
 * closing, locking and quitting go on without writing, since there is nothing they could write.
 */
let stale = false;
let onStale: () => void = () => {};
export function whenStale(fn: () => void) {
  onStale = fn;
}
export function isStale() {
  return stale;
}
/** A library opened (or let go of): the next one starts fresh. */
export function clearStale() {
  stale = false;
}

/** Saves failing now, by what they write: each said when it starts failing, not again at every retry. */
const failing = new Set<string>();

/**
 * A debounced save: `write` runs `ms` after the last `schedule()`, or at once on `flush()`. It is
 * given the root the change belonged to, so a save never lands in a library opened since. A write
 * that fails (it throws) is kept: the next flush, or the next change, tries it again. `what` names
 * what it writes for the owner ("The Home"; two saves of one document share it): its first failure
 * is said, its retries aren't until one succeeds.
 */
export function debounced(name: string, ms: number, write: (root: string) => Promise<void>, what: string): { schedule(root: string): void; flush(): Promise<boolean>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let forRoot: string | null = null;
  let inFlight: Promise<boolean> | null = null;
  const attempt = (root: string): Promise<void> =>
    (stale ? Promise.resolve() : write(root)).then(
      () => void failing.delete(what),
      (e) => {
        if (String(e).includes(CHANGED_ELSEWHERE)) {
          // Dropped, not kept for a retry: it can never be written, and the change is lost with the window's copy.
          if (!stale) {
            stale = true;
            onStale();
          }
          failing.delete(what);
          return;
        }
        if (!failing.has(what)) tell(`${what} couldn't be saved: ${String(e)}. It is tried again.`);
        failing.add(what);
        throw e;
      },
    );
  const fire = (): Promise<boolean> => {
    timer = null;
    const root = forRoot;
    forRoot = null;
    if (!root) return inFlight ?? Promise.resolve(true);
    // One write at a time, in order: a later save never lands before an earlier one. The first
    // starts at once (a flush before a job runs has written by the time the job starts).
    const started = inFlight ? inFlight.then(() => attempt(root)) : attempt(root);
    const p: Promise<boolean> = started
      .then(
        () => true,
        () => {
          // Waiting again, unless a change since waits already (it writes the same document, newer).
          forRoot ??= root;
          return false;
        },
      )
      .finally(() => {
        if (inFlight === p) inFlight = null;
      });
    inFlight = p;
    return p;
  };
  const save = {
    schedule(root: string) {
      if (timer) clearTimeout(timer);
      forRoot = root;
      timer = setTimeout(fire, ms);
    },
    flush() {
      if (timer) clearTimeout(timer);
      return fire();
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      forRoot = null;
    },
  };
  registerPending(name, save);
  return save;
}
