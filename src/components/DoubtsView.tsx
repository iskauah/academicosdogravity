import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { CourseId } from "@academic-os/contracts";
import {
  formatCourseDisplayName,
  formatPortugueseDate,
  formatSentenceTitle,
} from "../lib/academic-analytics";
import type {
  AcademicOverviewResponse,
  CourseAcademicSummary,
  DoubtStatus,
  StudyMarkerKind,
} from "../lib/types";

interface DoubtsViewProps {
  readonly data: AcademicOverviewResponse;
  readonly courseSummaries: readonly CourseAcademicSummary[];
  readonly onSelectCourse: (courseId: CourseId) => void;
}

type MarkerFilter = StudyMarkerKind | "all";
type DoubtStatusFilter = "all" | DoubtStatus;

const KIND_LABELS: Readonly<Record<StudyMarkerKind, string>> = {
  doubt: "Dúvida",
  error: "Erro por rever",
  flashcard: "Flashcard",
};

export function DoubtsView({
  data,
  courseSummaries,
  onSelectCourse,
}: DoubtsViewProps) {
  const [kindFilter, setKindFilter] = useState<MarkerFilter>("doubt");
  const [statusFilter, setStatusFilter] = useState<DoubtStatusFilter>("open");
  const [courseFilter, setCourseFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const counts = useMemo(
    () => ({
      doubt: data.studyMarkers.filter((m) => m.kind === "doubt").length,
      error: data.studyMarkers.filter((m) => m.kind === "error").length,
      flashcard: data.studyMarkers.filter((m) => m.kind === "flashcard").length,
      all: data.studyMarkers.length,
    }),
    [data.studyMarkers],
  );

  const filteredItems = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return data.studyMarkers.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) {
        return false;
      }
      if (statusFilter !== "all" && item.status !== statusFilter) {
        return false;
      }
      if (courseFilter !== "all" && item.courseId !== courseFilter) {
        return false;
      }
      if (query.length > 0) {
        const courseName = formatCourseDisplayName(item.courseId);
        const haystack =
          `${item.text} ${courseName} ${item.topic ?? ""} ${item.sourceNotePath}`.toLowerCase();
        return haystack.includes(query);
      }
      return true;
    });
  }, [courseFilter, data.studyMarkers, kindFilter, searchQuery, statusFilter]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          Dúvidas
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          Dificuldades por resolver extraídas em modo de leitura das tarefas{" "}
          <span className="font-mono text-xs text-slate-800">#dúvida</span> nas
          notas do Vault
        </p>
      </div>

      {/* Filters Toolbar */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="group"
            aria-label="Filtrar por tipo de registo de estudo"
            className="inline-flex items-center gap-1 overflow-x-auto rounded-lg bg-slate-100 p-1"
          >
            {(
              [
                { id: "doubt", label: `Dúvidas (${counts.doubt})` },
                { id: "error", label: `Erros (${counts.error})` },
                { id: "flashcard", label: `Flashcards (${counts.flashcard})` },
                { id: "all", label: `Todos (${counts.all})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setKindFilter(tab.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                  kindFilter === tab.id
                    ? "bg-white text-slate-900 shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div
            role="group"
            aria-label="Filtrar dúvidas por estado"
            className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1"
          >
            {(
              [
                { id: "open", label: "Em aberto" },
                { id: "resolved", label: "Resolvidas" },
                { id: "all", label: "Todas" },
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

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Pesquisar dúvida"
              placeholder="Pesquisar texto, tópico ou nota..."
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/15"
            />
          </div>

          <select
            aria-label="Filtrar dúvidas por cadeira"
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
      </div>

      {/* Extracted Items List */}
      <section className="rounded-xl border border-slate-200 bg-white">
        {filteredItems.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-slate-900">
              Nenhum registo encontrado para os filtros selecionados.
            </p>
            <p className="mx-auto mt-1.5 max-w-md text-xs text-slate-500">
              Para registar novas dificuldades no Obsidian, adicione uma tarefa
              Markdown no formato{" "}
              <span className="font-mono text-slate-700">
                - [ ] #dúvida Descrição da dúvida
              </span>{" "}
              e atualize a projeção.
            </p>
            {courseFilter !== "all" ||
            statusFilter !== "all" ||
            searchQuery.trim().length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setCourseFilter("all");
                  setStatusFilter("all");
                  setSearchQuery("");
                }}
                className="mt-4 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Mostrar todas as cadeiras
              </button>
            ) : null}
          </div>
        ) : (
          <ul className="divide-y divide-slate-200/80">
            {filteredItems.map((item) => (
              <li
                key={item.id}
                className="px-5 py-4 transition-colors hover:bg-slate-50/60"
              >
                <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
                  <p className="text-sm font-medium text-slate-900">
                    {item.text}
                  </p>
                  <span
                    className={`text-xs font-medium whitespace-nowrap ${
                      item.status === "open"
                        ? "text-amber-700"
                        : "text-emerald-700"
                    }`}
                  >
                    {item.status === "open" ? "Em aberto" : "Resolvida"}
                  </span>
                </div>

                <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                  <button
                    type="button"
                    onClick={() => onSelectCourse(item.courseId)}
                    className="font-medium text-slate-700 hover:text-blue-700 hover:underline"
                  >
                    {formatCourseDisplayName(item.courseId)}
                  </button>
                  <span aria-hidden="true">·</span>
                  <span>{KIND_LABELS[item.kind]}</span>
                  {item.topic ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{formatSentenceTitle(item.topic)}</span>
                    </>
                  ) : null}
                  {item.sessionDate ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatPortugueseDate(item.sessionDate)}
                      </span>
                    </>
                  ) : null}
                </div>

                <p className="mt-1 font-mono text-[11px] text-slate-400">
                  {item.sourceNotePath} · linha {item.lineNumber}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="text-xs text-slate-500">
        Modo de leitura ativo: a resolução de dúvidas é feita diretamente nas
        notas Markdown do Obsidian, mantendo o Vault como única fonte de
        verdade.
      </p>
    </div>
  );
}
