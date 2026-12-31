// test/unit/store-rooms.test.js — COMBAIN v2: юнит-тесты комнат, приглашений и GDPR (issue #38)
// Покрытие: дедуп direct-пар (pairKey), валидация групп, членство/выход,
// unread-счётчики, RoomInvite (границы и идемпотентность), soft-delete пользователя.
// Запуск: npm run test:unit  (изолированная tmp-БД)
'use strict';

process.env.DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'combain-unit-rooms-'));
process.env.JWT_SECRET = 'unit-test-secret';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { db, cuid } = require('../../src/db');
const store = require('../../src/services/store');
const { AppError } = require('../../src/utils/errors');

function seedUser(name) {
  const id = cuid();
  const ts = new Date().toISOString();
  db.prepare(`INSERT INTO User (id,username,passwordHash,displayName,balance,status,createdAt,updatedAt)
              VALUES (?,?,?,?,0,'offline',?,?)`).run(id, name, 'x', name, ts, ts);
  return id;
}
const [alice, bob, carol] = ['alice', 'bob', 'carol'].map(seedUser);

test('createRoom direct: два участника, дедуп пары в обе стороны (pairKey)', () => {
  const ab = store.createRoom(alice, { type: 'direct', participantIds: [bob] });
  const ba = store.createRoom(bob, { type: 'direct', participantIds: [alice] });
  assert.equal(ba.id, ab.id, 'пара alice:bob и bob:alice — одна и та же комната');
  assert.deepEqual(ab.participantIds.sort(), [alice, bob].sort());
  const row = db.prepare('SELECT pairKey FROM Room WHERE id = ?').get(ab.id);
  assert.equal(row.pairKey, [alice, bob].sort().join(':'), 'pairKey — отсортированная пара через «:»');
});

test('createRoom direct: без второго участника → 400', () => {
  assert.throws(() => store.createRoom(alice, { type: 'direct', participantIds: [] }), (e) => {
    assert.equal(e.status, 400);
    assert.equal(e.code, 'VALIDATION_ERROR');
    return true;
  });
});

test('createRoom: неизвестный тип → 400', () => {
  assert.throws(() => store.createRoom(alice, { type: 'channel' }), (e) => e.status === 400);
});

test('createRoom group: имя обязательно, создатель — owner, дубли участников схлопываются', () => {
  assert.throws(() => store.createRoom(alice, { type: 'group', name: '   ', participantIds: [] }), (e) => e.status === 400);
  const g = store.createRoom(alice, { type: 'group', name: 'команда', participantIds: [bob, bob, alice] });
  assert.equal(g.type, 'group');
  assert.equal(g.name, 'команда');
  const roles = Object.fromEntries(g.participants.map((p) => [p.userId, p.role]));
  assert.equal(roles[alice], 'owner', 'создатель — owner');
  assert.equal(roles[bob], 'member');
  const cnt = db.prepare('SELECT COUNT(*) AS c FROM RoomMember WHERE roomId = ? AND leftAt IS NULL').get(g.id);
  assert.equal(cnt.c, 2, 'дубли participantIds не создают дублей членства');
});

test('requireMember: не-участник и вышедший — 403; вернувшийся (leftAt=NULL) — ок', () => {
  const g = store.createRoom(alice, { type: 'group', name: 'members', participantIds: [bob] });
  assert.ok(store.requireMember(g.id, alice));
  assert.throws(() => store.requireMember(g.id, carol), (e) => e.status === 403);
  db.prepare('UPDATE RoomMember SET leftAt = ? WHERE roomId = ? AND userId = ?')
    .run(new Date().toISOString(), g.id, bob);
  assert.throws(() => store.requireMember(g.id, bob), (e) => e.status === 403, 'вышедший участник — не участник');
});

test('listRoomsForUser: свои комнаты видны, чужие — нет; leftAt убирает комнату из списка', () => {
  const ab = store.createRoom(alice, { type: 'direct', participantIds: [bob] });
  const g = store.createRoom(alice, { type: 'group', name: 'общая', participantIds: [bob] });
  let уBob = store.listRoomsForUser(bob);
  assert.ok(уBob.some((r) => r.id === ab.id) && уBob.some((r) => r.id === g.id));
  assert.ok(!store.listRoomsForUser(carol).some((r) => r.id === g.id), 'посторонний комнату не видит');
  db.prepare('UPDATE RoomMember SET leftAt = ? WHERE roomId = ? AND userId = ?')
    .run(new Date().toISOString(), g.id, bob);
  уBob = store.listRoomsForUser(bob);
  assert.ok(!уBob.some((r) => r.id === g.id), 'после выхода комната исчезает из списка');
  assert.ok(уBob.some((r) => r.id === ab.id), 'остальные комнаты на месте');
});

test('listRoomsForUser: unreadCount считает чужие непрочитанные, свои — нет; прочитанное гасится', () => {
  const ab = store.createRoom(alice, { type: 'direct', participantIds: [bob] });
  const m1 = store.createMessage(alice, { roomId: ab.id, text: 'раз' });
  store.createMessage(alice, { roomId: ab.id, text: 'два' });
  store.createMessage(bob, { roomId: ab.id, text: 'сам' });
  let уBob = store.listRoomsForUser(bob).find((r) => r.id === ab.id);
  assert.equal(уBob.unreadCount, 2, 'два сообщения от alice непрочитаны; своё не считается');
  db.prepare('INSERT INTO MessageRead (id,messageId,userId,readAt) VALUES (?,?,?,?)')
    .run(cuid(), m1.id, bob, new Date().toISOString());
  уBob = store.listRoomsForUser(bob).find((r) => r.id === ab.id);
  assert.equal(уBob.unreadCount, 1, 'прочитанное уходит из счётчика');
});

test('RoomInvite: идемпотентность pending; self → 400; direct → 405 DIRECT_ROOM_IMMUTABLE', () => {
  const g = store.createRoom(alice, { type: 'group', name: 'invite room', participantIds: [] });
  const inv = store.createInvite(g.id, alice, bob);
  assert.equal(inv.status, 'pending');
  const again = store.createInvite(g.id, alice, bob);
  assert.equal(again.id, inv.id, 'повторный pending-инвайт — тот же id');
  assert.throws(() => store.createInvite(g.id, alice, alice), (e) => e.status === 400);
  const d = store.createRoom(alice, { type: 'direct', participantIds: [bob] });
  assert.throws(() => store.createInvite(d.id, alice, carol), (e) => {
    assert.equal(e.status, 405);
    assert.equal(e.code, 'DIRECT_ROOM_IMMUTABLE');
    return true;
  });
});

test('RoomInvite: accept даёт членство; повторный accept → 409; чужое приглашение → 404 без утечки', () => {
  const g = store.createRoom(alice, { type: 'group', name: 'accept room', participantIds: [] });
  const inv = store.createInvite(g.id, alice, bob);
  const room = store.acceptInvite(bob, inv.id);
  assert.ok(room.participantIds.includes(bob), 'после accept участник в комнате');
  assert.throws(() => store.acceptInvite(bob, inv.id), (e) => {
    assert.equal(e.status, 409);
    assert.equal(e.code, 'INVITE_NOT_PENDING');
    return true;
  });
  const inv2 = store.createInvite(g.id, alice, carol);
  assert.throws(() => store.acceptInvite(bob, inv2.id), (e) => e.status === 404, 'чужой invite = 404, не 403');
});

test('RoomInvite: decline убирает из pending-списка', () => {
  const g = store.createRoom(alice, { type: 'group', name: 'decline room', participantIds: [] });
  const inv = store.createInvite(g.id, alice, carol);
  assert.ok(store.listInvites(carol).some((i) => i.id === inv.id));
  const res = store.declineInvite(carol, inv.id);
  assert.deepEqual(res, { ok: true });
  assert.ok(!store.listInvites(carol).some((i) => i.id === inv.id));
});

test('softDeleteUser (GDPR): профиль обезличен, комнаты покинуты, pending-инвайты сняты, username зарезервирован', () => {
  const g = store.createRoom(alice, { type: 'group', name: 'gdpr room', participantIds: [bob, carol] });
  const gInv = store.createRoom(alice, { type: 'group', name: 'gdpr invites', participantIds: [] });
  store.createInvite(gInv.id, alice, carol);
  store.createMessage(bob, { roomId: g.id, text: 'история сохраняется' });
  assert.deepEqual(store.softDeleteUser(carol), { ok: true });
  const u = store.getUserById(carol);
  assert.ok(u.deletedAt, 'deletedAt проставлен');
  assert.equal(u.displayName, null);
  assert.equal(u.bio, null);
  assert.equal(u.avatarUrl, null);
  assert.equal(store.listInvites(carol).length, 0, 'pending-инвайты сняты');
  const carolRow = db.prepare('SELECT leftAt FROM RoomMember WHERE roomId = ? AND userId = ?').get(g.id, carol);
  assert.ok(carolRow && carolRow.leftAt, 'удалённый аккаунт покидает все комнаты');
  const bobRow = db.prepare('SELECT leftAt FROM RoomMember WHERE roomId = ? AND userId = ?').get(g.id, bob);
  assert.equal(bobRow.leftAt, null, 'другие участники не тронуты');
  assert.throws(() => store.softDeleteUser(carol), (e) => e.status === 404, 'повторное удаление — 404');
  const ts = new Date().toISOString();
  assert.throws(() => {
    db.prepare(`INSERT INTO User (id,username,passwordHash,displayName,balance,status,createdAt,updatedAt)
                VALUES (?,?,?,?,0,'offline',?,?)`).run(cuid(), 'carol', 'x', 'carol', ts, ts);
  }, /UNIQUE constraint failed/, 'username удалённого аккаунта не переиспользуется');
});

test('softDeleteUser: автор в истории сообщений сохраняется (без переатрибуции)', () => {
  const ab = store.createRoom(alice, { type: 'direct', participantIds: [bob] });
  const before = store.createMessage(alice, { roomId: ab.id, text: 'x' });
  store.softDeleteUser(alice);
  const m = store.messageWithAuthor(db.prepare('SELECT * FROM Message WHERE id = ?').get(before.id));
  assert.equal(m.authorId, alice, 'authorId не переписывается');
  assert.equal(m.authorUsername, 'alice', 'username-ссылка в истории жива');
});
