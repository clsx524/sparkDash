import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from '../util/atomicWrite.js';
import { sshExec } from './ssh.js';
import { shQuotePath } from './modelSync.js';
import { fetchHfManifest, filterManifestToIncluded } from './ModelRegistry.js';
import { assertSafeModelFolder, assertSafeSubfolder } from './modelPaths.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = '~/.local/share/sparkdash-models';
const DISK_PROBE = fs.readFileSync(path.join(ROOT, 'deployment_disk.py'), 'utf8');
const quote = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const GiB = 2 ** 30;
const DISK_RESERVE = 10 * GiB;

function diskProbe(execute, host, action, request, signal) {
  return execute(host, `PYTHONPATH="$HOME/.local/share/sparkdash-models" python3 -B -c ${quote(DISK_PROBE)} ${action} ${quote(JSON.stringify(request))}`,
    { timeoutMs: 30_000, cancelRemote: true, signal }).then(JSON.parse);
}

async function forecastModelFiles(model, files, fetchManifest, signal) {
  const current = new Map(files.map((file) => [file.path, file]));
  const present = ({ path, size }) => {
    const file = current.get(path);
    return file && (Number.isSafeInteger(size) ? file.size === size : file.size > 0);
  };
  const pinned = model.repo && /^[0-9a-f]{40}$/.test(model.revision);
  const known = (model.includePatternAtVerify ?? null) === (model.includePattern ?? null) && model.manifest?.length
    ? model.manifest : null;
  if (files.length && (known ? known.every(present) : !pinned)) return { files, missing: [] };
  if (!pinned) throw new Error(`${model.id} is missing files on Atom. Pin its Hugging Face source in Model Registry or stage the checkpoint there first.`);
  const tree = await fetchManifest(model.repo, model.revision, { signal, includeGitFiles: true });
  const selected = filterManifestToIncluded(tree, model.includePattern)
    .filter((file) => !file.path.split('/').includes('.cache'));
  if (!selected.some((file) => file.sha256)) throw new Error(`No verifiable files selected for ${model.id}`);
  const missing = [];
  for (const file of selected) {
    const relative = assertSafeSubfolder(file.path);
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error(`Missing size for ${model.id}/${relative}`);
    if (present(file)) continue;
    // The future source mtime is unknown. Budget a full replacement on workers.
    const expected = { path: relative, size: file.size, mtime: null };
    current.set(relative, expected);
    missing.push(expected);
  }
  return { files: missing.length ? [...current.values()] : files, missing };
}

/** One draft, one committed placement, and the existing Apply executor. No scheduler. */
export class DeploymentPlanner {
  constructor(recipes, models, { file, services, execute = sshExec, fetchManifest = fetchHfManifest } = {}) {
    this.recipes = recipes;
    this.models = models;
    this.execute = execute;
    this.fetchManifest = fetchManifest;
    this.services = services ?? JSON.parse(fs.readFileSync(path.join(ROOT, '../config/services.json'), 'utf8'));
    this.images = JSON.parse(fs.readFileSync(path.join(ROOT, '../config/images.json'), 'utf8'));
    this.file = file ?? process.env.DEPLOYMENT_PLAN_JSON_PATH ?? path.join(path.dirname(process.env.MODELS_JSON_PATH || path.join(ROOT, '../../config/models.json')), 'deployment.json');
    this.state = { draft: this.defaults(), active: null };
    try { this.state = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error(`Cannot read deployment plan: ${error.message}`); }
    // Rename an existing loop selection; never claim a removed live deployment
    // has become stock. Only its next draft defaults to the stock replacement.
    const renamed = 'deepseek-v41-spark-ds41f-tp3';
    if (this.state.draft?.recipeId === renamed) this.state.draft.recipeId = 'deepseek-v41-spark-ds41f-loop-tp3';
    if (this.state.active?.recipeId === renamed) this.state.active.recipeId = 'deepseek-v41-spark-ds41f-loop-tp3';
    if (this.state.draft?.recipeId === 'deepseek-v41-lakyfx-tp3') this.state.draft.recipeId = this.defaults().recipeId;
  }

  defaults() {
    return { recipeId: 'deepseek-v41-spark-ds41f-stock-tp3', placements: this.services.filter((service) => service.defaultHost).map((service) => ({ serviceId: service.id, sparkId: service.defaultHost })) };
  }

  catalog() {
    return {
      recipes: this.recipes.all().map(({ id, label, tp, requiredNodes, resources }) => ({ id, label, tp, requiredNodes, resources })),
      services: this.services.map(({ id, label, memoryGiB, startupGiB, onlyHost }) => ({ id, label, memoryGiB, startupGiB, onlyHost })),
      hosts: this.recipes.sparkRegistry.sparks.filter((host) => host.platform !== 'darwin' && host.platform !== 'windows' && host.modelFolder).map(({ id, name, modelFolder }) => ({ id, name, modelFolder })),
      draft: this.state.draft, active: this.state.active,
      budgetBasis: 'Disk counts missing downloads on Atom, files still to stage, prepared images still to import, runtime headroom and a 10 GiB reserve. RAM estimates are not enforced.',
    };
  }

  compile(input) {
    if (!input || !Array.isArray(input.placements) || input.placements.length > 128) throw new Error('A plan requires a placements array');
    const base = input.recipeId == null ? null : this.recipes.get(input.recipeId);
    if (input.recipeId != null && !base) throw new Error('Unknown recipe');
    const target = base ? structuredClone(base) : { id: 'services-only', label: 'Standalone model services', tp: 1, nodes: [], requiredNodes: [] };
    const required = base ? this.recipes.resolveRequiredNodes(base) : [];
    const registryConfig = this.models.getRegistryConfig();
    for (const node of target.nodes) node.imageId = base.imageId || base.id;
    for (const node of target.nodes) {
      const host = this.recipes._sparkForNode(node);
      const modelRoot = host.id === registryConfig.hostId ? registryConfig.directory : host.modelFolder;
      if (!modelRoot) throw new Error('Configure the model registry and target model folder first');
      const prefix = `SPARKDASH_MODEL_ROOT=${shQuotePath(modelRoot)} `;
      if (node.prepareCmd) node.prepareCmd = prefix + node.prepareCmd;
      if (node.startCmd) node.startCmd = prefix + node.startCmd;
    }
    const seen = new Set();
    const placements = input.placements.map((placement) => {
      const service = this.services.find((item) => item.id === placement.serviceId);
      const host = this.recipes.sparkRegistry.getSpark(placement.sparkId);
      if (!service || !host || host.platform === 'darwin' || host.platform === 'windows' || !host.modelFolder) throw new Error('Unknown service or incompatible host');
      if (service.onlyHost && service.onlyHost !== host.id) throw new Error(`${service.label} can only be deployed on ${service.onlyHost === 'atom' ? 'Atom' : service.onlyHost}`);
      if (seen.has(service.id)) throw new Error(`Duplicate placement: ${service.id}`);
      seen.add(service.id);
      if (!required.some((item) => item.id === host.id)) required.push(host);
      const modelRoot = host.id === registryConfig.hostId ? registryConfig.directory : host.modelFolder;
      if (!modelRoot) throw new Error('Configure the Atom model registry before applying');
      const cmd = `SPARKDASH_MODEL_ROOT=${shQuotePath(modelRoot)} python3 ${RUNTIME}/model-runtime.py`;
      target.nodes.push({ role: service.id, sparkId: host.id, serviceId: service.id, imageId: service.imageId || service.id, workdir: RUNTIME,
        prepareCmd: `${cmd} prepare ${service.id}`, startCmd: `${cmd} start ${service.id}`, stopCmd: `${cmd} stop ${service.id}`,
        statusCmd: service.containerHealth
          ? `docker inspect --format '{{if .State.Running}}{{.State.Health.Status}}{{else}}stopped{{end}}' ${quote(service.id)}`
          : `${cmd} status ${service.id}`,
        runningPattern: service.containerHealth ? '^healthy$' : '^running$', containerName: service.id,
        llmPort: service.containerHealth ? undefined : service.port, healthPath: service.healthPath,
        containerHealth: service.containerHealth, healthTimeoutMs: service.healthTimeoutMs, modelIds: service.modelIds,
        memoryGiB: service.memoryGiB, startupGiB: service.startupGiB, startOrder: 0 });
      return { serviceId: service.id, sparkId: host.id };
    }).sort((a, b) => a.serviceId.localeCompare(b.serviceId));
    if (target.nodes.some((node) => node.modelIds?.length)) {
      const source = this.recipes.sparkRegistry.getSpark(registryConfig.hostId);
      if (!source) throw new Error('Configure the canonical model registry host before applying');
      if (!required.some((host) => host.id === source.id)) required.push(source);
    }
    if (!required.length) throw new Error('Select a recipe or at least one service');
    const resources = new Map(required.map((host) => [host.id, { memoryGiB: 0, startupExtraGiB: 0, runtimeDiskGiB: 0, workloads: [] }]));
    if (base) {
      for (const host of this.recipes.resolveRequiredNodes(base)) {
        const budget = base.resources?.[host.id];
        if (!budget || !Number.isFinite(budget.memoryGiB) || !Number.isFinite(budget.runtimeDiskGiB) || budget.runtimeDiskGiB < 0) {
          throw new Error(`Recipe ${base.id} needs an explicit memoryGiB and runtimeDiskGiB budget for ${host.id}`);
        }
        const resource = resources.get(host.id);
        resource.memoryGiB += budget.memoryGiB;
        resource.startupExtraGiB = Math.max(resource.startupExtraGiB, (budget.startupGiB ?? budget.memoryGiB) - budget.memoryGiB);
        resource.runtimeDiskGiB += budget.runtimeDiskGiB;
        resource.workloads.push(base.label);
      }
    }
    for (const node of target.nodes.filter((node) => node.serviceId)) {
      const resource = resources.get(node.sparkId);
      resource.memoryGiB += node.memoryGiB;
      resource.startupExtraGiB = Math.max(resource.startupExtraGiB, node.startupGiB - node.memoryGiB);
      resource.workloads.push(node.serviceId);
    }
    const normalized = { recipeId: base?.id ?? null, placements };
    const models = new Map([...new Set(target.nodes.flatMap((node) => node.modelIds ?? []))]
      .map((id) => [id, this.models.getModel(id)]));
    // Download/verification receipts may change without changing the approved plan.
    const modelSources = [...models].map(([id, model]) =>
      [id, model?.subfolder, model?.repo, model?.revision, model?.includePattern]);
    return { input: normalized, target, requiredNodes: required, resources, models,
      revision: hash({ input: normalized, target, services: this.services, images: this.images, registry: registryConfig, modelSources }) };
  }

  async preview(input, { save = false, signal } = {}) {
    const plan = this.compile(input);
    const registry = this.models.getRegistryConfig();
    const requests = new Map();
    const folders = new Set();
    const images = new Set();
    const errors = [];
    for (const [id, model] of plan.models) {
      if (!model) errors.push(`Register model ${id} before applying`);
      else folders.add(assertSafeSubfolder(model.subfolder));
    }
    for (const node of plan.target.nodes) {
      const models = (node.modelIds || []).map((id) => ({ id, pattern: node.modelFiles?.[id] }));
      images.add(node.imageId);
      if (!requests.has(node.sparkId)) requests.set(node.sparkId, []);
      requests.get(node.sparkId).push({ models, imageId: node.imageId });
    }
    let inventory = { models: {}, images: {} };
    if (!errors.length && (folders.size || images.size)) {
      const source = this.recipes.sparkRegistry.getSpark(registry.hostId);
      try {
        if (!source) throw new Error('Configure Atom as the canonical Model Registry');
        inventory = await diskProbe(this.execute, source, 'inventory', {
          root: assertSafeModelFolder(registry.directory), folders: [...folders], images: [...images],
        }, signal);
      } catch (error) {
        signal?.throwIfAborted();
        errors.push(`Cannot inventory Atom artifacts: ${error.message}`);
      }
    }
    const forecasts = new Map();
    const registryWrites = new Map();
    const downloads = [];
    if (!errors.length) {
      for (const [id, model] of plan.models) {
        const folder = assertSafeSubfolder(model.subfolder);
        try {
          const { files, missing } = await forecastModelFiles(model, inventory.models[folder], this.fetchManifest, signal);
          forecasts.set(id, { folder, files });
          if (!missing.length) continue;
          downloads.push({ id, bytes: missing.reduce((sum, file) => sum + file.size, 0) });
          for (const file of missing) {
            const relative = `${folder}/${file.path}`;
            registryWrites.set(relative, { ...file, path: relative });
          }
        } catch (error) {
          signal?.throwIfAborted();
          errors.push(`Cannot plan ${id}: ${error.message}`);
        }
      }
    }
    const hosts = errors.length ? [] : await Promise.all(plan.requiredNodes.map(async (host) => {
      const budget = plan.resources.get(host.id);
      const modelRoot = host.id === registry.hostId ? registry.directory : host.modelFolder;
      const files = new Map(host.id === registry.hostId ? registryWrites : undefined);
      const localImages = {};
      try {
        for (const node of requests.get(host.id) ?? []) {
          localImages[node.imageId] = inventory.images[node.imageId];
          for (const { id, pattern } of node.models) {
            const { folder, files: sourceFiles } = forecasts.get(id);
            const selected = filterManifestToIncluded(sourceFiles, pattern);
            if (!selected.length) throw new Error(`No selected model files for ${id}`);
            if (host.id !== registry.hostId) {
              for (const file of selected) {
                const relative = `${folder}/${file.path}`;
                files.set(relative, { ...file, path: relative });
              }
            }
          }
        }
        const { volumes, ...measured } = await diskProbe(this.execute, host, 'measure', {
          root: assertSafeModelFolder(modelRoot), files: [...files.values()], images: localImages,
          runtimeBytes: budget.runtimeDiskGiB * GiB, evict: [],
        }, signal);
        const neededGiB = budget.memoryGiB + budget.startupExtraGiB;
        const errors = [];
        if (!['aarch64', 'arm64'].includes(measured.machine)) errors.push('The supplied runtime images require ARM64');
        let additionalDiskGiB = 0;
        let diskFreeGiB = 0;
        for (const { paths, freeBytes, evictableBytes, weightBytes = 0, imageBytes = 0, runtimeBytes = 0 } of volumes) {
          if (![freeBytes, evictableBytes, weightBytes, imageBytes, runtimeBytes].every((value) => Number.isSafeInteger(value) && value >= 0)) {
            throw new Error('Invalid host disk measurement');
          }
          const needed = weightBytes + imageBytes + runtimeBytes;
          additionalDiskGiB += needed / GiB;
          diskFreeGiB += freeBytes / GiB;
          if (needed && needed + DISK_RESERVE > freeBytes + evictableBytes) {
            errors.push(`Needs ${(needed / GiB).toFixed(1)} GiB additional disk plus 10 GiB reserve on ${Object.values(paths).join(', ')} ` +
              `(${(weightBytes / GiB).toFixed(1)} weights, ${(imageBytes / GiB).toFixed(1)} images, ${(runtimeBytes / GiB).toFixed(1)} runtime)`);
          }
        }
        return { id: host.id, name: host.name || host.id, ...budget, ...measured, volumes, neededGiB, additionalDiskGiB, diskFreeGiB, errors };
      } catch (error) {
        return { id: host.id, name: host.name || host.id, ...budget, errors: [`Cannot measure host: ${error.message}`] };
      }
    }));
    signal?.throwIfAborted();
    for (const host of hosts) errors.push(...host.errors.map((error) => `${host.name}: ${error}`));
    const steps = [
      'Verify that all selected runtime images were prepared on Atom and their RDMA sources are available',
      ...downloads.map(({ id, bytes }) => `Download and verify ${id} on Atom (${(bytes / GiB).toFixed(1)} GiB missing) before stopping the current deployment`),
      'Stop conflicting model containers only; unrelated containers and host NFS remain untouched',
      'Import the selected prepared images through NFS/RDMA and stage the selected weights; no worker image builds or pulls',
      ...(plan.input.recipeId ? ['Start the selected large model and wait for serving readiness'] : []),
      ...(plan.input.placements.length ? ['Start and warm all selected small services concurrently'] : []),
      ...(plan.input.recipeId && plan.input.placements.length ? ['Recheck large-model health after small-service startup'] : []),
      'Commit the plan and switch stable inference routes to healthy placements',
    ];
    if (save) { this.state.draft = plan.input; this.save(); }
    return { input: plan.input, revision: plan.revision, valid: errors.length === 0, errors, hosts, steps, downloads };
  }

  save() { atomicWrite(this.file, JSON.stringify(this.state, null, 2) + '\n', 0o600); }
  commit(plan) { this.state.active = plan.input; this.state.draft = plan.input; this.save(); }

  /** Direct-connect placement for the data plane; SparkDash never proxies model traffic. */
  activePlacements() {
    const active = this.state.active;
    if (!active) return { revision: null, recipe: null, services: [] };
    const hostOf = (spark) => spark?.llmHost?.trim() || spark?.lanIp?.trim() || '';
    const recipe = this.recipes.get(active.recipeId);
    const node = recipe?.nodes?.find((item) => Number.isFinite(item.llmPort));
    const spark = node && this.recipes.sparkRegistry.getSpark(node.sparkId);
    const services = [];
    for (const placement of active.placements ?? []) {
      const service = this.services.find((item) => item.id === placement.serviceId);
      const target = this.recipes.sparkRegistry.getSpark(placement.sparkId);
      if (!service || !target) continue;
      services.push({ id: service.id, modelIds: service.modelIds ?? [], host: hostOf(target), port: service.port, healthPath: service.healthPath });
    }
    return {
      revision: hash(active),
      recipe: recipe && node && spark
        ? { id: recipe.id, label: recipe.label, modelIds: node.modelIds ?? [], host: hostOf(spark), port: node.llmPort, healthPath: node.healthPath ?? '' }
        : null,
      services,
    };
  }

  register(app, startApply) {
    app.get('/api/deployment', (_req, res) => res.json(this.catalog()));
    app.post('/api/deployment/preview', async (req, res) => {
      try { res.json(await this.preview(req.body, { save: true })); }
      catch (error) { res.status(400).json({ error: error.message }); }
    });
    app.post('/api/deployment/apply', async (req, res) => {
      try {
        const input = structuredClone(this.state.draft);
        const preview = await this.preview(input);
        if (preview.revision !== req.body?.revision || hash(input) !== hash(this.state.draft)) return res.status(409).json({ error: 'Plan changed; build it again before Apply' });
        if (!preview.valid) return res.status(409).json({ error: preview.errors.join('; ') });
        const plan = this.compile(input);
        if (plan.revision !== preview.revision) return res.status(409).json({ error: 'Model definitions changed; build the plan again' });
        res.json(await startApply(plan.input.recipeId, plan));
      } catch (error) { res.status(error.status || 400).json({ error: error.message }); }
    });
    app.get('/api/deployment/active', (req, res) => {
      const body = this.activePlacements();
      if (body.revision) {
        const tag = `"${body.revision}"`;
        res.set('ETag', tag);
        if (req.headers['if-none-match'] === tag) return res.status(304).end();
      }
      res.json(body);
    });
  }
}
