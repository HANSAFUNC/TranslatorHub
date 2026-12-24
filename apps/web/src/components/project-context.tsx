'use client';

import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { get, type ProjectSummary } from '@/lib/api';

/**
 * The project the whole console is currently looking at.
 *
 * Several pages used to each pick a project with their own dropdown (and each defaulted to the
 * first project in the list), so moving between 待审核 / QA / 术语库 / 冲突处理 silently changed
 * which project you were reading. The selection lives here instead: one switcher in the top-left
 * of the shell, persisted in `localStorage`, and every project-scoped page reads the same id.
 *
 * A project route (`/projects/:projectId/...`) is itself a selection: navigating into one makes it
 * current (so the switcher agrees with the address bar), and switching while on a project route
 * keeps the section — `/projects/A/translations` becomes `/projects/B/translations`.
 */
const STORAGE_KEY = 'localehub.selectedProjectId';
const PROJECT_PATH = /^\/projects\/([^/]+)(\/.*)?$/;

interface ProjectSelection {
  projects: ProjectSummary[];
  /** Empty until the project list has loaded (or when the account has no project). */
  projectId: string;
  project: ProjectSummary | null;
  loading: boolean;
  error: unknown;
  reload: () => Promise<void>;
  selectProject: (projectId: string) => void;
}

const ProjectContext = createContext<ProjectSelection | null>(null);

export function ProjectProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectId, setProjectId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await get<ProjectSummary[]>('/projects');
      setProjects(rows);
      setError(null);
    } catch (caught) {
      setError(caught);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const fromPath = useMemo(() => {
    const match = pathname?.match(PROJECT_PATH);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }, [pathname]);

  // Resolve the active project: the one in the URL when there is one, else the remembered one,
  // else the first project. A remembered id that no longer exists (deleted project, another
  // organization after switching) falls back rather than requesting a 404 everywhere.
  useEffect(() => {
    if (loading) return;
    let next = '';
    if (fromPath && projects.some((project) => project.id === fromPath)) {
      next = fromPath;
    } else {
      let stored = '';
      try {
        stored = window.localStorage.getItem(STORAGE_KEY) ?? '';
      } catch {
        stored = '';
      }
      next = stored && projects.some((project) => project.id === stored) ? stored : (projects[0]?.id ?? '');
    }
    if (next) {
      try {
        window.localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // Private mode or blocked storage: the selection still works for this page view.
      }
    }
    setProjectId((current) => (current === next ? current : next));
  }, [loading, projects, fromPath]);

  const selectProject = useCallback(
    (nextId: string) => {
      if (!projects.some((project) => project.id === nextId)) return;
      setProjectId(nextId);
      try {
        window.localStorage.setItem(STORAGE_KEY, nextId);
      } catch {
        // Per-viewer preference only; the in-memory selection is what the pages read.
      }
      if (fromPath && fromPath !== nextId) {
        const rest = pathname?.match(PROJECT_PATH)?.[2] ?? '';
        const search = typeof window !== 'undefined' ? window.location.search : '';
        router.push(`/projects/${nextId}${rest}${search}`);
      }
    },
    [fromPath, pathname, projects, router],
  );

  const value = useMemo<ProjectSelection>(
    () => ({
      projects,
      projectId,
      project: projects.find((project) => project.id === projectId) ?? null,
      loading,
      error,
      reload,
      selectProject,
    }),
    [projects, projectId, loading, error, reload, selectProject],
  );

  return <ProjectContext.Provider value={value}>{children}</ProjectContext.Provider>;
}

export function useSelectedProject(): ProjectSelection {
  const context = useContext(ProjectContext);
  if (!context) throw new Error('useSelectedProject must be used inside ProjectProvider');
  return context;
}
