import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import { LocalExecutionRuntime } from '../src/runtime/local-execution-runtime.js';
import { ContainerExecutionRuntime } from '../src/runtime/container-execution-runtime.js';

test('local runtime exposes a real workspace path and exact binary file bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zforge-buffer-'));
  try {
    const runtime = await new LocalExecutionRuntime({ rootDir: root }).initialize();
    await runtime.createWorkspace({ id: 'ws-bin' });
    const path = await runtime.getWorkspacePath({ workspaceId: 'ws-bin' });
    await writeFile(join(path, 'app.bin'), Buffer.from([0, 1, 2, 127, 128, 254, 255]));
    const buffer = await runtime.readBuffer({ workspaceId: 'ws-bin', path: 'app.bin' });
    assert.equal(path, join(root, 'ws-bin'));
    assert.deepEqual(buffer, Buffer.from([0, 1, 2, 127, 128, 254, 255]));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('container runtime invokes podman with bounded resources and workspace-only mount', async () => {
  let invocation;
  const hostRuntime = {
    getWorkspacePath: async () => '/tmp/zforge-workspaces/ws-1',
    execute: async input => { invocation = input; return { exitCode: 0, stdout: 'container-ok', stderr: '' }; },
  };
  const runtime = new ContainerExecutionRuntime({ hostRuntime, engine: 'podman', image: 'node:24-bookworm-slim', network: 'bridge', cpuLimit: 2, memoryLimit: '4g', pidsLimit: 128 });
  const result = await runtime.execute({ workspaceId: 'ws-1', command: 'node', args: ['--version'], cwd: '.', timeoutMs: 30000 });
  assert.equal(result.stdout, 'container-ok');
  assert.equal(invocation.command, 'podman');
  assert.ok(invocation.args.includes('--read-only'));
  assert.ok(invocation.args.includes('HOME=/tmp'));
  assert.ok(invocation.args.includes('TMPDIR=/tmp'));
  assert.ok(invocation.args.includes('--cap-drop=ALL'));
  assert.ok(invocation.args.includes('--network=bridge'));
  assert.ok(invocation.args.includes('/tmp/zforge-workspaces/ws-1:/workspace:rw'));
  assert.deepEqual(invocation.args.slice(-2), ['node', '--version']);
});

test('container runtime rejects unsupported engines and workspace cwd traversal', async () => {
  const hostRuntime = { getWorkspacePath: async () => '/tmp/ws', execute: async () => ({ exitCode: 0 }) };
  assert.throws(() => new ContainerExecutionRuntime({ hostRuntime, engine: 'bash' }), /podman or docker/i);
  const runtime = new ContainerExecutionRuntime({ hostRuntime });
  await assert.rejects(() => runtime.execute({ workspaceId: 'ws-1', command: 'node', cwd: '../outside' }), /escapes workspace/i);
});

test('container runtime applies per-agent CPU and memory ceilings below global defaults', async () => {
  let invocation;
  const hostRuntime = {
    getWorkspacePath: async () => '/tmp/workspaces/ws-limits',
    execute: async input => { invocation = input; return { exitCode: 0 }; },
  };
  const runtime = new ContainerExecutionRuntime({ hostRuntime, cpuLimit: 4, memoryLimit: '8g' });
  await runtime.execute({ workspaceId: 'ws-limits', command: 'node', args: ['--version'], resourceLimits: { cpu: 0.5, memoryMb: 512 } });


  const args = invocation.args;
  assert.equal(args[args.indexOf('--cpus') + 1], '0.5');
  assert.equal(args[args.indexOf('--memory') + 1], '512m');
});

test('container engine runs with a host-owned home and temp directory, never the workspace', async () => {
  let invocation;
  const workspacePath = '/tmp/zforge-workspaces/ws-engine';
  const hostRuntime = {
    getWorkspacePath: async () => workspacePath,
    execute: async input => { invocation = input; return { exitCode: 0 }; },
  };
  const runtime = new ContainerExecutionRuntime({ hostRuntime });
  try {
    await runtime.execute({ workspaceId: 'ws-engine', command: 'node', args: ['--version'] });
    const env = invocation.env;
    assert.ok(env && typeof env === 'object', 'the engine must be launched with an explicit environment');
    for (const key of ['HOME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']) {
      assert.ok(isAbsolute(env[key]), `${key} must be an absolute path`);
      assert.notEqual(env[key], workspacePath, `${key} must not be the workspace`);
      assert.ok(!env[key].startsWith(workspacePath + sep), `${key} must not be inside the workspace`);
    }
    for (const entry of env.PATH.split(delimiter)) {
      assert.ok(isAbsolute(entry), 'PATH entries must be absolute so the workspace cannot shadow the engine');
    }
  } finally {
    await runtime.close();
  }
});

test('container runtime refuses an engine home inside the workspace', async () => {
  const workspacePath = await mkdtemp(join(tmpdir(), 'zforge-ws-home-'));
  const engineHomeDir = join(workspacePath, 'engine-home');
  const hostRuntime = { getWorkspacePath: async () => workspacePath, execute: async () => ({ exitCode: 0 }) };
  const runtime = new ContainerExecutionRuntime({ hostRuntime, engineHomeDir });
  try {
    await assert.rejects(() => runtime.execute({ workspaceId: 'ws-home', command: 'node' }), /outside the workspace/i);
    await assert.rejects(() => stat(engineHomeDir), { code: 'ENOENT' }, 'a rejected engine home must not be created');
  } finally {
    await runtime.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});

test('container runtime refuses an engine home that resolves into the workspace through a symlink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zforge-ws-alias-'));
  const workspacePath = join(root, 'ws');
  await mkdir(workspacePath, { recursive: true });
  const aliasPath = join(root, 'alias');
  await symlink(workspacePath, aliasPath, 'dir');
  const hostRuntime = { getWorkspacePath: async () => workspacePath, execute: async () => ({ exitCode: 0 }) };
  const runtime = new ContainerExecutionRuntime({ hostRuntime, engineHomeDir: aliasPath });
  try {
    await assert.rejects(() => runtime.execute({ workspaceId: 'ws-alias', command: 'node' }), /outside the workspace/i);
    await assert.rejects(() => stat(join(workspacePath, 'engine-home')), { code: 'ENOENT' }, 'nothing may be created inside the workspace');
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('container runtime shares one engine home across concurrent first executions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zforge-engine-race-'));
  const workspacePath = join(root, 'ws');
  const engineTmp = join(root, 'tmp');
  await mkdir(workspacePath, { recursive: true });
  await mkdir(engineTmp, { recursive: true });
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = engineTmp;
  const homes = [];
  const hostRuntime = {
    getWorkspacePath: async () => workspacePath,
    execute: async input => {
      homes.push(input.env.HOME);
      await new Promise(resolve => setTimeout(resolve, 10));
      return { exitCode: 0 };
    },
  };
  const runtime = new ContainerExecutionRuntime({ hostRuntime });
  try {
    await Promise.all([
      runtime.execute({ workspaceId: 'ws-a', command: 'node' }),
      runtime.execute({ workspaceId: 'ws-b', command: 'node' }),
    ]);
    assert.equal(homes.length, 2);
    const created = (await readdir(engineTmp)).filter(name => name.startsWith('zforge-engine-home-'));
    assert.equal(created.length, 1, 'concurrent executions must create exactly one engine home');
    assert.equal(homes[0], homes[1], 'concurrent executions must share one engine home');
    await runtime.close();
    assert.deepEqual(await readdir(engineTmp), [], 'close must remove the engine home it created');
  } finally {
    process.env.TMPDIR = previousTmp;
    await rm(root, { recursive: true, force: true });
  }
});
