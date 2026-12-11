import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { sessionFrom, setupFamily } from './helpers.ts';

async function listen(webDist?: string) {
  const app = await buildApp({ db: openDb(':memory:'), webDist, pingMs: 20 });
  const { adult } = await setupFamily(app);
  const msgs: { type: string; build?: string }[] = [];
  const ws = await app.injectWS(
    '/api/live',
    { headers: { cookie: `hb_session=${adult.hb_session}` } },
    { onInit: (w) => w.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString()))) },
  );
  return { app, ws, msgs };
}

describe('live socket', () => {
  it('says hello with the build and then pings', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'hb-dist-'));
    writeFileSync(join(dist, 'index.html'), '<html></html>');
    const { app, ws, msgs } = await listen(dist);
    await new Promise((r) => setTimeout(r, 120));
    expect(msgs[0].type).toBe('hello');
    expect(msgs[0].build).toMatch(/^\d+(\.\d+)?$/);
    expect(msgs.some((m) => m.type === 'ping')).toBe(true);
    ws.terminate();
    await app.close();
  });

  it('reports build "dev" without a built web app', async () => {
    const { app, ws, msgs } = await listen();
    await new Promise((r) => setTimeout(r, 30));
    expect(msgs[0]).toEqual({ type: 'hello', build: 'dev' });
    ws.terminate();
    await app.close();
  });

  it('closes sockets whose session is gone with 4401 and sends them nothing more', async () => {
    const app = await buildApp({ db: openDb(':memory:'), pingMs: 150 });
    const { adult, members } = await setupFamily(app);
    const [alex, robin] = members;
    const login = async (m: { id: number }, pin: string) =>
      sessionFrom(await app.inject({ method: 'POST', url: '/api/login', payload: { memberId: m.id, pin } }));
    const alexPhone = await login(alex, '2468');
    const robinS = await login(robin, '1357');
    const open = async (c: { hb_session: string }) => {
      const msgs: string[] = [];
      const codes: number[] = [];
      const ws = await app.injectWS('/api/live', { headers: { cookie: `hb_session=${c.hb_session}` } }, {
        onInit: (w) => { w.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString()).type)); w.on('close', (code: number) => codes.push(code)); },
      });
      return { ws, msgs, codes };
    };
    const a = await open(adult), p = await open(alexPhone), r = await open(robinS);
    await new Promise((x) => setTimeout(x, 30));

    // logout-others kills the phone, logout kills Robin; Alex's own session lives on
    await app.inject({ method: 'POST', url: '/api/logout-others', cookies: adult });
    await app.inject({ method: 'POST', url: '/api/logout', cookies: robinS });
    for (const x of [a, p, r]) x.msgs.length = 0;
    await new Promise((x) => setTimeout(x, 300));

    expect(a.msgs).toContain('ping');
    expect(a.codes).toEqual([]);
    expect(p.msgs).toEqual([]);
    expect(p.codes).toEqual([4401]);
    expect(r.msgs).toEqual([]);
    expect(r.codes).toEqual([4401]);
    a.ws.terminate();
    await app.close();
  });
});
