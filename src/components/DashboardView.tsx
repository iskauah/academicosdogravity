import { ArrowRight } from "lucide-react";
import type { CourseId } from "@academic-os/contracts";
import {
  computeStudyDistribution,
  computeWeightedAverage,
  enrichAssessments,
  formatCourseDisplayName,
  formatGrade,
  formatPercent,
  formatPortugueseDate,
  formatRelativeDaysLabel,
  formatSentenceTitle,
} from "../lib/academic-analytics";
import type {
  AcademicOverviewResponse,
  AcademicSectionId,
  CourseAcademicSummary,
} from "../lib/types";

interface DashboardViewProps {
  readonly data: AcademicOverviewResponse;
  readonly courseSummaries: readonly CourseAcademicSummary[];
  readonly onNavigate: (section: AcademicSectionId) => void;
  readonly onSelectCourse: (courseId: CourseId) => void;
}

export function DashboardView({
  data,
  courseSummaries,
  onNavigate,
  onSelectCourse,
}: DashboardViewProps) {
  const { snapshot, referenceDate, doubts } = data;
  const enrichedAssessments = enrichAssessments(snapshot, referenceDate);
  const globalGrades = computeWeightedAverage(snapshot.assessments);
  const gradedCount = enrichedAssessments.filter(
    (a) => a.status === "graded",
  ).length;
  const upcomingAssessments = enrichedAssessments
    .filter((a) => a.status === "scheduled")
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const nextExam = upcomingAssessments[0] ?? null;

  const studyDist = computeStudyDistribution(snapshot.studySessions);
  const openDoubts = doubts.filter((d) => d.status === "open");
  const weightWarnings = courseSummaries.filter(
    (c) => c.weightStatus === "incomplete" || c.weightStatus === "exceeds_100",
  );

  const autonomousCount =
    studyDist.byLocation.find((l) => l.location === "estudo autónomo")?.count ??
    0;
  const inClassCount =
    studyDist.byLocation.find((l) => l.location === "em aula")?.count ?? 0;

  return (
    <div className="space-y-8">
      {/* Page Title */}
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Visão geral académica
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Projeção derivada do Vault <span className="font-medium text-slate-800">{snapshot.vault.vaultName}</span>
          {" · "}
          <span>{snapshot.courses.length} unidades curriculares</span>
          {" · "}
          <span>Referência {formatPortugueseDate(referenceDate)}</span>
        </p>
      </div>

      {/* 4-Column KPI Strip (single elevation, consistent 1px hairline grid across all breakpoints) */}
      <section
        aria-label="Indicadores académicos principais"
        className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-2 lg:grid-cols-4"
      >
        <div className="bg-white p-5">
          <p className="text-xs font-medium text-slate-500">Média ponderada</p>
          <p className="mt-2 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {globalGrades.weightedAverage !== null
              ? `${formatGrade(globalGrades.weightedAverage)} / 20`
              : "—"}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {gradedCount}{" "}
            {gradedCount === 1
              ? "avaliação classificada"
              : "avaliações classificadas"}
          </p>
        </div>

        <div className="bg-white p-5">
          <p className="text-xs font-medium text-slate-500">Próximas provas</p>
          <p className="mt-2 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {upcomingAssessments.length}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {nextExam !== null
              ? `Seguinte: ${formatPortugueseDate(nextExam.dueDate)} (${formatRelativeDaysLabel(nextExam.daysUntilDue)})`
              : "Sem provas agendadas"}
          </p>
        </div>

        <div className="bg-white p-5">
          <p className="text-xs font-medium text-slate-500">
            Sessões de estudo
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {snapshot.studySessions.length}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {autonomousCount} autónomas · {inClassCount} em aula
          </p>
        </div>

        <div className="bg-white p-5">
          <p className="text-xs font-medium text-slate-500">
            Dúvidas em aberto
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold tracking-tight text-slate-900 tabular-nums">
            {openDoubts.length}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {snapshot.nextActions.length} próximas ações ativas
          </p>
        </div>
      </section>

      {/* Main 2-Column Analytical Grid */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Left Column: Upcoming Assessments & Active Next Actions */}
        <div className="space-y-6 xl:col-span-7">
          {/* Upcoming Assessments */}
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Próximas avaliações
                </h2>
                <p className="text-xs text-slate-500">
                  Ordenadas por data de realização
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("assessments")}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
              >
                Ver todas
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {upcomingAssessments.length === 0 ? (
              <div className="px-5 py-8 text-center text-sm text-slate-500">
                Nenhuma avaliação agendada no snapshot atual.
              </div>
            ) : (
              <>
                {/* Mobile stacked list (prevents horizontal clipping on 390px screens) */}
                <ul className="divide-y divide-slate-200/80 sm:hidden">
                  {upcomingAssessments.slice(0, 5).map((assessment) => {
                    const isSoon =
                      assessment.daysUntilDue !== null &&
                      assessment.daysUntilDue <= 14;
                    return (
                      <li key={assessment.notePath} className="px-5 py-3.5">
                        <div className="flex items-baseline justify-between gap-3">
                          <p className="text-sm font-medium text-slate-900">
                            {formatSentenceTitle(assessment.title)}
                          </p>
                          <span className="font-mono text-xs text-slate-700 tabular-nums shrink-0">
                            {formatPercent(assessment.weightPercent)}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                          <button
                            type="button"
                            onClick={() => onSelectCourse(assessment.courseId)}
                            className="font-medium text-slate-700 hover:text-blue-700"
                          >
                            {assessment.courseName}
                          </button>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono text-slate-800 tabular-nums">
                            {formatPortugueseDate(assessment.dueDate)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              isSoon
                                ? "font-medium text-amber-700"
                                : "text-slate-500"
                            }
                          >
                            {formatRelativeDaysLabel(assessment.daysUntilDue)}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>

                {/* Desktop & Tablet high-density table */}
                <div className="hidden overflow-x-auto sm:block">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                        <th className="px-5 py-2.5">Avaliação</th>
                        <th className="px-3 py-2.5">Cadeira</th>
                        <th className="px-3 py-2.5 text-right">Peso</th>
                        <th className="px-5 py-2.5 text-right">Data</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/80">
                      {upcomingAssessments.slice(0, 5).map((assessment) => {
                        const isSoon =
                          assessment.daysUntilDue !== null &&
                          assessment.daysUntilDue <= 14;
                        return (
                          <tr
                            key={assessment.notePath}
                            className="transition-colors hover:bg-slate-50/70"
                          >
                            <td className="px-5 py-3 font-medium text-slate-900">
                              {formatSentenceTitle(assessment.title)}
                            </td>
                            <td className="px-3 py-3 text-slate-600">
                              <button
                                type="button"
                                onClick={() =>
                                  onSelectCourse(assessment.courseId)
                                }
                                className="text-left transition-colors hover:text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
                              >
                                {assessment.courseName}
                              </button>
                            </td>
                            <td className="px-3 py-3 text-right font-mono text-xs text-slate-700 tabular-nums">
                              {formatPercent(assessment.weightPercent)}
                            </td>
                            <td className="px-5 py-3 text-right whitespace-nowrap">
                              <span className="font-mono text-xs text-slate-900 tabular-nums">
                                {formatPortugueseDate(assessment.dueDate)}
                              </span>
                              <span
                                className="mx-1.5 text-slate-300"
                                aria-hidden="true"
                              >
                                ·
                              </span>
                              <span
                                className={`text-xs ${
                                  isSoon
                                    ? "font-medium text-amber-700"
                                    : "text-slate-500"
                                }`}
                              >
                                {formatRelativeDaysLabel(
                                  assessment.daysUntilDue,
                                )}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>

          {/* Active Next Actions by Course */}
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Próximas ações por cadeira
                </h2>
                <p className="text-xs text-slate-500">
                  Derivadas automaticamente da sessão mais recente de cada unidade curricular
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("actions")}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
              >
                Abrir lista
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {snapshot.nextActions.length === 0 ? (
              <div className="px-5 py-8 text-center text-sm text-slate-500">
                Sem próximas ações registadas nas sessões de estudo.
              </div>
            ) : (
              <ul className="divide-y divide-slate-200/80">
                {snapshot.nextActions.map((action) => (
                  <li
                    key={`${action.courseId}-${action.sourceNotePath}`}
                    className="flex flex-col gap-1 px-5 py-3.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900">
                        {action.description}
                      </p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                        <button
                          type="button"
                          onClick={() => onSelectCourse(action.courseId)}
                          className="font-medium text-slate-700 transition-colors hover:text-blue-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
                        >
                          {formatCourseDisplayName(action.courseId)}
                        </button>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {formatPortugueseDate(action.sessionDate)}
                          {action.sessionTime ? ` ${action.sessionTime}` : ""}
                        </span>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        {/* Right Column: Study Distribution, Open Doubts, Weight Consistency */}
        <div className="space-y-6 xl:col-span-5">
          {/* Study Distribution */}
          <section className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Distribuição do estudo
                </h2>
                <p className="text-xs text-slate-500">
                  Por tipologia metodológica
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("sessions")}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
              >
                Histórico
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-5 space-y-3.5">
              {studyDist.byType.map((item) => (
                <div key={item.type}>
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700">
                      {item.label}
                    </span>
                    <span className="font-mono text-slate-600 tabular-nums">
                      {item.count}{" "}
                      <span className="text-slate-400">
                        ({item.percentage}%)
                      </span>
                    </span>
                  </div>
                  <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-blue-700 transition-[width] duration-200"
                      style={{ width: `${item.percentage}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-5 grid grid-cols-2 gap-4 border-t border-slate-200 pt-4">
              {studyDist.byLocation.map((loc) => (
                <div key={loc.location}>
                  <p className="text-xs text-slate-500">{loc.label}</p>
                  <p className="mt-0.5 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                    {loc.count}{" "}
                    <span className="text-xs font-normal text-slate-500">
                      ({loc.percentage}%)
                    </span>
                  </p>
                </div>
              ))}
            </div>
          </section>

          {/* Open Doubts Preview */}
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  Dúvidas por resolver
                </h2>
                <p className="text-xs text-slate-500">
                  Tarefas #dúvida em aberto no Vault
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate("doubts")}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
              >
                Consultar
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {openDoubts.length === 0 ? (
              <div className="px-5 py-6 text-sm text-slate-500">
                Nenhuma dúvida em aberto identificada nas notas atuais.
              </div>
            ) : (
              <ul className="divide-y divide-slate-200/80">
                {openDoubts.slice(0, 4).map((doubt) => (
                  <li key={doubt.id} className="px-5 py-3.5">
                    <p className="text-sm font-medium text-slate-900">
                      {doubt.text}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      <button
                        type="button"
                        onClick={() => onSelectCourse(doubt.courseId)}
                        className="font-medium text-slate-700 hover:text-blue-700 hover:underline"
                      >
                        {formatCourseDisplayName(doubt.courseId)}
                      </button>
                      {doubt.sessionDate ? (
                        <>
                          <span aria-hidden="true"> · </span>
                          <span className="font-mono tabular-nums">
                            {formatPortugueseDate(doubt.sessionDate)}
                          </span>
                        </>
                      ) : null}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Domain Consistency Warnings (Weight coverage) */}
          {weightWarnings.length > 0 ? (
            <section
              aria-label="Avisos de ponderação das unidades curriculares"
              className="rounded-xl border border-slate-200 bg-white p-5"
            >
              <h2 className="text-base font-semibold text-slate-900">
                Consistência de ponderações
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Detetado automaticamente pelo motor de domínio
              </p>
              <ul className="mt-3 divide-y divide-slate-200/80">
                {weightWarnings.map((course) => (
                  <li
                    key={course.course.id}
                    className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() => onSelectCourse(course.course.id)}
                        className="text-sm font-medium text-slate-900 hover:text-blue-700 hover:underline"
                      >
                        {course.displayName}
                      </button>
                      <p className="text-xs text-slate-500">
                        {course.weightStatus === "incomplete"
                          ? `Faltam ${formatPercent(100 - course.totalWeightPercent)} por configurar no Vault`
                          : `Soma excede 100% em ${formatPercent(course.totalWeightPercent - 100)}`}
                      </p>
                    </div>
                    <span
                      className={`font-mono text-xs font-semibold tabular-nums whitespace-nowrap ${
                        course.weightStatus === "exceeds_100"
                          ? "text-red-700"
                          : "text-amber-700"
                      }`}
                    >
                      {formatPercent(course.totalWeightPercent)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
