// Fixes for the v0.5.0 UAT adversarial findings: client errors are 4xx (not 500), text fields have
// length limits, and only loopback-addressed, same-site requests can reach the API. Fictional data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../server/db';
import { createApp } from '../server/app';
import { ensureReferenceData } from '../server/seed';
import { MAX_LONG_TEXT, MAX_SHORT_TEXT } from '../server/http';

let api: ReturnType<typeof request>;
beforeAll(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-hardening-'));
  const db = openDb(':memory:');
  ensureReferenceData(db);
  const app = createApp({ db, uploadsDir: path.join(tmp, 'uploads'), outboxDir: path.join(tmp, 'outbox') });
  api = request(app) as unknown as ReturnType<typeof request>;
});

describe('client errors return 4xx with a clean message', () => {
  it('malformed JSON is 400', async () => {
    const r = await api.post('/api/areas').set('content-type', 'application/json').send('{"name": "Broken');
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('Request body is not valid JSON');
  });

  it('a body over 1 MB is 413', async () => {
    const r = await api.post('/api/areas').set('content-type', 'application/json').send(JSON.stringify({ name: 'x', notes: 'y'.repeat(1_100_000) }));
    expect(r.status).toBe(413);
    expect(r.body.error).toMatch(/too large/);
  });

  it('uploading two files is 400', async () => {
    const r = await api.post('/api/documents')
      .attach('file', Buffer.from('%PDF-1.4 a'), 'a.pdf')
      .attach('file', Buffer.from('%PDF-1.4 b'), 'b.pdf');
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/exactly one file/);
  });

  it('a file in an unexpected field is 400', async () => {
    const r = await api.post('/api/documents').attach('other', Buffer.from('%PDF-1.4'), 'a.pdf');
    expect(r.status).toBe(400);
  });
});

describe('text length limits', () => {
  it('rejects a 500 KB area name and stores nothing', async () => {
    const before = (await api.get('/api/core')).body.areas.length;
    const r = await api.post('/api/areas').send({ name: 'A'.repeat(500_000) });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/name is too long/);
    expect((await api.get('/api/core')).body.areas.length).toBe(before);
  });

  it(`accepts names up to ${MAX_SHORT_TEXT} characters, including Welsh and emoji`, async () => {
    const name = ('Llanfair Ŵ ŵ ŷ â ô 🏠 ').padEnd(MAX_SHORT_TEXT, 'x');
    const r = await api.post('/api/areas').send({ name });
    expect(r.status).toBeLessThan(300);
    const stored = (await api.get('/api/core')).body.areas.find((a: { name: string }) => a.name === name);
    expect(stored).toBeTruthy();
    expect((await api.post('/api/areas').send({ name: name + 'y' })).status).toBe(400);
  });

  it(`allows long notes up to ${MAX_LONG_TEXT} characters`, async () => {
    expect((await api.post('/api/areas').send({ name: 'Notes test', notes: 'n'.repeat(MAX_LONG_TEXT) })).status).toBeLessThan(300);
    expect((await api.post('/api/areas').send({ name: 'Notes test 2', notes: 'n'.repeat(MAX_LONG_TEXT + 1) })).status).toBe(400);
  });

  it('limits multipart text fields and file names on upload', async () => {
    const r = await api.post('/api/documents').field('display_name', 'd'.repeat(MAX_SHORT_TEXT + 1)).attach('file', Buffer.from('%PDF-1.4'), 'ok.pdf');
    expect(r.status).toBe(400);
    const r2 = await api.post('/api/documents').attach('file', Buffer.from('%PDF-1.4'), 'f'.repeat(300) + '.pdf');
    expect(r2.status).toBe(400);
  });
});

describe('settings and warning-day bounds (UAT F5, F6)', () => {
  it('refuses blank or junk reminder thresholds instead of storing 0', async () => {
    const before = (await api.get('/api/settings')).body.reminder_thresholds;
    for (const bad of ['', '   ', ' ,, ', '30,abc', '-1', '400', '7.5']) {
      const r = await api.put('/api/settings').send({ reminder_thresholds: bad });
      expect(r.status, `thresholds ${JSON.stringify(bad)}`).toBe(400);
    }
    expect((await api.get('/api/settings')).body.reminder_thresholds).toBe(before);
  });

  it('normalises valid thresholds (dedupe, largest first)', async () => {
    const r = await api.put('/api/settings').send({ reminder_thresholds: ' 7, 30,14 ,30' });
    expect(r.status).toBe(200);
    expect(r.body.reminder_thresholds).toBe('30,14,7');
  });

  it('refuses blank, null or out-of-range default warning days', async () => {
    for (const bad of ['', null, '  ', 'x', -1, 366, 1e9, 2.5]) {
      expect((await api.put('/api/settings').send({ warning_days: bad })).status, `warning_days ${JSON.stringify(bad)}`).toBe(400);
    }
    expect((await api.put('/api/settings').send({ warning_days: 45 })).body.warning_days).toBe('45');
  });

  it('caps compliance type warning days at 365', async () => {
    expect((await api.post('/api/types').send({ code: 'BIGWARN', name: 'Huge warning', warning_days: 1_000_000_000 })).status).toBe(400);
    expect((await api.post('/api/types').send({ code: 'OKWARN', name: 'Year warning', warning_days: 365 })).status).toBeLessThan(300);
  });
});

describe('local-only request guard', () => {
  it('refuses a request whose Host is not loopback (DNS rebinding)', async () => {
    const r = await api.get('/api/status').set('Host', 'attacker.example:3001');
    expect(r.status).toBe(403);
  });

  it('accepts localhost and 127.0.0.1 hosts', async () => {
    expect((await api.get('/api/status').set('Host', 'localhost:3001')).status).toBe(200);
    expect((await api.get('/api/status').set('Host', '127.0.0.1:3001')).status).toBe(200);
  });

  it('refuses state changes from another web origin, allows the app itself', async () => {
    expect((await api.post('/api/areas').set('Origin', 'https://attacker.example').send({ name: 'CSRF' })).status).toBe(403);
    expect((await api.post('/api/areas').set('Origin', 'null').send({ name: 'CSRF null' })).status).toBe(403);
    expect((await api.post('/api/areas').set('Sec-Fetch-Site', 'cross-site').send({ name: 'CSRF fetch' })).status).toBe(403);
    expect((await api.post('/api/areas').set('Origin', 'http://127.0.0.1:3001').send({ name: 'Same origin area' })).status).toBeLessThan(300);
    expect((await api.post('/api/areas').set('Origin', 'http://localhost:5173').send({ name: 'Dev server area' })).status).toBeLessThan(300);
    const names = (await api.get('/api/core')).body.areas.map((a: { name: string }) => a.name);
    expect(names).not.toContain('CSRF');
    expect(names).toContain('Same origin area');
  });

  it('refuses a cross-site multipart upload (a simple request a page could send)', async () => {
    const r = await api.post('/api/documents').set('Origin', 'https://attacker.example').attach('file', Buffer.from('%PDF-1.4'), 'x.pdf');
    expect(r.status).toBe(403);
  });
});
