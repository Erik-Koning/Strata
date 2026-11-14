// The sandbox script's contract, without a real opencode: OC_SANDBOX_BIN points it at a fake binary that prints the
// environment and arguments it was started with. What the test proves is what the security review asked for: opencode
// starts from an empty environment with every home and directory under .a6g/run/opencode/, the operator's home, keys
// and OpenCode settings never reach it, the token reaches it only in its environment, and only this repository's stub
// is accepted on the stub port.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "oc-sandbox.sh");
const ROOT = resolve(dirname(SCRIPT), "..");
const RUN = join(ROOT, ".a6g", "run", "opencode");
const TOKEN = "sandbox-test-token-0123456789abcdef";

interface FakeRun {
  env: Record<string, string>;
  argv: string[];
}

let dir: string;
let fakeBin: string;
let appEnv: string;
let callerHome: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "oc-sandbox-"));
  // The fake opencode: prints its environment and arguments as JSON, nothing else.
  fakeBin = join(dir, "opencode");
  writeFileSync(
    fakeBin,
    `#!/bin/sh\nexec node -e 'process.stdout.write(JSON.stringify({ env: process.env, argv: process.argv.slice(1) }))' -- "$@"\n`,
  );
  chmodSync(fakeBin, 0o755);
  appEnv = join(dir, "app.env");
  writeFileSync(appEnv, `OTHER=1\nMEMORY_API_URL=http://localhost:9316\nMEMORY_API_TOKEN=${TOKEN}\n`);
  // A caller's home with the things the review found opencode reading: it must not be the sandbox's home.
  callerHome = join(dir, "home");
  writeFileSync(join(dir, "sentinel"), "x");
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function listening(port: number): Promise<boolean> {
  return fetch(`http://127.0.0.1:${port}/_stub/health`).then(
    () => true,
    () => false,
  );
}

function runSandbox(port: number, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync("bash", [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: callerHome,
      TERM: "dumb",
      STUB_PORT: String(port),
      A6G_APP_ENV: appEnv,
      OC_SANDBOX_BIN: fakeBin,
      // What a caller's shell might hold, none of which may reach opencode.
      OPENAI_API_KEY: "sk-caller-key",
      ANTHROPIC_API_KEY: "caller-key",
      OPENCODE_CONFIG: join(dir, "elsewhere.json"),
      OPENCODE_CONFIG_DIR: join(dir, "elsewhere"),
      OPENCODE_DB: join(dir, "elsewhere.db"),
      OPENCODE_API_KEY: "caller-key",
      A6G_NAMESPACE: "verify-sandbox",
      ...extraEnv,
    },
  });
}

describe("scripts/oc-sandbox.sh", () => {
  test("starts opencode in an empty environment with every home under .a6g/run/opencode", async () => {
    const port = await freePort();
    const result = runSandbox(port, ["run", "hello"]);
    expect(result.status, result.stderr).toBe(0);
    const fake = JSON.parse(result.stdout) as FakeRun;
    expect(fake.argv).toEqual(["run", "hello"]);

    const env = fake.env;
    const inRun = (name: string) =>
      expect(env[name], name).toMatch(new RegExp(`^${RUN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`));
    inRun("HOME");
    inRun("OPENCODE_TEST_HOME");
    inRun("OPENCODE_TEST_MANAGED_CONFIG_DIR");
    inRun("TMPDIR");
    inRun("XDG_DATA_HOME");
    inRun("XDG_CONFIG_HOME");
    inRun("XDG_STATE_HOME");
    inRun("XDG_CACHE_HOME");
    expect(env.HOME).not.toBe(callerHome);
    expect(env.OPENCODE_DISABLE_CLAUDE_CODE).toBe("1");
    expect(env.OPENCODE_DISABLE_EXTERNAL_SKILLS).toBe("1");
    expect(env.OPENCODE_DISABLE_DEFAULT_PLUGINS).toBe("1");
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");

    // Nothing from the caller's shell but the allowlist.
    for (const name of [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_DB",
      "OPENCODE_API_KEY",
      "A6G_APP_ENV",
      "A6G_NAMESPACE",
      "STUB_PORT",
      "OC_SANDBOX_BIN",
    ]) {
      expect(env[name], name).toBeUndefined();
    }
    const allowed = new Set([
      "PATH",
      "HOME",
      "TMPDIR",
      "TERM",
      "XDG_DATA_HOME",
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "XDG_CACHE_HOME",
      "OPENCODE_TEST_HOME",
      "OPENCODE_TEST_MANAGED_CONFIG_DIR",
      "OPENCODE_DISABLE_CLAUDE_CODE",
      "OPENCODE_DISABLE_EXTERNAL_SKILLS",
      "OPENCODE_DISABLE_AUTOUPDATE",
      "OPENCODE_DISABLE_DEFAULT_PLUGINS",
      "OPENCODE_DISABLE_MODELS_FETCH",
      "OPENCODE_DISABLE_LSP_DOWNLOAD",
      "OPENCODE_DISABLE_TERMINAL_TITLE",
      "DO_NOT_TRACK",
      "MEMORY_API_URL",
      "MEMORY_API_TOKEN",
      "MEMORY_PROJECT",
      // What sh/node add on their own when started.
      "PWD",
      "SHLVL",
      "_",
      "OLDPWD",
      "SHELL",
      "__CF_USER_TEXT_ENCODING",
    ]);
    const stray = Object.keys(env).filter((name) => !allowed.has(name));
    expect(stray, "names that leaked through").toEqual([]);

    // The plugin's settings: from app.env, in the environment only, never printed.
    expect(env.MEMORY_API_URL).toBe("http://localhost:9316");
    expect(env.MEMORY_API_TOKEN).toBe(TOKEN);
    expect(env.MEMORY_PROJECT).toBe("verify-sandbox");
    expect(result.stderr).not.toContain(TOKEN);
    expect(result.stderr).toContain("the token comes from the environment, not shown");

    // The config it wrote: one provider, the stub on this run's port, nothing else.
    const config = JSON.parse(readFileSync(join(RUN, "config", "opencode", "opencode.json"), "utf8")) as {
      enabled_providers: string[];
      provider: Record<string, { options: { baseURL: string } }>;
      model: string;
    };
    expect(config.enabled_providers).toEqual(["stub"]);
    expect(Object.keys(config.provider)).toEqual(["stub"]);
    expect(config.provider.stub?.options.baseURL).toBe(`http://127.0.0.1:${port}/v1`);
    expect(config.model).toBe("stub/stub-1");
    for (const sub of ["home", "managed", "tmp"]) expect(existsSync(join(RUN, sub)), sub).toBe(true);

    // The stub it started is stopped when the run ends.
    expect(await listening(port)).toBe(false);
  });

  test("refuses to hand prompts to something that isn't the stub on the stub port", async () => {
    const impostor: Server = createServer((_req, res) => res.end("not the stub"));
    await new Promise<void>((resolve) => impostor.listen(0, "127.0.0.1", () => resolve()));
    const { port } = impostor.address() as AddressInfo;
    try {
      const result = runSandbox(port, ["run", "hello"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("isn't the stub provider");
      expect(result.stdout).toBe("");
    } finally {
      await new Promise<void>((resolve) => impostor.close(() => resolve()));
    }
  });

  test("runs the plugin off when there's no token, and says so without the file's other lines", async () => {
    const port = await freePort();
    const noToken = join(dir, "no-token.env");
    writeFileSync(noToken, "OTHER=1\nMEMORY_API_URL=http://localhost:9316\n");
    const result = runSandbox(port, ["--version"], { A6G_APP_ENV: noToken });
    expect(result.status, result.stderr).toBe(0);
    const fake = JSON.parse(result.stdout) as FakeRun;
    expect(fake.argv).toEqual(["--version"]);
    expect(fake.env.MEMORY_API_TOKEN).toBeUndefined();
    expect(fake.env.OTHER).toBeUndefined();
    expect(result.stderr).toContain("no MEMORY_API_TOKEN");
  });

  test("passes the token in the environment only: never through env, never on any command line", async () => {
    // A fake `env` first on PATH: were the script to hand opencode its environment through `env NAME=value …`, the
    // token would sit on env's argv, readable with ps by any local account. This one records that it was called,
    // with what, and refuses. The fake opencode also reports every command line in its process group as it runs.
    const trap = join(dir, "env-trap");
    mkdirSync(trap, { recursive: true });
    const envCalls = join(dir, "env-calls.txt");
    writeFileSync(join(trap, "env"), `#!/bin/sh\nprintf '%s\\n' "$@" >>'${envCalls}'\nexit 97\n`);
    chmodSync(join(trap, "env"), 0o755);
    const psBin = join(dir, "opencode-ps");
    writeFileSync(
      psBin,
      `#!/bin/sh\nps -o args= -g "$(ps -o pgid= -p $$ | tr -d ' ')" >'${join(dir, "ps.txt")}' 2>/dev/null\n` +
        `exec node -e 'process.stdout.write(JSON.stringify({ env: process.env, argv: process.argv.slice(1) }))' -- "$@"\n`,
    );
    chmodSync(psBin, 0o755);

    const port = await freePort();
    const result = runSandbox(port, ["run", "hello"], {
      PATH: `${trap}:${process.env.PATH ?? ""}`,
      OC_SANDBOX_BIN: psBin,
    });
    expect(result.status, result.stderr).toBe(0);
    const fake = JSON.parse(result.stdout) as FakeRun;
    expect(fake.argv).toEqual(["run", "hello"]);
    expect(fake.env.MEMORY_API_TOKEN).toBe(TOKEN);
    expect(fake.env.OPENAI_API_KEY).toBeUndefined();
    expect(existsSync(envCalls), "env was called").toBe(false);
    const commandLines = readFileSync(join(dir, "ps.txt"), "utf8");
    expect(commandLines).toContain("oc-sandbox.sh");
    expect(commandLines).not.toContain(TOKEN);
    expect(result.stderr).not.toContain(TOKEN);
  });
});
