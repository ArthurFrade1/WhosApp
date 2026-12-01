# SPEC — Sistema de Chat Distribuído

## Arquitetura
```
Browser ──► nginx :8080 ─┬─ /            → frontend (estático)
                         ├─ /api/auth/*  → auth-service  (2 réplicas, round-robin)
                         ├─ /api/chat/*  → chat-service  (2 réplicas, REST)
                         └─ /ws          → chat-service  (WebSocket, upgrade)
chat-service ⇄ redis (Pub/Sub, canal por conversa) ; auth/chat ⇄ postgres
```
Stack: Node.js 20 + Express (+ `ws`, `pg`, `ioredis`, `jsonwebtoken`, `bcryptjs`). Frontend em HTML/CSS/JS puro.
Réplicas via `deploy.replicas: 2`; nginx resolve o nome do serviço no DNS do Docker (um A record por réplica) e faz round-robin.
Os serviços são stateless: estado só no Postgres/Redis. JWT assinado com segredo compartilhado (`JWT_SECRET`), validado localmente pelo chat-service.

## Contratos
Todos os serviços: `GET /health` → `200 {"status":"ok","service":"<nome>","instance":"<hostname>"}`.
O nginx adiciona o header `X-Upstream` (IP da réplica) para verificar o balanceamento.

### auth-service (`/api/auth`)
| Método | Rota | Corpo | Resposta |
|---|---|---|---|
| POST | /register | `{username,password}` | 201 `{id,username}` / 409 |
| POST | /login | `{username,password}` | 200 `{token,user}` / 401 |
| GET | /me | Bearer JWT | `{id,username}` |
| GET | /users?q= | Bearer JWT | `[{id,username}]` |
JWT: HS256, payload `{sub,username}`, expira em 1h. Senha: bcrypt.

### chat-service (`/api/chat`, `/ws`) — Bearer JWT
| Método | Rota | Descrição |
|---|---|---|
| GET | /conversations | conversas 1:1 e grupos do usuário |
| POST | /groups | `{name,members:[userId]}` cria grupo |
| GET | /groups/:id | detalhes + membros |
| GET | /messages?conversationId=&before=&limit= | histórico paginado |

Conversa 1:1 = conversa com `type='direct'` criada sob demanda; grupo = `type='group'`.

WebSocket `/ws?token=<jwt>` — mensagens JSON:
- cliente→servidor: `{type:"send", conversationId, content}`
- servidor→cliente: `{type:"message", id, conversationId, senderId, senderName, content, createdAt}`
Fluxo: valida membro → INSERT no Postgres → `PUBLISH chat:<conversationId>` → todas as réplicas assinantes entregam aos seus sockets locais.

## Modelo de dados (Postgres)
- `users(id, username UNIQUE, password_hash, created_at)`
- `conversations(id, type, name, created_by, created_at)`
- `conversation_members(conversation_id, user_id, joined_at, PK(conversation_id,user_id))`
- `messages(id, conversation_id, sender_id, content, created_at)` + índice `(conversation_id, created_at DESC)`

## Fases
1. **(atual)** Estrutura, compose, healthchecks, balanceamento nginx.
2. auth-service completo + schema SQL.
3. chat-service (REST + WS + Redis).
4. Frontend.
5. Testes em `tests/` (balanceamento, tolerância a falha de réplica, entrega cross-réplica).
