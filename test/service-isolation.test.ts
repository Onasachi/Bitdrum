import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The installer helper is plain JavaScript for bootstrap without npm.
import { assertMacAcl, assertPrivateData, assertRootPath, assertServiceAccount, readOwnerSecret, inspectTree, inspectNative, machoDependencies, elfDependencies, elfSearchPaths } from "../scripts/service-isolation.mjs";

const fixtures: string[] = [];
const temporary = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bitdrum-isolation-"))); fixtures.push(dir); return dir; };
const script = path.resolve("scripts/install-service.sh");
const binaryFixture = () => { const dir = temporary(); const file = path.join(dir, "native"); fs.writeFileSync(file, "fixture"); return file; };
const writeFixture = (file: string, content: string, platform: string) => {
  const writer = /^write_file\(\) \{[\s\S]+?^\}/m.exec(fs.readFileSync(script, "utf8"))![0];
  const probe = path.join(temporary(), "before-write.cjs");
  fs.writeFileSync(probe, `const fs = require("node:fs"), cp = require("node:child_process");
const file = process.argv[2]; if (fs.statSync(file).mode & 0o077) process.exit(82);
if (process.env.TASK_ACL_CHECK === "1" && /\\d+:.*allow.*(?:read|list|search)/.test(cp.execFileSync("/bin/ls", ["-lde", file], {encoding:"utf8"}))) process.exit(81);`);
  return spawnSync("/bin/bash", ["-c", `set -euo pipefail\n${writer}\ntouch() { "$TASK_NODE" "$TASK_PROBE" "$(dirname "$1")" || return; command touch "$@"; }\nprintf() { "$TASK_NODE" "$TASK_PROBE" "$private_stage" || return; builtin printf "$@"; }\nwrite_file "$1" 600 "$2"`, "fixture", file, content], {
    encoding: "utf8", env: { ...process.env, OS: platform, DRY_RUN: "0", TASK_NODE: process.execPath, TASK_PROBE: probe, TASK_ACL_CHECK: platform === "macos" ? "1" : "0" },
  });
};
afterEach(() => { for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe("service installation isolation", () => {
  it("rejects ACL mutation grants while allowing read grants and harmless deny entries", () => {
    const rootUuid = "FFFFEEEE-DDDD-CCCC-BBBB-AAAA00000000";
    const inspect = (entries: string) => assertMacAcl("/protected/dependency", { rootUuid, run: () => `-rw------- 1 root wheel 1 dependency\n${entries}\n` });
    expect(() => inspect(" 0: group:everyone deny delete\n 1: group:everyone allow read,readattr,readsecurity\n 2: user:root allow write,append")).not.toThrow();
    expect(() => inspect(` 0: ${rootUuid} allow write`)).not.toThrow();
    for (const right of ["write", "append", "delete", "writeattr", "writeextattr", "writesecurity", "chown", "add_file", "add_subdirectory", "delete_child"]) {
      expect(() => inspect(` 0: group:everyone allow ${right}`)).toThrow(/Agent-writable access-control/);
    }
    expect(() => inspect(" 0: group:everyone inherited allow file_inherit,only_inherit,write")).toThrow(/Agent-writable access-control/);
    expect(() => inspect(" 0: unreadable ACL syntax")).toThrow(/Unrecognized access-control/);
  });

  it("rejects ACL disclosures for private files while keeping ordinary binary read grants valid", () => {
    const rootUuid = "FFFFEEEE-DDDD-CCCC-BBBB-AAAA00000000";
    const run = () => "-rw------- 1 root wheel 1 config\n 0: group:everyone allow read\n";
    expect(() => assertMacAcl("/protected/config", { rootUuid, run })).not.toThrow();
    expect(() => assertMacAcl("/protected/config", { rootUuid, run, privateFile: true })).toThrow(/Agent-readable access-control/);
    expect(() => assertMacAcl("/protected/config", { rootUuid, run: () => ` 0: ${rootUuid} allow read\n`, privateFile: true })).not.toThrow();
  });

  it.runIf(process.platform === "darwin")("detects real macOS ACL grants that survive chmod and removes them before privatizing data", () => {
    const dir = temporary(); const file = path.join(dir, "passkey.json"); fs.writeFileSync(file, "synthetic");
    try {
      execFileSync("/bin/chmod", ["+a", "group:everyone allow read,write", file]);
      fs.chmodSync(file, 0o600);
      expect(fs.statSync(file).mode & 0o077).toBe(0);
      expect(() => assertMacAcl(file)).toThrow(/Agent-writable access-control/);
      // This is the same operation the installer performs before chown or migration.
      execFileSync("/bin/chmod", ["-RN", dir]);
      expect(() => assertMacAcl(file)).not.toThrow();
      expect(execFileSync("/bin/ls", ["-lde", file], { encoding: "utf8" })).not.toContain("allow read");
    } finally { execFileSync("/bin/chmod", ["-RN", dir]); }
  });

  it.runIf(process.platform === "darwin")("revokes real read-only ACLs before overwriting private configuration or logs", () => {
    const dir = temporary(); const file = path.join(dir, "service.plist"); fs.writeFileSync(file, "synthetic");
    try {
      execFileSync("/bin/chmod", ["+a", "group:everyone allow read", file]); fs.chmodSync(file, 0o600);
      expect(() => assertMacAcl(file, { privateFile: true })).toThrow(/Agent-readable access-control/);
      execFileSync("/bin/chmod", ["-N", file]);
      fs.writeFileSync(file, "new synthetic configuration");
      expect(() => assertMacAcl(file, { privateFile: true })).not.toThrow();
    } finally { execFileSync("/bin/chmod", ["-RN", dir]); }
  });

  it("publishes private configuration in a fresh inode and sets its mode before writing", () => {
    for (const platform of process.platform === "darwin" ? ["macos", "linux"] : ["linux"]) {
      const file = path.join(temporary(), "env"); fs.writeFileSync(file, "old synthetic configuration", { mode: 0o644 });
      const fd = fs.openSync(file, "r+");
      try {
        const written = writeFixture(file, "new synthetic configuration", platform);
        expect(written.status, written.stderr).toBe(0);
        expect(fs.readFileSync(fd, "utf8")).toBe("old synthetic configuration");
        fs.writeSync(fd, "tampered", 0, "utf8");
        expect(fs.readFileSync(file, "utf8")).toBe("new synthetic configuration\n");
        expect(fs.statSync(file).mode & 0o077).toBe(0);
      } finally { fs.closeSync(fd); }
    }
  });

  it.runIf(process.platform === "darwin")("revokes inherited read ACLs before writing a new configuration file", () => {
    const dir = temporary(); const file = path.join(dir, "service.plist");
    try {
      execFileSync("/bin/chmod", ["+a", "group:everyone allow read,search,file_inherit,directory_inherit", dir]);
      const inherited = path.join(dir, "empty-inherited"); fs.writeFileSync(inherited, "", { mode: 0o600 });
      expect(() => assertMacAcl(inherited, { privateFile: true })).toThrow(/Agent-readable/);
      const written = writeFixture(file, "synthetic private configuration", "macos");
      expect(written.status, written.stderr).toBe(0);
      expect(fs.readFileSync(file, "utf8")).toBe("synthetic private configuration\n");
      expect(() => assertMacAcl(file, { privateFile: true })).not.toThrow();
    } finally { execFileSync("/bin/chmod", ["-RN", dir]); }
  });

  it("rejects unsafe existing data instead of trying to revoke old descriptor access", () => {
    const dir = temporary(); const file = path.join(dir, "wallet.db"); fs.writeFileSync(file, "synthetic", { mode: 0o644 });
    expect(() => assertPrivateData(dir, process.getuid!())).not.toThrow();
    fs.chmodSync(dir, 0o755);
    expect(() => assertPrivateData(dir, process.getuid!())).toThrow(/trusted private snapshot/);
    fs.chmodSync(dir, 0o700); fs.chmodSync(file, 0o666);
    expect(() => assertPrivateData(dir, process.getuid!())).toThrow(/trusted private snapshot/);
    fs.chmodSync(file, 0o600);
    expect(() => assertPrivateData(dir, "")).toThrow(/trusted private snapshot/);
  });

  it.runIf(process.platform === "darwin")("refuses outsider directory traversal and file-read ACLs in existing wallet data", () => {
    const dir = temporary(); const file = path.join(dir, "wallet.db"); fs.writeFileSync(file, "synthetic", { mode: 0o600 });
    try {
      execFileSync("/bin/chmod", ["+a", "group:everyone allow search", dir]);
      expect(() => assertPrivateData(dir, process.getuid!())).toThrow(/trusted private snapshot/);
      execFileSync("/bin/chmod", ["-N", dir]);
      execFileSync("/bin/chmod", ["+a", "group:everyone allow read", file]);
      expect(() => assertPrivateData(dir, process.getuid!())).toThrow(/trusted private snapshot/);
    } finally { execFileSync("/bin/chmod", ["-RN", dir]); }
  });

  it("preserves the trusted existing Linux owner secret without evaluating environment text", () => {
    const file = path.join(temporary(), "env"); const secret = "a".repeat(40);
    fs.writeFileSync(file, `BITDRUM_HOME=/var/lib/bitdrum\nBITDRUM_SECRET=${secret}\nUNRELATED=$(do-not-execute)\n`);
    const trusted = vi.fn(); expect(readOwnerSecret(file, { platform: "linux", trusted })).toBe(secret); expect(trusted).toHaveBeenCalledWith(file);
    for (const content of ["BITDRUM_HOME=/var/lib/bitdrum\n", "BITDRUM_SECRET=$(do-not-execute)\n", `BITDRUM_SECRET=${secret}\nBITDRUM_SECRET=${secret}\n`]) {
      fs.writeFileSync(file, content); expect(() => readOwnerSecret(file, { platform: "linux", trusted })).toThrow(/missing or ambiguous/);
    }
  });

  it("extracts macOS owner secrets as typed plist values and refuses untrusted configuration", () => {
    const secret = "b".repeat(40); const trusted = vi.fn(); const run = vi.fn(() => `${secret}\n`);
    expect(readOwnerSecret("/trusted/service.plist", { platform: "darwin", trusted, run })).toBe(secret);
    expect(run).toHaveBeenCalledWith("/usr/bin/plutil", ["-extract", "EnvironmentVariables.BITDRUM_SECRET", "raw", "-expect", "string", "-o", "-", "/trusted/service.plist"], expect.objectContaining({ encoding: "utf8" }));
    expect(() => readOwnerSecret("/untrusted/service.plist", { platform: "darwin", trusted: () => { throw new Error("Agent-writable"); }, run })).toThrow(/Agent-writable/);
    expect(() => readOwnerSecret("/trusted/service.plist", { platform: "darwin", trusted, run: () => "invalid" })).toThrow(/invalid/);
  });
  it("refuses to reuse an ordinary login account or root", () => {
    const account = { uid: 400, home: "/var/bitdrum", shell: "/usr/bin/false", group: "bitdrum" };
    expect(() => assertServiceAccount(account, "/var/bitdrum", "bitdrum")).not.toThrow();
    for (const changed of [{ uid: 0 }, { shell: "/bin/bash" }, { home: "/home/agent" }, { group: "admin" }]) {
      expect(() => assertServiceAccount({ ...account, ...changed }, "/var/bitdrum", "bitdrum")).toThrow(/not an isolated/);
    }
  });
  it("accepts internal application links and rejects links back to the checkout", () => {
    const dir = temporary(); const outside = temporary();
    fs.writeFileSync(path.join(dir, "index.js"), "export {};");
    fs.symlinkSync("index.js", path.join(dir, "internal"));
    expect(inspectTree(dir)).toEqual([path.join(dir, "index.js")]);
    fs.writeFileSync(path.join(outside, "index.js"), "untrusted");
    fs.symlinkSync(path.join(outside, "index.js"), path.join(dir, "external"));
    expect(() => inspectTree(dir)).toThrow(/Unsafe symlink/);
  });

  it("rejects every wallet symlink, even one pointing within the wallet", () => {
    const dir = temporary(); fs.writeFileSync(path.join(dir, "passkey.json"), "{}");
    fs.symlinkSync("passkey.json", path.join(dir, "other.json"));
    expect(() => inspectTree(dir, { wallet: true })).toThrow(/Unsafe symlink in wallet/);
  });

  it("rejects absolute application links that would break after stage relocation", () => {
    const dir = temporary(); fs.writeFileSync(path.join(dir, "index.js"), "export {};");
    fs.symlinkSync(path.join(dir, "index.js"), path.join(dir, "absolute"));
    expect(() => inspectTree(dir)).toThrow(/Unsafe symlink/);
  });

  it("rejects special files before installing them", () => {
    const dir = temporary(); execFileSync("/usr/bin/mkfifo", [path.join(dir, "pipe")]);
    expect(() => inspectTree(dir, { wallet: true })).toThrow(/Special file/);
  });

  it("a detached wallet snapshot cannot be edited through a source descriptor", () => {
    const source = temporary(); const staged = temporary();
    const original = path.join(source, "passkey.json"); fs.writeFileSync(original, "safe");
    const fd = fs.openSync(original, "r+");
    try {
      fs.cpSync(source, staged, { recursive: true }); inspectTree(staged, { wallet: true });
      fs.writeSync(fd, "evil", 0, "utf8");
      expect(fs.readFileSync(path.join(staged, "passkey.json"), "utf8")).toBe("safe");
    } finally { fs.closeSync(fd); }
  });

  it("rejects a user-owned library path even when its file is read-only", () => {
    const file = binaryFixture(); fs.chmodSync(file, 0o444);
    expect(() => assertRootPath(file)).toThrow(/Agent-writable/);
  });

  it("does not accept Homebrew @rpath dependencies as a self-contained runtime", () => {
    const file = binaryFixture();
    const run = vi.fn(() => `${file}:\n\t@rpath/libnode.147.dylib (compatibility version 0.0.0, current version 0.0.0)\n`);
    expect(() => inspectNative(file, { platform: "darwin", run })).toThrow(/Unresolved native dependency/);
  });

  it("rejects absolute user-writable dylibs and inspects transitive dependencies", () => {
    const file = binaryFixture(); const lib = binaryFixture();
    const trusted = vi.fn((candidate: string) => { if (candidate === lib) throw new Error("Agent-writable dependency path"); });
    const run = vi.fn(() => `${file}:\n\t${lib} (compatibility version 1.0.0, current version 1.0.0)\n`);
    expect(() => inspectNative(file, { platform: "darwin", run, trusted })).toThrow(/Agent-writable/);
    expect(trusted).toHaveBeenCalledWith(lib);
  });

  it("accepts sealed macOS system dependencies without requiring cache-only files", () => {
    const file = binaryFixture(); const trusted = vi.fn();
    inspectNative(file, { platform: "darwin", trusted, run: () => `${file}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1.0.0)\n` });
    expect(trusted).not.toHaveBeenCalled();
    expect(machoDependencies(`${file}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1.0.0)\n`)).toEqual(["/usr/lib/libSystem.B.dylib"]);
  });

  it("does not treat dot-segment paths escaping the sealed macOS directory as system libraries", () => {
    const file = binaryFixture(); const trusted = vi.fn(() => { throw new Error("Agent-writable dependency path"); });
    expect(() => inspectNative(file, { platform: "darwin", trusted, run: () => `${file}:\n\t/usr/lib/../../Users/agent/lib.dylib (compatibility version 1.0.0, current version 1.0.0)\n` })).toThrow(/Agent-writable/);
    expect(trusted).toHaveBeenCalled();
  });

  it("resolves ELF libraries and rejects missing libraries", () => {
    expect(elfDependencies("\tlinux-vdso.so.1 (0x01)\n\tlibc.so.6 => /lib/libc.so.6 (0x02)\n\t/lib64/ld-linux.so.2 (0x03)\n")).toEqual(["/lib/libc.so.6", "/lib64/ld-linux.so.2"]);
    expect(() => elfDependencies("libnode.so => not found")).toThrow(/missing/);
  });

  it("checks ELF search locations even before an attacker puts a library there", () => {
    const file = binaryFixture(); const trusted = vi.fn(() => { throw new Error("Agent-writable search directory"); });
    const run = vi.fn(() => " 0x000000000000001d (RUNPATH) Library runpath: [/home/agent/lib]\n");
    expect(() => inspectNative(file, { platform: "linux", run, trusted })).toThrow(/Agent-writable/);
    expect(trusted).toHaveBeenCalledWith("/home/agent/lib", true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("rejects relative, empty, unknown-variable and audit-module ELF search paths", () => {
    for (const entry of ["relative", "", "$LIB/lib"]) expect(() => elfSearchPaths(`(RUNPATH) Library runpath: [${entry}]`, "/opt/bitdrum/node")).toThrow(/Unsafe/);
    expect(elfSearchPaths("(RUNPATH) Library runpath: [$ORIGIN/../lib]", "/opt/bitdrum/bin/node")).toEqual(["/opt/bitdrum/bin/../lib"]);
    expect(() => elfSearchPaths("(AUDIT) Audit library: [agent.so]", "/opt/bitdrum/node")).toThrow(/audit modules/);
  });

  it("escapes API keys in dry-run service output and rejects injected environment rows", () => {
    const env = { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined };
    const dry = spawnSync("/bin/bash", [script, "--dry-run", "--network", "regtest", "--node", process.execPath, "--api-key", "synthetic&<\"'key"], { encoding: "utf8", env });
    expect(dry.status).toBe(0);
    if (process.platform === "darwin") expect(dry.stdout).toContain("synthetic&amp;&lt;&quot;&apos;key");
    else expect(dry.stdout).toContain('BREEZ_API_KEY="synthetic&<\\"\'key"');
    const injected = spawnSync("/bin/bash", [script, "--dry-run", "--network", "regtest", "--node", process.execPath, "--api-key", "synthetic\nNODE_OPTIONS=--require=agent.js"], { encoding: "utf8", env });
    expect(injected.status).not.toBe(0); expect(injected.stderr).toContain("control characters");
  });

  it("rejects a symlinked wallet before making privileged changes", () => {
    const source = temporary(); const dir = temporary(); fs.writeFileSync(path.join(source, "passkey.json"), "{}");
    const link = path.join(dir, "wallet"); fs.symlinkSync(source, link);
    const dry = spawnSync("/bin/bash", [script, "--dry-run", "--network", "regtest", "--node", process.execPath, "--move-wallet", `${link}/`], { encoding: "utf8" });
    expect(dry.status).not.toBe(0); expect(dry.stderr).toContain("not a symlink");
  });
});
