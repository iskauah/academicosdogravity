# Academic OS — Arquitetura da Local Bridge (PoC v0.1 Read-Only)

- **Pacote:** `@academic-os/local-bridge`
- **Protocolo:** `1.0.0` (`@academic-os/contracts`, preservado sem alterações)
- **Bind de rede:** exclusivamente `127.0.0.1` (qualquer tentativa de configurar `0.0.0.0` ou outro endereço lança erro no arranque)
- **Âmbito:** estritamente *Read-Only* (zero escrita no Vault, zero persistência SQL, zero endpoints de escrita)

---

## 1. Papel da Local Bridge na Arquitetura

A Local Bridge **não é uma segunda fonte de verdade**. Mantém apenas uma projeção derivada em memória (reconstruível a partir de um `VaultSnapshot`) e assume exclusivamente:

1. **Segurança local baseada em credenciais por papel:** bind em `127.0.0.1`, dois tokens independentes de 256 bits (`producerToken` e `consumerToken`), papel imutável derivado pelo servidor (`authenticatedRole`), validação de `Host` e `Origin` segregada por papel, sanitização multi-segredo de logs e erros.
2. **Validação de protocolo:** todas as mensagens atravessam os schemas Zod v1.0.0 de `@academic-os/contracts`.
3. **Integridade de sessão, sequência e estado:** produtor único ativo por `vaultId`, revogação permanente no servidor, monotonicidade de `sequence`, deduplicação idempotente, isolamento multi-Vault, atualização atómica e reconciliação por snapshot.
4. **Distribuição local:** endpoints HTTP *read-only* e canal WebSocket autenticado para o futuro plugin Obsidian (produtor) e futuros clientes de consulta (consumidores).

---

## 2. Credenciais por Papel e Matriz de Permissões

### Separação criptográfica de credenciais
No arranque, a Bridge gera **dois tokens criptograficamente independentes** (cada um com 256 bits via `crypto.randomBytes(32).toString("base64url")`) e recusa qualquer configuração em que os dois tokens coincidam ou tenham menos de 256 bits:

- **`producerToken` → `authenticatedRole: "producer"`:** exclusivo do plugin Obsidian.
- **`consumerToken` → `authenticatedRole: "consumer"`:** exclusivo de aplicações de leitura (`desktop-app`, `web-app`).

O papel é determinado **exclusivamente pelo servidor** a partir do token validado (comparação em tempo constante sobre SHA-256 contra ambos os tokens, sem atalho) e gravado de forma imutável na sessão (`readonly authenticatedRole`) no momento do upgrade. `clientKind` nunca concede privilégios por si só.

### Matriz de Handshake WebSocket (`isClientKindAllowedForRole`)

| Credencial autenticada (`authenticatedRole`) | `clientKind` declarado | Resultado |
|---|---|---|
| `producer` | `obsidian-plugin` | **Aceite** |
| `producer` | `desktop-app` | **Rejeitado** (`UNAUTHORIZED` + close `1008`) |
| `producer` | `web-app` | **Rejeitado** (`UNAUTHORIZED` + close `1008`) |
| `consumer` | `desktop-app` | **Aceite** |
| `consumer` | `web-app` | **Aceite** |
| `consumer` | `obsidian-plugin` | **Rejeitado** (`UNAUTHORIZED` + close `1008`) |
| qualquer | `local-bridge` | **Rejeitado** (`UNAUTHORIZED` + close `1008`) |

- **Imutabilidade pós-handshake:** reenviar `handshake.request` numa sessão já estabelecida é rejeitado (`INVALID_MESSAGE`).
- **Autorização em todas as mensagens de produção (`vault.snapshot`, `note.upserted`, `note.deleted`, `note.renamed`):** exige simultaneamente `authenticatedRole === "producer"` **e** `clientKind === "obsidian-plugin"`.

### Matriz HTTP Read-Only (`HTTP_ENDPOINT_ALLOWED_ROLES`)

| Endpoint (`127.0.0.1`) | Método | Papéis autorizados | Notas |
|---|---|---|---|
| `GET /health` | `GET` | `consumer`, `producer` | Autenticação obrigatória (sem exceções). |
| `GET /status` (`?vaultId=`) | `GET` | `consumer`, `producer` | Estado do vault pedido ou ativo global. |
| `GET /snapshot` (`?vaultId=`) | `GET` | `consumer`, `producer` | Devolve `404` se não existir snapshot validado. |
| `GET /diagnostics` (`?vaultId=`) | `GET` | `consumer`, `producer` | Nunca expõe tokens nem segredos. |
| Qualquer `POST`/`PUT`/`PATCH`/`DELETE` | — | **Nenhum** (`405`) | Zero endpoints de escrita. |

### Política de `Origin` por papel
- **`producerAllowedOrigins`** (padrão `["app://obsidian.md"]`): origens `http://` e `https://` são **proibidas na configuração** (`BridgeSecurityGuard` lança erro). Produtores nativos autenticados com `producerToken` sem cabeçalho `Origin` continuam suportados.
- **`consumerAllowedOrigins`** (padrão `[]`, *fail-closed* para qualquer cabeçalho `Origin` até configuração explícita; clientes desktop nativos sem cabeçalho `Origin` continuam suportados com `consumerToken`): origens Web permitidas a consumidores **nunca** conseguem abrir sessões produtoras (rejeitadas com `403 FORBIDDEN_ORIGIN` no upgrade), e `app://obsidian.md` não é aceite para consumidores por defeito.
- `Origin` atua como defesa em profundidade e **nunca substitui a autenticação por token**.

---

## 3. Proteção dos Segredos e Limite de Segurança no Windows

- **Redação automática:** `BridgeLogger` redige simultaneamente **`producerToken` e `consumerToken`** em todas as mensagens, objetos aninhados e arrays, além de mascarar chaves sensíveis (`token`, `authorization`, `secret`, `password`, `cookie`, `apiKey`, `privateKey`).
- **Proibição absoluta:** nenhum token pode ser armazenado em `data.json` do plugin Obsidian, dentro do Vault, em ficheiros versionados no Git, em logs, em mensagens de erro ou em URLs.
- **Entrega segura do produtor (implementada na Mission 006):** `%LOCALAPPDATA%\academic-os\producer-session.json` é escrito atomicamente (ficheiro temporário exclusivo + `fsync` + `rename`) fora do Vault e do Git, com aplicação e verificação explícita de ACLs NTFS no Windows (`icacls.exe /inheritance:r /grant:r "*<SID>:..."` tanto na diretoria como no ficheiro, falhando de forma segura se as ACLs não forem válidas). No `stop()`, a Bridge só elimina o ficheiro se `sessionId` e `producerToken` ainda pertencerem à sua própria instância, evitando apagar credenciais de uma instância mais recente. O plugin valida as ACLs NTFS antes de ler e nunca chama `Plugin.saveData()`.
- **Limite explícito de confiança no Windows:** a separação `producerToken`/`consumerToken` protege eficazmente contra uma aplicação Web/Desktop comprometida que detenha apenas a credencial de consumidor. **Não protege contra *malware* nativo executado com os mesmos privilégios da conta de utilizador Windows**, que pelo modelo de segurança do SO pode ler ficheiros ou memória pertencentes à mesma conta.

---

## 4. Limitação de WebSockets em Browsers e Solução Futura Segura

A API nativa `new WebSocket(url, protocols)` dos browsers **não permite enviar cabeçalhos HTTP personalizados** como `Authorization: Bearer <consumerToken>` durante o *Upgrade* WebSocket (ao contrário do Node.js `ws` ou de clientes nativos).

- **Prática proibida:** **nunca** colocar `consumerToken` (ou qualquer token) na *query string* da URL (`ws://127.0.0.1:PORT/ws?token=...`), pois URLs vazam em históricos, DevTools, logs de rede e relatórios de erro.
- **Solução recomendada para a fase futura:**
  1. **Aplicação Desktop (Tauri 2 — alvo principal):** o backend Rust gere `consumerToken` exclusivamente em memória, liga-se à Local Bridge usando cabeçalhos nativos `Authorization: Bearer <consumerToken>`, e expõe apenas dados/eventos de leitura à WebView através de **Tauri IPC** (a UI WebView nunca toca no token nem na autenticação WebSocket).
  2. **Consumidor Web puro em browser (se futuramente suportado):** utilizar um adaptador/BFF local que injete o cabeçalho no servidor, ou introduzir numa revisão futura do protocolo um fluxo de troca autenticado via `fetch` `POST` (que suporta `Authorization: Bearer <consumerToken>` com validação estrita de `Origin`) por um **bilhete efémero de uso único** (ex.: TTL ≤ 15 s, estritamente limitado a `role: "consumer"`), ou cookie `HttpOnly; SameSite=Strict` restrito a loopback — mantendo sempre as sessões produtoras inacessíveis a browsers.

---

## 5. Política de Sessões (Produtor Único por Vault) e Confirmação v1.0.0

- Cada `vaultId` mantém um único `activeSessionId` produtor e um conjunto permanente `revokedSessionIds` validado no servidor em todas as mensagens (antes de duplicação ou reconciliação).
- A revogação é isolada por `vaultId`.
- `bridge.status` após `vault.snapshot` ou eventos incrementais é construído explicitamente para o `vaultId` da mensagem processada (`getStatus(vaultId)`), preservando o protocolo v1.0.0.
- O futuro produtor Obsidian na PoC v0.1 deve operar com fila serializada, 1 mensagem em voo, sem *pipelining*, verificando `activeVaultId`/`lastSequence`/`lastSnapshotId` e recorrendo sempre a snapshot completo após timeout, desconexão ou resposta ambígua (sem assumir distinção no fio entre aplicação nova e duplicado idempotente).
