import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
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
