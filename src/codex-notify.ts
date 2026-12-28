/**
 * Codex has a single `notify` command, so tools that need it have to chain.
 * We follow the convention Codex Computer Use already uses:
 *
 *   [<tool>, ...args, "--previous-notify", "<JSON array: the command it replaced>"]
 *
 * Codex appends its payload as the last argument, and each tool runs the
 * previous command with that same payload.
 */

import { spawn } from "child_process";

const PREVIOUS_FLAG = "--previous-notify";
const OUR_HOOK = "indexer-cli-codex";

function toCommand(value: unknown): string[] | null {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string")
    ? value as string[]
    : null;
}

function isOurs(command: string[]): boolean {
  return command.slice(0, 2).some((arg) => arg.includes(OUR_HOOK));
}

function getPrevious(command: string[]): string[] | null {
  const i = command.indexOf(PREVIOUS_FLAG);
  if (i === -1 || i + 1 >= command.length) return null;
  try {
    return toCommand(JSON.parse(command[i + 1]));
  } catch {
    return null;
  }
}

function withPrevious(command: string[], previous: string[] | null): string[] {
  const i = command.indexOf(PREVIOUS_FLAG);
  const base = i === -1 ? command : [...command.slice(0, i), ...command.slice(i + 2)];
  return previous ? [...base, PREVIOUS_FLAG, JSON.stringify(previous)] : base;
}

/** Our command wherever it sits in the chain, or null. */
export function findCodexNotifyHook(notify: unknown): string[] | null {
  for (let c = toCommand(notify); c; c = getPrevious(c)) {
    if (isOurs(c)) return c;
  }
  return null;
}

/** Adds our hook, or updates it in place, keeping every other command. */
export function addCodexNotifyHook(notify: unknown, hook: string[]): string[] {
  const command = toCommand(notify);
  if (!command) return hook;
  if (isOurs(command)) return withPrevious(hook, getPrevious(command));
  if (findCodexNotifyHook(command)) {
    return withPrevious(command, addCodexNotifyHook(getPrevious(command), hook));
  }
  return withPrevious(hook, command);
}

/** Removes our hook and reconnects the rest. Null when nothing is left. */
export function removeCodexNotifyHook(notify: unknown): string[] | null {
  const command = toCommand(notify);
  if (!command || !findCodexNotifyHook(command)) return command;
  if (isOurs(command)) return getPrevious(command);
  return withPrevious(command, removeCodexNotifyHook(getPrevious(command)));
}

/**
 * Splits the hook's arguments into Codex's payload and the previous command,
 * and starts that command, detached so it outlives this process.
 */
export function forwardCodexNotify(
  args: string[],
  onError: (message: string) => void,
): string | undefined {
  const previous = getPrevious(args);
  const payload = previous ? withPrevious(args, null)[0] : args[0];
  if (previous && payload) {
    const child = spawn(previous[0], [...previous.slice(1), payload], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", (err) => onError(`Previous notify command failed: ${err.message}`));
    child.unref();
  }
  return payload;
}
