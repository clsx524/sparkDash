import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RecipeSessionStore } from "../../recipes/RecipeSessionStore.js";

// Resolve transport/progress dependencies before importing the real state machine.
// No regression in this file can reach a real SSH host or write switch history.
const sshModule = `
  export const sshExec = (...args) => globalThis.recipeTestSsh(...args);
  export const copyToSpark = (...args) => globalThis.recipeTestCopy(...args);
`;
const progressModule = `
  export const probeNodeShardProgress = async () => null;
  export const estimateNodeProgress = () => null;
  export const combineNodeProgress = () => null;
  export class RecipeSwitchHistory { averageMs() { return null; } record() {} }
`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = specifier === "./ssh.js" ? sshModule :
      specifier === "./RecipeLoadProgress.js" ? progressModule : null;
    if (source && context.parentURL?.includes("/collectors/")) {
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { RecipeRegistry } = await import("../RecipeRegistry.js");
const { switchRecipe, isSwitchInFlight } = await import("../recipeActions.js");
const { syncModelToSpark } = await import("../modelSync.js");
hooks.deregister();

function setup(t, { tp = 2, online = ["spark1", "spark2"], sameTarget = false } = {}) {
  const sparks = [
    { id: "spark1", name: "Head", role: "head", lanIp: "192.168.1.11", modelFolder: "/models" },
    { id: "spark2", name: "Worker", role: "worker", lanIp: "192.168.1.12" },
    { id: "atom", name: "Atom", role: "worker", lanIp: "192.168.1.13" },
  ];
  const registry = new RecipeRegistry({ sparks });
  const launcher = { role: "head", sparkId: "spark1", workdir: "~/recipe", statusCmd: "status", startCmd: "start", stopCmd: "stop", runningPattern: "running", llmPort: 8888, containerName: "owned-model" };
  const recipe = {
    id: "target", label: "Target", tp,
    requiredNodes: [{ sparkId: "spark1" }, { sparkId: "spark2" }, ...(tp === 3 ? [{ sparkId: "atom" }] : [])],
    nodes: [launcher],
  };
  const unrelated = {
    id: "deepseek", tp: 3,
    requiredNodes: [{ sparkId: "spark1" }, { sparkId: "spark2" }, { sparkId: "atom" }],
    nodes: [{ ...launcher, workdir: "~/deepseek" }],
  };
  registry._recipes = [recipe, unrelated];
  const onlineIds = new Set(online);
  const commands = [];
  const copies = [];
  const wakes = [];
  const checks = [];
  const phases = [];
  let now = 0;
  let active = sameTarget;
  globalThis.recipeTestSsh = async (spark, command, options) => {
    commands.push({ id: spark.id, command, options });
    if (command === "cd ~/recipe && stop") active = false;
    if (command.includes(" && status")) return command.includes("~/recipe") && active ? "running" : "stopped";
    if (command.includes("find -L")) return "";
    return "";
  };
  globalThis.recipeTestCopy = async (...args) => copies.push(args);
  t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    realSetTimeout(fn, ms === 5000 ? 0 : ms, ...args));
  const options = {
    getOnline: (id) => onlineIds.has(id),
    checkOnlineNow: async (id) => { checks.push(id); return onlineIds.has(id); },
    wakeNodes: async (targets) => { wakes.push(targets.map((spark) => spark.id)); },
    isPowerActionInFlight: () => false,
    now: () => now,
    sleep: async (ms) => { now += ms; },
  };
  return {
    registry, recipe, sparks, commands, copies, wakes, checks, phases, onlineIds, options,
    apply: (modelRegistry = null) => switchRecipe(registry, modelRegistry, recipe.id, (state) => phases.push(state), options),
    advance: (ms) => { now += ms; },
    elapsed: () => now,
  };
}

function applyCommands(h) {
  return h.commands.filter(({ command }) => !command.includes(" && status"));
}

test("GLM TP2 wakes only worker; offline Atom never blocks status, cleanup or apply", async (t) => {
  const h = setup(t, { online: ["spark1"] });
  h.options.sleep = async (ms) => { h.advance(ms); h.onlineIds.add("spark2"); };
  await h.apply();
  assert.deepEqual(h.wakes, [["spark2"]]);
  assert.equal(h.elapsed(), 2000);
  assert.ok(h.commands.some(({ id, command }) => id === "spark2" && command.includes("docker rm -f")));
  assert.ok(h.commands.some(({ command }) => command === "cd ~/recipe && start"));
  assert.ok(h.commands.every(({ id, command }) => id !== "atom" && !command.includes("~/deepseek")));
  assert.equal(h.phases.at(-1).phase, "done");
  assert.deepEqual(h.phases.find((state) => state.phase === "waiting-online").pendingNodes, ["Worker"]);
});

test("TP3 resolves and wakes all three offline dependencies once", async (t) => {
  const h = setup(t, { tp: 3, online: [] });
  h.options.wakeNodes = async (targets) => {
    h.wakes.push(targets.map((spark) => spark.id));
    targets.forEach((spark) => h.onlineIds.add(spark.id));
  };
  await h.apply();
  assert.deepEqual(h.wakes, [["spark1", "spark2", "atom"]]);
  assert.equal(h.elapsed(), 0);
  assert.ok(h.commands.some(({ id, command }) => id === "atom" && command.includes("docker rm -f")));
});

test("Apply clears retired exact rank names without evicting weights", async (t) => {
  const h = setup(t, { tp: 3, online: ["spark1", "spark2", "atom"] });
  await h.apply();
  const cleanup = h.commands.filter(({ command }) => command.includes("docker rm -f"));
  assert.equal(cleanup.length, 3);
  for (const { command } of cleanup) {
    for (const rank of [0, 1, 2]) assert.ok(command.includes(`'deepseek-lakyfx-rank${rank}'`));
    assert.ok(command.includes("'owned-model'"));
    assert.equal(command.includes("*"), false, "cleanup is scoped to exact owned names");
  }
  assert.equal(h.commands.some(({ command }) => command.includes("model-runtime.py evict")), false);
});

test("already online applies immediately without waking; same-target still stops and starts", async (t) => {
  const h = setup(t, { sameTarget: true });
  await h.apply();
  assert.deepEqual(h.wakes, []);
  assert.equal(h.elapsed(), 0);
  assert.deepEqual(h.checks, ["spark1", "spark2", "spark1", "spark2"]);
  const stops = h.commands.findIndex(({ command }) => command === "cd ~/recipe && stop");
  const starts = h.commands.findIndex(({ command }) => command === "cd ~/recipe && start");
  assert.ok(stops >= 0 && starts > stops);
});

test("each readiness round rechecks initially-online nodes, without a second wake", async (t) => {
  const h = setup(t, { online: ["spark1"] });
  let sleeps = 0;
  h.options.wakeNodes = async (targets) => {
    h.wakes.push(targets.map((spark) => spark.id));
    h.onlineIds.delete("spark1");
    h.onlineIds.add("spark2");
  };
  h.options.sleep = async (ms) => {
    h.advance(ms);
    sleeps++;
    assert.equal(applyCommands(h).length, 0);
    h.onlineIds.add("spark1");
  };
  await h.apply();
  assert.equal(sleeps, 1);
  assert.deepEqual(h.wakes, [["spark2"]]);
  assert.deepEqual(h.phases.find((state) => state.phase === "waiting-online").pendingNodes, ["Head"]);
  assert.deepEqual(h.checks.slice(0, 6), ["spark1", "spark2", "spark1", "spark2", "spark1", "spark2"]);
});

test("five-minute timeout never runs status, sync, cleanup or start; releases switch lock", async (t) => {
  const h = setup(t, { online: [] });
  await assert.rejects(h.apply(), /did not become online within 300s/);
  assert.equal(h.elapsed(), 300000);
  assert.deepEqual(h.wakes, [["spark1", "spark2"]]);
  assert.deepEqual(h.commands, []);
  assert.equal(h.phases.at(-1).phase, "failed");
  assert.equal(isSwitchInFlight(), false);
});

test("wake failure prevents every apply operation and releases lock", async (t) => {
  const h = setup(t, { online: [] });
  h.options.wakeNodes = async () => { throw new Error("outlet missing"); };
  await assert.rejects(h.apply(), /outlet missing/);
  assert.deepEqual(h.commands, []);
  assert.equal(isSwitchInFlight(), false);
});

test("wake and check operations themselves share the readiness deadline", async (t) => {
  const h = setup(t, { online: [] });
  h.options.readinessTimeoutMs = 10;
  h.options.wakeNodes = async () => { h.advance(11); };
  await assert.rejects(h.apply(), /did not become online/);
  assert.deepEqual(h.commands, []);
  h.options.checkOnlineNow = async () => new Promise(() => {});
  await assert.rejects(h.apply(), /did not become online/);
  assert.equal(isSwitchInFlight(), false);
});

test("fleet power and concurrent recipe locks reject before additional work", async (t) => {
  const h = setup(t);
  h.options.isPowerActionInFlight = () => true;
  await assert.rejects(h.apply(), /fleet power action/);
  assert.deepEqual(h.checks, []);
  h.options.isPowerActionInFlight = () => false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.options.checkOnlineNow = async () => { await gate; return true; };
  const first = h.apply();
  assert.equal(isSwitchInFlight(), true);
  await assert.rejects(h.apply(), /recipe switch is already/);
  release();
  await first;
  assert.equal(isSwitchInFlight(), false);
});

test("offline dependency discovered just before start fails without a second wake", async (t) => {
  const h = setup(t);
  let checks = 0;
  h.options.checkOnlineNow = async () => ++checks <= 2;
  await assert.rejects(h.apply(), /went offline before start/);
  assert.ok(!h.commands.some(({ command }) => command === "cd ~/recipe && start"));
  assert.deepEqual(h.wakes, []);
});

test("fresh false liveness overrides stale cached online; void result uses cache", async (t) => {
  const h = setup(t);
  h.options.readinessTimeoutMs = 20;
  h.options.checkOnlineNow = async () => false;
  await assert.rejects(h.apply(), /did not become online/);
  assert.deepEqual(h.commands, []);
  h.options.checkOnlineNow = async () => undefined;
  await h.apply();
  assert.equal(h.phases.at(-1).phase, "done");
});

test("missing readiness/wake configuration never reaches apply", async (t) => {
  const h = setup(t, { online: [] });
  h.options.wakeNodes = undefined;
  await assert.rejects(h.apply(), /wake is not configured/);
  h.options.checkOnlineNow = undefined;
  await assert.rejects(h.apply(), /readiness is not configured/);
  assert.deepEqual(h.commands, []);
});

test("metadata rejects missing, ambiguous, duplicate and TP-mismatched dependencies before wake", async (t) => {
  const h = setup(t);
  for (const selectors of [undefined, [], [{ role: "missing" }], [{ role: "head" }, { sparkId: "spark1" }], [{ role: "head" }], [{ role: "head", sparkId: "spark1" }]]) {
    h.recipe.requiredNodes = selectors;
    await assert.rejects(h.apply(), /metadata|no Spark configured|unique required nodes|invalid requiredNodes/);
  }
  h.recipe.requiredNodes = [{ sparkId: "spark1" }, { role: "worker" }];
  await assert.rejects(h.apply(), /ambiguous/);
  assert.deepEqual(h.wakes, []);
  assert.deepEqual(h.commands, []);
});

test("recipe list skips status commands for unrelated offline dependencies", async (t) => {
  const h = setup(t);
  const list = await h.registry.list({ getOnline: h.options.getOnline });
  assert.equal(list.recipes[1].active, false);
  assert.ok(h.commands.every(({ command }) => !command.includes("~/deepseek")));
});

function modelRegistry(verifyFilesOnHost = async () => ["weight"]) {
  return {
    registryHost: () => ({ id: "registry", ssh: { user: "op", host: "registry.test" } }),
    getRegistryConfig: () => ({ directory: "/registry" }),
    getModel: () => ({ id: "weights", subfolder: "weights", manifest: [{ path: "weight", sha256: "abc" }] }),
    verifyFilesOnHost,
  };
}


test("explicit sync retains pre/post verification and rejects post-copy checksum mismatch", async (t) => {
  const h = setup(t);
  let verifies = 0;
  const models = modelRegistry(async () => { verifies++; return ["weight"]; });
  await assert.rejects(syncModelToSpark(models, models.getModel(), h.sparks[0]), /Post-copy checksum verification failed/);
  assert.equal(verifies, 2);
});

test("verify:false skips registry self-sync checksum as well", async (t) => {
  setup(t);
  const models = modelRegistry(async () => { assert.fail("fast self-sync must not hash"); });
  assert.deepEqual(await syncModelToSpark(models, models.getModel(), { id: "registry" }, { verify: false }), { destDir: "/registry/weights" });
});


test("live recipe conflicts still block apply after readiness", async (t) => {
  const h = setup(t);
  h.registry.list = async () => ({ conflict: true, conflictIds: ["one", "two"] });
  await assert.rejects(h.apply(), /conflicting state.*one, two/);
  assert.deepEqual(h.commands, []);
  assert.equal(isSwitchInFlight(), false);
});

test("explicit sync with an already-verified copy still skips transport", async (t) => {
  const h = setup(t);
  let verified = 0;
  const models = modelRegistry(async () => { verified++; return []; });
  assert.deepEqual(
    await syncModelToSpark(models, models.getModel(), h.sparks[0]),
    { destDir: "/models/weights", skipped: true }
  );
  assert.equal(verified, 1);
  assert.deepEqual(h.commands, []);
});

test("persisted Apply stages include wake and boot wait only for offline dependencies", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-dynamic-stages-"));
  try {
    const store = new RecipeSessionStore({ dir });
    for (const needsWake of [false, true]) {
      const h = setup(t, { online: needsWake ? ["spark1"] : ["spark1", "spark2"] });
      h.options.wakeNodes = async (targets) => {
        h.wakes.push(targets.map((spark) => spark.id));
        for (const spark of targets) h.onlineIds.add(spark.id);
      };
      const session = store.start({
        targetId: h.recipe.id, label: h.recipe.label, tp: h.recipe.tp,
        requiredNodes: h.sparks.slice(0, 2).map(({ id, name }) => ({ id, name })),
      });
      await switchRecipe(h.registry, null, h.recipe.id,
        (state) => store.recordProgress(session.id, state), {
          ...h.options, onLog: (line) => store.appendLog(session.id, line),
        });
      const saved = store.get(session.id);
      const phases = saved.stages.map((stage) => stage.phase);
      assert.equal(saved.status, "succeeded");
      assert.equal(phases.includes("powering-on"), needsWake);
      assert.equal(phases.includes("waiting-online"), needsWake);
      assert.ok(phases.indexOf("checking-nodes") < phases.indexOf("starting"));
      if (needsWake) {
        assert.ok(phases.indexOf("waiting-online") < phases.indexOf("starting"));
        assert.deepEqual(saved.stages.find((stage) => stage.phase === "waiting-online").pendingNodes, []);
      }
    }
    store.flush();
    assert.equal(new RecipeSessionStore({ dir }).list().length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("failed launcher session retains node output, exit context and failed stage", async (t) => {
  const h = setup(t);
  h.recipe.nodes.push({ role: "tts", sparkId: "spark2", serviceId: "tts",
    workdir: "~/recipe", startCmd: "start-small", llmPort: 8891 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipe-failed-stage-"));
  const store = new RecipeSessionStore({ dir });
  const session = store.start({
    targetId: h.recipe.id, label: h.recipe.label, tp: h.recipe.tp,
    requiredNodes: h.sparks.slice(0, 2).map(({ id, name }) => ({ id, name })),
  });
  const original = globalThis.recipeTestSsh;
  globalThis.recipeTestSsh = async (spark, command, options) => {
    if (command === "cd ~/recipe && start") {
      options.onOutput?.({ stream: "stdout", text: "Loading rank 0" });
      options.onOutput?.({ stream: "stderr", text: "CUDA allocation failed" });
      const err = new Error("CUDA allocation failed");
      err.exitCode = 7;
      throw err;
    }
    return original(spark, command, options);
  };
  try {
    await assert.rejects(switchRecipe(h.registry, null, h.recipe.id,
      (state) => store.recordProgress(session.id, state), {
        ...h.options, onLog: (line) => store.appendLog(session.id, line),
      }), /CUDA allocation failed/);
    const saved = store.get(session.id);
    const stage = saved.stages.find((entry) => entry.phase === "starting");
    assert.equal(saved.status, "failed");
    assert.equal(stage.status, "failed");
    assert.ok(stage.logs.some((line) =>
      line.stream === "stdout" && line.nodeId === "spark1" && line.text.includes("Loading rank 0")));
    assert.ok(stage.logs.some((line) =>
      line.stream === "stderr" && line.nodeId === "spark1" && line.text.includes("CUDA allocation failed")));
    assert.ok(stage.logs.some((line) => line.text.includes("exit 7")));
    assert.equal(saved.stages.some((entry) => entry.phase === "health-checking"), false);
    assert.equal(h.commands.some(({ command }) => command === "cd ~/recipe && start-small"), false);
    assert.equal(new RecipeSessionStore({ dir }).get(session.id).status, "failed");
  } finally {
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});



test("cancel races a hanging readiness observation and ignores its late online result", async (t) => {
  const h = setup(t);
  const controller = new AbortController();
  h.options.signal = controller.signal;
  let release;
  let entered;
  const checking = new Promise((resolve) => { entered = resolve; });
  h.options.checkOnlineNow = () => new Promise((resolve) => { release = resolve; entered(); });
  const applying = h.apply();
  const rejected = assert.rejects(applying, { name: "AbortError" });
  await checking;
  controller.abort();
  await rejected;
  assert.equal(h.phases.at(-1).phase, "cancelled");
  assert.equal(isSwitchInFlight(), false);
  release(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.commands, []);
  h.options.signal = undefined;
  h.options.checkOnlineNow = async () => true;
  await h.apply();
  assert.equal(h.phases.at(-1).phase, "done");
});

test("cancelling parallel attached cleanup retains lock until every sibling unwinds and never starts", async (t) => {
  const h = setup(t);
  const controller = new AbortController();
  h.options.signal = controller.signal;
  const original = globalThis.recipeTestSsh;
  let started = 0;
  let entered;
  const cleaning = new Promise((resolve) => { entered = resolve; });
  const unwind = [];
  globalThis.recipeTestSsh = async (spark, command, options) => {
    if (!command.includes("docker rm -f")) return original(spark, command, options);
    started++;
    if (started === 2) entered();
    return new Promise((_, reject) => {
      options.signal.addEventListener("abort", () => {
        unwind.push(() => reject(options.signal.reason));
      }, { once: true });
    });
  };
  const applying = h.apply();
  const rejected = assert.rejects(applying, { name: "AbortError" });
  await cleaning;
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(isSwitchInFlight(), true);
  assert.equal(unwind.length, 2);
  unwind[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(isSwitchInFlight(), true);
  unwind[1]();
  await rejected;
  assert.equal(isSwitchInFlight(), false);
  assert.equal(h.phases.at(-1).phase, "cancelled");
  assert.equal(h.commands.some(({ command }) => command.endsWith("&& start")), false);
});

test("cancel aborts an in-flight model transfer without reaching the launcher", async (t) => {
  const h = setup(t);
  h.recipe.nodes[0].modelIds = ["weights"];
  const controller = new AbortController();
  h.options.signal = controller.signal;
  const original = globalThis.recipeTestSsh;
  let entered;
  const transferring = new Promise((resolve) => { entered = resolve; });
  globalThis.recipeTestSsh = async (spark, command, options) => {
    if (!/\brsync\b/.test(command)) return original(spark, command, options);
    entered();
    return new Promise((_, reject) => options.signal.addEventListener("abort",
      () => reject(options.signal.reason), { once: true }));
  };
  const applying = h.apply(modelRegistry());
  const rejected = assert.rejects(applying, { name: "AbortError" });
  await transferring;
  controller.abort();
  await rejected;
  assert.equal(h.phases.at(-1).phase, "cancelled");
  assert.equal(h.commands.some(({ command }) => command.endsWith("&& start")), false);
  assert.equal(isSwitchInFlight(), false);
});

test("cancel aborts an in-flight serving health request rather than reporting failed", async (t) => {
  const h = setup(t);
  const controller = new AbortController();
  h.options.signal = controller.signal;
  let entered;
  const checking = new Promise((resolve) => { entered = resolve; });
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    entered();
    return new Promise((_, reject) => signal.addEventListener("abort",
      () => reject(signal.reason), { once: true }));
  });
  const applying = h.apply();
  const rejected = assert.rejects(applying, { name: "AbortError" });
  await checking;
  controller.abort();
  await rejected;
  assert.equal(h.phases.at(-1).phase, "cancelled");
  assert.equal(h.phases.some((state) => state.phase === "done" || state.phase === "failed"), false);
  assert.equal(isSwitchInFlight(), false);
});

test("a built plan waits out large-model warmup before starting small services and rechecks before commit", { timeout: 10000 }, async (t) => {
  const h = setup(t);
  const small = { role: "tts", sparkId: "spark1", serviceId: "tts", memoryGiB: 5,
    workdir: "~/recipe", prepareCmd: "prepare-small", startCmd: "start-small",
    stopCmd: "stop-small", statusCmd: "status-small", llmPort: 8891, startOrder: 0 };
  const large = { ...h.recipe.nodes[0], prepareCmd: "prepare-large", waitForWarmup: true, startOrder: 20 };
  const target = { ...h.recipe, nodes: [large, small] };
  h.options.plan = { target, input: { recipeId: h.recipe.id }, requiredNodes: h.sparks.slice(0, 2),
    resources: new Map([["spark1", { memoryGiB: 100 }], ["spark2", { memoryGiB: 90 }]]) };
  let releaseSmall;
  let enteredLarge;
  const checkingLarge = new Promise((resolve) => { enteredLarge = resolve; });
  let entered;
  const checkingSmall = new Promise((resolve) => { entered = resolve; });
  const smallReady = new Promise((resolve) => { releaseSmall = resolve; });
  let nativeChecks = 0;
  let committed = false;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes(":8891")) { entered(); await smallReady; return { ok: true }; }
    nativeChecks++;
    const warming = nativeChecks === 1;
    if (warming) enteredLarge();
    return { ok: true, json: async () => ({ warming }) };
  });
  h.options.commitPlan = () => { committed = true; assert.equal(nativeChecks, 3); };
  const applying = h.apply();
  const commands = () => h.commands.map((entry) => entry.command);
  await checkingLarge;
  assert.ok(commands().includes("cd ~/recipe && start"));
  assert.equal(commands().includes("cd ~/recipe && start-small"), false);
  await checkingSmall;
  assert.equal(committed, false);
  for (const prepare of ["prepare-small", "prepare-large"]) {
    assert.ok(commands().indexOf(`cd ~/recipe && ${prepare}`) < commands().indexOf("cd ~/recipe && start"));
  }
  assert.equal(nativeChecks, 2);
  releaseSmall();
  await applying;
  assert.equal(committed, true);
  assert.equal(h.phases.at(-1).phase, "done");
});

test("small services warm concurrently after the large model is healthy; commit waits for all of them", { timeout: 5000 }, async (t) => {
  const h = setup(t);
  const controller = new AbortController();
  h.options.signal = controller.signal;
  t.after(() => controller.abort());
  const small = [8891, 8892, 8889].map((port, i) => ({
    role: `small-${i}`, sparkId: i ? "spark2" : "spark1", serviceId: `small-${i}`,
    workdir: "~/recipe", startCmd: `start-small-${i}`, llmPort: port, startOrder: 0,
  }));
  h.options.plan = { target: { ...h.recipe, nodes: [...h.recipe.nodes, ...small] },
    input: { recipeId: h.recipe.id }, requiredNodes: h.sparks.slice(0, 2) };
  let largeHealthy = false;
  let committed = false;
  h.options.commitPlan = () => { committed = true; };
  const original = globalThis.recipeTestSsh;
  globalThis.recipeTestSsh = (spark, command, options) => {
    if (command.includes("&& start-small-")) assert.equal(largeHealthy, true);
    return original(spark, command, options);
  };
  const releases = new Map();
  let entered;
  const allChecking = new Promise((resolve) => { entered = resolve; });
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    const port = Number(new URL(url).port);
    if (port === 8888) { largeHealthy = true; return { ok: true }; }
    await new Promise((resolve, reject) => {
      releases.set(port, resolve);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      if (releases.size === small.length) entered();
    });
    return { ok: true };
  });
  const applying = h.apply();
  applying.catch(() => {});
  await allChecking;
  assert.equal(committed, false);
  releases.get(8891)();
  releases.get(8892)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(committed, false);
  releases.get(8889)();
  await applying;
  assert.equal(committed, true);
  assert.equal(h.phases.at(-1).phase, "done");
});

test("a small-service failure after large-model readiness cancels sibling health waits without committing", { timeout: 5000 }, async (t) => {
  const h = setup(t);
  const small = [8891, 8892].map((port, i) => ({
    role: `small-${i}`, sparkId: `spark${i + 1}`, serviceId: `small-${i}`,
    workdir: "~/recipe", startCmd: `start-small-${i}`, llmPort: port, startOrder: 0,
  }));
  h.options.plan = { target: { ...h.recipe, nodes: [...h.recipe.nodes, ...small] },
    input: { recipeId: h.recipe.id }, requiredNodes: h.sparks.slice(0, 2) };
  let siblingChecking;
  const checking = new Promise((resolve) => { siblingChecking = resolve; });
  let siblingCancelled = false;
  let committed = false;
  h.options.commitPlan = () => { committed = true; };
  const original = globalThis.recipeTestSsh;
  globalThis.recipeTestSsh = async (spark, command, options) => {
    if (command === "cd ~/recipe && start-small-0") {
      await checking;
      throw new Error("native allocation failed");
    }
    return original(spark, command, options);
  };
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    if (url.includes(":8888")) return { ok: true };
    siblingChecking();
    return await new Promise((_, reject) => signal.addEventListener("abort", () => {
      siblingCancelled = true;
      reject(signal.reason);
    }, { once: true }));
  });
  await assert.rejects(h.apply(), /native allocation failed/);
  assert.equal(siblingCancelled, true);
  assert.ok(h.commands.some(({ command }) => command === "cd ~/recipe && start"));
  assert.equal(committed, false);
  assert.equal(isSwitchInFlight(), false);
});

test("a worker failing host preflight leaves the current recipe running", async (t) => {
  const h = setup(t, { sameTarget: true });
  h.recipe.nodes.push({
    role: "worker", sparkId: "spark2", workdir: "~/recipe", preflightCmd: "check-host",
  });
  const original = globalThis.recipeTestSsh;
  globalThis.recipeTestSsh = (spark, command, options) => {
    if (spark.id === "spark2" && command === "cd ~/recipe && check-host") {
      throw new Error("Boot the provisioned 64 KiB kernel");
    }
    return original(spark, command, options);
  };
  await assert.rejects(h.apply(), /Boot the provisioned 64 KiB kernel/);
  assert.ok(!h.commands.some(({ command }) =>
    command.includes("&& stop") || command.includes("docker rm") || command.includes("&& start")));
  assert.equal(h.phases.at(-1).phase, "failed");
});

test("incomplete canonical artifacts fail before stopping a running model", async (t) => {
  const h = setup(t, { sameTarget: true });
  h.recipe.nodes[0].modelIds = ["weights"];
  h.options.plan = { target: h.recipe, input: { recipeId: h.recipe.id }, requiredNodes: h.sparks.slice(0, 2) };
  const original = globalThis.recipeTestSsh;
  globalThis.recipeTestSsh = (spark, command, options) => {
    if (command.includes("test -s")) throw new Error("Canonical artifact is incomplete");
    return original(spark, command, options);
  };
  await assert.rejects(h.apply(modelRegistry()), /Canonical artifact is incomplete/);
  assert.equal(h.commands.some(({ command }) => command.includes("&& stop") || command.includes("docker rm") || command.includes("&& start")), false);
  assert.equal(h.phases.at(-1).phase, "failed");
});

for (const outcome of ["success", "download failure", "cancelled", "capacity changed"]) {
  test(`Apply keeps the live recipe running until Atom download and recheck finish (${outcome})`, async (t) => {
    const h = setup(t, { sameTarget: true, tp: 3, online: ["spark1", "spark2", "atom"] });
    h.recipe.nodes[0].modelIds = ["weights"];
    h.options.plan = { target: h.recipe, input: { recipeId: h.recipe.id }, requiredNodes: h.sparks };
    const controller = new AbortController();
    h.options.signal = controller.signal;
    let downloaded = false;
    let rechecked = false;
    const stopped = () => h.commands.some(({ command }) => command === "cd ~/recipe && stop" || command.includes("docker rm"));
    h.options.validatePlan = async () => {
      if (!downloaded) return { downloads: [{ id: "weights", bytes: 42 }] };
      assert.equal(stopped(), false);
      rechecked = true;
      if (outcome === "capacity changed") throw new Error("Atom ran out of disk");
      return { downloads: [] };
    };
    const models = modelRegistry();
    models.registryHost = () => ({ ...h.sparks[2], ssh: { user: "op", host: "registry.test" } });
    models.downloadModel = async (id, { signal }) => {
      assert.equal(stopped(), false);
      assert.equal(id, "weights");
      if (outcome === "download failure") throw new Error("Hugging Face download failed");
      if (outcome === "cancelled") {
        controller.abort();
        signal.throwIfAborted();
      }
      downloaded = true;
    };
    if (outcome === "success") {
      await h.apply(models);
      assert.equal(rechecked, true);
      assert.equal(stopped(), true);
      assert.equal(h.phases.at(-1).phase, "done");
    } else {
      const error = outcome === "cancelled" ? { name: "AbortError" } :
        outcome === "capacity changed" ? /Atom ran out of disk/ : /Hugging Face download failed/;
      await assert.rejects(h.apply(models), error);
      assert.equal(stopped(), false);
      assert.equal(h.phases.at(-1).phase, outcome === "cancelled" ? "cancelled" : "failed");
    }
  });
}

test("a TCP mount cannot replace an existing deployment when the plan requires RDMA", async (t) => {
  const h = setup(t, { sameTarget: true });
  h.recipe.nodes[0].modelIds = ["weights"];
  h.options.plan = { target: h.recipe, input: { recipeId: h.recipe.id }, requiredNodes: h.sparks.slice(0, 2) };
  const models = modelRegistry();
  const mount = { path: "/mnt/registry", source: "10.100.30.2:/registry", transport: "rdma" };
  models.getRegistryConfig = () => ({ hostId: "registry", directory: "/registry", nfsMounts: { spark1: mount } });
  const original = globalThis.recipeTestSsh;
  globalThis.recipeTestSsh = (spark, command, options) =>
    command.startsWith("findmnt ") ? Promise.resolve(JSON.stringify({ filesystems: [
      { target: mount.path, source: mount.source, fstype: "nfs4", options: "ro,vers=4.2,proto=tcp" },
    ] })) : original(spark, command, options);
  await assert.rejects(h.apply(models), /rdma/i);
  assert.equal(h.commands.some(({ command }) => command.includes("&& stop") || command.includes("docker rm") || command.includes("&& start")), false);
  assert.equal(h.phases.at(-1).phase, "failed");
});

test("missing prepared images leave the current deployment running", async (t) => {
  const h = setup(t, { sameTarget: true });
  h.recipe.nodes[0].imageId = "required-runtime";
  h.options.plan = { target: h.recipe, input: { recipeId: h.recipe.id }, requiredNodes: h.sparks.slice(0, 2) };
  const original = globalThis.recipeTestSsh;
  globalThis.recipeTestSsh = (spark, command, options) => {
    if (command.includes("model_images.py check")) throw new Error("Prepare all images on Atom first");
    return original(spark, command, options);
  };
  const models = { registryHost: () => h.sparks[2], getRegistryConfig: () => ({ hostId: "atom", directory: "/registry" }) };
  await assert.rejects(h.apply(models), /Prepare all images on Atom first/);
  assert.equal(h.commands.some(({ command }) => command.includes("&& stop") || command.includes("docker rm") || command.includes("&& start")), false);
  assert.equal(h.phases.at(-1).phase, "failed");
});

test("resource revalidation waits for wake readiness and rejects capacity drift before any stop", async (t) => {
  const h = setup(t, { online: [] });
  h.options.wakeNodes = async (targets) => {
    h.wakes.push(targets.map((spark) => spark.id));
    for (const spark of targets) h.onlineIds.add(spark.id);
  };
  h.options.validatePlan = async () => {
    assert.equal(h.onlineIds.has("spark1") && h.onlineIds.has("spark2"), true);
    throw new Error("Capacity changed since Build");
  };
  await assert.rejects(h.apply(), /Capacity changed since Build/);
  assert.deepEqual(h.wakes, [["spark1", "spark2"]]);
  assert.deepEqual(h.commands, []);
  assert.equal(h.phases.at(-1).phase, "failed");
});
