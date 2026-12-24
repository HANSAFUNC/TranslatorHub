'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Boxes } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { EmptyState } from '@/components/empty-state';
import { useSelectedProject } from '@/components/project-context';

/**
 * 「所有翻译」 used to be a table of every project with an 「打开编辑器」 link. The project is now
 * chosen once in the top-left switcher, so this entry opens the editor for the selected project
 * directly — the full project list stays under 项目管理 → 所有项目.
 */
export default function AllTranslationsPage() {
  const router = useRouter();
  const { projectId, loading, projects } = useSelectedProject();

  useEffect(() => {
    if (projectId) router.replace(`/projects/${projectId}/translations`);
  }, [projectId, router]);

  if (!loading && !projects.length) {
    return (
      <EmptyState
        icon={<Boxes />}
        title="还没有项目"
        description="创建项目后，在仓库里运行 localehub scan 与 sync push 把语言文件推上来。"
        action={
          <Button asChild>
            <Link href="/projects">创建项目</Link>
          </Button>
        }
      />
    );
  }
  return <Skeleton className="h-40" />;
}
