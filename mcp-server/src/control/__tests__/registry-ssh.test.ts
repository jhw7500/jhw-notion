import { execFile as execFileCallback, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ProcessRunner } from "../process.js";
import type { RegistryGit } from "../registry-git.js";
import { configFor, git, isolatedRegistryGit, makeRegistryFixture, type RegistryFixture } from "./helpers.js";

const execFile = promisify(execFileCallback);
const SSHD = "/usr/sbin/sshd";
const SSH = "/usr/bin/ssh";
const usable = process.platform === "linux" && process.getuid?.() !== 0 && existsSync(SSHD) && existsSync(SSH);

/** A private loopback server and an `ssh` on PATH that trusts only it. */
describe.skipIf(!usable)("Registry Git over a real ssh server", () => {
  let root: string;
  let server: ChildProcess;
  let port: number;
  let fixture: RegistryFixture;
  const stateDirs: string[] = [];

  const connections = async () => (await readFile(join(root, "sshd.log"), "utf8")).split("Accepted publickey").length - 1;

  /** A state directory whose path has exactly `length` bytes, or a short one. */
  const stateDirectory = async (name: string, length?: number) => {
    const base = join(root, name);
    const path = length === undefined ? base : base + "x".repeat(length - base.length);
    await mkdir(path, { mode: 0o700 });
    stateDirs.push(path);
    return path;
  };

  const registryAt = (stateDir: string, env: NodeJS.ProcessEnv = {}): RegistryGit => {
    const { GIT_SSH_COMMAND: _configured, ...ambient } = process.env;
    return isolatedRegistryGit(
      { ...configFor(fixture.registryDir), stateDir },
      new ProcessRunner({ ...ambient, PATH: `${join(root, "bin")}:${process.env.PATH}`, ...env }),
    );
  };

  let sequence = 0;
  const change = async (registry: RegistryGit) => {
    const path = `governance/ssh-${sequence += 1}.json`;
    const result = await registry.transact(`registry ssh change ${sequence}`, async () => {
      await mkdir(join(fixture.registryDir, "governance"), { recursive: true });
      await writeFile(join(fixture.registryDir, path), "{}\n", "utf8");
      return { paths: [path] };
    });
    expect(result.changed).toBe(true);
    expect((await git(fixture.remoteDir, "rev-parse", "main")).trim()).toBe(result.commit);
  };

  /** New connections the server accepted while `run` was working. */
  const accepted = async (run: () => Promise<void>) => {
    const before = await connections();
    await run();
    return await connections() - before;
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "jssh-"));
    fixture = await makeRegistryFixture();
    for (const key of ["host", "id"]) {
      await execFile("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(root, key)]);
    }
    port = await new Promise<number>((resolve, reject) => {
      const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    await writeFile(join(root, "sshd_config"), [
      `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${join(root, "host")}`,
      `AuthorizedKeysFile ${join(root, "id.pub")}`, "PidFile none", "StrictModes no", "UsePAM no",
      "PasswordAuthentication no", "KbdInteractiveAuthentication no", "LogLevel VERBOSE", "",
    ].join("\n"));
    await writeFile(join(root, "ssh_config"), [
      "Host *", `IdentityFile ${join(root, "id")}`, "IdentitiesOnly yes",
      `UserKnownHostsFile ${join(root, "known_hosts")}`, "StrictHostKeyChecking accept-new", "",
    ].join("\n"));
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin", "ssh"), `#!/bin/sh\nexec ${SSH} -F ${join(root, "ssh_config")} "$@"\n`);
    await chmod(join(root, "bin", "ssh"), 0o755);
    server = spawn(SSHD, ["-D", "-f", join(root, "sshd_config"), "-E", join(root, "sshd.log")], { stdio: "ignore" });
    const deadline = Date.now() + 5_000;
    while (!(await readFile(join(root, "sshd.log"), "utf8").catch(() => "")).includes("Server listening")) {
      if (Date.now() > deadline) throw new Error("The test ssh server did not start");
      await setTimeout(20);
    }
    await git(fixture.registryDir, "remote", "set-url", "origin",
      `ssh://${userInfo().username}@127.0.0.1:${port}${fixture.remoteDir}`);
  });

  afterAll(async () => {
    for (const directory of stateDirs) {
      await execFile(SSH, ["-F", join(root, "ssh_config"), "-p", String(port), `-oControlPath=${join(directory, "ssh-%C")}`,
        "-O", "exit", `${userInfo().username}@127.0.0.1`]).catch(() => undefined);
    }
    server?.kill();
    await fixture?.cleanup();
    await rm(root, { recursive: true, force: true });
  });

  it("opens one connection for the six network calls of two Registry changes", async () => {
    const registry = registryAt(await stateDirectory("s"));
    expect(await accepted(async () => {
      await change(registry);
      await change(registry);
    })).toBe(1);
  }, 30_000);

  it("connects anew after the shared connection is gone", async () => {
    const stateDir = await stateDirectory("gone");
    const registry = registryAt(stateDir);
    await change(registry);
    const { stdout } = await execFile("pgrep", ["-f", `^ssh: ${stateDir}/`]);
    for (const pid of stdout.trim().split("\n")) process.kill(Number(pid), "SIGKILL");
    expect(await accepted(() => change(registry))).toBe(1);
  }, 30_000);

  it("shares up to the longest path ssh accepts and still works beyond it", async () => {
    const longest = registryAt(await stateDirectory("m", 45));
    const tooLong = registryAt(await stateDirectory("n", 46));
    expect(await accepted(() => change(longest))).toBe(1);
    expect(await accepted(() => change(tooLong))).toBe(3);
  }, 30_000);

  it("keeps separate connections when the operator chose the ssh command or the state directory is missing", async () => {
    const chosen = registryAt(await stateDirectory("own"), { GIT_SSH_COMMAND: join(root, "bin", "ssh") });
    expect(await accepted(() => change(chosen))).toBe(3);
    expect(await accepted(() => change(registryAt(join(root, "missing"))))).toBe(3);
  }, 30_000);
});
