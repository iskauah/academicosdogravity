import { useMemo, useState } from "react";
import { ArrowLeft, ChevronRight, Search } from "lucide-react";
import type { CourseId } from "@academic-os/contracts";
import {
  formatGrade,
  formatPercent,
  formatPortugueseDate,
  formatRelativeDaysLabel,
  formatSentenceTitle,
} from "../lib/academic-analytics";
import type { CourseAcademicSummary, VaultDoubtItem } from "../lib/types";

interface CoursesViewProps {
  readonly courseSummaries: readonly CourseAcademicSummary[];
  readonly doubts: readonly VaultDoubtItem[];
  readonly selectedCourseId: CourseId | null;
  readonly onSelectCourse: (courseId: CourseId | null) => void;
}

type WeightFilter = "all" | "complete" | "incomplete";

export function CoursesView({
  courseSummaries,
  doubts,
  selectedCourseId,
  onSelectCourse,
}: CoursesViewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [weightFilter, setWeightFilter] = useState<WeightFilter>("all");

  const selectedCourse = useMemo(
    () =>
      selectedCourseId !== null
        ? courseSummaries.find((c) => c.course.id === selectedCourseId) ?? null
        : null,
    [courseSummaries, selectedCourseId],
  );

  const filteredCourses = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return courseSummaries.filter((item) => {
      if (weightFilter === "complete" && item.weightStatus !== "complete") {
        return false;
      }
      if (
        weightFilter === "incomplete" &&
        item.weightStatus !== "incomplete" &&
        item.weightStatus !== "exceeds_100"
      ) {
        return false;
      }
      if (query.length > 0) {
        const haystack = `${item.displayName} ${item.course.folderPath} ${item.activeNextAction?.description ?? ""}`.toLowerCase();
        return haystack.includes(query);
      }
      return true;
    });
  }, [courseSummaries, searchQuery, weightFilter]);

  if (selectedCourse !== null) {
    const courseDoubts = doubts.filter(
      (d) => d.courseId === selectedCourse.course.id,
    );

    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <button
              type="button"
              onClick={() => onSelectCourse(null)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 transition-colors hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              Voltar às cadeiras
            </button>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-900">
              {selectedCourse.displayName}
            </h1>
            <p className="mt-1 font-mono text-xs text-slate-500">
              {selectedCourse.course.folderPath}/
            </p>
          </div>
        </div>

        {/* Course Metrics Strip */}
        <section className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-2 lg:grid-cols-4">
          <div className="bg-white p-5">
            <p className="text-xs font-medium text-slate-500">
              Média ponderada atual
            </p>
            <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {selectedCourse.currentWeightedAverage !== null
                ? `${formatGrade(selectedCourse.currentWeightedAverage)} / 20`
                : "—"}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {selectedCourse.gradedWeightPercent > 0
                ? `${formatGrade(selectedCourse.securedPoints)} val. garantidos (${formatPercent(selectedCourse.gradedWeightPercent)})`
                : "Ainda sem notas lançadas"}
            </p>
          </div>

          <div className="bg-white p-5">
            <p className="text-xs font-medium text-slate-500">
              Ponderação configurada
            </p>
            <p
              className={`mt-2 font-mono text-2xl font-semibold tabular-nums ${
                selectedCourse.weightStatus === "complete"
                  ? "text-emerald-700"
                  : selectedCourse.weightStatus === "exceeds_100"
                    ? "text-red-700"
                    : "text-amber-700"
              }`}
            >
              {formatPercent(selectedCourse.totalWeightPercent)}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {selectedCourse.assessments.length}{" "}
              {selectedCourse.assessments.length === 1
                ? "avaliação registada"
                : "avaliações registadas"}
            </p>
          </div>

          <div className="bg-white p-5">
            <p className="text-xs font-medium text-slate-500">
              Sessões de estudo
            </p>
            <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {selectedCourse.sessions.length}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {selectedCourse.sessionsByLocation["estudo autónomo"]} autónomas ·{" "}
              {selectedCourse.sessionsByLocation["em aula"]} em aula
            </p>
          </div>

          <div className="bg-white p-5">
            <p className="text-xs font-medium text-slate-500">Dúvidas</p>
            <p className="mt-2 font-mono text-2xl font-semibold text-slate-900 tabular-nums">
              {selectedCourse.openDoubtsCount}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              {selectedCourse.openDoubtsCount === 1
                ? "1 em aberto"
                : `${selectedCourse.openDoubtsCount} em aberto`}
            </p>
          </div>
        </section>

        {/* Active Next Action */}
        {selectedCourse.activeNextAction !== null ? (
          <section className="rounded-xl border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium text-slate-500">
              Próxima ação ativa
            </p>
            <p className="mt-1.5 text-base font-medium text-slate-900">
              {selectedCourse.activeNextAction.description}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Registada em{" "}
              <span className="font-mono tabular-nums">
                {formatPortugueseDate(
                  selectedCourse.activeNextAction.sessionDate,
                )}
                {selectedCourse.activeNextAction.sessionTime
                  ? ` ${selectedCourse.activeNextAction.sessionTime}`
                  : ""}
              </span>
              {" · "}
              <span className="font-mono">
                {selectedCourse.activeNextAction.sourceNotePath}
              </span>
            </p>
          </section>
        ) : null}

        {/* Assessments & Sessions Split */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="text-base font-semibold text-slate-900">
                Avaliações ({selectedCourse.assessments.length})
              </h2>
            </div>
            {selectedCourse.assessments.length === 0 ? (
              <p className="px-5 py-6 text-sm text-slate-500">
                Sem avaliações configuradas para esta unidade curricular.
              </p>
            ) : (
              <ul className="divide-y divide-slate-200/80">
                {selectedCourse.assessments.map((assessment) => (
                  <li
                    key={assessment.notePath}
                    className="flex items-center justify-between gap-4 px-5 py-3.5"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900">
                        {formatSentenceTitle(assessment.title)}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">
                        <span className="font-mono tabular-nums">
                          {formatPortugueseDate(assessment.dueDate)}
                        </span>
                        {" · "}
                        <span className="font-mono tabular-nums">
                          {formatPercent(assessment.weightPercent)}
                        </span>
                        {assessment.status === "scheduled" &&
                        assessment.daysUntilDue !== null
                          ? ` · ${formatRelativeDaysLabel(assessment.daysUntilDue)}`
                          : null}
                      </p>
                    </div>
                    <div className="text-right whitespace-nowrap">
                      {assessment.status === "graded" ? (
                        <span className="font-mono text-sm font-semibold text-emerald-700 tabular-nums">
                          {formatGrade(assessment.grade)} / 20
                        </span>
                      ) : assessment.status === "pending_grade" ? (
                        <span className="text-xs font-medium text-amber-700">
                          A aguardar nota
                        </span>
                      ) : (
                        <span className="text-xs font-medium text-slate-600">
                          Agendada
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-4">
              <h2 className="text-base font-semibold text-slate-900">
                Sessões de estudo ({selectedCourse.sessions.length})
              </h2>
            </div>
            {selectedCourse.sessions.length === 0 ? (
              <p className="px-5 py-6 text-sm text-slate-500">
                Sem sessões de estudo registadas para esta cadeira.
              </p>
            ) : (
              <ul className="divide-y divide-slate-200/80">
                {selectedCourse.sessions.map((session) => (
                  <li key={session.notePath} className="px-5 py-3.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <p className="text-sm font-medium text-slate-900">
                        {session.topic
                          ? formatSentenceTitle(session.topic)
                          : formatSentenceTitle(session.title)}
                      </p>
                      <span className="font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                        {formatPortugueseDate(session.date)}
                        {session.time ? ` ${session.time}` : ""}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-500">
                      {formatSentenceTitle(session.sessionType)} ·{" "}
                      {formatSentenceTitle(session.location)}
                    </p>
                    {session.nextAction ? (
                      <p className="mt-1.5 text-xs text-slate-700">
                        Próxima ação: {session.nextAction}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        {/* Course Doubts */}
        <section className="rounded-xl border border-slate-200 bg-white">
          <div className="border-b border-slate-200 px-5 py-4">
            <h2 className="text-base font-semibold text-slate-900">
              Dúvidas associadas ({courseDoubts.length})
            </h2>
          </div>
          {courseDoubts.length === 0 ? (
            <p className="px-5 py-6 text-sm text-slate-500">
              Sem tarefas <span className="font-mono text-xs">#dúvida</span>{" "}
              registadas nas notas desta unidade curricular.
            </p>
          ) : (
            <ul className="divide-y divide-slate-200/80">
              {courseDoubts.map((doubt) => (
                <li
                  key={doubt.id}
                  className="flex items-baseline justify-between gap-4 px-5 py-3.5"
                >
                  <div>
                    <p className="text-sm font-medium text-slate-900">
                      {doubt.text}
                    </p>
                    <p className="mt-0.5 font-mono text-xs text-slate-500">
                      {doubt.sourceNotePath} · linha {doubt.lineNumber}
                    </p>
                  </div>
                  <span
                    className={`text-xs font-medium whitespace-nowrap ${
                      doubt.status === "open"
                        ? "text-amber-700"
                        : "text-emerald-700"
                    }`}
                  >
                    {doubt.status === "open" ? "Em aberto" : "Resolvida"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Cadeiras
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Unidades curriculares descobertas a partir da estrutura de pastas do Vault
        </p>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1 max-w-md">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Pesquisar unidade curricular"
            placeholder="Pesquisar unidade curricular ou ação..."
            className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
          />
        </div>

        <div
          role="group"
          aria-label="Filtrar por estado de ponderação"
          className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1"
        >
          {(
            [
              { id: "all", label: "Todas" },
              { id: "complete", label: "Ponderação 100%" },
              { id: "incomplete", label: "Com aviso" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setWeightFilter(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                weightFilter === tab.id
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Course Grid */}
      {filteredCourses.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white px-6 py-12 text-center">
          <p className="text-sm font-medium text-slate-900">
            Nenhuma unidade curricular corresponde aos filtros atuais.
          </p>
          <button
            type="button"
            onClick={() => {
              setSearchQuery("");
              setWeightFilter("all");
            }}
            className="mt-3 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Limpar filtros
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          {filteredCourses.map((course) => (
            <article
              key={course.course.id}
              className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 transition-colors hover:border-slate-300"
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      {course.displayName}
                    </h2>
                    <p className="mt-0.5 font-mono text-xs text-slate-400">
                      {course.course.folderPath}
                    </p>
                  </div>
                  <span
                    className={`font-mono text-xs font-medium tabular-nums whitespace-nowrap ${
                      course.weightStatus === "complete"
                        ? "text-emerald-700"
                        : course.weightStatus === "exceeds_100"
                          ? "text-red-700"
                          : "text-amber-700"
                    }`}
                  >
                    {formatPercent(course.totalWeightPercent)} peso
                  </span>
                </div>

                {/* Metric Row */}
                <dl className="mt-4 grid grid-cols-3 gap-3 border-y border-slate-100 py-3">
                  <div>
                    <dt className="text-xs text-slate-500">Média atual</dt>
                    <dd className="mt-0.5 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                      {course.currentWeightedAverage !== null
                        ? formatGrade(course.currentWeightedAverage)
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500">Sessões</dt>
                    <dd className="mt-0.5 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                      {course.sessions.length}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-slate-500">Dúvidas</dt>
                    <dd className="mt-0.5 font-mono text-sm font-semibold text-slate-900 tabular-nums">
                      {course.openDoubtsCount}
                    </dd>
                  </div>
                </dl>

                {/* Next Assessment & Active Action */}
                <div className="mt-3.5 space-y-2 text-xs">
                  <p className="text-slate-600">
                    <span className="font-medium text-slate-800">
                      Próxima prova:
                    </span>{" "}
                    {course.nextAssessment !== null ? (
                      <>
                        {formatSentenceTitle(course.nextAssessment.title)}{" "}
                        <span className="font-mono text-slate-500 tabular-nums">
                          ({formatPortugueseDate(course.nextAssessment.dueDate)}
                          )
                        </span>
                      </>
                    ) : (
                      <span className="text-slate-400">Nenhuma agendada</span>
                    )}
                  </p>
                  <p className="text-slate-600">
                    <span className="font-medium text-slate-800">
                      Próxima ação:
                    </span>{" "}
                    {course.activeNextAction !== null ? (
                      course.activeNextAction.description
                    ) : (
                      <span className="text-slate-400">Não definida</span>
                    )}
                  </p>
                </div>
              </div>

              <div className="mt-4 flex justify-end border-t border-slate-100 pt-3">
                <button
                  type="button"
                  onClick={() => onSelectCourse(course.course.id)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 transition-colors hover:text-blue-900 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
                >
                  Consultar {course.displayName}
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
