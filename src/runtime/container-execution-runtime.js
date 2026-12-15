import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';

const ENGINES = new Set(['podman', 'docker']);
const NETWORKS = new Set(['bridge', 'none']);

// The engine is a host program. Its PATH must never include a relative or empty
// entry, or a binary the project wrote could be resolved instead of the engine.
function sanitizedPath(value) {
  const entries = String(value ?? '').split(delimiter).filter(entry => isAbsolute(entry));
  return entries.length ? entries.join(delimiter) : '/usr/local/bin:/usr/bin:/bin';
}

// Resolve a path the way the filesystem sees it, so a symlink that points into the
// workspace cannot pass a string comparison. Segments that do not exist yet are
// appended to the canonical form of the nearest existing ancestor.
async function canonicalPath(target) {
  const absolute = resolve(target);
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      const real = await realpath(current);
      return missing.length ? join(real, ...missing.slice().reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isInside(candidate, root) {
  return candidate === root || candidate.startsWith(root + sep);
}

function memoryLimitMb(value) {
  const amount = Number.parseInt(value, 10);
  const unit = value.slice(-1).toLowerCase();
  return unit === 'g' ? amount * 1024 : unit === 'k' ? Math.max(1, amount / 1024) : amount;
}

export class ContainerExecutionRuntime {
  #engineHomePromise = null;

  constructor({
    hostRuntime,
    engine = 'podman',
    image = 'node:24-bookworm-slim',
    network = 'bridge',
    cpuLimit = 2,
    memoryLimit = '4g',
    pidsLimit = 256,
    tmpfsSize = '512m',
    engineHomeDir = null,
  } = {}) {
    if (!hostRuntime || typeof hostRuntime.getWorkspacePath !== 'function' || typeof hostRuntime.execute !== 'function') {
      throw new TypeError('hostRuntime must provide getWorkspacePath and execute');
    }
    if (!ENGINES.has(engine)) throw new TypeError('container engine must be podman or docker');
    if (typeof image !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]{1,180}$/.test(image)) throw new TypeError('container image reference is invalid');
    if (!NETWORKS.has(network)) throw new TypeError('container network must be bridge or none');
    if (!Number.isFinite(cpuLimit) || cpuLimit <= 0 || cpuLimit > 128) throw new RangeError('cpuLimit must be greater than 0 and at most 128');
    if (typeof memoryLimit !== 'string' || !/^\d+[kmg]$/i.test(memoryLimit)) throw new TypeError('memoryLimit must use k, m or g units');
    if (!Number.isInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 65536) throw new RangeError('pidsLimit must be between 16 and 65536');
    if (typeof tmpfsSize !== 'string' || !/^\d+[kmg]$/i.test(tmpfsSize)) throw new TypeError('tmpfsSize must use k, m or g units');
    if (engineHomeDir !== null && (typeof engineHomeDir !== 'string' || !isAbsolute(engineHomeDir))) {
      throw new TypeError('engineHomeDir must be an absolute path outside the workspace');
    }
    this.hostRuntime = hostRuntime;
    this.engine = engine;
    this.image = image;
    this.network = network;
    this.cpuLimit = cpuLimit;
    this.memoryLimit = memoryLimit;
    this.pidsLimit = pidsLimit;
    this.tmpfsSize = tmpfsSize;
    this.engineHomeDir = engineHomeDir === null ? null : resolve(engineHomeDir);
    this.createdEngineHomeDir = null;
    this.#engineHomePromise = null;
  }

  // The container engine reads its own configuration from HOME, TMPDIR and the XDG
  // directories. Those must be a host-owned location the executed project cannot
  // write to, never the workspace: a project that can write $HOME/.docker/config.json
  // can name a credential helper, and the engine then runs that binary on the host
  // as this user.
  async #engineHome(workspacePath) {
    const canonicalWorkspace = await canonicalPath(workspacePath);
    const assertOutside = (candidate, canonical) => {
      if (isInside(candidate, workspacePath) || isInside(canonical, canonicalWorkspace)) {
        throw new TypeError('engine home must be outside the workspace');
      }
    };
    if (this.engineHomeDir !== null) {
      assertOutside(this.engineHomeDir, await canonicalPath(this.engineHomeDir));
      await mkdir(this.engineHomeDir, { recursive: true, mode: 0o700 });
      return this.engineHomeDir;
    }
    if (this.#engineHomePromise === null) {
      this.#engineHomePromise = (async () => {
        const created = await mkdtemp(join(tmpdir(), 'zforge-engine-home-'));
        await chmod(created, 0o700);
        this.createdEngineHomeDir = created;
        try {
          assertOutside(created, await canonicalPath(created));
        } catch (error) {
          this.createdEngineHomeDir = null;
          this.#engineHomePromise = null;
          await rm(created, { recursive: true, force: true });
          throw error;
        }
        return created;
      })();
    }
    return this.#engineHomePromise;
  }

  #engineEnv(engineHome) {
    return {
      HOME: engineHome,
      TMPDIR: engineHome,
      XDG_CONFIG_HOME: join(engineHome, 'config'),
      XDG_CACHE_HOME: join(engineHome, 'cache'),
      XDG_DATA_HOME: join(engineHome, 'data'),
      PATH: sanitizedPath(process.env.PATH),
    };
  }

  async initialize() {
    if (typeof this.hostRuntime.initialize === 'function') await this.hostRuntime.initialize();
    return this;
  }

  createWorkspace(input) { return this.hostRuntime.createWorkspace(input); }
  getWorkspacePath(input) { return this.hostRuntime.getWorkspacePath(input); }
  readFile(input) { return this.hostRuntime.readFile(input); }
  readBuffer(input) { return this.hostRuntime.readBuffer(input); }
  writeFile(input) { return this.hostRuntime.writeFile(input); }
  listFiles(input) { return this.hostRuntime.listFiles(input); }
  async close() {
    // Stop the host's children before the home is removed: engine clients may still
    // be using it, and a failed cleanup must not skip the shutdown itself.
    let failure = null;
    try {
      await this.hostRuntime.close?.();
    } catch (error) {
      failure = error;
    }
    try {
      if (this.createdEngineHomeDir !== null) {
        const created = this.createdEngineHomeDir;
        this.createdEngineHomeDir = null;
        this.#engineHomePromise = null;
        await rm(created, { recursive: true, force: true });
      }
    } catch (error) {
      if (failure === null) failure = error;
    }
    if (failure !== null) throw failure;
  }

  async execute({ workspaceId, command, args = [], cwd = '.', env = {}, timeoutMs, resourceLimits = null } = {}) {
    if (typeof command !== 'string' || !command.trim()) throw new TypeError('command is required');
    if (!Array.isArray(args) || args.some(value => typeof value !== 'string')) throw new TypeError('args must be an array of strings');
    if (typeof cwd !== 'string' || !cwd.trim() || posix.isAbsolute(cwd)) throw new TypeError('container cwd must be a relative path');
    const normalizedCwd = posix.normalize(cwd);
    if (normalizedCwd === '..' || normalizedCwd.startsWith('../')) throw new TypeError('container cwd escapes workspace');
    if (!env || typeof env !== 'object' || Array.isArray(env) || Object.entries(env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string')) {
      throw new TypeError('env must be a string-valued environment object');
    }
    const workspacePath = await this.hostRuntime.getWorkspacePath({ workspaceId });
    const engineHome = await this.#engineHome(workspacePath);
    const cpuLimit = Number.isFinite(resourceLimits?.cpu) ? Math.min(this.cpuLimit, resourceLimits.cpu) : this.cpuLimit;
    const globalMemoryMb = memoryLimitMb(this.memoryLimit);
    const memoryMb = Number.isFinite(resourceLimits?.memoryMb) ? Math.max(1, Math.min(globalMemoryMb, resourceLimits.memoryMb)) : globalMemoryMb;
    const effectiveMemory = `${Math.max(1, Math.floor(memoryMb))}m`;
    const argsForEngine = [
      'run', '--rm', '--init',
      '--workdir', normalizedCwd === '.' ? '/workspace' : posix.join('/workspace', normalizedCwd),
      '--volume', `${workspacePath}:/workspace:rw`,
      '--cpus', String(cpuLimit),
      '--memory', effectiveMemory,
      '--pids-limit', String(this.pidsLimit),
      '--read-only',
      '--tmpfs', `/tmp:rw,nosuid,size=${this.tmpfsSize}`,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      `--network=${this.network}`,
    ];
    argsForEngine.push('--env', 'HOME=/tmp', '--env', 'TMPDIR=/tmp', '--env', 'XDG_CACHE_HOME=/tmp/.cache');
    if (this.engine === 'podman') argsForEngine.push('--userns=keep-id');
    else if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      argsForEngine.push('--user', `${process.getuid()}: ${process.getgid()}`.replace(' ', ''));
    }
    for (const [key, value] of Object.entries(env)) argsForEngine.push('--env', `${key}=${value}`);
    argsForEngine.push(this.image, command, ...args);
    return this.hostRuntime.execute({
      workspaceId,
      command: this.engine,
      args: argsForEngine,
      timeoutMs,
      cwd: '.',
      env: this.#engineEnv(engineHome),
    });
  }
}
