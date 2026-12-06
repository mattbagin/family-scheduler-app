import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Bootstrap } from '../../shared/src/index.ts';
import { buildApp } from '../src/app.ts';
import { all, get, openDb, run } from '../src/db.ts';
import { sessionFrom, setupFamily, type App } from './helpers.ts';

let app: App;
let db: ReturnType<typeof openDb>;
beforeEach(async () => {
  db = openDb(':memory:');
  app = await buildApp({ db });
});
afterEach(async () => {
  await app.close();
});

const login = (payload: object) => app.inject({ method: 'POST', url: '/api/login', payload });
const HOUR = 3600_000;

describe('kid with no PIN', () => {
  it('needs a parent PIN, and a wrong one counts toward that parent’s lockout', async () => {
    const { members: [alex, robin, kit] } = await setupFamily(app);
    const bare = await login({ memberId: kit.id });
    expect(bare.statusCode).toBe(400);
    expect(bare.json()).toMatchObject({ error: 'parent_pin', message: 'A parent needs to confirm with their PIN' });
    expect((await login({ memberId: kit.id, parentId: kit.id, pin: '1234' })).statusCode).toBe(400);

    const ok = await login({ memberId: kit.id, parentId: robin.id, pin: '1357' });
    expect(ok.json()).toMatchObject({ kind: 'member', memberId: kit.id, canEdit: false });

    for (let i = 0; i < 5; i++) expect((await login({ memberId: kit.id, parentId: alex.id, pin: '0000' })).statusCode).toBe(401);
    expect((await login({ memberId: alex.id, pin: '2468' })).statusCode).toBe(429);
    expect((await login({ memberId: kit.id, parentId: alex.id, pin: '2468' })).statusCode).toBe(429);
  });
});

describe('bootstrap', () => {
  it('hides daily statuses from signed-out devices', async () => {
    const { adult, members: [alex] } = await setupFamily(app);
    const status = { icon: '🏫', label: 'School', days: [0, 1, 2, 3, 4], start: '08:30', end: '15:00' };
    await app.inject({ method: 'PATCH', url: `/api/members/${alex.id}`, cookies: adult, payload: { statuses: [status] } });
    const out = (await app.inject({ url: '/api/bootstrap' })).json<Bootstrap>();
    expect(out.members).toHaveLength(3);
    expect(out.members.every((m) => m.statuses.length === 0)).toBe(true);
    const inn = (await app.inject({ url: '/api/bootstrap', cookies: adult })).json<Bootstrap>();
    expect(inn.members[0].statuses).toHaveLength(1);
  });
});

describe('session lifetime', () => {
  const setSeen = (ms: number) => run(db, 'UPDATE sessions SET last_seen_at = ?', ms);

  it('refuses a session idle for 91 days and deletes it', async () => {
    const { adult } = await setupFamily(app);
    setSeen(Date.now() - 91 * 24 * HOUR);
    expect((await app.inject({ url: '/api/members', cookies: adult })).statusCode).toBe(401);
    expect(get<{ n: number }>(db, 'SELECT count(*) AS n FROM sessions')!.n).toBe(0);
  });

  it('slides at most once an hour, re-setting the 90-day cookie', async () => {
    const { adult } = await setupFamily(app);
    const fresh = await app.inject({ url: '/api/members', cookies: adult });
    expect(fresh.cookies.find((c) => c.name === 'hb_session')).toBeUndefined();

    const old = Date.now() - 2 * HOUR;
    setSeen(old);
    const res = await app.inject({ url: '/api/members', cookies: adult });
    expect(res.statusCode).toBe(200);
    expect(res.cookies.find((c) => c.name === 'hb_session')).toMatchObject({ value: adult.hb_session, maxAge: 90 * 24 * 3600 });
    expect(get<{ t: number }>(db, 'SELECT last_seen_at AS t FROM sessions')!.t).toBeGreaterThan(old + HOUR);
  });

  it('deletes expired sessions at startup', async () => {
    await setupFamily(app);
    setSeen(Date.now() - 91 * 24 * HOUR);
    await buildApp({ db }).then((a) => a.close());
    expect(all(db, 'SELECT 1 FROM sessions')).toHaveLength(0);
  });
});

describe('sign out other devices', () => {
  it('keeps the caller, the hub and other people, and the kept push endpoint', async () => {
    const { adult, members: [alex, robin] } = await setupFamily(app);
    const phone = sessionFrom(await login({ memberId: alex.id, pin: '2468' }));
    const laptop = sessionFrom(await login({ memberId: alex.id, pin: '2468' }));
    const robinS = sessionFrom(await login({ memberId: robin.id, pin: '1357' }));
    const hub = sessionFrom(await login({ memberId: alex.id, pin: '2468', asHub: true }));
    const sub = (cookies: Record<string, string>, endpoint: string) => app.inject({
      method: 'POST', url: '/api/push/subscribe', cookies,
      payload: { endpoint, keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } },
    });
    expect((await sub(adult, 'http://localhost:9/a')).statusCode).toBe(201);
    await sub(phone, 'http://localhost:9/b');
    await sub(robinS, 'http://localhost:9/r');

    expect((await app.inject({ method: 'POST', url: '/api/logout-others', cookies: hub })).json()).toMatchObject({ error: 'hub' });

    const res = await app.inject({ method: 'POST', url: '/api/logout-others', cookies: adult, payload: { keepEndpoint: 'http://localhost:9/a' } });
    expect(res.json()).toEqual({ sessions: 2, pushes: 1 });
    const status = async (c: Record<string, string>) => (await app.inject({ url: '/api/members', cookies: c })).statusCode;
    expect([await status(adult), await status(phone), await status(laptop), await status(robinS), await status(hub)]).toEqual([200, 401, 401, 200, 200]);
    expect(all<{ endpoint: string }>(db, 'SELECT endpoint FROM push_subscriptions ORDER BY endpoint').map((r) => r.endpoint))
      .toEqual(['http://localhost:9/a', 'http://localhost:9/r']);
  });
});
