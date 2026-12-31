// test/unit/auth.test.js — COMBAIN v2: юнит-тесты модуля аутентификации (issue #38)
// Покрытие: подписание/проверка JWT, отзыв по jti, middlеware authRequired
// (позитив + негатив: битый токен, alg=none подделка, отозванный, удалённый пользователь).
// Запуск: npm run test:unit  (изолированная tmp-БД, stdlib node:test — без новых зависимостей)
'use strict';

process.env.DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'combain-unit-auth-'));
process.env.JWT_SECRET = 'unit-test-secret-' + require('crypto').randomBytes(8).toString('hex');
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { db, cuid } = require('../../src/db');
const { signToken, verifyToken, revokeToken, isRevoked, cleanupRevoked, authRequired } = require('../../src/middleware/auth');

// ── фикстура: два пользователя в изолированной БД ────────────────────────
const users = {};
function seedUser(name) {
  const id = cuid();
  const ts = new Date().toISOString();
  db.prepare(`INSERT INTO User (id,username,passwordHash,displayName,balance,status,createdAt,updatedAt)
              VALUES (?,?,?,?,0,'offline',?,?)`).run(id, name, 'x', name, ts, ts);
  users[name] = db.prepare('SELECT * FROM User WHERE id = ?').get(id);
  return users[name];
}
seedUser('alice');
seedUser('bob');

// мок запроса/ответа для middleware
function reqWithAuth(header) {
  return { headers: { authorization: header } };
}
function captureNext() {
  const state = { err: null, called: false };
  state.next = (e) => { state.err = e; state.called = true; };
  return state;
}

test('signToken → verifyToken:payload несёт sub, username и jti', () => {
  const t = signToken(users.alice);
  const p = verifyToken(t);
  assert.equal(p.sub, users.alice.id);
  assert.equal(p.username, 'alice');
  assert.ok(p.jti, 'Phase 2: каждый токен обязан нести jti для отзыва');
  assert.ok(p.exp > Math.floor(Date.now() / 1000), 'exp в будущем (TTL из конфига)');
});

test('негатив: токен, подписанный чужим секретом, отбивается', () => {
  const forged = jwt.sign({ sub: users.alice.id, username: 'alice' }, 'attacker-secret', { expiresIn: '1h' });
  assert.throws(() => verifyToken(forged), 'подделка секретом злоумышленника обязана падать');
});

test('негатив: alg=none подделка отбивается', () => {
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const forged = b64u({ alg: 'none', typ: 'JWT' }) + '.' + b64u({ sub: users.alice.id, username: 'alice' }) + '.';
  assert.throws(() => verifyToken(forged), 'unsigned JWT обязан быть отвергнут');
});

test('негатив: мусор вместо токена отбивается', () => {
  assert.throws(() => verifyToken('garbage.not.a.jwt'));
  assert.throws(() => verifyToken(''));
});

test('revokeToken: отзыв по jti — logout реально рвёт именно эту сессию', () => {
  const t1 = signToken(users.alice);
  const t2 = signToken(users.alice);
  const p1 = verifyToken(t1);
  assert.equal(isRevoked(p1.jti), false, 'до отзыва jti чист');
  assert.equal(revokeToken(t1), true);
  assert.equal(isRevoked(p1.jti), true, 'после logout jti мёртв');
  const p2 = verifyToken(t2);
  assert.equal(isRevoked(p2.jti), false, 'другая сессия того же пользователя жива');
});

test('revokeToken: legacy-токен без jti не отзывается (честный false)', () => {
  const legacy = jwt.sign({ sub: users.alice.id, username: 'alice' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  assert.equal(revokeToken(legacy), false);
});

test('cleanupRevoked: истёкшие jti вычищаются, живые остаются', () => {
  const t = signToken(users.alice);
  const p = verifyToken(t);
  const ts = new Date().toISOString();
  db.prepare("INSERT OR REPLACE INTO RevokedToken (jti,expiresAt,createdAt) VALUES (?,?,?)")
    .run('expired-jti', new Date(Date.now() - 60_000).toISOString(), ts);
  db.prepare('INSERT OR REPLACE INTO RevokedToken (jti,expiresAt,createdAt) VALUES (?,?,?)')
    .run(p.jti, new Date((p.exp + 3600) * 1000).toISOString(), ts);
  cleanupRevoked();
  assert.equal(isRevoked('expired-jti'), false, 'истёкший отзыв вычищен');
  assert.equal(isRevoked(p.jti), true, 'живой отзыв не тронут');
});

test('authRequired: нет заголовка → 401 UNAUTHORIZED', () => {
  const st = captureNext();
  authRequired(reqWithAuth(undefined), {}, st.next);
  assert.ok(st.called);
  assert.equal(st.err.status, 401);
  assert.equal(st.err.code, 'UNAUTHORIZED');
});

test('authRequired: схема не Bearer → 401', () => {
  for (const h of ['Basic xyz', 'Token abc', 'bearer', '']) {
    const st = captureNext();
    authRequired(reqWithAuth(h), {}, st.next);
    assert.ok(st.called, `заголовок «${h}» обязан быть отвергнут`);
    assert.equal(st.err.status, 401);
  }
});

test('authRequired: битый/поддельный токен → 401 TOKEN_INVALID', () => {
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const algNone = b64u({ alg: 'none', typ: 'JWT' }) + '.' + b64u({ sub: users.alice.id }) + '.';
  for (const tok of ['garbage', algNone, jwt.sign({ sub: 1 }, 'wrong-secret', { expiresIn: '1h' })]) {
    const st = captureNext();
    authRequired(reqWithAuth('Bearer ' + tok), {}, st.next);
    assert.equal(st.err.status, 401);
    assert.equal(st.err.code, 'TOKEN_INVALID');
  }
});

test('authRequired: отозванный (logout) токен → 401 TOKEN_REVOKED', () => {
  const t = signToken(users.alice);
  revokeToken(t);
  const st = captureNext();
  authRequired(reqWithAuth('Bearer ' + t), {}, st.next);
  assert.equal(st.err.status, 401);
  assert.equal(st.err.code, 'TOKEN_REVOKED');
});

test('authRequired: soft-deleted пользователь (GDPR) → 401, живой токен не помогает', () => {
  seedUser('ghost');
  db.prepare('UPDATE User SET deletedAt = ? WHERE id = ?').run(new Date().toISOString(), users.ghost.id);
  const t = signToken(users.ghost);
  const st = captureNext();
  authRequired(reqWithAuth('Bearer ' + t), {}, st.next);
  assert.equal(st.err.status, 401);
  assert.equal(st.err.code, 'TOKEN_INVALID', 'удалённый аккаунт — токен недоступен');
});

test('authRequired: несуществующий sub → 401', () => {
  const t = jwt.sign({ sub: 'c-no-such-user', username: 'nope', jti: cuid() }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const st = captureNext();
  authRequired(reqWithAuth('Bearer ' + t), {}, st.next);
  assert.equal(st.err.status, 401);
});

test('authRequired: валидный токен → req.user заполнен, next без ошибки, req.token прокинут', () => {
  const t = signToken(users.bob);
  const req = reqWithAuth('Bearer ' + t);
  const st = captureNext();
  authRequired(req, {}, st.next);
  assert.ok(st.called && !st.err, 'next должен быть вызван без ошибки');
  assert.equal(req.user.id, users.bob.id);
  assert.equal(req.user.username, 'bob');
  assert.equal(req.token, t, 'роут /auth/logout требует сырой токен из req');
});
