# ADR-001: Obsidian como Fonte de Verdade, Ciclo de Vida da Bridge e Concorrência Segura

- **Estado:** Aprovada
- **Data:** 2026-12-09
- **Contexto:** Academic OS (PoC v0.1 e PoC v0.2)

---

## 1. Contexto

O Academic OS é uma aplicação híbrida Web + Desktop com integração profunda com o Obsidian. O estudante já possui um vault ativo com convenções consolidadas (pastas por unidade curricular, frontmatter YAML em avaliações e sessões de estudo, tarefas `#dúvida`, `FC:` e `ERRO:`, e plugins ativos como Templater, Dataview, Zoottelkeeper e Iconize).

A arquitetura precisa de evoluir por fases sem duplicar fontes de verdade, sem corromper notas reais e respeitando as restrições do ambiente Windows 11 ARM64 com Node.js v26.

---

## 2. Decisões Arquiteturais

### 2.1 Obsidian como Única Fonte de Verdade (SSoT)

- Todos os dados académicos autoritativos residem exclusivamente em ficheiros Markdown e frontmatter YAML dentro do Vault.
- Qualquer estado mantido pela `@academic-os/local-bridge` — em memória na PoC ou em SQLite em fases futuras — é estritamente uma **projeção derivada e reconstruível** (*ephemeral read index*), nunca uma segunda base de dados autoritativa.
- Os pacotes `@academic-os/contracts` e `@academic-os/domain` permanecem puros (TypeScript isomórfico sem I/O nem dependência da API do Obsidian ou de APIs Node-only).

### 2.2 Separação Estrita entre PoC v0.1 e PoC v0.2

- **PoC v0.1 (Read-Only):**
  - Apenas leitura, snapshot inicial, deteção de alterações e reconciliação após reinício.
  - Nenhum endpoint ou comando de escrita é criado nesta versão.
  - **Critério de conclusão:** reconhecimento das unidades curriculares, avaliações/pesos e sessões/próximas ações validado por testes automatizados e execução ponta-a-ponta sobre `fixtures/test-vault/` com zero escritas no vault.
- **PoC v0.2 (Controlled Write):**
  - Introduz criação de sessões e atualização controlada de propriedades YAML.
  - Exige chaves de idempotência, controlo de concorrência otimista serializado por ficheiro e bloqueio explícito de sobrescritas.
  - **Critério de conclusão:** todos os testes da v0.1 a verde, teste dedicado de concorrência simultânea sem condição de corrida e idempotência verificada.

### 2.3 Ciclo de Vida Manual da Local Bridge na PoC

- Durante a PoC, a `Local Bridge` é iniciada **manualmente** em modo de desenvolvimento e escuta exclusivamente em `127.0.0.1` (nunca `0.0.0.0`), com autenticação por token local e validação de `Host`/`Origin`.
- O `@academic-os/obsidian-plugin` funciona exclusivamente como **cliente WebSocket** da Bridge:
  - Verifica/estabelece ligação mediante handshake autenticado.
  - Se a Bridge estiver desligada, o plugin mantém o Obsidian plenamente operacional, sinaliza o estado desligado e aplica reconexão com *backoff* exponencial.
  - Ao restabelecer ligação, envia um snapshot completo idempotente para reconciliar o estado.
- O arranque automático e a supervisão do ciclo de vida da Bridge ficam reservados para a futura aplicação Desktop (Tauri 2).

### 2.4 Protocolo Obrigatório de Concorrência Segura (PoC v0.2)

Uma simples comparação de hashes antes de escrever **não é suficiente** para garantir segurança de escrita, pois duas operações concorrentes podem ler o mesmo conteúdo e calcular o mesmo hash antes de qualquer escrita ocorrer, provocando uma condição de corrida (*Time-Of-Check to Time-Of-Use* / perda silenciosa de atualização).

Por isso, todas as operações de escrita da PoC v0.2 deverão executar **dentro de uma fila serializada por caminho normalizado de ficheiro (`vaultPath`)**:

1. Entrar na fila de serialização do ficheiro alvo.
2. Ler o conteúdo atual do ficheiro.
3. Calcular o hash determinístico do conteúdo atual.
4. Comparar o hash atual com a versão esperada recebida no comando.
5. Escrever apenas se o hash coincidir (caso contrário, abortar com erro explícito de conflito, sem sobrescrever).
6. Recalcular e devolver a nova versão/hash confirmada antes de libertar a fila.

**Requisito de teste obrigatório (PoC v0.2):** um teste automatizado deverá disparar duas operações de escrita simultâneas sobre o mesmo ficheiro (com a mesma versão base esperada) e provar que exatamente uma sucede e a segunda é bloqueada por conflito de versão, sem interleaving nem corrupção.

### 2.5 Restrições de Ambiente e Isolamento

- **Windows 11 ARM64:** evitar módulos nativos C/C++ (ex.: não usar `better-sqlite3`). Para SQLite futuro, optar por `node:sqlite` (embutido no Node 26) ou SQLite no backend Rust do Tauri 2.
- **PowerShell 5.1:** não modificar a `ExecutionPolicy` do sistema; recorrer a executáveis nativos `.exe` / `.cmd`.
- **Isolamento do Vault:** o vault de produção permanece fora deste repositório; todos os testes da PoC usam fixtures sintéticas em `fixtures/test-vault/`.

---

## 3. Consequências

- **Positivas:** fronteiras claras desde o dia 1, zero risco de perda de dados pessoais durante a PoC, facilidade de migração futura para Tauri 2 e SQLite sem reescrever `contracts`, `domain` ou o plugin Obsidian.
- **Trade-offs aceites:** na PoC, o utilizador inicia a Bridge manualmente e a escrita controlada só entra após a fundação read-only estar provada.
