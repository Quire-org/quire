import { describe, expect, it, vi } from "vitest";

const asks = vi.hoisted(() => ({ kind: vi.fn(), info: vi.fn() }));
vi.mock("../lib/api", () => ({ api: { driveKind: asks.kind, driveInfo: asks.info } }));

const { driveKind, driveKindNow, driveKindOrNone } = await import("../lib/drive");

const drive = (bus: string, more: { removable?: boolean; fileSystem?: string | null; device?: string | null } = {}) => ({ bus, removable: false, fileSystem: "apfs", device: "/dev/disk3", ...more });

describe("what a library's folder is on", () => {
  it("tells the kinds apart", () => {
    expect(driveKind(drive("internal"), "/Users/someone/Pictures")).toBe("computer");
    expect(driveKind(drive("usb", { removable: true, fileSystem: "exfat" }), "/Volumes/STICK")).toBe("usb");
    expect(driveKind(drive("sd", { removable: true, fileSystem: "exfat" }), "/Volumes/CARD")).toBe("card");
    expect(driveKind(drive("thunderbolt"), "/Volumes/Fast")).toBe("disk");
    expect(driveKind(drive("nvme"), "/Volumes/Fast")).toBe("disk");
    expect(driveKind(drive("sata"), "/Volumes/Old")).toBe("disk");
  });

  it("a network folder, by its file system or its address", () => {
    expect(driveKind(drive("internal", { fileSystem: "smbfs" }), "/Volumes/share")).toBe("network");
    expect(driveKind(drive("unknown", { fileSystem: "nfs4" }), "/mnt/nas")).toBe("network");
    expect(driveKind(drive("unknown", { fileSystem: null }), "\\\\nas\\pictures")).toBe("network");
  });

  it("where only removable or not is known (Linux, Windows)", () => {
    expect(driveKind(drive("unknown", { removable: true, fileSystem: "vfat" }), "/media/stick")).toBe("usb");
    expect(driveKind(drive("usb", { removable: true, device: "/dev/mmcblk0p1" }), "/media/card")).toBe("card");
    expect(driveKind(drive("internal", { fileSystem: "ext4" }), "/home/someone/pictures")).toBe("computer");
  });

  it("off macOS, an internal or unknown bus is no kind unless the path is plainly the system's", () => {
    expect(driveKindOrNone(drive("unknown"), "/mnt/photos", false)).toBeNull();
    expect(driveKindOrNone(drive("internal"), "/media/me/DISK", false)).toBeNull();
    expect(driveKindOrNone(drive("unknown"), "D:\\Pictures", false)).toBeNull();
    expect(driveKindOrNone(drive("unknown"), "C:\\Users\\x\\Pictures", false)).toBe("computer");
    expect(driveKindOrNone(drive("unknown"), "/home/someone/pictures", false)).toBe("computer");
    expect(driveKindOrNone(drive("unknown", { removable: true }), "/media/stick", false)).toBe("usb");
    expect(driveKindOrNone(drive("internal"), "/Volumes/Data", true)).toBe("computer");
  });
});

describe("asking what a folder is on", () => {
  it("uses the quick command, and the full ask where the backend has no such command", async () => {
    asks.kind.mockResolvedValueOnce({ bus: "usb", removable: true, fileSystem: "exfat", device: "/dev/disk7" });
    expect((await driveKindNow("/Volumes/A")).bus).toBe("usb");
    expect(asks.info).not.toHaveBeenCalled();
    asks.kind.mockRejectedValueOnce(new Error("command drive_kind not found"));
    asks.info.mockResolvedValueOnce({ bus: "sd", removable: true, fileSystem: "exfat", device: "/dev/disk8" });
    expect((await driveKindNow("/Volumes/B")).bus).toBe("sd");
    expect(asks.info).toHaveBeenCalledWith("/Volumes/B");
  });
});
