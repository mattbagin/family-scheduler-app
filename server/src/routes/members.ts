import type { FastifyInstance, FastifyReply } from 'fastify';
import { hhmmToMin, ymd, type Bootstrap, type DailyStatus, type LoginBody, type LogoutOthers } from '../../../shared/src/index.ts';
import {
  createSession, hashPin, loadAuth, requireAuth, requireEditor, SESSION_COOKIE, SESSION_DAYS, sessionInfo, UNLOCK_MS, verifyPin,
} from '../auth.ts';
import type { Ctx } from '../context.ts';
import { get, getSetting, run, setSetting, tx } from '../db.ts';
import { badRequest, HttpError, idParam, parseBody, parsePatch, v } from '../http.ts';
import { isHhmm } from '../nudges/nudger.ts';
import { getMemberRow, listMembers, toMember } from '../repo.ts';
import { seedSample } from '../seed.ts';

const statuses = (x: unknown, f: string): DailyStatus[] => {
  if (!Array.isArray(x) || x.length > 6) throw badRequest(`${f}: must be a list of up to 6 statuses`);
  return x.map((s, i) => {
    const at = `${f}.${i}`;
    const p = parseBody({ icon: v.text(16), label: v.text(40) }, { icon: s?.icon, label: s?.label });
    const days = s?.days;
    if (!Array.isArray(days) || !days.length || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      throw badRequest(`${at}.days: pick at least one weekday`);
    }
    if (!isHhmm(s.start) || !isHhmm(s.end)) throw badRequest(`${at}: times must look like 08:30`);
    if (hhmmToMin(s.end) <= hhmmToMin(s.start)) throw badRequest(`${at}.end: must be after the start time`);
    const color = s.color == null ? {} : { color: v.color(s.color, `${at}.color`) };
    return { ...p, ...color, days: [...new Set(days as number[])].sort((a, b) => a - b), start: s.start, end: s.end };
  });
};

export const memberSchema = {
  name: v.text(40),
  role: v.oneOf('adult', 'kid'),
  color: v.color,
  avatar: v.text(16),
  pin: v.pin,
  statuses,
};

const setCookie = (reply: FastifyReply, token: string) =>
  reply.setCookie(SESSION_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 60 * 60 * 24 * SESSION_DAYS });

export function memberRoutes(app: FastifyInstance, { db, changed }: Ctx) {
  const memberCount = () => get<{ n: number }>(db, 'SELECT count(*) AS n FROM members')!.n;
  const adultsWithPin = (exceptId = 0) =>
    get<{ n: number }>(db, "SELECT count(*) AS n FROM members WHERE role = 'adult' AND pin_hash IS NOT NULL AND id != ?", exceptId)!.n;

  app.get('/api/bootstrap', async (req): Promise<Bootstrap> => ({
    needsSetup: memberCount() === 0,
    familyName: getSetting(db, 'familyName', 'Our family'),
    session: req.auth ? sessionInfo(req.auth) : null,
    // Signed-out devices need names, faces and colours for the sign-in screen, but not statuses.
    members: req.auth ? listMembers(db) : listMembers(db).map((m) => ({ ...m, statuses: [] })),
  }));

  // First run: create the family (or load the sample family) and sign in as the first parent.
  app.post('/api/setup', async (req, reply) => {
    if (memberCount() > 0) throw new HttpError(409, 'already_set_up', 'This home is already set up');
    const b = (req.body ?? {}) as { familyName?: unknown; members?: unknown; sample?: unknown };
    let firstAdult = 0;
    if (b.sample === true) {
      firstAdult = seedSample(db, ymd(new Date())).adultIds[0];
    } else {
      const familyName = v.text(60)(b.familyName, 'familyName');
      if (!Array.isArray(b.members) || !b.members.length) throw badRequest('members: add at least one family member');
      const members = b.members.map((m) => parseBody(memberSchema, m, ['pin', 'statuses']));
      if (!members.some((m) => m.role === 'adult' && m.pin)) throw badRequest('members: at least one parent needs a PIN');
      tx(db, () => {
        setSetting(db, 'familyName', familyName);
        members.forEach((m, i) => {
          const { id } = run(
            db, 'INSERT INTO members (name, role, color, avatar, pin_hash, sort) VALUES (?, ?, ?, ?, ?, ?)',
            m.name, m.role, m.color, m.avatar, m.pin ? hashPin(m.pin) : null, i,
          );
          if (!firstAdult && m.role === 'adult' && m.pin) firstAdult = id;
        });
      });
    }
    setCookie(reply, createSession(db, 'member', firstAdult));
    changed('members', 'settings');
    return { ok: true };
  });

  app.post('/api/login', async (req, reply) => {
    const b = (req.body ?? {}) as LoginBody;
    const row = getMemberRow(db, v.int(1)(b.memberId, 'memberId'));
    const asHub = b.asHub === true;
    if (asHub && row.role !== 'adult') throw badRequest('Only a parent can set up the family hub');
    if (row.role === 'adult' || row.pin_hash) verifyPin(db, row, b.pin);
    else {
      // A kid with no PIN: a parent confirms once, with their own PIN.
      if (b.parentId == null || b.pin == null) throw new HttpError(400, 'parent_pin', 'A parent needs to confirm with their PIN');
      const parent = getMemberRow(db, v.int(1)(b.parentId, 'parentId'));
      if (parent.role !== 'adult') throw badRequest('parentId: must be a parent');
      verifyPin(db, parent, b.pin);
    }
    const token = createSession(db, asHub ? 'hub' : 'member', asHub ? null : row.id);
    setCookie(reply, token);
    return sessionInfo(loadAuth(db, token)!);
  });

  app.post('/api/logout', async (req, reply) => {
    if (req.auth) run(db, 'DELETE FROM sessions WHERE token = ?', req.auth.token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.status(204).send();
  });

  // Sign out this person's other devices; push subscriptions go too, except this device's.
  app.post('/api/logout-others', async (req): Promise<LogoutOthers> => {
    const a = requireAuth(req);
    if (a.kind !== 'member' || !a.member) throw new HttpError(400, 'hub', 'The hub has no other devices to sign out');
    const keep = (req.body as { keepEndpoint?: unknown } | null)?.keepEndpoint;
    if (keep != null && typeof keep !== 'string') throw badRequest('keepEndpoint: must be text');
    const sessions = run(db, "DELETE FROM sessions WHERE member_id = ? AND kind = 'member' AND token != ?", a.member.id, a.token).changes;
    const pushes = run(db, 'DELETE FROM push_subscriptions WHERE member_id = ? AND endpoint != ?', a.member.id, keep ?? '').changes;
    if (pushes) changed('nudges');
    return { sessions, pushes };
  });

  // A parent's PIN unlocks editing on the hub (or a kid's device) for a few minutes.
  app.post('/api/unlock', async (req) => {
    const a = requireAuth(req);
    const b = (req.body ?? {}) as { memberId?: unknown; pin?: unknown };
    const row = getMemberRow(db, v.int(1)(b.memberId, 'memberId'));
    if (row.role !== 'adult') throw badRequest('Only a parent can unlock editing');
    verifyPin(db, row, b.pin);
    run(db, 'UPDATE sessions SET elevated_until = ?, elevated_by = ? WHERE token = ?', Date.now() + UNLOCK_MS, row.id, a.token);
    return sessionInfo(loadAuth(db, a.token)!);
  });

  app.post('/api/lock', async (req) => {
    const a = requireAuth(req);
    run(db, 'UPDATE sessions SET elevated_until = NULL, elevated_by = NULL WHERE token = ?', a.token);
    return sessionInfo(loadAuth(db, a.token)!);
  });

  app.get('/api/members', async (req) => {
    requireAuth(req);
    return listMembers(db);
  });

  app.post('/api/members', async (req, reply) => {
    requireEditor(req);
    const m = parseBody(memberSchema, req.body, ['pin', 'statuses']);
    if (m.role === 'adult' && !m.pin) throw badRequest('pin: parents need a PIN');
    const sort = get<{ n: number }>(db, 'SELECT coalesce(max(sort), -1) + 1 AS n FROM members')!.n;
    const { id } = run(
      db, 'INSERT INTO members (name, role, color, avatar, pin_hash, sort, statuses) VALUES (?, ?, ?, ?, ?, ?, ?)',
      m.name, m.role, m.color, m.avatar, m.pin ? hashPin(m.pin) : null, sort, JSON.stringify(m.statuses ?? []),
    );
    changed('members');
    return reply.status(201).send(toMember(getMemberRow(db, id)));
  });

  app.patch('/api/members/:id', async (req) => {
    requireEditor(req);
    const row = getMemberRow(db, idParam(req.params));
    const p = parsePatch({ ...memberSchema, pin: (x: unknown, f: string) => (x === null ? null : v.pin(x, f)), sort: v.int(0, 1000) }, req.body);
    const role = p.role ?? row.role;
    const pinHash = p.pin === undefined ? row.pin_hash : p.pin === null ? null : hashPin(p.pin);
    if (role === 'adult' && !pinHash) throw badRequest('pin: parents need a PIN');
    if (row.role === 'adult' && (role !== 'adult' || !pinHash) && adultsWithPin(row.id) === 0) {
      throw badRequest('At least one parent with a PIN is needed');
    }
    run(
      db, 'UPDATE members SET name = ?, role = ?, color = ?, avatar = ?, pin_hash = ?, sort = ?, statuses = ? WHERE id = ?',
      p.name ?? row.name, role, p.color ?? row.color, p.avatar ?? row.avatar, pinHash, p.sort ?? row.sort,
      p.statuses ? JSON.stringify(p.statuses) : row.statuses, row.id,
    );
    changed('members');
    return toMember(getMemberRow(db, row.id));
  });

  app.delete('/api/members/:id', async (req, reply) => {
    requireEditor(req);
    const row = getMemberRow(db, idParam(req.params));
    if (row.role === 'adult' && adultsWithPin(row.id) === 0) throw badRequest('At least one parent with a PIN is needed');
    tx(db, () => {
      // Their own chores go with them; shared ones stay with the others (rather than turning into family jobs).
      run(db, `DELETE FROM chores WHERE id IN (SELECT chore_id FROM chore_members GROUP BY chore_id HAVING count(*) = 1 AND max(member_id) = ?)`, row.id);
      run(db, 'DELETE FROM members WHERE id = ?', row.id);
    });
    changed('members', 'events', 'plans', 'chores', 'todos');
    return reply.status(204).send();
  });

  app.get('/api/settings', async (req) => {
    requireAuth(req);
    return { familyName: getSetting(db, 'familyName', 'Our family') };
  });

  app.patch('/api/settings', async (req) => {
    requireEditor(req);
    const p = parsePatch({ familyName: v.text(60) }, req.body);
    if (p.familyName) setSetting(db, 'familyName', p.familyName);
    changed('settings');
    return { familyName: getSetting(db, 'familyName', 'Our family') };
  });
}
