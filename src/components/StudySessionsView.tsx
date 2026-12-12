import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import type {
  CourseId,
  StudySessionLocation,
  StudySessionType,
} from "@academic-os/contracts";
import {
  computeStudyDistribution,
  formatCourseDisplayName,
  formatPortugueseDate,
  formatSentenceTitle,
} from "../lib/academic-analytics";
import type {
  AcademicOverviewResponse,
  CourseAcademicSummary,
} from "../lib/types";

interface StudySessionsViewProps {
  readonly data: AcademicOverviewResponse;
  readonly courseSummaries: readonly CourseAcademicSummary[];
  readonly onSelectCourse: (courseId: CourseId) => void;
}

export function StudySessionsView({
  data,
  courseSummaries,
  onSelectCourse,
}: StudySessionsViewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [courseFilter, setCourseFilter] = useState<string>("all");
  const [typeFilter, setTypeFilter] = useState<"all" | StudySessionType>("all");
  const [locationFilter, setLocationFilter] = useState<
    "all" | StudySessionLocation
  >("all");

  const distribution = useMemo(
    () => computeStudyDistribution(data.snapshot.studySessions),
    [data.snapshot.studySessions],
  );

  const assessmentTitleByPath = useMemo(
    () =>
      new Map(
        data.snapshot.assessments.map((a) => [
          a.notePath,
          formatSentenceTitle(a.title),
        ]),
      ),
    [data.snapshot.assessments],
  );

  const filteredSessions = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return [...data.snapshot.studySessions]
      .filter((session) => {
        if (courseFilter !== "all" && session.courseId !== courseFilter) {
          return false;
        }
        if (typeFilter !== "all" && session.sessionType !== typeFilter) {
          return false;
        }
        if (locationFilter !== "all" && session.location !== locationFilter) {
          return false;
        }
        if (query.length > 0) {
          const courseName = formatCourseDisplayName(session.courseId);
          const haystack =
            `${session.title} ${courseName} ${session.topic ?? ""} ${session.nextAction ?? ""} ${session.sessionType}`.toLowerCase();
          return haystack.includes(query);
        }
        return true;
      })
      .sort((a, b) => {
        const byDate = b.date.localeCompare(a.date);
        if (byDate !== 0) return byDate;
        return (b.time ?? "").localeCompare(a.time ?? "");
      });
  }, [
    courseFilter,
    data.snapshot.studySessions,
    locationFilter,
    searchQuery,
    typeFilter,
  ]);

  const maxCourseSessions = useMemo(
    () => Math.max(1, ...courseSummaries.map((c) => c.sessions.length)),
    [courseSummaries],
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Sessões de estudo
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Histórico cronológico e distribuição por tipologia e contexto de estudo
        </p>
      </div>

      {/* Distribution Analytical Row */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* By Session Type */}
        <section className="rounded-xl border border-slate-200 bg-white p-5">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Distribuição por tipologia
              </h2>
              <p className="text-xs text-slate-500">
                Clique numa tipologia para filtrar o histórico
              </p>
            </div>
            {typeFilter !== "all" ? (
              <button
                type="button"
                onClick={() => setTypeFilter("all")}
                className="text-xs font-medium text-blue-700 hover:underline"
              >
                Ver todas
              </button>
            ) : null}
          </div>

          <div className="mt-4 space-y-3">
            {distribution.byType.map((item) => {
              const isSelected = typeFilter === item.type;
              return (
                <button
                  key={item.type}
                  type="button"
                  onClick={() => setTypeFilter(isSelected ? "all" : item.type)}
                  aria-pressed={isSelected}
                  className={`block w-full rounded-lg p-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                    isSelected ? "bg-blue-50/70" : "hover:bg-slate-50"
                  }`}
                >
                  <div className="flex items-center justify-between text-xs">
                    <span
                      className={`font-medium ${
                        isSelected ? "text-blue-800" : "text-slate-700"
                      }`}
                    >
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
                      className={`h-full rounded-full transition-[width] duration-200 ${
                        isSelected ? "bg-blue-700" : "bg-slate-700"
                      }`}
                      style={{ width: `${item.percentage}%` }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* By Location & Course */}
        <section className="rounded-xl border border-slate-200 bg-white p-5">
          <h2 className="text-sm font-semibold text-slate-900">
            Contexto e distribuição por cadeira
          </h2>
          <p className="text-xs text-slate-500">
            Equilíbrio entre estudo autónomo e trabalho em aula
          </p>

          <div className="mt-4 grid grid-cols-2 divide-x divide-slate-200 border-y border-slate-200">
            {distribution.byLocation.map((loc) => {
              const isSelected = locationFilter === loc.location;
              return (
                <button
                  key={loc.location}
                  type="button"
                  onClick={() =>
                    setLocationFilter(isSelected ? "all" : loc.location)
                  }
                  aria-pressed={isSelected}
                  className={`px-3 py-3 text-left transition-colors first:pl-1 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-600 ${
                    isSelected
                      ? "bg-blue-50/60"
                      : "hover:bg-slate-50/80"
                  }`}
                >
                  <p
                    className={`text-xs ${
                      isSelected
                        ? "font-medium text-blue-700"
                        : "text-slate-500"
                    }`}
                  >
                    {loc.label}
                  </p>
                  <p className="mt-1 font-mono text-lg font-semibold text-slate-900 tabular-nums">
                    {loc.count}{" "}
                    <span className="text-xs font-normal text-slate-500">
                      ({loc.percentage}%)
                    </span>
                  </p>
                </button>
              );
            })}
          </div>

          <div className="mt-4 space-y-2.5">
            {courseSummaries.map((course) => {
              const ratio = Math.round(
                (course.sessions.length / maxCourseSessions) * 100,
              );
              return (
                <div
                  key={course.course.id}
                  className="grid grid-cols-12 items-center gap-3 text-xs"
                >
                  <button
                    type="button"
                    onClick={() =>
                      setCourseFilter(
                        courseFilter === course.course.id
                          ? "all"
                          : course.course.id,
                      )
                    }
                    className={`col-span-6 truncate text-left transition-colors hover:text-blue-700 ${
                      courseFilter === course.course.id
                        ? "font-semibold text-blue-700"
                        : "text-slate-700"
                    }`}
                  >
                    {course.displayName}
                  </button>
                  <div className="col-span-4 h-1.5 overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full rounded-full bg-blue-700"
                      style={{ width: `${ratio}%` }}
                    />
                  </div>
                  <span className="col-span-2 text-right font-mono text-slate-600 tabular-nums">
                    {course.sessions.length}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      </div>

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
              aria-label="Pesquisar sessão de estudo"
              placeholder="Pesquisar matéria, sessão ou ação..."
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          </div>

          <select
            aria-label="Filtrar sessões por cadeira"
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
        </div>

        <div
          role="group"
          aria-label="Filtrar sessões por contexto"
          className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1"
        >
          {(
            [
              { id: "all", label: "Todos os contextos" },
              { id: "estudo autónomo", label: "Estudo autónomo" },
              { id: "em aula", label: "Em aula" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setLocationFilter(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                locationFilter === tab.id
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Chronological Session List */}
      <section className="rounded-xl border border-slate-200 bg-white">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <h2 className="text-sm font-semibold text-slate-900">
            Histórico de sessões ({filteredSessions.length})
          </h2>
          {courseFilter !== "all" ||
          typeFilter !== "all" ||
          locationFilter !== "all" ||
          searchQuery.trim().length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setCourseFilter("all");
                setTypeFilter("all");
                setLocationFilter("all");
                setSearchQuery("");
              }}
              className="text-xs font-medium text-blue-700 hover:underline"
            >
              Limpar filtros
            </button>
          ) : null}
        </div>

        {filteredSessions.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-slate-900">
              Nenhuma sessão encontrada com os filtros ativos.
            </p>
            <button
              type="button"
              onClick={() => {
                setCourseFilter("all");
                setTypeFilter("all");
                setLocationFilter("all");
                setSearchQuery("");
              }}
              className="mt-3 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Mostrar todas as sessões
            </button>
          </div>
        ) : (
          <ul className="divide-y divide-slate-200/80">
            {filteredSessions.map((session) => {
              const linkedAssessmentTitle =
                session.assessmentPath !== undefined
                  ? assessmentTitleByPath.get(session.assessmentPath)
                  : undefined;

              return (
                <li
                  key={session.notePath}
                  className="px-5 py-4 transition-colors hover:bg-slate-50/60"
                >
                  <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900">
                        {session.topic
                          ? formatSentenceTitle(session.topic)
                          : formatSentenceTitle(session.title)}
                      </p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                        <button
                          type="button"
                          onClick={() => onSelectCourse(session.courseId)}
                          className="font-medium text-slate-700 hover:text-blue-700 hover:underline"
                        >
                          {formatCourseDisplayName(session.courseId)}
                        </button>
                        <span aria-hidden="true">·</span>
                        <span>{formatSentenceTitle(session.sessionType)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatSentenceTitle(session.location)}</span>
                        {linkedAssessmentTitle !== undefined ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-slate-700">
                              Prova: {linkedAssessmentTitle}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>

                    <div className="font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                      {formatPortugueseDate(session.date)}
                      {session.time ? ` · ${session.time}` : ""}
                    </div>
                  </div>

                  {session.nextAction ? (
                    <p className="mt-2 text-xs text-slate-700">
                      <span className="font-medium text-slate-900">
                        Próxima ação:
                      </span>{" "}
                      {session.nextAction}
                    </p>
                  ) : null}
                  <p className="mt-1 font-mono text-[11px] text-slate-400">
                    {session.notePath}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
