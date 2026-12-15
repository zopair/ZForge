import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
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

// Overlapping saves must not contaminate each other's snapshots (CodeRabbit review on #59).

test('a queued save is not visible until its own write runs', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await registry.save(record('agent-one'));
    const pending = registry.save(record('agent-two'));
    assert.equal(registry.get('agent-two'), null);
    assert.deepEqual(registry.list().map(item => item.manifest.id), ['agent-one']);
    await pending;
    assert.equal(registry.get('agent-two').manifest.id, 'agent-two');
    const persisted = JSON.parse(await readFile(join(root, 'agents.json'), 'utf8')).map(item => item.manifest.id);
    assert.deepEqual(persisted, ['agent-one', 'agent-two']);
  });
});

test('overlapping failed saves restore the last committed record, not another failed snapshot', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await registry.save(record('agent-one', { status: 'proposed' }));
    await breakPersistence(root);
    const first = registry.save(record('agent-one', { status: 'active' }));
    const second = registry.save(record('agent-one', { status: 'archived' }));
    await assert.rejects(first);
    await assert.rejects(second);
    assert.equal(registry.get('agent-one').status, 'proposed');
    assert.deepEqual(registry.list().map(item => item.manifest.id), ['agent-one']);
  });
});

test('a queued save reserves its id until it settles', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    const pending = registry.save(record('agent-one'));
    assert.equal(registry.has('agent-one'), true);
    assert.equal(registry.get('agent-one'), null);
    await pending;
    assert.equal(registry.has('agent-one'), true);
    assert.equal(registry.get('agent-one').manifest.id, 'agent-one');
  });
});

test('a failed save releases its reservation', async () => {
  await withDataDir(async (root) => {
    const registry = await new LocalAgentRegistry({ dataDir: root }).initialize();
    await registry.save(record('agent-one'));
    await breakPersistence(root);
    await assert.rejects(registry.save(record('agent-two')));
    assert.equal(registry.has('agent-two'), false);
    assert.equal(registry.has('agent-one'), true);
  });
});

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
