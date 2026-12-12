import test from "node:test";
import assert from "node:assert/strict";
import { extractVaultStudyMarkers } from "./doubts-parser";
import type { StudySession } from "@academic-os/contracts";

test("extractVaultStudyMarkers parses open and resolved #dúvida, ERRO:, and FC: items from Markdown", () => {
  const notePath =
    "contabilidade e sociedade/estudo autónomo/sessão exemplo de 01-12-2026 às 10h00.md";
  const session: StudySession = {
    notePath,
    title: "sessão exemplo de 01-12-2026 às 10h00",
    courseId: "contabilidade e sociedade",
    sessionType: "revisão",
    location: "estudo autónomo",
    date: "2026-12-01",
    time: "10:00",
    topic: "tópico sintético de exemplo",
  };

  const rawContent = `---
cadeira: contabilidade e sociedade
tipo: revisão
data: 2026-12-01
---

## Registos sintéticos de teste

- [ ] #dúvida Exemplo sintético de dúvida em aberto
- [x] #duvida Dúvida já esclarecida sem acento
- [ ] FC: Exemplo sintético de flashcard por processar
- [ ] ERRO: Exemplo sintético de erro por rever
- [ ] Tarefa normal sem etiqueta especial
`;

  const result = extractVaultStudyMarkers(
    [{ notePath, rawContent }],
    new Map([[notePath, session]]),
    new Set(["contabilidade e sociedade"]),
  );

  assert.equal(result.doubts.length, 2);
  assert.equal(result.doubts[0]?.status, "open");
  assert.equal(result.doubts[0]?.text, "Exemplo sintético de dúvida em aberto");
  assert.equal(result.doubts[0]?.lineNumber, 9);
  assert.equal(result.doubts[1]?.status, "resolved");
  assert.equal(result.doubts[1]?.text, "Dúvida já esclarecida sem acento");

  assert.equal(result.allMarkers.length, 4);
  assert.equal(
    result.allMarkers.filter((m) => m.kind === "flashcard").length,
    1,
  );
  assert.equal(result.allMarkers.filter((m) => m.kind === "error").length, 1);
});

test("extractVaultStudyMarkers ignores notes outside known courses", () => {
  const result = extractVaultStudyMarkers(
    [
      {
        notePath: "Hoje.md",
        rawContent: "- [ ] #dúvida Fora de cadeira conhecida",
      },
    ],
    new Map(),
    new Set(["gestão"]),
  );

  assert.equal(result.doubts.length, 0);
  assert.equal(result.allMarkers.length, 0);
});
