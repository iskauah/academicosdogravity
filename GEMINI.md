---
description: Guardrails arquiteturais, de segurança e de processo do monorepo Academic OS.
---

# Academic OS — Regras do Repositório

Repositório do monorepo Academic OS (`C:\Users\iskau\Projects\academic-os`), independente do vault Obsidian de produção.

## Proteção e Isolamento do Vault
- **Nunca modificar o vault de produção** (`C:\Users\iskau\Documents\Insights\faculdade`), nunca instalar o plugin nele e nunca copiar notas reais, PDFs ou credenciais para este repositório.
- Usar exclusivamente dados sintéticos e `fixtures/test-vault/` para desenvolvimento e testes.
- A `Local Bridge` escuta exclusivamente em `127.0.0.1` (nunca `0.0.0.0`). Tokens/segredos locais nunca entram no Git.

## Arquitetura e Fronteiras de Pacotes
- **Obsidian como única fonte de verdade:** o estado da `Local Bridge` e o futuro SQLite são projeções derivadas e reconstruíveis.
- **Dependências unidirecionais (sem ciclos):**
  - `@academic-os/contracts`: apenas `zod`; zero imports de Node.js ou Obsidian; objetos `.strict()`, tipos inferidos via `z.infer` sem duplicação, versão explícita (`1.0.0`) verificada por lista branca (nunca *duck typing*) e `ProtocolError` sanitizado (sem stack traces nem chaves sensíveis).
  - `@academic-os/domain`: TypeScript puro sem I/O nem dependências de Obsidian/HTTP/WS.
  - `@academic-os/local-bridge`: arranque manual na PoC (sem auto-start); servidor local `127.0.0.1`.
  - `@academic-os/obsidian-plugin`: cliente WebSocket fino empacotado com `esbuild` (CJS, `obsidian` externo).
- **Separação de entregas:** PoC v0.1 é estritamente **Read-Only**; escrita controlada pertence apenas à PoC v0.2 e exige obrigatoriamente serialização por ficheiro (`vaultPath`) + protocolo de 6 passos (leitura → hash → comparação → fila por ficheiro → escrita condicional → confirmação da nova versão) com teste de duas escritas simultâneas.

## TypeScript, Testes e Processo
- Manter TypeScript `strict` (incl. `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`), zero `any` sem justificação explícita e `unknown` para qualquer entrada externa.
- `tsconfig.json` usa a condição `@academic-os/source` para `pnpm typecheck` e `pnpm test` funcionarem antes de `pnpm build`; `tsconfig.build.json` compila apenas `src/` (nunca emitir testes em `dist/`).
- **Nunca criar testes vazios** para forçar resultados verdes; se não existirem testes ou algo falhar, reportar com transparência.
- **Distinguir sempre nos relatórios:** código implementado vs. testes executados vs. comportamento demonstrado.
- **Não alterar versões de dependências**, não criar commits Git automaticamente e não instalar Rust, Tauri, SQLite ou frameworks frontend sem autorização explícita.
