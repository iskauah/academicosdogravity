import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  CalendarClock,
  CheckSquare,
  Clock,
  HelpCircle,
  LayoutDashboard,
  Menu,
  RefreshCw,
  X,
} from "lucide-react";
import type { CourseId } from "@academic-os/contracts";
import { AssessmentsView } from "./components/AssessmentsView";
import { CoursesView } from "./components/CoursesView";
import { DashboardView } from "./components/DashboardView";
import { DoubtsView } from "./components/DoubtsView";
import { NextActionsView } from "./components/NextActionsView";
import { StudySessionsView } from "./components/StudySessionsView";
import {
  buildCourseAcademicSummaries,
  formatCourseDisplayName,
} from "./lib/academic-analytics";
import type {
  AcademicOverviewResponse,
  AcademicSectionId,
} from "./lib/types";

interface NavItemConfig {
  readonly id: AcademicSectionId;
  readonly label: string;
  readonly icon: typeof LayoutDashboard;
}

const NAV_ITEMS: readonly NavItemConfig[] = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
  { id: "courses", label: "Cadeiras", icon: BookOpen },
  { id: "assessments", label: "Avaliações", icon: CalendarClock },
  { id: "sessions", label: "Sessões de estudo", icon: Clock },
  { id: "actions", label: "Próximas ações", icon: CheckSquare },
  { id: "doubts", label: "Dúvidas", icon: HelpCircle },
];

const SECTION_TITLES: Readonly<Record<AcademicSectionId, string>> = {
  dashboard: "Dashboard",
  courses: "Cadeiras",
  assessments: "Avaliações",
  sessions: "Sessões de estudo",
  actions: "Próximas ações",
  doubts: "Dúvidas",
};

function LoadingSkeleton() {
  return (
    <div className="space-y-8" aria-busy="true" aria-label="A carregar projeção académica">
      <div className="space-y-2">
        <div className="h-7 w-56 animate-pulse rounded-md bg-slate-200/80" />
        <div className="h-4 w-80 animate-pulse rounded-md bg-slate-200/60" />
      </div>
      <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0">
        {[0, 1, 2, 3].map((slot) => (
          <div key={slot} className="space-y-2.5 p-5">
            <div className="h-3 w-24 animate-pulse rounded bg-slate-200/80" />
            <div className="h-7 w-20 animate-pulse rounded bg-slate-200/80" />
            <div className="h-3 w-32 animate-pulse rounded bg-slate-200/60" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <div className="h-72 animate-pulse rounded-xl border border-slate-200 bg-white xl:col-span-7" />
        <div className="h-72 animate-pulse rounded-xl border border-slate-200 bg-white xl:col-span-5" />
      </div>
    </div>
  );
}

export function App() {
  const [activeSection, setActiveSection] =
    useState<AcademicSectionId>("dashboard");
  const [selectedCourseId, setSelectedCourseId] = useState<CourseId | null>(
    null,
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [data, setData] = useState<AcademicOverviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadOverview = useCallback(async (forceRefresh: boolean) => {
    if (forceRefresh) {
      setIsRefreshing(true);
    } else {
      setIsLoading(true);
    }
    setErrorMessage(null);

    try {
      const endpoint = forceRefresh
        ? "/api/academic/refresh"
        : "/api/academic/overview";
      const response = await fetch(endpoint, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });

      if (!response.ok) {
        const errorBody = (await response.json().catch(() => null)) as {
          message?: string;
        } | null;
        throw new Error(
          errorBody?.message ??
            `A Local Bridge devolveu o erro HTTP ${response.status}.`,
        );
      }

      const payload = (await response.json()) as AcademicOverviewResponse;
      setData(payload);
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Não foi possível ler a projeção académica da Local Bridge.",
      );
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  const courseSummaries = useMemo(() => {
    if (data === null) {
      return [];
    }
    return buildCourseAcademicSummaries({
      snapshot: data.snapshot,
      referenceDate: data.referenceDate,
      weightSummaries: data.diagnostics.courseWeightSummaries,
      allNextActions: data.allNextActions,
      doubts: data.doubts,
    });
  }, [data]);

  const navCounts = useMemo<Partial<Record<AcademicSectionId, number>>>(() => {
    if (data === null) {
      return {};
    }
    return {
      courses: data.snapshot.courses.length,
      assessments: data.snapshot.assessments.length,
      sessions: data.snapshot.studySessions.length,
      actions: data.snapshot.nextActions.length,
      doubts: data.doubts.filter((d) => d.status === "open").length,
    };
  }, [data]);

  const handleNavigate = useCallback((section: AcademicSectionId) => {
    setActiveSection(section);
    if (section !== "courses") {
      setSelectedCourseId(null);
    } else {
      setSelectedCourseId(null);
    }
    setMobileNavOpen(false);
  }, []);

  const handleSelectCourse = useCallback((courseId: CourseId | null) => {
    setSelectedCourseId(courseId);
    if (courseId !== null) {
      setActiveSection("courses");
    }
    setMobileNavOpen(false);
  }, []);

  const renderSidebarContent = () => (
    <div className="flex h-full flex-col justify-between bg-white">
      <div>
        <div className="flex h-16 items-center justify-between border-b border-slate-200 px-6">
          <button
            type="button"
            onClick={() => handleNavigate("dashboard")}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
          >
            Academic OS
          </button>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Fechar menu de navegação"
            className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 lg:hidden"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <nav aria-label="Navegação principal" className="space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            const count = navCounts[item.id];
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavigate(item.id)}
                aria-current={isActive ? "page" : undefined}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-sm transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                  isActive
                    ? "bg-blue-50 font-semibold text-blue-700"
                    : "font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      isActive ? "text-blue-700" : "text-slate-400"
                    }`}
                    aria-hidden="true"
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                {count !== undefined ? (
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      isActive ? "text-blue-700" : "text-slate-400"
                    }`}
                  >
                    {count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Quiet Read-Only Source Footer */}
      <div className="border-t border-slate-200 px-5 py-4">
        <p className="text-xs font-medium text-slate-800 truncate">
          {data?.snapshot.vault.vaultName ?? "test-vault"}
        </p>
        <p className="mt-0.5 text-xs text-slate-500">
          {data?.mode === "external-bridge"
            ? "Vault ligado · Modo de leitura"
            : "Ambiente de teste · Modo de leitura"}
        </p>
        {data !== null ? (
          <p className="mt-1 font-mono text-[11px] text-slate-400 tabular-nums">
            Sincronizado às{" "}
            {new Date(data.fetchedAt).toLocaleTimeString("pt-PT", {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </p>
        ) : null}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-[#F8F9FB] text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-slate-200 bg-white lg:block">
        <div className="sticky top-0 h-screen">{renderSidebarContent()}</div>
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-900/35"
            aria-hidden="true"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative z-50 w-72 max-w-[85vw] border-r border-slate-200 bg-white shadow-xl">
            {renderSidebarContent()}
          </aside>
        </div>
      ) : null}

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar Contract (2-zone SaaS header: Breadcrumb + 1 Primary Action) */}
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur-xs sm:px-6 lg:px-10">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Abrir menu de navegação"
              className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 hover:text-slate-900 lg:hidden"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>

            <nav
              aria-label="Localização atual"
              className="flex min-w-0 items-center gap-2 text-sm text-slate-500"
            >
              <span className="hidden sm:inline whitespace-nowrap">
                Academic OS
              </span>
              <span className="hidden sm:inline text-slate-300" aria-hidden="true">
                /
              </span>
              {selectedCourseId !== null && activeSection === "courses" ? (
                <>
                  <button
                    type="button"
                    onClick={() => setSelectedCourseId(null)}
                    className="whitespace-nowrap transition-colors hover:text-slate-900"
                  >
                    Cadeiras
                  </button>
                  <span className="text-slate-300" aria-hidden="true">
                    /
                  </span>
                  <span className="truncate font-medium text-slate-900">
                    {formatCourseDisplayName(selectedCourseId)}
                  </span>
                </>
              ) : (
                <span className="truncate font-medium text-slate-900">
                  {SECTION_TITLES[activeSection]}
                </span>
              )}
            </nav>
          </div>

          <button
            type="button"
            onClick={() => void loadOverview(true)}
            disabled={isRefreshing || isLoading}
            className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-800 disabled:opacity-60 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            {isRefreshing ? "A atualizar..." : "Atualizar"}
          </button>
        </header>

        {/* Main Viewport */}
        <main className="mx-auto w-full max-w-[1200px] flex-1 px-4 py-6 sm:px-6 lg:px-10 lg:py-8">
          {isLoading ? (
            <LoadingSkeleton />
          ) : errorMessage !== null ? (
            <section
              role="alert"
              className="rounded-xl border border-red-200 bg-white p-6"
            >
              <h1 className="text-lg font-semibold text-slate-900">
                Ligação à Local Bridge indisponível
              </h1>
              <p className="mt-1.5 text-sm text-slate-600">{errorMessage}</p>
              <button
                type="button"
                onClick={() => void loadOverview(false)}
                className="mt-4 rounded-lg bg-blue-700 px-4 py-2 text-xs font-medium text-white hover:bg-blue-800"
              >
                Tentar novamente
              </button>
            </section>
          ) : data !== null ? (
            <>
              {activeSection === "dashboard" ? (
                <DashboardView
                  data={data}
                  courseSummaries={courseSummaries}
                  onNavigate={handleNavigate}
                  onSelectCourse={(id) => handleSelectCourse(id)}
                />
              ) : null}

              {activeSection === "courses" ? (
                <CoursesView
                  courseSummaries={courseSummaries}
                  doubts={data.doubts}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={handleSelectCourse}
                />
              ) : null}

              {activeSection === "assessments" ? (
                <AssessmentsView
                  data={data}
                  courseSummaries={courseSummaries}
                  onSelectCourse={(id) => handleSelectCourse(id)}
                />
              ) : null}

              {activeSection === "sessions" ? (
                <StudySessionsView
                  data={data}
                  courseSummaries={courseSummaries}
                  onSelectCourse={(id) => handleSelectCourse(id)}
                />
              ) : null}

              {activeSection === "actions" ? (
                <NextActionsView
                  data={data}
                  courseSummaries={courseSummaries}
                  onSelectCourse={(id) => handleSelectCourse(id)}
                />
              ) : null}

              {activeSection === "doubts" ? (
                <DoubtsView
                  data={data}
                  courseSummaries={courseSummaries}
                  onSelectCourse={(id) => handleSelectCourse(id)}
                />
              ) : null}
            </>
          ) : null}
        </main>
      </div>
    </div>
  );
}

export default App;
