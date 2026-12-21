import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDatabase } from '../src/storage/database.js';
import { migrateProject } from '../src/storage/schema.js';
import { lookupEvent, rememberEvent } from '../src/memory/event-receipts.js';
import { listMemories, remember, updateMemoryStatus } from '../src/memory/memory-service.js';

it('recovers a lost receipt across restart beyond the first page, preserving lifecycle and provider isolation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-events-'));
  const file = join(dir, 'project.db');
  let db = openDatabase(file);
  try {
    migrateProject(db);
    const event = {type:'decision' as const, sourceKind:'delivery', title:'Choose transport', content:'Use MQTT', externalEventId:'event-1'};
    const save = (input = event) => rememberEvent(db, input, () => remember(db, input));
    const first = save();
    db.transaction(() => {
      for (let i=0; i<205; i++) remember(db, {...event, title:'Other ' + i});
    })();
    db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run('2000-01-01', first.id);
    db.close();
    db = openDatabase(file);
    migrateProject(db);
    expect(listMemories(db, 'active', 200, 'include', 200)).toHaveLength(6);
    expect(lookupEvent(db, 'delivery', 'event-1')).toMatchObject({found:true, memoryId:first.id});
    expect(lookupEvent(db, 'other', 'event-1')).toEqual({found:false, complete:true});
    expect(save({...event, sourceKind:'other'}).id).not.toBe(first.id);
    updateMemoryStatus(db, first.id, 'deleted');
    expect(save()).toMatchObject({id:first.id, status:'deleted'});
    expect(() => save({...event, content:'Changed'})).toThrow(/different payload/);
    expect(() => rememberEvent(db, {...event, externalEventId:'rollback'}, () => {
      remember(db, event);
      throw new Error('abort');
    })).toThrow('abort');
    expect(lookupEvent(db, 'delivery', 'rollback').found).toBe(false);
    expect(db.prepare('SELECT COUNT(*) FROM memory_sources').pluck().get()).toBe(207);
  } finally {
    if (db.open) db.close();
    await rm(dir, {recursive:true, force:true});
  }
});
