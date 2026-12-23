import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import { rollbackOnStop, stopPoint } from "../after-update.ts";
import { join } from "../paths.ts";
import { calledProcessText } from "../util/os-errors.ts";
import { DaemonFailure, daemonListening, daemonLog, daemonTiming } from "./daemon.ts";
import { cuaHome, driverEnv, fetchVerified, isDirectory, isRegular, isSymlink, Refused, runTool, sha256Of, type Speaker, tools } from "./driver.ts";

export const WINDOWS_VERSION = "0.73.1";
export const WINDOWS_PIPE = "\\\\.\\pipe\\cua-driver";
const BINARY = "cua-driver.exe";
const NOTICES = ["LICENSE", "THIRD_PARTY_NOTICES.md"];
const VERSION_DIR = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const UNPACK_TIMEOUT_S = 120;
const POLL_MS = 100;

type WindowsPin = { name: string; sha256: string; programs: Readonly<Record<string, string>> };

export const windowsPins: Record<string, WindowsPin> = {
  "win32-x64": {
    name: `cua-driver-rs-${WINDOWS_VERSION}-windows-x86_64`,
    sha256: "e6108a4ec08ef533cda7e579a68c697a6388e1bcc3b3363115328209f9c3cd82",
    programs: {
      [BINARY]: "944c37c04f9d82628e5bf95f1a555e8ed0ae97c6448bee218f21427080d75aba",
      "cua-driver-uia.exe": "afe7a67cd3d05809930ad573b6739b4df455205eae6bb5a4e4e7adf901ec009c",
      "cua-cursor-theme.exe": "650b2113471e5fcb672ca67808a87e31f98a3b8485d003d9bf2a55aad4c840e0",
    },
  },
  "win32-arm64": {
    name: `cua-driver-rs-${WINDOWS_VERSION}-windows-arm64`,
    sha256: "a2863f06b9f726563791cd2f8748c38ae217699cf8ab4d8cdf0f00d790a87cf7",
    programs: {
      [BINARY]: "fba3581973aba9a0b74799168c4e9a1648b05dd1390178d2453b8d06f7707761",
      "cua-driver-uia.exe": "6f09f0ad4d3c90f48ae5b47692550523255fb827d460b7ecf8d45816ce26cf74",
      "cua-cursor-theme.exe": "b8c77b007c1a39547ac1f66958a1870a7e88e4a1029035c6c09a817578f44d15",
    },
  },
};

function pin(): WindowsPin {
  const found = windowsPins[tools.platform];
  if (found === undefined) throw new Refused(`cua-driver has no build for ${tools.platform}`, "unsupported_platform");
  return found;
}

function versionFolder(): string {
  return join(cuaHome(), WINDOWS_VERSION);
}

export function windowsHome(): string {
  return join(versionFolder(), "windows");
}

export function windowsBinary(): string {
  return join(windowsHome(), BINARY);
}

function unverified(folder: string): string | undefined {
  if (isSymlink(folder) || !isDirectory(folder)) return `${folder} is missing or isn't a folder`;
  for (const [name, expected] of Object.entries(pin().programs)) {
    const path = join(folder, name);
    if (isSymlink(path) || !isRegular(path)) return `${path} is missing or isn't a file`;
    if (sha256Of(path) !== expected) return `${path} isn't the pinned cua-driver ${WINDOWS_VERSION}`;
  }
  return undefined;
}

async function unpack(archive: string, dest: string): Promise<void> {
  const { name, programs } = pin();
  const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  const argv = [tar, "-xf", archive, "-C", dest, "--strip-components", "1", ...[...Object.keys(programs), ...NOTICES].map((file) => `${name}/${file}`)];
  const ran = await runTool(argv, UNPACK_TIMEOUT_S);
  if (ran.code !== 0) throw new Refused(`couldn't unpack ${name}.zip: ${ran.stderr.trim() || calledProcessText(argv, ran.code)}`);
}

export async function ensureWindowsDriver(speak: Speaker): Promise<{ binary: string; installed: boolean }> {
  const folder = windowsHome();
  const problem = unverified(folder);
  if (problem === undefined) return { binary: windowsBinary(), installed: false };
  const replacing = isDirectory(folder) || isSymlink(folder);
  if (replacing) speak(`ardia computer: ${problem}; fetching it again`);
  const home = versionFolder();
  mkdirSync(home, { recursive: true });
  const work = mkdtempSync(join(home, ".driver-"));
  const forget = rollbackOnStop(() => rmSync(work, { recursive: true, force: true }));
  try {
    const staged = join(work, "windows");
    mkdirSync(staged);
    await unpack(await fetchVerified(`${pin().name}.zip`, pin().sha256, work, speak), staged);
    const wrong = unverified(staged);
    if (wrong !== undefined) throw new Refused(`${wrong}; nothing was installed`, "driver_unverified");
    stopPoint();
    try {
      if (replacing) renameSync(folder, join(work, "replaced"));
      renameSync(staged, folder);
    } catch (error) {
      if (unverified(folder) !== undefined) throw error;
      return { binary: windowsBinary(), installed: false };
    }
  } finally {
    forget();
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {}
  }
  speak(`step installed ${windowsBinary()}`);
  return { binary: windowsBinary(), installed: true };
}

export function windowsDriverIsBehind(): boolean {
  if (!isDirectory(cuaHome()) || isDirectory(windowsHome())) return false;
  return readdirSync(cuaHome()).some((name) => VERSION_DIR.test(name) && isRegular(join(cuaHome(), name, "windows", BINARY)));
}

export async function startWindowsDaemon(binary: string, pipe: string = WINDOWS_PIPE): Promise<void> {
  if (await daemonListening(pipe)) return;
  const log = daemonLog();
  mkdirSync(cuaHome(), { recursive: true });
  const fd = openSync(log, "a", 0o600);
  let ended: string | undefined;
  try {
    const child = spawn(binary, ["serve", "--socket", pipe], { detached: true, windowsHide: true, stdio: ["ignore", fd, fd], env: driverEnv() });
    child.on("error", (error) => (ended = error.message));
    child.on("exit", (code) => (ended = `it exited with ${code ?? 1}`));
    child.unref();
  } finally {
    closeSync(fd);
  }
  const deadline = performance.now() + daemonTiming.startTimeoutMs;
  while (performance.now() < deadline) {
    if (await daemonListening(pipe)) return;
    if (ended !== undefined) throw new DaemonFailure(`cua-driver's background service didn't start: ${ended} (its log: ${log})`, "daemon_start_failed");
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new DaemonFailure(`cua-driver's background service didn't start within ${Math.ceil(daemonTiming.startTimeoutMs / 1000)} s (its log: ${log})`, "daemon_timeout");
}
