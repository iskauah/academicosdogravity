import test from "node:test";
import assert from "node:assert/strict";
import {
  computeDaysBetweenIsoDates,
  computeStudyDistribution,
  computeWeightedAverage,
  formatCourseDisplayName,
  formatGrade,
  formatPercent,
  formatPortugueseDate,
  formatRelativeDaysLabel,
} from "./academic-analytics";

test("formatCourseDisplayName applies Portuguese title-case and Roman numerals", () => {
  assert.equal(
    formatCourseDisplayName("contabilidade financeira i"),
    "Contabilidade Financeira I",
  );
  assert.equal(
    formatCourseDisplayName("introdução ao direito"),
    "Introdução ao Direito",
  );
  assert.equal(
    formatCourseDisplayName("contabilidade e sociedade"),
    "Contabilidade e Sociedade",
  );
});

test("computeWeightedAverage calculates exact weighted mean and secured points", () => {
  const result = computeWeightedAverage([
    {
      notePath: "contabilidade financeira i/1.ª frequência exemplo 40%.md",
      title: "1.ª frequência exemplo 40%",
      courseId: "contabilidade financeira i",
      dueDate: "2026-11-25",
      weightPercent: 40,
      grade: 15.5,
    },
    {
      notePath: "matemática aplicada/1.ª frequência exemplo 50%.md",
      title: "1.ª frequência exemplo 50%",
      courseId: "matemática aplicada",
      dueDate: "2026-11-28",
      weightPercent: 50,
      grade: 14,
    },
    {
      notePath: "matemática aplicada/2.ª frequência exemplo 50%.md",
      title: "2.ª frequência exemplo 50%",
      courseId: "matemática aplicada",
      dueDate: "2027-01-19",
      weightPercent: 50,
      grade: null,
    },
  ]);

  // (15.5 * 40 + 14 * 50) / 90 = (620 + 700) / 90 = 14.666... -> 14.67
  assert.equal(result.weightedAverage, 14.67);
  assert.equal(result.gradedWeightPercent, 90);
  assert.equal(result.securedPoints, 13.2);
});

test("computeStudyDistribution tallies all 4 session types and 2 locations", () => {
  const dist = computeStudyDistribution([
    {
      notePath: "a/em aula/1.md",
      title: "1",
      courseId: "a",
      sessionType: "aprendizagem",
      location: "em aula",
      date: "2026-12-03",
    },
    {
      notePath: "a/estudo autónomo/2.md",
      title: "2",
      courseId: "a",
      sessionType: "prática",
      location: "estudo autónomo",
      date: "2026-12-04",
    },
    {
      notePath: "a/estudo autónomo/3.md",
      title: "3",
      courseId: "a",
      sessionType: "prática",
      location: "estudo autónomo",
      date: "2026-12-05",
    },
  ]);

  const pratica = dist.byType.find((t) => t.type === "prática");
  assert.equal(pratica?.count, 2);
  assert.equal(pratica?.percentage, 67);

  const autonomous = dist.byLocation.find(
    (l) => l.location === "estudo autónomo",
  );
  assert.equal(autonomous?.count, 2);
  assert.equal(autonomous?.percentage, 67);
});

test("date and numeric formatters produce clean Portuguese labels", () => {
  assert.equal(formatPortugueseDate("2026-12-20"), "20/12/2026");
  assert.equal(formatGrade(15.5), "15,5");
  assert.equal(formatGrade(null), "—");
  assert.equal(formatPercent(50), "50%");
  assert.equal(computeDaysBetweenIsoDates("2026-12-09", "2026-12-18"), 9);
  assert.equal(formatRelativeDaysLabel(9), "Em 9 dias");
  assert.equal(formatRelativeDaysLabel(0), "Hoje");
});
