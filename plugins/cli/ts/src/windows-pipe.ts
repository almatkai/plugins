import { readFileSync, readdirSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { env, envSet } from "./paths.ts";

export const WINDOWS = process.platform === "win32";
export const PIPES_FILE = "ardia.pipes";
export const PIPE_FOLDER = "\\\\.\\pipe\\";
const PIPE_PREFIX = "ardia-control-";
const SLOT_LENGTH = 32;

export function windowsDataDir(named?: string): string {
  const given = named !== undefined && named !== "" ? named : envSet("ARDIA_DATA_DIR");
  if (given !== undefined) return given;
  const local = env("LOCALAPPDATA") ?? `${env("USERPROFILE") ?? ""}\\AppData\\Local`;
  return `${local}\\Ardia`;
}

export function pipeSlots(dataDir: string): string[] {
  let text: string;
  try {
    text = readFileSync(`${dataDir}\\${PIPES_FILE}`, "utf8");
  } catch {
    return [];
  }
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.length === SLOT_LENGTH && /^[0-9a-f]+$/u.test(line));
}

export function openPipeNames(): string[] {
  try {
    return readdirSync(PIPE_FOLDER).filter((name) => name.toLowerCase().startsWith(PIPE_PREFIX));
  } catch {
    return [];
  }
}

export function findControlPipe(dataDir: string): string | undefined {
  const slots = pipeSlots(dataDir);
  if (slots.length === 0) return undefined;
  const names = openPipeNames();
  for (const slot of slots) {
    const found = names.find((name) => name.toLowerCase().endsWith(`-${slot}`));
    if (found !== undefined) return found;
  }
  return undefined;
}

export function connectPipe(name: string, timeoutSeconds: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: `${PIPE_FOLDER}${name}`, allowHalfOpen: true });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`${name} didn't accept in ${timeoutSeconds} s`));
    }, timeoutSeconds * 1000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    });
  });
}
