/** Fail-closed checks for the privileged installer. No service is started here. */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SYSTEM_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C", LC_ALL: "C" };
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
const ACL_MUTATIONS = new Set(["write", "append", "delete", "writeattr", "writeextattr", "writesecurity", "chown", "add_file", "add_subdirectory", "delete_child"]);

/** macOS ACL grants are independent of the POSIX mode, including after chmod. */
export function assertMacAcl(file, { run = execFileSync, rootUuid, privateFile = false, allowedUuids = [] } = {}) {
  const invoke = (command, args) => run(command, args, { encoding: "utf8", env: SYSTEM_ENV });
  const output = invoke("/bin/ls", ["-lde", file]);
  for (const line of output.split("\n")) {
    if (!/^\s*\d+:/.test(line)) continue;
    const entry = /^\s*\d+:\s+(.+?)\s+(?:inherited\s+)?(allow|deny)\s+([a-z_,]+)\s*$/.exec(line);
    if (!entry) throw new Error(`Unrecognized access-control entry: ${file}`);
    if (entry[2] !== "allow") continue;
    const rights = entry[3].split(",");
    const writable = rights.some((right) => ACL_MUTATIONS.has(right));
    const readable = privateFile && rights.some((right) => ["read", "list", "search", "readextattr"].includes(right));
    if (!writable && !readable) continue;
    // Groups can contain non-root users. Only an explicit root-user grant is safe.
    rootUuid ??= invoke("/usr/bin/dsmemberutil", ["getuuid", "-u", "0"]).trim();
    if (!/^[a-f0-9-]{36}$/i.test(rootUuid) || !["user:root", rootUuid, ...allowedUuids].map((value) => value.toLowerCase()).includes(entry[1].toLowerCase())) {
      throw new Error(`Agent-${writable ? "writable" : "readable"} access-control entry: ${file}`);
    }
  }
}

/** Existing files may have open readers/writers; chmod cannot revoke those descriptors. */
export function assertPrivateData(root, serviceUid, { platform = process.platform, run = execFileSync } = {}) {
  const allowed = new Set([0]);
  if (serviceUid !== undefined && serviceUid !== "" && Number.isSafeInteger(Number(serviceUid)) && Number(serviceUid) > 0) allowed.add(Number(serviceUid));
  const allowedUuids = platform === "darwin" ? [...allowed].filter((uid) => uid !== 0).map((uid) => run("/usr/bin/dsmemberutil", ["getuuid", "-u", String(uid)], { encoding: "utf8", env: SYSTEM_ENV }).trim()) : [];
  if (allowedUuids.some((value) => !/^[a-f0-9-]{36}$/i.test(value))) throw new Error("Could not establish the private service account identity.");
  const visit = (file) => {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !allowed.has(st.uid) || (st.mode & 0o022) || (file === root && (st.mode & 0o077))) {
      throw new Error(`Existing wallet data is not private: ${file}. Restore a trusted private snapshot before reinstalling.`);
    }
    if (platform === "darwin") {
      try { assertMacAcl(file, { run, privateFile: true, allowedUuids }); }
      catch (err) { throw new Error(`${err.message}. Restore a trusted private snapshot before reinstalling.`); }
    }
    if (st.isDirectory()) for (const name of fs.readdirSync(file)) visit(path.join(file, name));
    else if (!st.isFile()) throw new Error(`Special file in existing wallet data: ${file}`);
  };
  visit(root);
}

export function assertServiceAccount({ uid, home, shell, group }, data, user) {
  if (!Number.isSafeInteger(Number(uid)) || Number(uid) <= 0 || !["/usr/bin/false", "/bin/false", "/usr/sbin/nologin", "/sbin/nologin"].includes(shell) || home !== data || group !== user) {
    throw new Error(`Existing ${user} account is not an isolated service account (non-root UID, no login, home ${data}, group ${user} required).`);
  }
}

/** Reinstallation must not silently orphan a previously migrated owner wallet. */
export function readOwnerSecret(file, { platform = process.platform, trusted = assertPrivateRootFile, run = execFileSync } = {}) {
  trusted(file);
  let value;
  if (platform === "darwin") {
    value = run("/usr/bin/plutil", ["-extract", "EnvironmentVariables.BITDRUM_SECRET", "raw", "-expect", "string", "-o", "-", file], { encoding: "utf8", env: SYSTEM_ENV }).trim();
  } else if (platform === "linux") {
    const text = fs.readFileSync(file, "utf8");
    const matches = [...text.matchAll(/^BITDRUM_SECRET=([a-f0-9]{40})\r?$/gm)];
    const rows = text.split("\n").filter((line) => /^\s*BITDRUM_SECRET\s*=/.test(line));
    if (matches.length !== 1 || rows.length !== 1) throw new Error("Existing owner connector secret is missing or ambiguous.");
    value = matches[0][1];
  } else throw new Error(`Unsupported platform: ${platform}`);
  if (!/^[a-f0-9]{40}$/.test(value)) throw new Error("Existing owner connector secret is invalid; recover the trusted configuration before reinstalling.");
  return value;
}

function assertPrivateRootFile(file) {
  assertRootPath(file);
  const target = fs.realpathSync(file);
  if (fs.statSync(target).mode & 0o077) throw new Error(`Owner connector configuration is readable by other users: ${file}`);
  if (process.platform === "darwin") assertMacAcl(target, { privateFile: true });
}

/** Check both the lexical path and every symlink target, including ancestors. */
export function assertRootPath(file, allowMissing = false) {
  if (!path.isAbsolute(file)) throw new Error(`Dependency path must be absolute: ${file}`);
  const checked = new Set();
  const walk = (candidate) => {
    for (let p = path.resolve(candidate); ; p = path.dirname(p)) {
      if (!checked.has(p)) {
        checked.add(p);
        let st;
        try { st = fs.lstatSync(p); } catch (err) {
          if (!allowMissing || err.code !== "ENOENT") throw err;
        }
        if (st) {
          if (st.uid !== 0 || (!st.isSymbolicLink() && (st.mode & 0o022))) throw new Error(`Agent-writable dependency path: ${p}`);
          if (process.platform === "darwin") assertMacAcl(p);
          if (st.isSymbolicLink()) walk(fs.realpathSync(p));
        }
      }
      if (p === path.dirname(p)) break;
    }
  };
  walk(file);
}

/** Copied code may link internally, but must never depend on the source tree. */
export function inspectTree(root, { wallet = false } = {}) {
  root = fs.realpathSync(root);
  const files = [];
  const visit = (file) => {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) {
      if (wallet || path.isAbsolute(fs.readlinkSync(file)) || !inside(root, fs.realpathSync(file))) throw new Error(`Unsafe symlink in ${wallet ? "wallet" : "application"}: ${file}`);
    } else if (st.isDirectory()) {
      for (const name of fs.readdirSync(file)) visit(path.join(file, name));
    } else if (st.isFile()) files.push(file);
    else throw new Error(`Special file cannot be installed: ${file}`);
  };
  visit(root);
  if (wallet && !fs.statSync(path.join(root, "passkey.json")).isFile()) throw new Error("A wallet snapshot must contain passkey.json.");
  return files;
}

export function machoDependencies(output) {
  return output.split("\n").filter((line) => /^\s+\S/.test(line)).map((line) => line.trim().replace(/ \(compatibility version .*$/, ""));
}

export function elfDependencies(output) {
  if (/not found/.test(output)) throw new Error("Native dependency is missing.");
  return output.split("\n").flatMap((line) => {
    const match = /^\s*(?:\S+\s+=>\s+)?(\/\S+)\s+\(/.exec(line);
    if (match) return [match[1]];
    if (!line.trim() || /linux-(?:vdso|gate)|statically linked|not a dynamic executable/.test(line)) return [];
    throw new Error(`Unrecognized native dependency: ${line.trim()}`);
  });
}

export function elfSearchPaths(output, binary) {
  if (/\((?:DEPAUDIT|AUDIT)\)/.test(output)) throw new Error(`ELF audit modules are unsupported: ${binary}`);
  return [...output.matchAll(/\((?:RPATH|RUNPATH)\).*\[([^\]]*)\]/g)].flatMap((match) => match[1].split(":").map((entry) => {
    const expanded = entry.replace(/\$\{ORIGIN\}|\$ORIGIN/g, path.dirname(binary));
    if (!path.isAbsolute(expanded) || expanded.includes("$")) throw new Error(`Unsafe native library search path: ${entry}`);
    return expanded;
  }));
}

function nativeKind(file) {
  const fd = fs.openSync(file, "r");
  try {
    const bytes = Buffer.alloc(4);
    if (fs.readSync(fd, bytes, 0, 4, 0) !== 4) return undefined;
    const magic = bytes.toString("hex");
    if (magic === "7f454c46") return "linux";
    if (["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"].includes(magic)) return "darwin";
    return undefined;
  } finally { fs.closeSync(fd); }
}

/** Reject writable or unresolved loader dependencies; never copy a partial closure. */
export function inspectNative(file, { platform = process.platform, run = execFileSync, trusted = assertRootPath, seen = new Set() } = {}) {
  file = fs.realpathSync(file);
  if (seen.has(file)) return;
  seen.add(file);
  const invoke = (command, args) => run(command, args, { encoding: "utf8", env: SYSTEM_ENV, maxBuffer: 8 * 1024 * 1024 });
  let dependencies;
  if (platform === "darwin") {
    dependencies = machoDependencies(invoke("/usr/bin/otool", ["-L", file]));
  } else if (platform === "linux") {
    for (const search of elfSearchPaths(invoke("/usr/bin/readelf", ["-d", file]), file)) trusted(search, true);
    let output;
    try { output = invoke("/usr/bin/ldd", [file]); }
    catch (err) {
      output = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
      if (!/statically linked|not a dynamic executable/.test(output)) throw err;
    }
    dependencies = elfDependencies(output);
  } else throw new Error(`Unsupported platform: ${platform}`);
  for (const dep of dependencies) {
    // macOS's sealed system libraries can live only in the dyld shared cache.
    const normalized = path.normalize(dep);
    if (platform === "darwin" && (normalized.startsWith("/usr/lib/") || normalized.startsWith("/System/Library/"))) continue;
    // @rpath is deliberately rejected: resolving it once does not prove all
    // earlier loader search locations remain protected after installation.
    const resolved = dep.startsWith("@loader_path/") ? path.resolve(path.dirname(file), dep.slice(13)) : dep;
    if (!path.isAbsolute(resolved)) throw new Error(`Unresolved native dependency ${dep} in ${file}; use a self-contained Node distribution.`);
    trusted(resolved);
    inspectNative(resolved, { platform, run, trusted, seen });
  }
}

export function inspectInstall(root) {
  const files = inspectTree(root);
  const node = path.join(root, "node");
  if (nativeKind(node) !== process.platform) throw new Error("--node must resolve to a native Node executable.");
  const seen = new Set();
  for (const file of files) if (nativeKind(file) === process.platform) inspectNative(file, { seen });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, target] = process.argv.slice(2);
    if (!target) throw new Error("Expected an installation or wallet directory.");
    if (mode === "install") inspectInstall(target);
    else if (mode === "wallet") inspectTree(target, { wallet: true });
    else if (mode === "tree") inspectTree(target);
    else if (mode === "root") assertRootPath(target, process.argv[4] === "--allow-missing");
    else if (mode === "data") assertPrivateData(target, process.argv[4]);
    else if (mode === "account") {
      const [uid, home, shell, group, data, user] = process.argv.slice(3);
      assertServiceAccount({ uid, home, shell, group }, data, user);
    }
    else if (mode === "secret") console.log(readOwnerSecret(target));
    else throw new Error("Expected install, wallet or tree.");
  } catch (err) { console.error(`Isolation check failed: ${err.message}`); process.exitCode = 1; }
}
