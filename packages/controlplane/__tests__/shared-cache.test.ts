import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__sharedCaches;
  vi.resetModules();
});

/** The module as the WebSocket server and as Next.js's bundle each load it. */
async function twoCopies() {
  const socket = await import("../lib/shared-cache");
  vi.resetModules();
  const next = await import("../lib/shared-cache");
  expect(next.sharedCache).not.toBe(socket.sharedCache);
  return { socket, next };
}

describe("sharedCache", () => {
  it("is invalidated from another copy of the module", async () => {
    const { socket, next } = await twoCopies();
    let armed = false;
    const load = async () => armed;
    const read = socket.sharedCache("ks", 60_000, load);
    expect(await read.get()).toBe(false);

    armed = true;
    expect(await read.get()).toBe(false);
    next.sharedCache("ks", 60_000, load).invalidate();
    expect(await read.get()).toBe(true);
  });

  it("does not let a query started before the write put the old value back", async () => {
    const { socket } = await twoCopies();
    const answers: ((v: string) => void)[] = [];
    const cache = socket.sharedCache("ks", 60_000, () => new Promise<string>((r) => answers.push(r)));

    const before = cache.get();
    cache.invalidate();
    const after = cache.get();
    answers[1]("armed");
    answers[0]("disarmed");

    expect(await before).toBe("disarmed");
    expect(await after).toBe("armed");
    expect(await cache.get()).toBe("armed");
  });

  it("shares one query between concurrent misses, and retries after a failure", async () => {
    const { socket } = await twoCopies();
    const load = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue("ok");
    const cache = socket.sharedCache("ks", 60_000, load);

    const failed = await Promise.allSettled([cache.get(), cache.get()]);
    expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await cache.get()).toBe("ok");
  });

  it("reads again once the TTL has passed", async () => {
    const { socket } = await twoCopies();
    const load = vi.fn().mockResolvedValue(1);
    const cache = socket.sharedCache("ks", 0, load);
    await cache.get();
    await cache.get();
    expect(load).toHaveBeenCalledTimes(2);
  });
});
