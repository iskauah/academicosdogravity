import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { CourseId } from "@academic-os/contracts";
import {
  formatCourseDisplayName,
  formatPortugueseDate,
} from "../lib/academic-analytics";
import type {
  AcademicOverviewResponse,
  CourseAcademicSummary,
} from "../lib/types";

interface NextActionsViewProps {
  readonly data: AcademicOverviewResponse;
  readonly courseSummaries: readonly CourseAcademicSummary[];
  readonly onSelectCourse: (courseId: CourseId) => void;
}

type ActionScope = "latest" | "all";

export function NextActionsView({
  data,
  courseSummaries,
  onSelectCourse,
}: NextActionsViewProps) {
  const [scope, setScope] = useState<ActionScope>("latest");
  const [courseFilter, setCourseFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const latestKeys = useMemo(
    () =>
      new Set(
        data.snapshot.nextActions.map(
          (a) => `${a.courseId}::${a.sourceNotePath}`,
        ),
      ),
    [data.snapshot.nextActions],
  );

  const visibleActions = useMemo(() => {
    const source =
      scope === "latest" ? data.snapshot.nextActions : data.allNextActions;
    const query = searchQuery.trim().toLowerCase();

    return [...source]
      .filter((action) => {
        if (courseFilter !== "all" && action.courseId !== courseFilter) {
          return false;
        }
        if (query.length > 0) {
          const courseName = formatCourseDisplayName(action.courseId);
          const haystack =
            `${action.description} ${courseName} ${action.sourceNotePath}`.toLowerCase();
          return haystack.includes(query);
        }
        return true;
      })
      .sort((a, b) => {
        const byDate = b.sessionDate.localeCompare(a.sessionDate);
        if (byDate !== 0) return byDate;
        const byTime = (b.sessionTime ?? "").localeCompare(a.sessionTime ?? "");
        if (byTime !== 0) return byTime;
        return a.courseId.localeCompare(b.courseId);
      });
  }, [
    courseFilter,
    data.allNextActions,
    data.snapshot.nextActions,
    scope,
    searchQuery,
  ]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Próximas ações
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Tarefas académicas extraídas da propriedade{" "}
          <span className="font-mono text-xs text-slate-800">proxima_acao</span>{" "}
          das sessões de estudo no Vault
        </p>
      </div>

      {/* Filters & Scope Switch */}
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
              aria-label="Pesquisar próxima ação"
              placeholder="Pesquisar tarefa ou cadeira..."
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          </div>

          <select
            aria-label="Filtrar próximas ações por cadeira"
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
          aria-label="Âmbito das próximas ações"
          className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1"
        >
          <button
            type="button"
            onClick={() => setScope("latest")}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
              scope === "latest"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Ativas por cadeira ({data.snapshot.nextActions.length})
          </button>
          <button
            type="button"
            onClick={() => setScope("all")}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
              scope === "all"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            Todas registadas ({data.allNextActions.length})
          </button>
        </div>
      </div>

      {/* Actions List */}
      <section className="rounded-xl border border-slate-200 bg-white">
        {visibleActions.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-slate-900">
              Nenhuma próxima ação encontrada para os filtros atuais.
            </p>
            <button
              type="button"
              onClick={() => {
                setCourseFilter("all");
                setSearchQuery("");
                setScope("latest");
              }}
              className="mt-3 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Repor filtros
            </button>
          </div>
        ) : (
          <ul className="divide-y divide-slate-200/80">
            {visibleActions.map((action) => {
              const isLatest = latestKeys.has(
                `${action.courseId}::${action.sourceNotePath}`,
              );
              return (
                <li
                  key={`${action.courseId}-${action.sourceNotePath}`}
                  className="px-5 py-4 transition-colors hover:bg-slate-50/60"
                >
                  <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
                    <p
                      className={`text-sm font-medium ${
                        isLatest ? "text-slate-900" : "text-slate-500"
                      }`}
                    >
                      {action.description}
                    </p>
                    <span
                      className={`text-xs whitespace-nowrap ${
                        isLatest
                          ? "font-medium text-blue-700"
                          : "text-slate-400"
                      }`}
                    >
                      {isLatest ? "Ação atual" : "Sessão anterior"}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                    <button
                      type="button"
                      onClick={() => onSelectCourse(action.courseId)}
                      className="font-medium text-slate-700 hover:text-blue-700 hover:underline"
                    >
                      {formatCourseDisplayName(action.courseId)}
                    </button>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {formatPortugueseDate(action.sessionDate)}
                      {action.sessionTime ? ` ${action.sessionTime}` : ""}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono text-[11px] text-slate-400">
                      {action.sourceNotePath}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
