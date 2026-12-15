import { mkdir, lstat, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';

export class LocalAgentRegistry {
  constructor({ dataDir } = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('dataDir is required');
    this.dataDir = resolve(dataDir);
    this.filePath = join(this.dataDir, 'agents.json');
    this.records = new Map();
    this.pending = new Map();
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    await mkdir(this.dataDir, { recursive: true });
    try {
      const info = await lstat(this.filePath);
      if (info.isSymbolicLink() || !info.isFile()) throw new Error('agent registry must be a regular file, not a symbolic link');
      const records = JSON.parse(await readFile(this.filePath, 'utf8'));
      if (!Array.isArray(records)) throw new Error('agent registry must contain an array');
      for (const record of records) {
        if (!record?.manifest?.id || typeof record.manifest.id !== 'string') throw new Error('agent registry contains an invalid record');
        this.records.set(record.manifest.id, record);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return this;
  }

  // True when the id is committed or has a queued save waiting behind the write
  // queue. Callers that must not create a duplicate use this instead of get(),
  // which only reports committed records.
  has(id) {
    return this.records.has(id) || this.pending.has(id);
  }

  get(id) {
    const record = this.records.get(id);
    return record ? structuredClone(record) : null;
  }

  list() {
    return [...this.records.values()].map(record => structuredClone(record));
  }

  async save(record) {
    const id = record?.manifest?.id;
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('agent record requires manifest.id');
    const snapshot = structuredClone(record);
    this.pending.set(id, (this.pending.get(id) ?? 0) + 1);
    // Staging, persistence and rollback run inside the queue, so each persisted
    // snapshot is built from committed state plus this save's own update. A record
    // another save has staged but not yet persisted can never reach the file, and a
    // rollback restores the last committed record rather than a pending one.
    const write = this.writeQueue.then(async () => {
      const hadPrevious = this.records.has(id);
      const previous = this.records.get(id);
      this.records.set(id, snapshot);
      const temporary = `${this.filePath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(this.list(), null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await rename(temporary, this.filePath);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        if (hadPrevious) this.records.set(id, previous);
        else this.records.delete(id);
        throw error;
      }
      return this.get(id);
    });
    // The queue must survive a failed write: chain a settled promise, not the
    // rejection, so one failure does not disable persistence for the process.
    this.writeQueue = write.then(() => undefined, () => undefined);
    try {
      return await write;
    } finally {
      const remaining = (this.pending.get(id) ?? 1) - 1;
      if (remaining > 0) this.pending.set(id, remaining);
      else this.pending.delete(id);
    }
  }
}
