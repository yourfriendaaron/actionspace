/**
 * The reload scheduler's rules: a new build waits for idle, a navigation, or a
 * save; every safe reload is jittered; a 426 is immediate; a chunk error
 * reloads once per cooldown. Time and storage are driven here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DraftStorage } from "../src/live/drafts.js";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STAMP_KEY,
  CLIENT_OUTDATED_RELOAD_COOLDOWN_MS,
  CLIENT_OUTDATED_RELOAD_STAMP_KEY,
  BUILD_RELOAD_COOLDOWN_MS,
  BUILD_RELOAD_STAMP_PREFIX,
  LIVE_IDLE_MS,
  LIVE_RELOAD_JITTER_MS,
  createReloadScheduler,
  type ReloadSchedulerOptions,
} from "../src/live/reload.js";

function memoryStorage(): DraftStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

interface Harness {
  scheduler: ReturnType<typeof createReloadScheduler>;
  reload: ReturnType<typeof vi.fn>;
  snapshot: ReturnType<typeof vi.fn>;
  dirty: { value: boolean };
  writing: { value: boolean };
  storage: ReturnType<typeof memoryStorage>;
}

function harness(overrides: Partial<ReloadSchedulerOptions> = {}): Harness {
  const reload = vi.fn<() => void>();
  const snapshot = vi.fn();
  const dirty = { value: false };
  const writing = { value: false };
  const storage = memoryStorage();
  const scheduler = createReloadScheduler({
    reload,
    snapshotDrafts: snapshot,
    isDirty: () => dirty.value,
    isWriting: () => writing.value,
    storage,
    random: () => 0.5,
    ...overrides,
  });
  return { scheduler, reload, snapshot, dirty, writing, storage };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(0));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a new build reloads at a safe moment, never before", () => {
  it("waits for 30 s idle, then the 0-10 s jitter", () => {
    const { scheduler, reload, snapshot } = harness();
    scheduler.buildChanged("next");

    vi.advanceTimersByTime(LIVE_IDLE_MS - 1);
    expect(reload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2 - 1);
    expect(reload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(snapshot.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0] as number);
  });

  it("adds no wait beyond the next tick when the jitter rolls zero", () => {
    const { scheduler, reload } = harness({ random: () => 0 });
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS);
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("adds the full 10 s when the jitter rolls one", () => {
    const { scheduler, reload } = harness({ random: () => 1 });
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS + LIVE_RELOAD_JITTER_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not make a page idle while the user is typing", () => {
    const { scheduler, reload } = harness();
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(20_000);
    scheduler.activity();
    vi.advanceTimersByTime(20_000);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000 + LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("holds while a draft is dirty and runs once it is saved", () => {
    const { scheduler, reload, dirty, snapshot } = harness();
    dirty.value = true;
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(60_000);
    expect(reload).not.toHaveBeenCalled();

    dirty.value = false;
    scheduler.saved();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not run on save while another draft is still dirty", () => {
    const { scheduler, reload, dirty } = harness();
    dirty.value = true;
    scheduler.buildChanged("next");
    scheduler.saved();
    vi.advanceTimersByTime(60_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("runs at the next navigation even when the page is busy", () => {
    const { scheduler, reload } = harness();
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(1_000);
    scheduler.navigation();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("ignores a navigation when no build is waiting", () => {
    const { scheduler, reload } = harness();
    scheduler.navigation();
    vi.advanceTimersByTime(LIVE_IDLE_MS + LIVE_RELOAD_JITTER_MS);
    expect(reload).not.toHaveBeenCalled();
  });

  it("defers again when input starts inside the jitter", () => {
    const { scheduler, reload, dirty } = harness({ random: () => 0.5 });
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS);
    // The jitter is running; the user comes back before it fires.
    vi.advanceTimersByTime(1_000);
    scheduler.activity();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS);
    expect(reload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(LIVE_IDLE_MS);
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(dirty.value).toBe(false);
  });

  it("defers when a draft turns dirty inside the jitter", () => {
    const { scheduler, reload, dirty } = harness();
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS);
    dirty.value = true;
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).not.toHaveBeenCalled();

    dirty.value = false;
    scheduler.saved();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("a write in flight holds a build reload until it settles", () => {
  // Catches a reload that aborts the user's save mid-request.
  it("does not reload on idle while a write is in flight, then goes after it settles", () => {
    const { scheduler, reload, writing } = harness();
    writing.value = true;
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS * 4);
    expect(reload).not.toHaveBeenCalled();

    writing.value = false;
    scheduler.settled();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2 - 1);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("holds a navigation's reload too, and takes it once the write settles", () => {
    const { scheduler, reload, writing } = harness();
    scheduler.buildChanged("next");
    writing.value = true;
    scheduler.navigation();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS);
    expect(reload).not.toHaveBeenCalled();

    // A settle while another write still runs is no moment.
    scheduler.settled();
    expect(reload).not.toHaveBeenCalled();

    writing.value = false;
    scheduler.settled();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("holds a save's reload until the save's own write settles", () => {
    const { scheduler, reload, dirty, writing } = harness();
    dirty.value = true;
    scheduler.buildChanged("next");
    dirty.value = false;
    writing.value = true;
    scheduler.saved();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS);
    expect(reload).not.toHaveBeenCalled();

    writing.value = false;
    scheduler.settled();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("an app's hold defers a build reload to its release or a navigation", () => {
  it("does not reload on idle while held, then goes at the next safe moment after release", () => {
    const { scheduler, reload } = harness();
    const release = scheduler.hold("upload");
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS * 4);
    expect(reload).not.toHaveBeenCalled();

    release();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("waits for idle after a release that follows activity", () => {
    const { scheduler, reload } = harness();
    const release = scheduler.hold("agent turn");
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS);
    scheduler.activity();
    release();
    vi.advanceTimersByTime(LIVE_IDLE_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1 + LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("gives way to a navigation", () => {
    const { scheduler, reload } = harness();
    scheduler.hold("sign-in redirect");
    scheduler.buildChanged("next");
    scheduler.navigation();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("takes a save made while held at the release", () => {
    const { scheduler, reload, dirty } = harness();
    const release = scheduler.hold("upload");
    dirty.value = true;
    scheduler.buildChanged("next");
    dirty.value = false;
    scheduler.saved();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS);
    expect(reload).not.toHaveBeenCalled();

    release();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("waits for every hold, and a second release of one changes nothing", () => {
    const { scheduler, reload } = harness();
    const upload = scheduler.hold("upload");
    const turn = scheduler.hold("agent turn");
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS);
    upload();
    upload();
    vi.advanceTimersByTime(LIVE_IDLE_MS + LIVE_RELOAD_JITTER_MS);
    expect(reload).not.toHaveBeenCalled();

    turn();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("a build reload goes once per target build per tab", () => {
  // Catches a reload loop: a host whose HTML still serves the old bundle while its API answers the new build.
  it("does not reload a tab again for a build it already reloaded for", () => {
    const first = harness();
    first.scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS + LIVE_RELOAD_JITTER_MS);
    expect(first.reload).toHaveBeenCalledTimes(1);
    expect(first.storage.values.has(`${BUILD_RELOAD_STAMP_PREFIX}next`)).toBe(true);

    // The reloaded page is the same old bundle, in the same tab's storage, and hears the same build.
    const again = harness({ storage: first.storage });
    again.scheduler.buildChanged("next");
    expect(again.scheduler.pending).toBe(false);
    vi.advanceTimersByTime(LIVE_IDLE_MS * 4);
    again.scheduler.navigation();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS);
    expect(again.reload).not.toHaveBeenCalled();
  });

  it("reloads once for each build a host answers, and never twice for one", () => {
    const storage = memoryStorage();
    const reloads: string[] = [];
    // Each loop is one page load in the same tab; the host answers b1, then b2, then b1 again.
    for (const answers of [["b1"], ["b1", "b2"], ["b2", "b1"]]) {
      // Each load comes past the build-reload cooldown, so only the per-build stamp is in play.
      vi.advanceTimersByTime(BUILD_RELOAD_COOLDOWN_MS);
      const page = harness({ storage });
      for (const build of answers) {
        page.scheduler.buildChanged(build);
        page.scheduler.navigation();
        vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS);
        if (page.reload.mock.calls.length > 0) {
          reloads.push(build);
          break;
        }
      }
      page.scheduler.dispose();
    }
    expect(reloads).toEqual(["b1", "b2"]);
  });
});

describe("a 426 is the server refusing this bundle", () => {
  // ERR-14: the refusal is not a safe-moment reload; no write or hold defers it.
  it("reloads at once while a write is in flight and while the app holds", () => {
    const { scheduler, reload, snapshot, writing } = harness();
    writing.value = true;
    scheduler.hold("upload");
    scheduler.clientOutdated();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("snapshots drafts and reloads at once, dirty draft or not", () => {
    const { scheduler, reload, snapshot, dirty } = harness();
    dirty.value = true;
    scheduler.clientOutdated();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(snapshot.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0] as number);
  });

  it("does not wait for a jitter", () => {
    const { scheduler, reload } = harness({ random: () => 1 });
    scheduler.clientOutdated();
    expect(reload).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("drops a build reload that was waiting", () => {
    const { scheduler, reload } = harness();
    scheduler.buildChanged("next");
    scheduler.clientOutdated();
    vi.advanceTimersByTime(LIVE_IDLE_MS + LIVE_RELOAD_JITTER_MS);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("stamps sessionStorage and refuses a second reload inside 60 s", () => {
    const { scheduler, reload, snapshot, storage } = harness();
    scheduler.clientOutdated();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.values.get(CLIENT_OUTDATED_RELOAD_STAMP_KEY)).toBe("0");

    // A page that reloaded into the same refused bundle must not loop.
    scheduler.clientOutdated();
    vi.advanceTimersByTime(CLIENT_OUTDATED_RELOAD_COOLDOWN_MS - 1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    scheduler.clientOutdated();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe("a chunk error reloads once per cooldown", () => {
  it("stamps sessionStorage and refuses a second reload inside 60 s", () => {
    const { scheduler, reload, snapshot, storage } = harness({ random: () => 0 });
    expect(scheduler.chunkError()).toBe(true);
    vi.advanceTimersByTime(0);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(storage.values.get(CHUNK_RELOAD_STAMP_KEY)).toBe("0");

    expect(scheduler.chunkError()).toBe(false);
    vi.advanceTimersByTime(CHUNK_RELOAD_COOLDOWN_MS - 1);
    expect(reload).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(scheduler.chunkError()).toBe(true);
    vi.advanceTimersByTime(0);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("jitters the chunk reload like every safe reload", () => {
    const { scheduler, reload } = harness({ random: () => 0.5 });
    scheduler.chunkError();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS / 2 - 1);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("disposal", () => {
  it("stops a waiting reload", () => {
    const { scheduler, reload } = harness();
    scheduler.buildChanged("next");
    vi.advanceTimersByTime(LIVE_IDLE_MS);
    scheduler.dispose();
    vi.advanceTimersByTime(LIVE_RELOAD_JITTER_MS * 2);
    expect(reload).not.toHaveBeenCalled();
  });
});
