/**
 * Every part of the app that keeps something by a picture's or folder's key, so has to follow moves
 * and forget what is gone for good. Each signs up in its own file (lib/libraryEvents' `onLibrary`);
 * listed here so it is loaded before a move or a forgetting is told: one not opened yet (People
 * before its screen is, moves made in Finder followed as the library opens) still hears of it. A
 * part added later is added here, or what it keeps stays behind under the old keys
 * (test/libraryEvents.test.ts checks).
 */
export const LIBRARY_PARTS: (() => Promise<unknown>)[] = [
  () => import("../similarStore"),
  () => import("../tagsStore"),
  () => import("../dupesStore"),
  () => import("../burstsStore"),
  () => import("../peopleStore"),
  () => import("../home/store"),
  () => import("../artistsStore"),
  () => import("../scrapbook/store"),
  () => import("../versionsStore"),
  () => import("../plugins/host"),
];
