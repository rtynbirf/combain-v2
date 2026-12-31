// test/unit/store-messages.test.js — COMBAIN v2: юнит-тесты хранения сообщений (issue #38)
// Покрытие: идемпотентность clientMessageId, unique-индекс на уровне БД (порча
// хранилища), правка/удаление с проверкой автора и прав, курсорная пагинация,
// реакции-тумблеры, провенанс форвардов. Изолированная tmp-БД.
// Запуск: npm run test:unit
'use strict';

process.env.DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'combain-unit-msg-'));
process.env.JWT_SECRET = 'unit-test-secret';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { db, cuid } = require('../../src/db');
const store = require('../../src/services/store');
const { AppError } = require('../../src/utils/errors');

// ── фикстура: alice + bob в direct-комнате; carol — посторонняя ──────────
function seedUser(name) {
  const id = cuid();
  const ts = new Date().toISOString();
  db.prepare(`INSERT INTO User (id,username,passwordHash,displayName,balance,status,createdAt,updatedAt)
              VALUES (?,?,?,?,0,'offline',?,?)`).run(id, name, 'x', name, ts, ts);
  return id;
}
const [alice, bob, carol] = ['alice', 'bob', 'carol'].map(seedUser);
const direct = store.createRoom(alice, { type: 'direct', participantIds: [bob] });

test('createMessage: текст сохраняется, автор и комната возвращаются честно', () => {
  const m = store.createMessage(alice, { roomId: direct.id, text: 'привет, Боб' });
  assert.ok(m.id);
  assert.equal(m.roomId, direct.id);
  assert.equal(m.authorId, alice);
  assert.equal(m.authorUsername, 'alice');
  assert.equal(m.text, 'привет, Боб');
  assert.equal(m.type, 'text');
  assert.equal(m.deletedAt, null);
});

test('createMessage: посторонний не может писать в чужую комнату (403 NOT_MEMBER)', () => {
  assert.throws(() => store.createMessage(carol, { roomId: direct.id, text: 'вторжение' }), (e) => {
    assert.ok(e instanceof AppError);
    assert.equal(e.status, 403);
    assert.equal(e.code, 'NOT_MEMBER');
    return true;
  });
});

test('идемпотентность: один clientMessageId в комнате → один и тот же id и одна строка в БД', () => {
  const first = store.createMessage(alice, { roomId: direct.id, text: 'idem', clientMessageId: 'cm-1' });
  const repeat = store.createMessage(alice, { roomId: direct.id, text: 'idem', clientMessageId: 'cm-1' });
  assert.equal(repeat.id, first.id, 'повтор с тем же clientMessageId обязан вернуть то же сообщение');
  const rows = db.prepare('SELECT COUNT(*) AS c FROM Message WHERE roomId = ? AND clientMessageId = ?')
    .get(direct.id, 'cm-1');
  assert.equal(rows.c, 1, 'в БД обязана остаться ровно одна строка');
});

test('порча хранилища: дубль (roomId, clientMessageId) блокируется unique-индексом даже прямым INSERT', () => {
  store.createMessage(alice, { roomId: direct.id, text: 'guarded', clientMessageId: 'cm-guard' });
  const ts = new Date().toISOString();
  assert.throws(() => {
    db.prepare(`INSERT INTO Message (id,roomId,authorId,type,text,clientMessageId,createdAt)
                VALUES (?,?,?,?,?,?,?)`).run(cuid(), direct.id, bob, 'text', 'обход идемпотентности', 'cm-guard', ts);
  }, /UNIQUE constraint failed/, 'unique-индекс — последний рубеж против дублей');
});

test('editMessage: автор правит (text + editedAt), чужой — 403, несуществующее — 404', () => {
  const m = store.createMessage(alice, { roomId: direct.id, text: 'до правки' });
  const edited = store.editMessage(alice, m.id, 'после правки');
  assert.equal(edited.text, 'после правки');
  assert.ok(edited.editedAt, 'правка обязана ставить editedAt');
  assert.throws(() => store.editMessage(bob, m.id, 'взлом'), (e) => e.status === 403 && e.code === 'FORBIDDEN');
  assert.throws(() => store.editMessage(alice, 'c-no-such-msg', 'x'), (e) => e.status === 404);
});

test('softDeleteMessage: автор получает tombstone (text=null, deletedAt), сериализация не отдаёт текст', () => {
  const m = store.createMessage(alice, { roomId: direct.id, text: 'секретное' });
  const deleted = store.softDeleteMessage(alice, m.id);
  assert.ok(deleted.deletedAt);
  assert.equal(deleted.text, null, 'мягкое удаление обязано вынуть текст из выдачи');
});

test('softDeleteMessage: обычный участник не может удалить чужое сообщение (403)', () => {
  const m = store.createMessage(alice, { roomId: direct.id, text: 'не трожь' });
  assert.throws(() => store.softDeleteMessage(bob, m.id), (e) => e.status === 403);
});

test('softDeleteMessage: админ группы может удалить чужое сообщение', () => {
  const group = store.createRoom(alice, { type: 'group', name: 'mod squad', participantIds: [bob] });
  db.prepare("UPDATE RoomMember SET role = 'admin' WHERE roomId = ? AND userId = ?").run(group.id, bob);
  const m = store.createMessage(alice, { roomId: group.id, text: 'нарушение' });
  const deleted = store.softDeleteMessage(bob, m.id);
  assert.ok(deleted.deletedAt, 'админ группы имеет право на мягкое удаление');
});

test('пагинация: limit+cursor листают страницы без пересечений, порядок — новые сверху', async () => {
  const group = store.createRoom(alice, { type: 'group', name: 'pager', participantIds: [bob] });
  for (let i = 1; i <= 5; i++) {
    store.createMessage(alice, { roomId: group.id, text: 'стр-' + i, clientMessageId: 'pg-' + i });
    await new Promise((r) => setTimeout(r, 5)); // разносим createdAt
  }
  const p1 = store.getMessages(group.id, bob, { limit: 2 });
  assert.equal(p1.messages.length, 2);
  assert.ok(p1.nextCursor, 'страница не последняя — обязан быть nextCursor');
  const p2 = store.getMessages(group.id, bob, { limit: 2, cursor: p1.nextCursor });
  assert.equal(p2.messages.length, 2);
  assert.notEqual(p2.messages[0].id, p1.messages[0].id, 'страницы обязаны быть разными');
  const ids = [...p1.messages, ...p2.messages].map((m) => m.id);
  assert.equal(new Set(ids).size, 4, 'страницы не пересекаются');
  // новые сверху: первая страница содержит последние по времени сообщения
  const all = store.getMessages(group.id, bob, { limit: 50 });
  assert.equal(all.messages[0].text, 'стр-5');
  assert.equal(all.messages[4].text, 'стр-1');
  assert.equal(all.nextCursor, null, 'хвост списка не отдаёт nextCursor');
});

test('пагинация: кривой cursor → 400 INVALID_CURSOR (мусор не декодируется молча)', () => {
  for (const bad of ['@@@', 'not-base64!', Buffer.from('no separator here').toString('base64url')]) {
    assert.throws(() => store.getMessages(direct.id, alice, { cursor: bad }), (e) => {
      assert.equal(e.status, 400);
      assert.equal(e.code, 'INVALID_CURSOR');
      return true;
    });
  }
});

test('toggleReaction: добавить → тумблер снять; карта реакций честная; посторонний — 403', () => {
  const m = store.createMessage(alice, { roomId: direct.id, text: 'реагируй' });
  const on = store.toggleReaction(bob, m.id, '🔥');
  assert.equal(on.added, true);
  assert.deepEqual(on.reactions['🔥'], [bob]);
  assert.equal(on.roomId, direct.id);
  const off = store.toggleReaction(bob, m.id, '🔥');
  assert.equal(off.added, false);
  assert.deepEqual(off.reactions['🔥'], undefined, 'после снятия эмодзи в карте пусто');
  assert.throws(() => store.toggleReaction(carol, m.id, '🔥'), (e) => e.status === 403);
  assert.throws(() => store.toggleReaction(bob, 'c-no-such', '🔥'), (e) => e.status === 404);
});

test('forwardMessage: провенанс указывает на ПЕРВОИСТОЧНИК, цепочка не растёт', () => {
  const group = store.createRoom(alice, { type: 'group', name: 'fwd', participantIds: [bob] });
  const src = store.createMessage(alice, { roomId: direct.id, text: 'перешли меня' });
  const f1 = store.forwardMessage(bob, { messageId: src.id, targetRoomId: group.id, clientMessageId: 'fwd-1' });
  assert.equal(f1.forwardFromMessageId, src.id);
  assert.equal(f1.roomId, group.id);
  assert.equal(f1.text, 'перешли меня', 'форвард несёт копию текста');
  const f2 = store.forwardMessage(alice, { messageId: f1.id, targetRoomId: direct.id, clientMessageId: 'fwd-2' });
  assert.equal(f2.forwardFromMessageId, src.id, 'форвард форварда обязан смотреть на исходник');
});

test('forwardMessage: нельзя переслать, не будучи участником (источник или цель)', () => {
  const secret = store.createRoom(alice, { type: 'group', name: 'secret', participantIds: [] });
  const src = store.createMessage(alice, { roomId: secret.id, text: 'внутреннее' });
  assert.throws(() => store.forwardMessage(carol, { messageId: src.id, targetRoomId: direct.id }), (e) => e.status === 403);
  assert.throws(() => store.forwardMessage(alice, { messageId: 'c-no-such', targetRoomId: direct.id }), (e) => e.status === 404);
});
