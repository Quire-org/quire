/** What a library's folder is on, as the start card's recent list shows it, and the drive asked about. */
import { api } from "./api";
import { IS_MAC } from "./platform";
import type { DriveInfo } from "./types";

export type DriveKind = "computer" | "usb" | "card" | "disk" | "network";

export const DRIVE_KINDS: DriveKind[] = ["computer", "usb", "card", "disk", "network"];

export const DRIVE_KIND_NAME: Record<DriveKind, string> = {
  computer: "A folder on this computer",
  usb: "A USB drive",
  card: "A memory card",
  disk: "An external drive",
  network: "A folder on the network",
};

const NETWORK = /^(smb|cifs|nfs|afp|webdav|davfs|fuse\.sshfs|9p)/i;

/**
 * Told from what the system says of the drive under `root`, which has to be there (a folder whose
 * drive is unplugged reads as the computer's own disk).
 */
export function driveKind(d: Pick<DriveInfo, "bus" | "removable" | "fileSystem" | "device">, root: string): DriveKind {
  if (root.startsWith("\\\\") || NETWORK.test(d.fileSystem ?? "")) return "network";
  if (d.bus === "sd" || /mmcblk/.test(d.device ?? "")) return "card";
  if (d.bus === "usb") return "usb";
  if (d.bus === "nvme" || d.bus === "sata" || d.bus === "thunderbolt") return "disk";
  return d.removable ? "usb" : "computer";
}

/** Clearly the system's own volume: Windows' C:, a home folder. */
const SYSTEM_PATH = /^(c:[\\/]|\/(home|Users)\/)/i;

/**
 * The same, or none where it can't be told: off macOS the system often says only "internal" or
 * "unknown" of an external disk, so "this computer" is claimed only for a path that plainly is on it.
 */
export function driveKindOrNone(d: Pick<DriveInfo, "bus" | "removable" | "fileSystem" | "device">, root: string, mac = IS_MAC): DriveKind | null {
  const kind = driveKind(d, root);
  return kind === "computer" && !mac && !SYSTEM_PATH.test(root) ? null : kind;
}

/** The drive under a folder, asked once a minute at most. */
const asked = new Map<string, { at: number; info: Promise<DriveInfo> }>();
export function driveNow(root: string): Promise<DriveInfo> {
  const was = asked.get(root);
  if (was && Date.now() - was.at <= 60_000) return was.info;
  const info = api.driveInfo(root);
  asked.set(root, { at: Date.now(), info });
  return info;
}

/** The same without the slow health reads (all the recent list's icon needs); the full ask where the backend has no such command. */
const askedKind = new Map<string, { at: number; info: Promise<Pick<DriveInfo, "bus" | "removable" | "fileSystem" | "device">> }>();
export function driveKindNow(root: string) {
  const was = askedKind.get(root);
  if (was && Date.now() - was.at <= 60_000) return was.info;
  const info = api.driveKind(root).catch(() => api.driveInfo(root));
  askedKind.set(root, { at: Date.now(), info });
  return info;
}
