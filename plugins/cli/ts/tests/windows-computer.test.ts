import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandIo } from "../src/cmdio.ts";
import { computerMain, mcpConfig } from "../src/computer/cli.ts";
import { tools } from "../src/computer/driver.ts";
import { windowsBinary, windowsHome, windowsPins, WINDOWS_VERSION } from "../src/computer/windows.ts";

setDefaultTimeout(60_000);

const windows = test.skipIf(process.platform !== "win32");
const root = mkdtempSync(join(tmpdir(), "ardia-windows-computer-"));
const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const PLATFORM = "win32-x64";
const before = { fetch: tools.fetch, platform: tools.platform, home: process.env.ARDIA_CLI_HOME, pin: windowsPins[PLATFORM] as (typeof windowsPins)[string] };
let runs = 0;

afterEach(() => {
  tools.fetch = before.fetch;
  tools.platform = before.platform;
  windowsPins[PLATFORM] = before.pin;
  if (before.home === undefined) delete process.env.ARDIA_CLI_HOME;
  else process.env.ARDIA_CLI_HOME = before.home;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function released(change: (programs: Record<string, string>) => Record<string, string> = (programs) => programs): { downloads: () => number } {
  const work = join(root, `run-${(runs += 1)}`);
  const top = join(work, before.pin.name);
  mkdirSync(top, { recursive: true });
  const programs: Record<string, string> = {};
  for (const name of Object.keys(before.pin.programs)) {
    copyFileSync(join(system, "where.exe"), join(top, name));
    programs[name] = digest(join(top, name));
  }
  for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md", "cua_driver_sdk.dll"]) writeFileSync(join(top, notice), notice);
  const zip = join(work, "driver.zip");
  expect(spawnSync(join(system, "tar.exe"), ["-a", "-cf", zip, "-C", work, before.pin.name], { timeout: 30_000 }).status).toBe(0);
  windowsPins[PLATFORM] = { name: before.pin.name, sha256: digest(zip), programs: change(programs) };
  let downloads = 0;
  tools.platform = PLATFORM;
  tools.fetch = async (input) => {
    downloads += 1;
    expect(input).toEndWith(`/${before.pin.name}.zip`);
    return new Response(readFileSync(zip));
  };
  process.env.ARDIA_CLI_HOME = join(work, "home");
  return { downloads: () => downloads };
}

async function computer(...argv: string[]): Promise<{ status: number; out: string; err: string; code: string | undefined }> {
  let out = "";
  let err = "";
  const io = new CommandIo(false, (stream, text) => {
    if (stream === 1) out += text;
    else err += text;
  });
  const status = await computerMain(io, argv);
  io.flush();
  return { status, out, err, code: io.errorCode };
}

windows("the first command fetches the pinned driver, keeps only its programs and passes on its exit status", async () => {
  const release = released();
  const found = await computer("cmd.exe");
  expect(found.status).toBe(0);
  expect(found.err).toContain(`step installed ${windowsBinary()}`);
  expect(existsSync(join(windowsHome(), "cua-driver-uia.exe"))).toBe(true);
  expect(existsSync(join(windowsHome(), "cua_driver_sdk.dll"))).toBe(false);
  const missing = await computer("ardia-no-such-program.exe");
  expect(missing.status).toBe(1);
  expect(missing.code).toBe("driver_exit_1");
  expect(release.downloads()).toBe(1);
});

windows("a driver changed on disk is fetched again before it runs", async () => {
  const release = released();
  await computer("cmd.exe");
  writeFileSync(windowsBinary(), "swapped");
  const again = await computer("cmd.exe");
  expect(again.status).toBe(0);
  expect(again.err).toContain(`isn't the pinned cua-driver ${WINDOWS_VERSION}`);
  expect(release.downloads()).toBe(2);
});

windows("a download that isn't the pinned one installs nothing", async () => {
  released((programs) => ({ ...programs, "cua-driver.exe": "0".repeat(64) }));
  const wrongProgram = await computer("cmd.exe");
  expect(wrongProgram).toMatchObject({ status: 1, code: "driver_unverified" });
  expect(existsSync(windowsHome())).toBe(false);
  released();
  windowsPins[PLATFORM] = { ...(windowsPins[PLATFORM] as (typeof windowsPins)[string]), sha256: "0".repeat(64) };
  expect(await computer("cmd.exe")).toMatchObject({ status: 1, code: "driver_unverified" });
  expect(existsSync(windowsHome())).toBe(false);
});

windows("refresh leaves a machine that never set the driver up alone", async () => {
  const release = released();
  expect(await computer("refresh")).toMatchObject({ status: 0, err: "" });
  expect(release.downloads()).toBe(0);
});

windows("commands ardia owns are refused with what to run instead", async () => {
  const release = released();
  expect(await computer("update")).toMatchObject({ status: 2, code: "driver_command_refused" });
  expect((await computer("skills", "install")).err).toContain("ardia computer describe <tool>");
  expect(await computer("display", "on")).toMatchObject({ status: 1, code: "unsupported_platform" });
  expect(release.downloads()).toBe(0);
});

windows("mcp-config names this ardia.exe in a form PowerShell and cmd both read", () => {
  tools.platform = PLATFORM;
  expect(mcpConfig("claude-code")).toBe(`claude mcp add --scope user cua-driver -- "${process.execPath}" computer mcp`);
  expect(JSON.parse(mcpConfig("general"))).toEqual({ mcpServers: { "cua-driver": { command: process.execPath, args: ["computer", "mcp"] } } });
});
