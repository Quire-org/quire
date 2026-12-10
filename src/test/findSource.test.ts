import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItem } from "../lib/types";

vi.mock("../lib/api", () => ({
  api: {
    readMediaImage: vi.fn(async (_root: string, path: string) => (path.includes("broken") ? Promise.reject(new Error("unreadable")) : new ArrayBuffer(8))),
    saveLibrary: vi.fn(async () => {}),
    loadTags: vi.fn(async () => ({ version: 1, types: [], tags: {}, autoMap: {}, albums: {} })),
    tagsIndexLoad: vi.fn(async () => null),
    engineModels: vi.fn(async () => []),
    saveTags: vi.fn(async () => {}),
  },
  fileSrc: (p: string) => p,
  mediaUrl: () => "",
  thumbUrl: () => "",
  canThumb: () => false,
}));
vi.mock("../lib/smallJpeg", () => ({ smallJpeg: vi.fn(async () => "SMALL") }));
const asked = vi.hoisted(() => ({ answer: true, titles: [] as string[] }));
vi.mock("../components/Confirm", () => ({ ask: vi.fn(async (a: { title: string }) => (asked.titles.push(a.title), asked.answer)) }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn() }));

const { useStore } = await import("../store");
const { finder, useFinders } = await import("../plugins/find");
const { usePlugins } = await import("../plugins/store");
const { findSources, acceptMatch, notIt, useSources, MAYBE } = await import("../findSource");
const { useJobs } = await import("../lib/jobs");
const { useOnline } = await import("../lib/online");

const pic = (key: string, kind = "image") => ({ key, primary: `/vol/${key}`, files: [`/vol/${key}`], name: key, kind, dir: "", size: 1, modified: 0, hasRaw: false, hasVideo: false }) as unknown as MediaItem;
const work = (id: string, similarity: number) => ({
  item: { id, title: `Work ${id}`, author: { id: "a1", name: "Kaze", account: "kaze" }, url: `https://example.org/posts/${id}`, thumb: `https://img.example.org/${id}.jpg`, width: 1, height: 1, pages: 1, kind: "image" as const, tags: [{ name: "someone_(series)", translated: null, kind: "character" as const }], date: null, adult: false, ai: false, likes: 0, views: 0 },
  similarity,
});

beforeEach(() => {
  useStore.setState({ root: "/vol", vault: null, library: { sources: { "had.jpg": { platform: "example", id: "1" } } }, allItems: [pic("a.jpg"), pic("b.jpg"), pic("had.jpg")] } as never);
  useFinders.setState({ finders: { look: { pluginId: "look", platform: "example", name: "Example", lookup: true } as never, plain: { pluginId: "plain", platform: "plain", name: "Plain", lookup: false } as never } });
  usePlugins.setState({ list: [{ id: "look", state: { enabled: true, allowVault: false } }] } as never);
  useSources.setState({ found: [], open: false, running: false });
  useOnline.setState({ settings: { ask: false, each: false, keep: false }, connected: { all: false, platforms: [] } } as never);
  asked.answer = true;
  asked.titles = [];
});

describe("Find source", () => {
  it("looks up the pictures without a source on the platforms that can, as a job, keeping what is alike enough", async () => {
    const lookup = vi.spyOn(finder, "lookup").mockImplementation(async (_id, image) => (expect(image).toBe("SMALL"), [work("9", 0.97), work("8", 0.6), work("7", MAYBE - 0.01)]));
    const jobs: string[] = [];
    const unsub = useJobs.subscribe((s) => s.jobs.forEach((j) => jobs.push(j.title)));
    await findSources([pic("a.jpg"), pic("had.jpg"), pic("v.mp4", "video"), pic("broken.jpg")]);
    unsub();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls[0][0]).toBe("look");
    expect(jobs.some((t) => /Finding sources of 2 pictures on Example/.test(t))).toBe(true);
    const found = useSources.getState().found;
    expect(found.map((f) => [f.key, f.matches.map((m) => m.item.id)])).toEqual([["a.jpg", ["9", "8"]]]);
    expect(useSources.getState().open).toBe(true);
    lookup.mockRestore();
  });

  it("makes a match said yes to the picture's source, and shows the next one for a no", async () => {
    useSources.setState({ found: [{ key: "a.jpg", matches: [{ ...work("9", 0.97), pluginId: "look", platform: "example", name: "Example" }, { ...work("8", 0.6), pluginId: "look", platform: "example", name: "Example" }] }], open: true });
    notIt("a.jpg", useSources.getState().found[0].matches[0]);
    expect(useSources.getState().found[0].matches.map((m) => m.item.id)).toEqual(["8"]);
    acceptMatch("a.jpg", useSources.getState().found[0].matches[0]);
    expect(useSources.getState().found).toEqual([]);
    expect(useSources.getState().open).toBe(false);
    const src = useStore.getState().library!.sources!["a.jpg"];
    expect(src).toMatchObject({ platform: "example", id: "8", url: "https://example.org/posts/8", author: { name: "Kaze" } });
    expect(src.tags[0].kind).toBe("character");
  });

  it("asks before your pictures go online, and sends nothing on a no", async () => {
    const lookup = vi.spyOn(finder, "lookup").mockResolvedValue([]);
    asked.answer = false;
    await findSources([pic("a.jpg"), pic("b.jpg")]);
    expect(asked.titles).toEqual(["Send 2 pictures to Example?"]);
    expect(lookup).not.toHaveBeenCalled();
    expect(useSources.getState().running).toBe(false);
    // Not connected (asking before going online): nothing could be sent, so nothing is asked.
    useOnline.setState({ settings: { ask: true, each: false, keep: false }, connected: { all: false, platforms: [] } } as never);
    asked.titles = [];
    await findSources([pic("a.jpg")]);
    expect(asked.titles).toEqual([]);
    lookup.mockRestore();
  });

  it("stops at a platform that can't (signed out), and says so", async () => {
    const lookup = vi.spyOn(finder, "lookup").mockRejectedValue(new Error("Sign in to look pictures up"));
    const toast = vi.spyOn(useStore.getState(), "toast");
    await findSources([pic("a.jpg"), pic("b.jpg")]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls.map((c) => c[0])).toContain("Example: Sign in to look pictures up");
    lookup.mockRestore();
  });

  it("sends nothing from an open encrypted folder to a platform not allowed there", async () => {
    useStore.setState({ vault: { exists: true, unlocked: true } } as never);
    const lookup = vi.spyOn(finder, "lookup");
    await findSources([pic("a.jpg")]);
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockRestore();
  });

  it("looks only on platforms that may go online, and says so up front when none may", async () => {
    useFinders.setState({ finders: { look: { pluginId: "look", platform: "example", name: "Example", lookup: true } as never, other: { pluginId: "other", platform: "other", name: "Other", lookup: true } as never } });
    usePlugins.setState({ list: [{ id: "look", state: { enabled: true, allowVault: false } }, { id: "other", state: { enabled: true, allowVault: false } }] } as never);
    const lookup = vi.spyOn(finder, "lookup").mockResolvedValue([]);
    const toast = vi.fn();
    useStore.setState({ toast } as never);
    useOnline.setState({ settings: { ask: true, each: true, keep: false }, connected: { all: false, platforms: [] } } as never);
    await findSources([pic("a.jpg")]);
    expect(lookup).not.toHaveBeenCalled();
    expect(asked.titles).toEqual([]);
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/aren't connected/), "warn");
    useOnline.setState({ connected: { all: false, platforms: ["other"] } } as never);
    await findSources([pic("a.jpg")]);
    expect(lookup.mock.calls.map((c) => c[0])).toEqual(["other"]);
    expect(asked.titles[0]).toMatch(/to Other\?/);
    lookup.mockRestore();
  });
});
