# CHANGELOG тела «combain-v2»
# Формат: Keep a Changelog, даты UTC, каждое изменение = факт (SHA), не намерение.
# Генерируется из релизной базы (М-27); релизы дома уже стоят — база не пустая.

## [Unreleased]
### Added
- минимальный юнит-тест-набор ключевых модулей бэкенда (issue #38): `backend/test/unit/` на stdlib `node:test` с изолированной tmp-БД — auth (JWT-подпись/проверка, alg=none, отзыв jti, authRequired), хранение сообщений (идемпотентность clientMessageId, unique-индекс, правка/удаление по правам, курсорная пагинация, реакции, провенанс форвардов), комнаты/инвайты/GDPR (pairKey-дедуп, границы RoomInvite, soft-delete пользователя), транспортный хаб WS (Class A/B-доставка, обрывы сокетов, typing-таймеры); CI-этап «Unit tests» перед интеграционным smoke; npm-скрипт `test:unit`
### Changed
### Fixed

<!--
Шаблон записи:
## [x.y.z] - 2026-12-DD
### Added
- что добавлено (SHA коммита, issue)
-->
