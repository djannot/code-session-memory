import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { addCodexNotifyHook, findCodexNotifyHook, removeCodexNotifyHook } from "../src/codex-notify";

const root = path.join(__dirname, "..");
const OLD = ["node", "/old/indexer-cli-codex.js"];
const NEW = ["/bin/node", "/new/indexer-cli-codex.js"];
const OTHER = ["/usr/bin/say", "done"];
const wrap = (previous: string[]) => ["/app/Computer Use", "turn-ended", "--previous-notify", JSON.stringify(previous)];

describe("Codex notify chain", () => {
  it.each([
    ["nothing configured", undefined, NEW],
    ["an older version of our hook", OLD, NEW],
    ["another tool's command", OTHER, [...NEW, "--previous-notify", JSON.stringify(OTHER)]],
    ["our hook wrapped by another tool", wrap(OLD), wrap(NEW)],
    ["our hook wrapped, itself wrapping another",
      wrap([...OLD, "--previous-notify", JSON.stringify(OTHER)]),
      wrap([...NEW, "--previous-notify", JSON.stringify(OTHER)])],
  ])("installs over %s, and again without changes", (_name, before, after) => {
    const installed = addCodexNotifyHook(before, NEW);
    expect(installed).toEqual(after);
    expect(addCodexNotifyHook(installed, NEW)).toEqual(after);
    expect(findCodexNotifyHook(installed)?.slice(0, 2)).toEqual(NEW);
  });

  it("removes only our hook", () => {
    expect(removeCodexNotifyHook(NEW)).toBeNull();
    expect(removeCodexNotifyHook(OTHER)).toEqual(OTHER);
    expect(removeCodexNotifyHook(addCodexNotifyHook(OTHER, NEW))).toEqual(OTHER);
    expect(removeCodexNotifyHook(wrap(NEW))).toEqual(["/app/Computer Use", "turn-ended"]);
    expect(removeCodexNotifyHook(wrap(addCodexNotifyHook(OTHER, NEW)))).toEqual(wrap(OTHER));
  });
});

describe("Codex notify e2e", () => {
  let home: string;
  let pkg: string;

  // The installer resolves its files relative to the built package.
  beforeAll(() => {
    pkg = fs.mkdtempSync(path.join(os.tmpdir(), "csm-pkg-"));
    const build = spawnSync(path.join(root, "node_modules/.bin/tsc"), ["--outDir", path.join(pkg, "dist")], { cwd: root, encoding: "utf8" });
    expect(build.status, build.stdout).toBe(0);
    for (const name of ["skill", "plugin", "node_modules", "package.json"]) {
      fs.symlinkSync(path.join(root, name), path.join(pkg, name));
    }
  }, 60_000);
  afterAll(() => { fs.rmSync(pkg, { recursive: true, force: true }); });
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "csm-notify-")); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const run = (args: string[]) => spawnSync(process.execPath, args, {
    cwd: pkg,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH, HOME: home, OPENAI_API_KEY: "test", CSM_BACKEND: "sqlite",
      OPENCODE_MEMORY_DB_PATH: path.join(home, "sessions.db"),
    },
  });

  it("install keeps another tool's notify command, the hook runs it, uninstall restores it", async () => {
    const received = path.join(home, "received");
    const script = path.join(home, "other.sh");
    fs.writeFileSync(script, `#!/bin/sh\nprintf '%s|%s' "$1" "$2" > "${received}"\n`, { mode: 0o755 });
    const config = path.join(home, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(config, stringifyToml({ notify: [script, "ended"] }));
    const notify = () => (parseToml(fs.readFileSync(config, "utf8")) as { notify?: string[] }).notify!;

    const install = run(["dist/src/cli.js", "install"]);
    expect(install.status, install.stdout + install.stderr).toBe(0);
    expect(notify()[1]).toContain("indexer-cli-codex");

    const payload = JSON.stringify({ type: "something-else" });
    const hook = run(["dist/src/indexer-cli-codex.js", ...notify().slice(2), payload]);
    expect(hook.status, hook.stderr).toBe(0);
    await expect.poll(() => fs.existsSync(received) && fs.readFileSync(received, "utf8"), { timeout: 5000 })
      .toBe(`ended|${payload}`);

    run(["dist/src/cli.js", "uninstall"]);
    expect(notify()).toEqual([script, "ended"]);
  });
});
