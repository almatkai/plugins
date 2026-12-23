import { closeSync, constants as fsConstants, fstatSync, openSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync, mkdirSync, lstatSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { join } from "node:path";

const ENOSYS = osConstants.errno.ENOSYS ?? 38;
const EBADF = osConstants.errno.EBADF ?? 9;
const EEXIST = osConstants.errno.EEXIST ?? 17;
const AT_FDCWD = -100;
const FIRST_DIR_FD = 1_000_000;

const folders = new Map<number, string>();
let nextFolder = FIRST_DIR_FD;

function errnoNumber(error: unknown): number {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const known = code === undefined ? undefined : (osConstants.errno as Record<string, number>)[code];
  return known === undefined ? -ENOSYS : -known;
}

function target(dir: number, name: string | Buffer): string | undefined {
  const leaf = name.toString();
  if (dir === AT_FDCWD) return leaf;
  const base = folders.get(dir);
  return base === undefined ? undefined : join(base, leaf);
}

function guarded(work: () => number): number {
  try {
    return work();
  } catch (error) {
    return errnoNumber(error);
  }
}

function openFlags(flags: number): number {
  let out = 0;
  const known: readonly (readonly [number, number | undefined])[] = [
    [0x1, fsConstants.O_WRONLY],
    [0x2, fsConstants.O_RDWR],
    [0x200, fsConstants.O_CREAT],
    [0x800, fsConstants.O_EXCL],
    [0x400, fsConstants.O_TRUNC],
    [0x8, fsConstants.O_APPEND],
  ];
  for (const [bit, value] of known) if (value !== undefined && (flags & bit) !== 0) out |= value;
  return out;
}

function openPath(path: string, flags: number, mode: number): number {
  try {
    if (statSync(path).isDirectory()) {
      const fd = nextFolder++;
      folders.set(fd, path);
      return fd;
    }
  } catch {}
  return openSync(path, openFlags(flags), mode);
}

function fileInfo(path: string): [number, number, bigint, bigint, number] | number {
  try {
    const info = statSync(path, { bigint: true });
    return [Number(info.mode), 0, info.dev, info.ino, Number(info.mtimeMs / 1000n)];
  } catch (error) {
    return errnoNumber(error);
  }
}

export const windowsNative = {
  peerUid: () => 0,
  peerPid: () => 0,
  interruptsIgnored: () => false,
  openAt: (dir: number, name: string, flags: number, mode: number) => {
    const path = target(dir, name);
    return path === undefined ? -EBADF : guarded(() => openPath(path, flags, mode));
  },
  connectAt: () => -ENOSYS,
  socketInfoAt: () => -ENOSYS,
  openFileAt: (dir: number, name: string, flags: number, mode: number) => {
    const path = target(dir, name);
    if (path === undefined) return -EBADF;
    try {
      return openSync(path, openFlags(flags), mode);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? null : errnoNumber(error);
    }
  },
  mkdirAt: (dir: number, name: string) => {
    const path = target(dir, name);
    return path === undefined ? -EBADF : guarded(() => (mkdirSync(path), 0));
  },
  renameAt: (dir: number, from: string, to: string) => {
    const source = target(dir, from);
    const destination = target(dir, to);
    return source === undefined || destination === undefined ? -EBADF : guarded(() => (renameSync(source, destination), 0));
  },
  renamePaths: (from: string, to: string, swap: boolean) => (swap ? -ENOSYS : guarded(() => (renameSync(from, to), 0))),
  unlinkAt: (dir: number, name: string | Buffer) => {
    const path = target(dir, name);
    return path === undefined ? -EBADF : guarded(() => (unlinkSync(path), 0));
  },
  sizeAt: (dir: number, name: string | Buffer) => {
    const path = target(dir, name);
    return path === undefined ? -EBADF : guarded(() => Number(lstatSync(path).size));
  },
  armWatchdog: () => 0,
  disarmWatchdog: () => 0,
  registerGroup: () => 0,
  unregisterGroup: () => 0,
  renameExclusiveAt: (fromDir: number, from: string, toDir: number, to: string) => {
    const source = target(fromDir, from);
    const destination = target(toDir, to);
    if (source === undefined || destination === undefined) return -EBADF;
    try {
      statSync(destination);
      return -EEXIST;
    } catch {}
    return guarded(() => (renameSync(source, destination), 0));
  },
  nonBlocking: () => 0,
  listAt: (dir: number) => {
    const path = folders.get(dir);
    if (path === undefined) return -EBADF;
    try {
      return readdirSync(path).map((name) => Buffer.from(name));
    } catch (error) {
      return errnoNumber(error);
    }
  },
  statAt: (dir: number, name: string | Buffer) => {
    const path = target(dir, name);
    return path === undefined ? -EBADF : fileInfo(path);
  },
  swapAt: () => -ENOSYS,
  removeDirAt: (dir: number, name: string | Buffer) => {
    const path = target(dir, name);
    return path === undefined ? -EBADF : guarded(() => (rmdirSync(path), 0));
  },
  lock: () => 0,
  watchLifeline: () => 0,
  writeSome: (fd: number, bytes: Uint8Array, offset: number) =>
    guarded(() => writeSync(fd, bytes, offset, bytes.byteLength - offset)),
  strerror: (errno: number) => {
    const name = Object.entries(osConstants.errno).find(([, value]) => value === errno)?.[0];
    return name === undefined ? `Unknown error ${errno}` : name;
  },
  execProgram: () => -ENOSYS,
  zoneName: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  processInfo: () => null,
  processBasicInfo: () => null,
  accountHome: (name: string) => (name === "" ? Buffer.from(homedir()) : null),
  confineProcess: () => 0,
  footprint: () => -1,
  pngUnfilter: () => -ENOSYS,
  pngPackRgba: () => -ENOSYS,
  pngCompare: () => -ENOSYS,
};

function closeFolder(fd: number): boolean {
  if (!folders.delete(fd)) return false;
  return true;
}

export function closeFile(fd: number): void {
  if (!closeFolder(fd)) closeSync(fd);
}

export function describeFd(fd: number): number {
  return fstatSync(fd).mode;
}

type Stats = ReturnType<typeof fstatSync>;

function privateStats(stats: Stats): Stats {
  return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { mode: stats.mode & ~0o077 }) as Stats;
}

function folderStats(path: string): Stats {
  return privateStats(statSync(path));
}

export function installWindowsFs(): void {
  const fs = require("node:fs") as typeof import("node:fs");
  const open = fs.openSync;
  const stat = fs.fstatSync;
  const close = fs.closeSync;
  fs.openSync = ((path: string, flags?: number, mode?: number) => {
    try {
      if (typeof path === "string" && statSync(path).isDirectory()) {
        const fd = nextFolder++;
        folders.set(fd, path);
        return fd;
      }
    } catch {}
    return open(path, flags as number, mode);
  }) as typeof fs.openSync;
  fs.fstatSync = ((fd: number, options?: object) => {
    const folder = folders.get(fd);
    return folder === undefined ? privateStats((stat as (fd: number, options?: object) => Stats)(fd, options)) : folderStats(folder);
  }) as typeof fs.fstatSync;
  fs.closeSync = ((fd: number) => {
    if (!folders.delete(fd)) close(fd);
  }) as typeof fs.closeSync;
  fs.fchmodSync = (() => undefined) as typeof fs.fchmodSync;
}
