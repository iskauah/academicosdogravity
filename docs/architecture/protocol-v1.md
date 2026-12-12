# Academic OS — Especificação do Protocolo v1 (`1.0.0`)

- **Versão do protocolo:** `1.0.0` (`PROTOCOL_VERSION`)
- **Pacote autoritativo:** `@academic-os/contracts` (`packages/contracts/src/index.ts`)
- **Validação runtime:** Zod (`.strict()` em todos os envelopes e DTOs)
- **Âmbito atual:** PoC v0.1 (*Read-Only*) — handshake, snapshot inicial, eventos incrementais e erros normalizados

---

## 1. Objetivo do Protocolo

O protocolo v1 define o contrato único, tipado e validado em runtime para toda a comunicação local entre:

- **Obsidian Plugin** (`@academic-os/obsidian-plugin`) — produtor de snapshots e eventos do Vault.
- **Local Bridge** (`@academic-os/local-bridge`) — recetor, validador, agregador de projeção derivada e distribuidor local (`127.0.0.1`).
- **Academic OS Web / Desktop** *(futuro)* — consumidores da projeção e do estado da Bridge.

Nenhum componente deve confiar em payloads externos não validados: todas as entradas externas atravessam os schemas de `@academic-os/contracts` sob o tipo `unknown` antes de chegarem à lógica de domínio ou de transporte.

---

## 2. Estrutura Base das Mensagens

Todas as mensagens v1 partilham o envelope estrito `BaseMessage`:

| Campo | Schema | Obrigatório | Descrição |
|---|---|---|---|
| `protocolVersion` | `SupportedProtocolVersionSchema` (`"1.0.0"`) | Sim | Versão explícita do protocolo da mensagem. |
| `messageId` | `MessageIdSchema` (UUID) | Sim | Identificador único da mensagem (rastreabilidade e correlação). |
| `operationId` | `OperationIdSchema` (UUID) | Não | Correlação de operação pedido/resposta e futura chave de idempotência (PoC v0.2). |
| `timestamp` | `TimestampSchema` (ISO-8601 com fuso + data de calendário válida) | Sim | Instante de emissão da mensagem (ex.: `2026-12-09T22:15:00.000Z`). |
| `type` | Literal discriminador | Sim | Tipo específico da mensagem (`handshake.request`, `handshake.response`, `vault.snapshot`, `note.upserted`, `note.deleted`, `note.renamed`, `bridge.status`). |

### Regras de rigor estrutural

- **Objetos fechados (`.strict()`):** propriedades desconhecidas são rejeitadas para impedir falhas silenciosas de evolução de contrato.
- **Caminhos (`VaultPath`):** sempre relativos ao Vault, com separadores POSIX (`/`), sem barra inicial/final, sem `\` do Windows, sem bytes nulos e sem segmentos `.` ou `..`.
- **Datas e horas do domínio:** `IsoDate` (`YYYY-MM-DD`, validado contra calendário real) e `Time24h` (`HH:mm`).
- **Hashes de conteúdo (`ContentHash`):** digest SHA-256 em hexadecimal minúsculo (64 caracteres).
- **Zero dependências de runtime específico:** `@academic-os/contracts` não importa APIs do Node.js nem do Obsidian.

---

## 3. Handshake e Verificação de Compatibilidade

Antes de transmitir qualquer snapshot ou evento, o cliente envia um `HandshakeRequest` e aguarda um `HandshakeResponse` da Local Bridge.

### `HandshakeRequest` (`type: "handshake.request"`)

Campos adicionais ao `BaseMessage`:
- `clientKind`: `"obsidian-plugin" | "local-bridge" | "desktop-app" | "web-app"`
- `clientVersion`: versão SemVer do cliente (ex.: `"0.0.1"`)
- `capabilities`: lista de capacidades declaradas (`"vault.snapshot.read"`, `"vault.events.stream"`, `"bridge.status.read"`).

### Avaliação no lado recetor (`evaluateHandshakeRequest`)

1. O payload externo (`unknown`) é validado primeiro contra `HandshakeNegotiationEnvelopeSchema` (que aceita qualquer SemVer sintaticamente válido em `protocolVersion`).
2. Se o payload estiver malformado → `reason: "invalid_message"`.
3. Se o SemVer for válido, verifica-se a compatibilidade explícita com `isProtocolVersionCompatible(requestedVersion)` contra a lista branca `SUPPORTED_PROTOCOL_VERSIONS`.
4. Se a versão não constar na lista branca → `reason: "incompatible_version"`, devendo a Bridge responder com `HandshakeRejectedResponse` (`code: "PROTOCOL_VERSION_INCOMPATIBLE"`).
5. Se for compatível → `HandshakeAcceptedResponse` com `negotiatedProtocolVersion: "1.0.0"`, `serverKind: "local-bridge"`, `serverVersion` e `capabilities` negociadas.

### `HandshakeResponse` (`type: "handshake.response"`)

União discriminada por `status`:
- **`status: "accepted"`:** inclui `negotiatedProtocolVersion`, `serverKind`, `serverVersion` e `capabilities`.
- **`status: "rejected"`:** inclui `supportedProtocolVersions` (pelo menos 1 entrada) e `error` (`ProtocolError`).

---

## 4. Snapshot Inicial (`vault.snapshot`)

Enviado pelo plugin após ligação/reconexão e resolução do `metadataCache` para reconstrução completa e idempotente da projeção local.

### Entidades modeladas (alinhadas com o Vault real)

- **`VaultMetadata`:** `vaultId`, `vaultName`, `obsidianVersion`, `pluginVersion`, `noteCount`.
- **`Course`:** `id`, `name`, `folderPath` (pastas de topo das unidades curriculares).
- **`Assessment`:** `notePath`, `title`, `courseId`, `dueDate` (`YYYY-MM-DD`), `weightPercent` (`(0, 100]`), `grade` (`[0, 20] | null`, opcional), `contentHash` (opcional). Propriedades derivadas de UI geridas por outros plugins (ex.: `icon`) não fazem parte do contrato.
- **`StudySession`:** `notePath`, `title`, `courseId`, `sessionType` (`"aprendizagem" | "revisão" | "prática" | "recuperação ativa"`), `location` (`"em aula" | "estudo autónomo"`), `date`, `time?`, `topic?`, `assessmentPath?`, `nextAction?`, `contentHash?`.
- **`NextAction`:** `courseId`, `description`, `sourceNotePath`, `sessionDate`, `sessionTime?`.
- **`VaultSnapshot`:** envelope base + `snapshotId` (UUID), `sequence` (inteiro `>= 0`), `vault`, `courses`, `assessments`, `studySessions` e `nextActions`.

---

## 5. Tipos de Eventos Incrementais

Todos os eventos incrementais herdam `BaseMessage` (garantindo `messageId` único e `timestamp` válido) e compõem a união discriminada `IncrementalEventSchema`:

| `type` | Schema | Informação transportada | Uso na projeção local |
|---|---|---|---|
| `note.upserted` | `NoteUpsertedSchema` | `vaultId`, `sequence`, `notePath`, `title`, `courseId?`, `contentHash`, `modifiedAt`, `frontmatter` (valores escalares/arrays seguros), `tags` | Criar ou atualizar a nota e reclassificar entidades afetadas no domínio. |
| `note.deleted` | `NoteDeletedSchema` | `vaultId`, `sequence`, `notePath`, `previousContentHash?` | Remover a nota e limpar referências na projeção derivada. |
| `note.renamed` | `NoteRenamedSchema` | `vaultId`, `sequence`, `oldPath`, `newPath` (`newPath !== oldPath`), `contentHash?` | Migrar chaves indexadas preservando integridade referencial. |
| `bridge.status` | `BridgeStatusSchema` | `state` (`starting \| ready \| degraded \| disconnected \| stopping`), `pluginConnected`, `activeVaultId`, `lastSnapshotId`, `lastSequence`, `uptimeMs` | Informar consumidores Web/Desktop sobre saúde e estado de sincronização da Bridge. |

---

## 6. Tratamento de Erros (`ProtocolError`)

Todos os erros públicos seguem um formato normalizado e seguro:

| Campo | Obrigatório | Regra |
|---|---|---|
| `code` | Sim | Enum fechado: `PROTOCOL_VERSION_INCOMPATIBLE`, `INVALID_MESSAGE`, `UNAUTHORIZED`, `FORBIDDEN_ORIGIN`, `VAULT_NOT_CONNECTED`, `RESOURCE_NOT_FOUND`, `CONFLICT_VERSION_MISMATCH`, `INTERNAL_ERROR`. |
| `message` | Sim | String legível não vazia (máx. 500 caracteres), segura para exposição local. |
| `requestId` | Não | UUID da mensagem/operação que originou o erro, quando aplicável. |
| `details` | Não | Mapa chave-valor de escalares ou pequenos arrays de escalares JSON seguros. |

### Regra de sanitização obrigatória

- **Stack traces e dados sensíveis são proibidos nos contratos públicos.**
- O schema `ErrorDetailsSchema` rejeita explicitamente em runtime chaves reservadas/sensíveis (case-insensitive): `stack`, `stackTrace`, `token`, `accessToken`, `refreshToken`, `authorization`, `password`, `secret`, `apiKey`, `cookie` e `privateKey`.
- Propriedades de topo não declaradas (como `stack`) são rejeitadas por `.strict()`.

---

## 7. Versionamento e Regras de Compatibilidade

### Versão atual

- Versão inicial explícita: **`1.0.0`** (`PROTOCOL_VERSION`).
- Lista explícita de versões suportadas: `SUPPORTED_PROTOCOL_VERSIONS = ["1.0.0"]`.

### Regras de compatibilidade (Zero Assunções Implícitas)

1. **Nunca assumir compatibilidade por semelhança de forma (*duck typing*):** duas versões (ex.: `1.0.0` e `1.1.0` ou `2.0.0`) **não** são consideradas compatíveis automaticamente mesmo que os seus payloads partilhem os mesmos campos.
2. **Verificação por lista explícita no handshake:** um servidor só aceita versões presentes em `SUPPORTED_PROTOCOL_VERSIONS`. Qualquer outra versão resulta em rejeição explícita (`PROTOCOL_VERSION_INCOMPATIBLE`) acompanhada da lista de versões suportadas.
3. **Política SemVer para evolução futura:**
   - **PATCH (`1.0.x`):** apenas clarificações documentais ou correções de bugs de validação que não alterem o contrato em fio entre implementações conformes; ainda assim exige registo explícito na matriz de suporte caso a string da versão seja incrementada.
   - **MINOR (`1.x.0`):** adições estritamente aditivas (novos tipos de mensagem/capacidades negociáveis via `capabilities`, ex.: comandos da PoC v0.2). A compatibilidade entre `1.0.0` e `1.1.0` só existirá quando a Bridge declarar suporte explícito a ambas em `SUPPORTED_PROTOCOL_VERSIONS` e negociar o conjunto de `capabilities`.
   - **MAJOR (`2.0.0`):** qualquer alteração incompatível (remoção/renomeação de campos, mudança de semântica, mudança de tipo ou restrição mais apertada num campo existente). Exige:
     1. Incremento da versão major (`2.0.0`).
     2. Registo em ADR dedicada antes da alteração.
     3. Rejeição determinística de clientes v1 por servidores que apenas suportem v2 (ou suporte dual explicitamente versionado por namespace/envelope durante uma janela de migração).
