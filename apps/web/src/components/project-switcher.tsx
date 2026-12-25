'use client';

import { Boxes, ChevronDown } from 'lucide-react';

import { useSelectedProject } from '@/components/project-context';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * The top-left project switcher.
 *
 * A native `<select>` on purpose: a deployment can hold thousands of projects, and a controlled
 * list of 5,000 Radix items is slow to open; the browser's own select renders instantly, has
 * type-ahead, and follows the page's colour scheme. Its value is the shared selection in
 * `ProjectProvider`, so every project-scoped page follows it without a reload.
 */
export function ProjectSwitcher({ onNavigate }: { onNavigate?: () => void }) {
  const { projects, projectId, selectProject, loading } = useSelectedProject();
  if (loading && !projects.length) return <Skeleton className="mx-1 h-9" />;
  if (!projects.length) return null;

  return (
    <label className="flex flex-col gap-1 px-1" data-project-switcher>
      <span className="text-muted-foreground flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide">
        <Boxes className="size-3" />
        当前项目
      </span>
      <div className="relative">
        <select
          aria-label="切换项目"
          data-project-switcher-select
          value={projectId}
          onChange={(event) => {
            selectProject(event.target.value);
            onNavigate?.();
          }}
          className="border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 h-9 w-full appearance-none rounded-md border py-0 pl-2 pr-8 text-sm shadow-xs outline-none focus-visible:ring-[3px]"
        >
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
        <ChevronDown
          aria-hidden
          className="text-foreground pointer-events-none absolute top-1/2 right-3 size-3.5 -translate-y-1/2 opacity-60"
        />
      </div>
    </label>
  );
}
