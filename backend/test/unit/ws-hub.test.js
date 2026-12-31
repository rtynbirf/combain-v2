// test/unit/ws-hub.test.js — COMBAIN v2: юнит-тесты транспортного хаба WS (issue #38)
// Покрытие: реестр соединений и онлайн-статус, обрыв соединения (мёртвый сокет
// не получает и не роняет рассылку), Class A (доставка всем членам комнаты) и
// Class B (только подписчикам), exclude, typing-таймеры. Фейки вместо реальных
// сокетов — хабу нужен только readyState/send/close.
// Запуск: npm run test:unit
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const hub = require('../../src/ws/hub');

const uid = () => 'u' + Math.random().toString(36).slice(2, 10);
const rid = () => 'r' + Math.random().toString(36).slice(2, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// фейковый сокет: open по умолчанию, пишет в журнал
function fakeSocket({ readyState = 1 } = {}) {
  return {
    readyState,
    sent: [],
    closed: null,
    send(data) { this.sent.push(data); },
    close(code, reason) { this.closed = { code, reason }; this.readyState = 3; },
  };
}
const frames = (ws) => ws.sent.map((d) => JSON.parse(d));

test('addConnection/isOnline/removeConnection: онлайн = ≥1 живого сокета пользователя', () => {
  const user = uid();
  assert.equal(hub.isOnline(user), false);
  const ws1 = fakeSocket();
  hub.addConnection(user, ws1);
  assert.equal(hub.isOnline(user), true);
  assert.equal(ws1._userId, user, 'сокет помечен пользователем (для чистки при close)');
  const ws2 = fakeSocket();
  hub.addConnection(user, ws2);
  assert.equal(hub.removeConnection(user, ws1), false, 'первый сокет — не последний');
  assert.equal(hub.isOnline(user), true);
  assert.equal(hub.removeConnection(user, ws2), true, 'последний сокет убирает онлайн');
  assert.equal(hub.isOnline(user), false);
  assert.equal(hub.removeConnection(user, ws2), false, 'повторное удаление — честный false');
});

test('обрыв соединения: мёртвый сокет (readyState≠OPEN) не получает фреймы и не роняет рассылку', () => {
  const user = uid();
  const живой = fakeSocket();
  const мёртвый = fakeSocket({ readyState: 3 }); // CLOSED: соединение оборвано
  hub.addConnection(user, живой);
  hub.addConnection(user, мёртвый);
  hub.sendToUser(user, { type: 'probe' });
  assert.equal(живой.sent.length, 1);
  assert.equal(мёртвый.sent.length, 0, 'в оборванный сокет писать нельзя (иначе throw на CLOSED)');
  const ф = JSON.parse(живой.sent[0]);
  assert.equal(ф.type, 'probe', 'фрейм сериализуется в JSON');
});

test('sendToUser: объект-фрейм сериализуется, строка уходит как есть', () => {
  const user = uid();
  const ws = fakeSocket();
  hub.addConnection(user, ws);
  hub.sendToUser(user, 'raw-string-frame');
  assert.equal(ws.sent[0], 'raw-string-frame');
});

test('Class B (broadcastToSubscribers): получают только подписчики комнаты; exclude работает', () => {
  const room = rid();
  const [подписчик, наблюдающий] = [uid(), uid()];
  const wsSub = fakeSocket();
  const wsOut = fakeSocket();
  hub.addConnection(подписчик, wsSub);
  hub.addConnection(наблюдающий, wsOut);
  hub.subscribe(подписчик, room);
  hub.broadcastToSubscribers(room, { type: 'typing_start', payload: { roomId: room } });
  assert.equal(wsSub.sent.length, 1, 'подписчик получил');
  assert.equal(wsOut.sent.length, 0, 'не-подписчик не получил');
  hub.broadcastToSubscribers(room, { type: 'echo' }, подписчик);
  assert.equal(wsSub.sent.length, 1, 'excludeUserId исключает отправителя из рассылки');
});

test('Class A (broadcastToRoom): событие доходит ВСЕМ онлайн-членам, даже не подписанным', () => {
  const room = rid();
  const [a, b, с] = [uid(), uid(), uid()];
  const wsA = fakeSocket(); // подписан
  const wsB = fakeSocket(); // НЕ подписан, но член комнаты
  const wsC = fakeSocket(); // вне комнаты
  hub.addConnection(a, wsA);
  hub.addConnection(b, wsB);
  hub.addConnection(с, wsC);
  hub.subscribe(a, room);
  hub.setMemberLookup(() => [a, b]); // провайдер участников из БД (подключается из index.js)
  hub.broadcastToRoom(room, { type: 'chat_message', payload: { id: 'm1' } });
  const кто = [...frames(wsA).map((f) => f.type), ...frames(wsB).map((f) => f.type), ...frames(wsC).map((f) => f.type)];
  assert.ok(кто.includes('chat_message') && кто.filter((t) => t === 'chat_message').length === 2, 'получили подписчик и фоновый член, но не посторонний');
  assert.equal(wsC.sent.length, 0, 'посторонний не получил');
  hub.setMemberLookup(null); // чистим глобальный провайдер для остальных тестов
});

test('Class A: падение провайдера участников не роняет рассылку (try/catch внутри)', () => {
  const room = rid();
  const user = uid();
  const ws = fakeSocket();
  hub.addConnection(user, ws);
  hub.subscribe(user, room);
  hub.setMemberLookup(() => { throw new Error('БД отвалилась'); });
  assert.doesNotThrow(() => hub.broadcastToRoom(room, { type: 'ping' }));
  assert.equal(ws.sent.length, 1, 'рассылка по подписчикам состоялась, деградация мягкая');
  hub.setMemberLookup(null);
});

test('unsubscribeAll: выход пользователя убирает его из всех комнат сразу', () => {
  const room1 = rid(), room2 = rid();
  const user = uid();
  const другой = uid();
  const wsДругой = fakeSocket();
  hub.addConnection(другой, wsДругой);
  hub.subscribe(user, room1);
  hub.subscribe(user, room2);
  hub.subscribe(другой, room1);
  hub.unsubscribeAll(user);
  hub.broadcastToSubscribers(room1, { type: 'after-leave' });
  const получатели = frames(wsДругой).map((f) => f.type);
  assert.ok(получатели.includes('after-leave'), 'оставшийся подписчик продолжает получать');
  // user больше нигде не подписан: повторная рассылка по room2 не падает и никого не задевает
  assert.doesNotThrow(() => hub.broadcastToSubscribers(room2, { type: 'silence' }));
});

test('closeUser (GDPR): все сокеты пользователя закрываются кодом 4401', () => {
  const user = uid();
  const ws1 = fakeSocket();
  const ws2 = fakeSocket();
  hub.addConnection(user, ws1);
  hub.addConnection(user, ws2);
  hub.closeUser(user);
  assert.deepEqual([ws1.closed?.code, ws2.closed?.code], [4401, 4401]);
  assert.ok(ws1.closed.reason === 'Account deleted' && ws2.closed.reason === 'Account deleted');
});

test('typing: без продления typing_stop приходит подписчикам через ~4с', { timeout: 10_000 }, async () => {
  const room = rid();
  const [пишет, смотрит] = [uid(), uid()];
  const wsСмотрит = fakeSocket();
  hub.addConnection(смотрит, wsСмотрит);
  hub.subscribe(смотрит, room);
  hub.setTyping(room, пишет);
  await sleep(4400);
  const стопы = frames(wsСмотрит).filter((f) => f.type === 'typing_stop');
  assert.equal(стопы.length, 1, 'ровно один typing_stop');
  assert.equal(стопы[0].payload.userId, пишет);
  assert.equal(стопы[0].payload.roomId, room);
});

test('typing: clearTyping отменяет таймер — typing_stop не приходит', { timeout: 10_000 }, async () => {
  const room = rid();
  const [пишет, смотрит] = [uid(), uid()];
  const wsСмотрит = fakeSocket();
  hub.addConnection(смотрит, wsСмотрит);
  hub.subscribe(смотрит, room);
  hub.setTyping(room, пишет);
  hub.clearTyping(room, пишет);
  await sleep(4400);
  assert.equal(frames(wsСмотрит).filter((f) => f.type === 'typing_stop').length, 0, 'явная отмена гасит таймер');
});

test('typing: повторный setTyping продлевает окно (не стреляет досрочно)', { timeout: 10_000 }, async () => {
  const room = rid();
  const [пишет, смотрит] = [uid(), uid()];
  const wsСмотрит = fakeSocket();
  hub.addConnection(смотрит, wsСмотрит);
  hub.subscribe(смотрит, room);
  hub.setTyping(room, пишет);
  await sleep(2500);
  hub.setTyping(room, пишет); // продление: старый таймер снят
  await sleep(2500);
  assert.equal(frames(wsСмотрит).filter((f) => f.type === 'typing_stop').length, 0, 'продление отложило таймер');
  hub.clearTyping(room, пишет); // не оставляем хвост следующим тестам
});
