import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { CourseId } from "@academic-os/contracts";
import type { AssessmentStatus } from "@academic-os/domain";
import {
  enrichAssessments,
  formatGrade,
  formatPercent,
  formatPortugueseDate,
  formatRelativeDaysLabel,
  formatSentenceTitle,
} from "../lib/academic-analytics";
import type {
  AcademicOverviewResponse,
  CourseAcademicSummary,
} from "../lib/types";

interface AssessmentsViewProps {
  readonly data: AcademicOverviewResponse;
  readonly courseSummaries: readonly CourseAcademicSummary[];
  readonly onSelectCourse: (courseId: CourseId) => void;
}

type StatusFilter = "all" | AssessmentStatus;
type SortOption = "dueDate" | "weightDesc" | "course";

export function AssessmentsView({
  data,
  courseSummaries,
  onSelectCourse,
}: AssessmentsViewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [courseFilter, setCourseFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sortBy, setSortBy] = useState<SortOption>("dueDate");

  const allAssessments = useMemo(
    () => enrichAssessments(data.snapshot, data.referenceDate),
    [data.snapshot, data.referenceDate],
  );

  const filteredAssessments = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const filtered = allAssessments.filter((assessment) => {
      if (courseFilter !== "all" && assessment.courseId !== courseFilter) {
        return false;
      }
      if (statusFilter !== "all" && assessment.status !== statusFilter) {
        return false;
      }
      if (query.length > 0) {
        const haystack =
          `${assessment.title} ${assessment.courseName} ${assessment.dueDate}`.toLowerCase();
        return haystack.includes(query);
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      if (sortBy === "weightDesc") {
        return b.weightPercent - a.weightPercent || a.dueDate.localeCompare(b.dueDate);
      }
      if (sortBy === "course") {
        return (
          a.courseName.localeCompare(b.courseName) ||
          a.dueDate.localeCompare(b.dueDate)
        );
      }
      return a.dueDate.localeCompare(b.dueDate);
    });
  }, [allAssessments, courseFilter, searchQuery, sortBy, statusFilter]);

  const statusCounts = useMemo(
    () => ({
      all: allAssessments.length,
      scheduled: allAssessments.filter((a) => a.status === "scheduled").length,
      graded: allAssessments.filter((a) => a.status === "graded").length,
      pending_grade: allAssessments.filter((a) => a.status === "pending_grade")
        .length,
    }),
    [allAssessments],
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Avaliações
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Notas atribuídas, ponderações por unidade curricular e calendário de provas
        </p>
      </div>

      {/* Weight Coverage Overview per Course (single-elevation hairline grid) */}
      <section aria-label="Cobertura de ponderações por cadeira">
        <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">
            Cobertura de ponderações por unidade curricular
          </h2>
          {courseFilter !== "all" ? (
            <button
              type="button"
              onClick={() => setCourseFilter("all")}
              className="text-xs font-medium text-blue-700 hover:underline"
            >
              Mostrar todas as cadeiras
            </button>
          ) : null}
        </div>

        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-2 lg:grid-cols-3">
          {courseSummaries.map((course) => {
            const isSelected = courseFilter === course.course.id;
            const barWidth = Math.min(100, course.totalWeightPercent);
            const barColor =
              course.weightStatus === "complete"
                ? "bg-emerald-600"
                : course.weightStatus === "exceeds_100"
                  ? "bg-red-600"
                  : "bg-amber-500";
            return (
              <button
                key={course.course.id}
                type="button"
                onClick={() =>
                  setCourseFilter(isSelected ? "all" : course.course.id)
                }
                aria-pressed={isSelected}
                className={`p-4 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-600 ${
                  isSelected
                    ? "bg-blue-50/70"
                    : "bg-white hover:bg-slate-50/80"
                }`}
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span
                    className={`truncate text-xs font-medium ${
                      isSelected ? "text-blue-900" : "text-slate-900"
                    }`}
                  >
                    {course.displayName}
                  </span>
                  <span
                    className={`font-mono text-xs font-semibold tabular-nums whitespace-nowrap ${
                      course.weightStatus === "complete"
                        ? "text-emerald-700"
                        : course.weightStatus === "exceeds_100"
                          ? "text-red-700"
                          : "text-amber-700"
                    }`}
                  >
                    {formatPercent(course.totalWeightPercent)}
                  </span>
                </div>
                <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={`h-full rounded-full ${barColor}`}
                    style={{ width: `${barWidth}%` }}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-slate-500">
                  {course.currentWeightedAverage !== null
                    ? `Média ${formatGrade(course.currentWeightedAverage)} · ${course.gradedCount}/${course.assessments.length} avaliadas`
                    : `${course.assessments.length} ${course.assessments.length === 1 ? "prova" : "provas"} · sem nota`}
                </p>
              </button>
            );
          })}
        </div>
      </section>

      {/* Filters Toolbar */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-full sm:w-64">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Pesquisar avaliação"
              placeholder="Pesquisar prova ou cadeira..."
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          </div>

          <select
            aria-label="Filtrar avaliações por cadeira"
            value={courseFilter}
            onChange={(e) => setCourseFilter(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
          >
            <option value="all">Todas as cadeiras</option>
            {courseSummaries.map((c) => (
              <option key={c.course.id} value={c.course.id}>
                {c.displayName}
              </option>
            ))}
          </select>

          <select
            aria-label="Ordenar avaliações"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortOption)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
          >
            <option value="dueDate">Ordenar por data</option>
            <option value="weightDesc">Maior ponderação</option>
            <option value="course">Unidade curricular</option>
          </select>
        </div>

        <div
          role="group"
          aria-label="Filtrar avaliações por estado"
          className="inline-flex items-center gap-1 overflow-x-auto rounded-lg bg-slate-100 p-1"
        >
          {(
            [
              { id: "all", label: `Todas (${statusCounts.all})` },
              { id: "scheduled", label: `Agendadas (${statusCounts.scheduled})` },
              { id: "graded", label: `Avaliadas (${statusCounts.graded})` },
              ...(statusCounts.pending_grade > 0
                ? [
                    {
                      id: "pending_grade" as const,
                      label: `Sem nota (${statusCounts.pending_grade})`,
                    },
                  ]
                : []),
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                statusFilter === tab.id
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* High-Density Data Table */}
      <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        {filteredAssessments.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-slate-900">
              Nenhuma avaliação encontrada para os critérios selecionados.
            </p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setCourseFilter("all");
                setStatusFilter("all");
              }}
              className="mt-3 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Repor filtros
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-medium text-slate-500">
                  <th className="px-5 py-3">Avaliação</th>
                  <th className="px-3 py-3">Unidade curricular</th>
                  <th className="px-3 py-3 text-right">Data</th>
                  <th className="px-3 py-3 text-right">Peso</th>
                  <th className="px-3 py-3 text-right">Nota</th>
                  <th className="px-3 py-3 text-right">Sessões</th>
                  <th className="px-5 py-3 text-right">Estado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/80">
                {filteredAssessments.map((assessment) => {
                  const isSoon =
                    assessment.status === "scheduled" &&
                    assessment.daysUntilDue !== null &&
                    assessment.daysUntilDue <= 14;
                  return (
                    <tr
                      key={assessment.notePath}
                      className="transition-colors hover:bg-slate-50/70"
                    >
                      <td className="px-5 py-3">
                        <p className="font-medium text-slate-900">
                          {formatSentenceTitle(assessment.title)}
                        </p>
                      </td>
                      <td className="px-3 py-3 text-slate-600">
                        <button
                          type="button"
                          onClick={() => onSelectCourse(assessment.courseId)}
                          className="text-left transition-colors hover:text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
                        >
                          {assessment.courseName}
                        </button>
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                        {formatPortugueseDate(assessment.dueDate)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                        {formatPercent(assessment.weightPercent)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-xs font-semibold tabular-nums whitespace-nowrap">
                        {assessment.status === "graded" ? (
                          <span className="text-emerald-700">
                            {formatGrade(assessment.grade)} / 20
                          </span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                        {assessment.linkedSessionsCount}
                      </td>
                      <td className="px-5 py-3 text-right text-xs whitespace-nowrap">
                        {assessment.status === "graded" ? (
                          <span className="font-medium text-emerald-700">
                            Avaliada
                          </span>
                        ) : assessment.status === "pending_grade" ? (
                          <span className="font-medium text-amber-700">
                            A aguardar nota
                          </span>
                        ) : (
                          <span
                            className={
                              isSoon
                                ? "font-medium text-amber-700"
                                : "text-slate-600"
                            }
                          >
                            Agendada ·{" "}
                            {formatRelativeDaysLabel(assessment.daysUntilDue)}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
