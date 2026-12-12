# Academic OS

Aplicação híbrida **Local-First**, **Modular**, **Event-Driven** e **Obsidian-Centric**, desenhada para integrar profundamente com o Obsidian mantendo o Vault como única fonte de verdade dos dados académicos.

> **Estado atual:** fundação inicial do monorepo (Mission 002). As funcionalidades da PoC ainda não estão implementadas.

---

## Arquitetura do Monorepo

| Pacote | Nome | Papel |
|---|---|---|
| `packages/contracts` | `@academic-os/contracts` | Protocolo versionado, envelopes de eventos e schemas de validação em runtime (`zod`). |
| `packages/domain` | `@academic-os/domain` | Modelo académico puro, normalização de caminhos, regras de classificação e projeções sem I/O. |
| `packages/local-bridge` | `@academic-os/local-bridge` | Servidor local Node.js em `127.0.0.1` (HTTP + WebSocket autenticado) que recebe eventos do plugin e mantém projeções derivadas. |
| `packages/obsidian-plugin` | `@academic-os/obsidian-plugin` | Plugin fino no Obsidian (cliente WebSocket) que observa alterações filtradas e envia snapshots/eventos validados para a Bridge. |

Decisões arquiteturais registadas em [docs/architecture/adr-001-obsidian-as-source-of-truth.md](docs/architecture/adr-001-obsidian-as-source-of-truth.md).

---

## Separação de Entregas da PoC

### PoC v0.1 — Read-Only

Âmbito estritamente de leitura sobre o Vault (zero escritas no Obsidian):

- Reconhecimento das unidades curriculares (descoberta dinâmica a partir da estrutura de pastas, suportando as seis unidades curriculares previstas e qualquer evolução futura).
- Leitura de avaliações e respetivos pesos, datas e notas.
- Identificação de sessões de estudo e próximas ações (`proxima_acao`).
- Envio de snapshot inicial completo após resolução do `metadataCache`.
- Deteção de alterações externas/incrementais (criação, modificação, renomeação e remoção).
- Reconciliação idempotente após reinício da Bridge ou queda temporária da ligação.

**Critérios de conclusão (PoC v0.1):**
1. Todos os testes unitários (`contracts`, `domain`, `obsidian-plugin`) e de integração (`local-bridge`) passam em `pnpm test`.
2. `pnpm typecheck` e `pnpm build` concluem sem erros.
3. Validação ponta-a-ponta sobre `fixtures/test-vault/` prova snapshot inicial, propagação incremental de eventos e reconciliação após reinício da Bridge sem qualquer escrita no vault.
4. Zero ficheiros pessoais ou modificações no vault de produção.

### PoC v0.2 — Controlled Write

Âmbito separado e posterior à aprovação da v0.1, adicionando escrita controlada:

- Criação de sessões de estudo respeitando as convenções de nomes e pastas.
- Atualização controlada de propriedades YAML (via `app.fileManager.processFrontMatter`, sem tocar em propriedades geridas por outros plugins, como `icon`).
- Idempotência de comandos por chave de operação.
- Controlo de concorrência otimista **com serialização por ficheiro**.
- Bloqueio explícito de sobrescritas silenciosas em caso de conflito.

**Critérios de conclusão (PoC v0.2):**
1. Todos os critérios da v0.1 mantêm-se a verde.
2. O fluxo de escrita segue integralmente os 6 passos de concorrência segura (ver secção abaixo e ADR-001).
3. Teste automatizado dedicado simula **duas operações simultâneas sobre o mesmo ficheiro** e prova que não existe condição de corrida nem perda silenciosa de dados.
4. Repetição de um comando com a mesma chave de idempotência não duplica ficheiros nem mutações.

---

## Ciclo de Vida da Local Bridge (PoC)

Na fase de PoC, **não existe arranque automático da Local Bridge**:

1. **Como iniciar a Bridge (quando implementada na v0.1):** manualmente num terminal de desenvolvimento a partir do pacote `@academic-os/local-bridge` (ex.: comando dedicado `dev` em `127.0.0.1` com token local).
2. **Como verificar disponibilidade:** pedido HTTP local ao endpoint de estado `GET http://127.0.0.1:<porta>/health` (a implementar na v0.1).
3. **Como o plugin Obsidian se liga:** o plugin atua exclusivamente como **cliente WebSocket**, ligando-se a `ws://127.0.0.1:<porta>` mediante handshake autenticado com token Bearer local.
4. **Como o plugin reage com a Bridge desligada:**
   - Nunca bloqueia o arranque nem a edição no Obsidian.
   - Apresenta estado discreto de «desligado» na *status bar*.
   - Tenta reconexão periódica com *backoff* exponencial limitado.
   - Assim que a Bridge volta a ficar disponível, executa novo handshake e envia um **snapshot completo idempotente** para reconciliar qualquer alteração ocorrida enquanto esteve offline.

A gestão automática do processo da Bridge pertence exclusivamente à futura aplicação Desktop (Tauri 2).

---

## Modelo de Concorrência Segura (Futuro — PoC v0.2)

Qualquer operação de escrita futura no Vault terá de respeitar obrigatoriamente esta sequência:

1. Leitura do conteúdo atual do ficheiro.
2. Cálculo do hash do conteúdo lido.
3. Comparação com a versão/hash esperado pelo cliente.
4. **Serialização por ficheiro** (fila/mutex por `vaultPath` normalizado).
5. Escrita apenas se a versão não mudou dentro da secção serializada.
6. Confirmação e devolução da nova versão/hash após persistência.

> **Nota crítica:** uma simples comparação de hashes **sem serialização por ficheiro** é insuficiente, pois duas operações concorrentes podem ler o mesmo hash simultaneamente, ambas passarem a verificação e a segunda sobrescrever silenciosamente a primeira (*TOCTOU / lost update*).

---

## Segurança e Isolamento do Vault

- Este repositório é **completamente independente** do vault de produção (`C:\Users\iskau\Documents\Insights\faculdade`).
- Desenvolvimento e testes usam exclusivamente `fixtures/test-vault/` com notas 100% sintéticas (sem dados pessoais nem PDFs reais).
- A Local Bridge ficará vinculada exclusivamente a `127.0.0.1` (nunca `0.0.0.0`).
- Tokens e variáveis de ambiente locais nunca entram no Git (`.gitignore`).

---

## Ambiente e Comandos (Windows 11 ARM64)

- **PowerShell 5.1:** a `ExecutionPolicy` do sistema não é alterada. Utilize diretamente os executáveis nativos `.exe` (`pnpm`, `git`, `node`) e `.cmd` (`npm.cmd`) quando necessário.
- **Módulos nativos:** evitar dependências nativas C/C++ (como `better-sqlite3`) para manter compatibilidade limpa em Windows ARM64.

### Scripts raiz

```powershell
pnpm typecheck
pnpm test
pnpm build
```
