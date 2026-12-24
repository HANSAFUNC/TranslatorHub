'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { GitBranch } from 'lucide-react';

import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/empty-state';
import { useSelectedProject } from '@/components/project-context';

/**
 * 「仓库同步」 opens the selected project's sync page (connections, mappings, sessions, validation)
 * — the project is the top-left switcher, and the project list lives under 所有项目.
 */
export default function SyncOverviewPage() {
  const router = useRouter();
  const { projectId, loading, projects } = useSelectedProject();

  useEffect(() => {
    if (projectId) router.replace(`/projects/${projectId}/sync`);
  }, [projectId, router]);

  if (!loading && !projects.length) {
    return <EmptyState icon={<GitBranch />} title="还没有项目" description="先创建项目，再从仓库推送语言文件。" />;
  }
  return <Skeleton className="h-40" />;
}
