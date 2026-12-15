import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAgentRegistry } from '../src/runtime/local-agent-registry.js';

async function withDataDir(run) {
  const root = await mkdtemp(join(tmpdir(), 'zforge-agent-registry-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function record(id, extra = {}) {
  return { manifest: { id, mission: 'test agent' }, ...extra };
}

// Replacing the registry file with a directory makes the atomic rename fail on
// every platform this suite runs on, without stubbing the filesystem.
async function breakPersistence(dataDir) {
  await rm(join(dataDir, 'agents.json'), { force: true });
  await mkdir(join(dataDir, 'agents.json'));
}

async function repairPersistence(dataDir) {
  await rm(join(dataDir, 'agents.json'), { recursive: true, force: true });
}

test('a failed write rejects only that save and leaves the registry truthful', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await registry.save(record('agent-one'));
    await breakPersistence(root);
    await assert.rejects(registry.save(record('agent-two')));
    assert.equal(registry.get('agent-two'), null);
    assert.deepEqual(registry.list().map(item => item.manifest.id), ['agent-one']);
    assert.deepEqual((await readdir(root)).filter(name => name.endsWith('.tmp')), []);
  });
});

test('a failed write restores the previous version of the same record', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await registry.save(record('agent-one', { status: 'proposed' }));
    await breakPersistence(root);
    await assert.rejects(registry.save(record('agent-one', { status: 'active' })));
    assert.equal(registry.get('agent-one').status, 'proposed');
  });
});

test('a save after a failed write persists normally', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await registry.save(record('agent-one'));
    await breakPersistence(root);
    await assert.rejects(registry.save(record('agent-two')));
    await repairPersistence(root);
    await registry.save(record('agent-three'));
    const reopened = await new LocalAgentRegistry({ dataDir: root }).initialize();
    assert.deepEqual(reopened.list().map(item => item.manifest.id).sort(), ['agent-one', 'agent-three']);
  });
});

// Guard coverage for the registry's own contract (issue #53).

test('the registry requires a data directory', () => {
  assert.throws(() => new LocalAgentRegistry(), { name: 'TypeError' });
  assert.throws(() => new LocalAgentRegistry({ dataDir: '   ' }), { name: 'TypeError' });
});

test('initialize creates the data directory and tolerates a missing registry file', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: join(root, 'nested', 'data') }).initialize();
    assert.deepEqual(registry.list(), []);
    assert.equal(registry.get('agent-one'), null);
  });
});

test('initialize rejects a registry file that is not an array', async () => {
  await withDataDir(async (root) => {
    await writeFile(join(root, 'agents.json'), JSON.stringify({ records: [] }), 'utf8');
    await assert.rejects(new LocalAgentRegistry({ dataDir: root }).initialize(), /must contain an array/);
  });
});

test('initialize rejects a record without a manifest id', async () => {
  await withDataDir(async (root) => {
    await writeFile(join(root, 'agents.json'), JSON.stringify([{ manifest: {} }]), 'utf8');
    await assert.rejects(new LocalAgentRegistry({ dataDir: root }).initialize(), /invalid record/);
  });
});

test('initialize rejects a symbolic link registry file', async () => {
  await withDataDir(async (root) => {
    const target = join(root, 'target.json');
    await writeFile(target, '[]', 'utf8');
    await symlink(target, join(root, 'agents.json'));
    await assert.rejects(new LocalAgentRegistry({ dataDir: root }).initialize(), /regular file/);
  });
});

test('save requires a manifest id', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await assert.rejects(registry.save({ manifest: {} }), { name: 'TypeError' });
  });
});

test('records round-trip and survive a fresh initialize', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await registry.save(record('agent-one'));
    await registry.save(record('agent-two', { status: 'proposed' }));
    const reopened = await new LocalAgentRegistry({ dataDir: root }).initialize();
    assert.deepEqual(reopened.list().map(item => item.manifest.id).sort(), ['agent-one', 'agent-two']);
    assert.equal(reopened.get('agent-two').status, 'proposed');
    const stored = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8'));
    assert.equal(stored.length, 2);
  });
});

test('get and list return detached copies', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await registry.save(record('agent-one', { status: 'proposed' }));
    registry.get('agent-one').status = 'tampered';
    registry.list()[0].manifest.id = 'tampered';
    assert.equal(registry.get('agent-one').status, 'proposed');
    assert.equal(registry.list()[0].manifest.id, 'agent-one');
  });
});
