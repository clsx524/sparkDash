/**
 * modelSync — pulls one tracked model from the Model Registry host onto a
 * target host's own model folder, then verifies the copy's SHA256 against
 * the registry's manifest.
 *
 * Bulk data uses a configured, pre-provisioned read-only NFS mount on the
 * target, or SSH when that target has no NFS mapping. SSH always handles
 * control. In SSH mode the target must already trust the registry host;
 * this module provisions neither SSH trust nor mounts. An explicitly
 * configured but unusable mount fails closed, never falling back to SSH.
 *
 * If the target already has a verified-correct copy (manifest checksums all
 * match), the sync is skipped entirely — including the registry-host
 * reachability preflight below. Registry reachability should never gate a
 * sync that has nothing left to do; hit live 2026-09-15 when spark1 had
 * deepseek-v41-flash-exl3's weights already present and correct but the
 * registry host (beast) was temporarily unreachable, and recipe activation
 * failed on the preflight alone. Only trustworthy with a manifest to check
 * against — no manifest means "already there" can't be told apart from
 * "silently incomplete", so that case still requires a real sync.
 *
 * Apply Recipe opts out of hashing: it checks manifest-listed file sizes (or
 * presence when no size is available). This is not a fresh integrity scrub;
 * explicit Sync retains SHA256 verification. Missing/truncated files use rsync.
 *
 * The sync command always runs FROM the target host, pulling FROM the
 * registry — never
 * the reverse. This is a hard-won, fleet-proven constraint: some networks
 * only work in one connection direction (see the session history that led
 * here), so initiating from the target is the only assumption-free choice.
 *
 * Transfer is sharded across up to MAX_SYNC_SHARDS parallel rsync streams
 * (each handling a disjoint subset of the model's files). SSH mode uses
 * a hardware-accelerated cipher
 * (aes128-gcm@openssh.com — every DGX Spark's ARM crypto extensions and any
 * modern x86 host's AES-NI both accelerate it). A single SSH stream tops out
 * around 550-700MB/s even on a 10GbE link because encryption is single-core;
 * splitting file-level work across parallel connections spreads that load
 * across cores and gets close to line rate (~1GB/s+ measured on this fleet's
 * spark1<->beast 10GbE P2P link). Each shard connection explicitly opts out
 * of sparkDash's shared SSH multiplexing (`multiplex: false`) — piling many
 * concurrent sessions onto one multiplexed connection either serializes
 * their crypto through that connection's single process or trips the
 * remote sshd's MaxSessions limit outright, silently defeating the
 * parallelism (both were hit and diagnosed live before landing this
 * shard count). Falls back to a plain whole-directory rsync when the file
 * listing fails (e.g. an unreachable host, still surfaced by the preflight
 * check below in practice) or the model has too few files to shard.
 */
import path from "node:path";
import { sshExec, copyToSpark } from "./ssh.js";
import { settleAll } from "../util/abort.js";
import { fetchHfManifest, filterManifestToIncluded } from "./ModelRegistry.js";
import { assertSafeModelFolder, assertSafeSubfolder } from "./modelPaths.js";

const PREFLIGHT_TIMEOUT_MS = 15_000;
const DEFAULT_SYNC_TIMEOUT_MS = 21_600_000;
const LIST_FILES_TIMEOUT_MS = 30_000;
const FAST_CIPHER = "aes128-gcm@openssh.com";
/** Stays under a default sshd's MaxStartups (~10 concurrent new connections
 *  before probabilistic rejection) on both the target and registry host. */
const MAX_SYNC_SHARDS = 6;

export function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

/**
 * Like shQuote, but a leading "~" or "~/" is left unquoted so the remote
 * shell still expands it to that user's home directory — a value wholly
 * inside single quotes never undergoes tilde expansion, which would
 * otherwise turn the default "~/.cache/huggingface" model folder into a
 * literal directory named "~" on the target.
 */
export function shQuotePath(value) {
  const str = String(value);
  if (str === "~") return "~";
  // Simple path segments need no quoting; anything with whitespace, globs,
  // variables, or other shell metacharacters is single-quoted.
  const safe = /^[A-Za-z0-9._/-]+$/;
  if (str.startsWith("~/")) {
    const rest = str.slice(2);
    return "~/" + (safe.test(rest) ? rest : shQuote(rest));
  }
  return safe.test(str) ? str : shQuote(str);
}

export function joinRemotePath(dir, subfolder) {
  return `${String(dir).replace(/\/+$/, "")}/${String(subfolder).replace(/^\/+/, "")}`;
}

/**
 * Round-robin a file list into up to maxShards non-empty groups. Never
 * produces more shards than files, and never an empty shard.
 * @param {string[]} files
 * @param {number} maxShards
 * @returns {string[][]}
 */
export function shardFiles(files, maxShards) {
  const n = Math.max(1, Math.min(maxShards, files.length));
  const shards = Array.from({ length: n }, () => []);
  files.forEach((f, i) => shards[i % n].push(f));
  return shards.filter((s) => s.length > 0);
}

/**
 * List every real file (symlinks dereferenced) under `dir` on `host`, as
 * paths relative to `dir`. Empty array on any failure — the caller falls
 * back to a plain whole-directory rsync rather than failing the sync
 * outright over a listing hiccup.
 * @returns {Promise<string[]>}
 */
async function listSyncFiles(host, dir, signal) {
  try {
    const out = await sshExec(
      host,
      `cd ${shQuotePath(dir)} && find -L . -type f | sed 's|^\\./||'`,
      { timeoutMs: LIST_FILES_TIMEOUT_MS, signal, cancelRemote: true }
    );
    return out ? out.split("\n").filter(Boolean) : [];
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

export async function nfsSourceDirectory(target, mount, subfolder, commandOptions) {
  const fail = (reason) => new Error(
    `${target.id} NFS Model Registry mount ${mount.path}: ${reason}; refusing transfer (no SSH fallback)`
  );
  if (typeof mount.path !== "string" || !path.posix.isAbsolute(mount.path)) {
    throw fail("mount path must be absolute");
  }
  const root = path.posix.normalize(mount.path).replace(/\/+$/, "") || "/";
  try {
    const output = await sshExec(target,
      `findmnt --json --mountpoint ${shQuote(root)} --output TARGET,SOURCE,FSTYPE,OPTIONS`,
      { timeoutMs: PREFLIGHT_TIMEOUT_MS, ...commandOptions });
    const filesystems = JSON.parse(output).filesystems;
    const mounted = Array.isArray(filesystems) && filesystems.length === 1 ? filesystems[0] : null;
    const flags = typeof mounted?.options === "string" ? mounted.options.split(",") : [];
    if (!mounted || mounted.target !== root || !["nfs", "nfs4"].includes(mounted.fstype) ||
        mounted.source !== mount.source || !flags.includes("ro") || flags.includes("rw") ||
        (mount.transport && !flags.includes(`proto=${mount.transport}`))) {
      throw new Error(`expected exact read-only ${mount.transport || "NFS"} source ${mount.source} at ${root}`);
    }
  } catch (err) {
    commandOptions.signal?.throwIfAborted();
    throw fail(`mount verification failed: ${err.message}`);
  }
  const source = path.posix.join(root, subfolder);
  // Check resolved paths too: -aL follows links, including symlinked model
  // folders and Hugging Face blob links. None may lead outside the export.
  const checkPaths = `root=$1; shift; for entry do
    resolved=$(realpath -e -- "$entry") || exit 1
    case "$resolved" in "$root"|"$root"/*) ;; *) printf '%s\\n' "model path escapes configured NFS root: $entry" >&2; exit 1 ;; esac
  done`;
  try {
    await sshExec(target,
      `root=$(realpath -e -- ${shQuote(root)}) && root=\${root%/} && cd ${shQuote(source)} && find -L . -exec sh -c ${shQuote(checkPaths)} sh "$root" {} +`,
      { timeoutMs: LIST_FILES_TIMEOUT_MS, ...commandOptions });
  } catch (err) {
    commandOptions.signal?.throwIfAborted();
    throw fail(`source path verification failed: ${err.message}`);
  }
  return source;
}


/**
 * @param {import("./ModelRegistry.js").ModelRegistry} modelRegistry
 * @param {object} model - tracked model entry (id, subfolder, manifest, ...)
 * @param {object} targetSpark - full SparkConfig (with secrets) of the host to sync onto
 * @param {{timeoutMs?: number, verify?: boolean, signal?: AbortSignal, onOutput?: (line: {stream: string, text: string}) => void}} [options] - verify defaults to true;
 *   Apply Recipe uses false for target-only presence checks and rsync without hashing.
 * @returns {Promise<{destDir: string, skipped?: boolean}>}
 */
export async function syncModelToSpark(modelRegistry, model, targetSpark, options = {}) {
  const { signal } = options;
  signal?.throwIfAborted();
  const commandOptions = { signal, cancelRemote: true };
  const verify = options.verify !== false;
  const registryHost = modelRegistry.registryHost();
  if (!registryHost) throw new Error("No Model Registry host configured");
  const registryConfig = modelRegistry.getRegistryConfig();
  if (!registryConfig.directory) throw new Error("No Model Registry directory configured");
  if (options.requireVerified && (!Array.isArray(model.manifest) || model.manifest.length === 0)) {
    if (!model.repo || !/^[0-9a-f]{40}$/.test(model.revision)) throw new Error(`Pin and verify ${model.id} in the registry before staging`);
    model = { ...model, manifest: filterManifestToIncluded(await fetchHfManifest(model.repo, model.revision, { signal }), model.includePattern) };
  }
  if (options.includePattern) {
    model = { ...model, manifest: filterManifestToIncluded(model.manifest || [], options.includePattern) };
  }
  if (options.requireVerified && !model.manifest?.length) throw new Error(`No verified artifact hashes for ${model.id}`);
  const subfolder = assertSafeSubfolder(model.subfolder);
  // The Model Registry host already holds the canonical files at
  // registryConfig.directory — "syncing" a model onto itself is a no-op by
  // definition. Skip the modelFolder requirement, route selection, and
  // rsync entirely; just confirm what's already there is still intact.
  if (targetSpark.id === registryHost.id) {
    const destDir = joinRemotePath(registryConfig.directory, subfolder);
    if (verify && Array.isArray(model.manifest) && model.manifest.length > 0) {
      const mismatches = await modelRegistry.verifyFilesOnHost(targetSpark, destDir, model.manifest, { signal });
      if (mismatches.length > 0) {
        throw new Error(
          `Checksum verification failed on Model Registry host ${targetSpark.id} for ${mismatches.length} file(s): ` +
            `${mismatches.slice(0, 5).join(", ")}${mismatches.length > 5 ? ", …" : ""}`
        );
      }
    }
    if (!verify && options.requireVerified) {
      const checks = model.manifest.map((entry) => Number.isSafeInteger(entry.size)
        ? `test "$(stat -c %s -- ${shQuote(entry.path)})" = ${shQuote(entry.size)}`
        : `test -s ${shQuote(entry.path)}`);
      await sshExec(targetSpark, `cd ${shQuotePath(destDir)} && ${checks.join(" && ")}`, {
        timeoutMs: PREFLIGHT_TIMEOUT_MS, ...commandOptions,
      });
    }
    return { destDir };
  }
  if (!targetSpark.modelFolder) {
    throw new Error(`${targetSpark.id} has no model folder configured (Edit host → Model folder)`);
  }
  const modelFolder = assertSafeModelFolder(targetSpark.modelFolder);
  const mount = registryConfig.nfsMounts && Object.hasOwn(registryConfig.nfsMounts, targetSpark.id)
    ? registryConfig.nfsMounts[targetSpark.id] : null;

  let sourceDir = joinRemotePath(registryConfig.directory, subfolder);
  const destDir = joinRemotePath(modelFolder, subfolder);

  if (!options.preflightOnly && !verify && Array.isArray(model.manifest) && model.manifest.length > 0) {
    const checks = model.manifest.map((entry) => Number.isSafeInteger(entry.size)
      ? `test "$(stat -c %s -- ${shQuote(entry.path)})" = ${shQuote(entry.size)}`
      : `test -s ${shQuote(entry.path)}`);
    try {
      const present = await sshExec(
        targetSpark,
        `cd ${shQuotePath(destDir)} && ${checks.join(" && ")} && printf '__PRESENT__'`,
        { timeoutMs: PREFLIGHT_TIMEOUT_MS, ...commandOptions }
      );
      if (present === "__PRESENT__") return { destDir, skipped: true };
    } catch {
      signal?.throwIfAborted();
      // Missing/incomplete staging falls through to the existing rsync transfer.
    }
  }

  // Already correct on the target? Skip the registry host entirely — see
  // the module doc comment above for why this must come before the
  // reachability preflight, not after it.
  if (verify && Array.isArray(model.manifest) && model.manifest.length > 0) {
    const mismatches = await modelRegistry.verifyFilesOnHost(targetSpark, destDir, model.manifest, { signal });
    if (mismatches.length === 0) {
      return { destDir, skipped: true };
    }
  }

  let sourceHost;
  let rsyncTransport;
  let sourceSpec;
  if (mount) {
    sourceDir = await nfsSourceDirectory(targetSpark, mount, subfolder, commandOptions);
    sourceHost = targetSpark;
    rsyncTransport = "";
    sourceSpec = shQuotePath(sourceDir + "/");
    options.onOutput?.({ stream: "stdout", text: `Model transfer mode: NFS${mount.transport === "rdma" ? "/RDMA" : ""} (${mount.source} mounted at ${mount.path}); SSH control only\n` });
  } else {
    const registryAddr = registryHost.ssh.host || registryHost.lanIp;
    if (!registryAddr) throw new Error(`Model Registry host ${registryHost.id} has no reachable address configured`);
    // `accept-new` preserves existing deployments whose target has not yet
    // pinned the registry host key. Set MODEL_SYNC_STRICT_HOST_KEY=1 to require
    // a pre-provisioned known_hosts entry (recommended once trust is seeded).
    const hostKeyPolicy = process.env.MODEL_SYNC_STRICT_HOST_KEY === "1" ? "yes" : "accept-new";
    const rsyncSsh = `ssh -o StrictHostKeyChecking=${hostKeyPolicy} -o BatchMode=yes -o ConnectTimeout=10`;
    try {
      await sshExec(
        targetSpark,
        `${rsyncSsh} ${shQuote(`${registryHost.ssh.user}@${registryAddr}`)} true`,
        { timeoutMs: PREFLIGHT_TIMEOUT_MS, ...commandOptions }
      );
    } catch (err) {
      signal?.throwIfAborted();
      throw new Error(
        `${targetSpark.id} cannot reach the Model Registry host ${registryHost.id} over SSH. ` +
          `This host needs its own SSH trust established there first (sparkDash does not provision cross-host SSH keys). ` +
          `Underlying error: ${err.message}`
      );
    }
    sourceHost = registryHost;
    // Resolve home-relative paths in the registry's shell, not the target's HOME.
    rsyncTransport = `--rsync-path=${shQuote(`cd ${shQuotePath(sourceDir)} && rsync`)} -e ${shQuote(`${rsyncSsh} -c ${FAST_CIPHER}`)} `;
    sourceSpec = shQuote(`${registryHost.ssh.user}@${registryAddr}:./`);
    options.onOutput?.({ stream: "stdout", text: `Model transfer mode: SSH (${registryHost.id})\n` });
  }
  if (options.preflightOnly) return { destDir };
  const mkdirCmd = `mkdir -p ${shQuotePath(destDir)}`;
  const syncTimeout = options.timeoutMs || DEFAULT_SYNC_TIMEOUT_MS;

  let files = await listSyncFiles(sourceHost, sourceDir, signal);
  files = files.filter((name) => !name.startsWith(".cache/"));
  if (options.includePattern) {
    files = filterManifestToIncluded(files.map((name) => ({ path: name })), options.includePattern).map((entry) => entry.path);
    if (!files.length) throw new Error(`No selected rank artifacts in ${sourceDir}`);
  }
  signal?.throwIfAborted();
  const shards = shardFiles(files, MAX_SYNC_SHARDS);

  if (shards.length <= 1) {
    // Too few files to shard (or listing failed): one whole-directory rsync.
    await sshExec(
      targetSpark,
      `${mkdirCmd} && rsync -aLS ${rsyncTransport}${options.includePattern ? `--include='*/' ${options.includePattern.split(/\s+/).map((pattern) => `--include=${shQuote(pattern)}`).join(" ")} --exclude='*' ` : "--exclude=.cache/ "}${sourceSpec} ${shQuotePath(destDir + "/")}`,
      { timeoutMs: syncTimeout, multiplex: false, onOutput: options.onOutput, ...commandOptions }
    );
  } else {
    await sshExec(targetSpark, mkdirCmd, { timeoutMs: PREFLIGHT_TIMEOUT_MS, ...commandOptions });
    const listPaths = shards.map((_, idx) => `/tmp/sparkdash-modelsync-${model.id}-${idx}.list`);
    try {
      await settleAll(
        shards.map((shard, idx) => copyToSpark(targetSpark, shard.join("\n") + "\n", listPaths[idx], { signal }))
      );
      // Each shard opts out of sparkDash's shared multiplexed connection
      // (see the module doc comment) so the N streams actually parallelize
      // instead of colliding on one connection's session cap or crypto core.
      signal?.throwIfAborted();
      await settleAll(
        shards.map((_, idx) =>
          sshExec(
            targetSpark,
            `rsync -aLS ${rsyncTransport}--files-from=${shQuotePath(listPaths[idx])} ${sourceSpec} ${shQuotePath(destDir + "/")}`,
            { timeoutMs: syncTimeout, multiplex: false, onOutput: options.onOutput, ...commandOptions }
          )
        )
      );
    } finally {
      const cleanupList = listPaths.map((p) => shQuotePath(p)).join(" ");
      // The transfer signal may already be aborted; cleanup must still run
      // after all shards settle, under its own bounded control command.
      await sshExec(targetSpark, `rm -f -- ${cleanupList}`, {
        timeoutMs: PREFLIGHT_TIMEOUT_MS, cancelRemote: true
      }).catch(() => {}); // best-effort; leftover list files are harmless
    }
  }
  signal?.throwIfAborted();

  if (verify && Array.isArray(model.manifest) && model.manifest.length > 0) {
    const mismatches = await modelRegistry.verifyFilesOnHost(targetSpark, destDir, model.manifest, { signal });
    if (mismatches.length > 0) {
      throw new Error(
        `Post-copy checksum verification failed on ${targetSpark.id} for ${mismatches.length} file(s): ` +
          `${mismatches.slice(0, 5).join(", ")}${mismatches.length > 5 ? ", …" : ""}`
      );
    }
  }

  return { destDir };
}
