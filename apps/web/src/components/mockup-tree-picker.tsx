'use client';

import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { MockupSummary } from '@/lib/api';
import { cn } from '@/lib/utils';

/** Split a mockup name into its page-chain segments; parentheses stay part of the name. */
function splitMockupChain(name: string): string[] {
  const parts = name
    .split(/\s*[-–—]\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts : [name];
}

interface MockupTreeNode {
  segment: string;
  key: string;
  count: number;
  children: Map<string, MockupTreeNode>;
  pages: MockupSummary[];
}

interface MockupPlatformGroup {
  platform: string;
  count: number;
  roots: MockupTreeNode[];
}

const PLATFORM_ORDER: Record<string, number> = { web: 0, ios: 1, android: 2, universal: 3 };

function platformLabel(platform: string): string {
  if (platform === 'web') return 'Web';
  if (platform === 'ios') return 'iOS';
  if (platform === 'android') return 'Android';
  if (platform === 'universal') return '通用';
  return platform;
}

/** Build platform -> page-chain -> page forest from the flat mockup list. */
function buildMockupForest(mockups: readonly MockupSummary[]): MockupPlatformGroup[] {
  const platforms = new Map<string, { platform: string; count: number; roots: Map<string, MockupTreeNode> }>();
  for (const mockup of mockups) {
    const platform = mockup.platform || 'unknown';
    let group = platforms.get(platform);
    if (!group) {
      group = { platform, count: 0, roots: new Map() };
      platforms.set(platform, group);
    }
    group.count += 1;
    let map = group.roots;
    const pathParts: string[] = [];
    let node: MockupTreeNode | null = null;
    for (const segment of splitMockupChain(mockup.name)) {
      pathParts.push(segment);
      const key = pathParts.join('\u001f');
      let next = map.get(segment);
      if (!next) {
        next = { segment, key, count: 0, children: new Map(), pages: [] };
        map.set(segment, next);
      }
      next.count += 1;
      node = next;
      map = next.children;
    }
    node!.pages.push(mockup);
  }
  const sortNodes = (nodes: MockupTreeNode[]): MockupTreeNode[] => {
    nodes.sort((a, b) => a.segment.localeCompare(b.segment, 'zh-CN', { numeric: true }));
    for (const node of nodes) {
      const kids = sortNodes([...node.children.values()]);
      node.children = new Map(kids.map((kid) => [kid.segment, kid]));
    }
    return nodes;
  };
  return [...platforms.values()]
    .map((group) => ({ platform: group.platform, count: group.count, roots: sortNodes([...group.roots.values()]) }))
    .sort((a, b) => {
      const ai = PLATFORM_ORDER[a.platform] ?? 9;
      const bi = PLATFORM_ORDER[b.platform] ?? 9;
      return ai - bi || a.platform.localeCompare(b.platform);
    });
}

/**
 * The UI page picker: platform -> page-chain -> page tree, with a name search.
 *
 * Page names encode their navigation chain with hyphens (for example 我的成就-入学海报-上传照片面板),
 * so the tree reads that chain without needing a schema field. Same-name pages on different
 * platforms stay under their own platform branch.
 */
export function MockupTreePicker({
  mockups,
  value,
  onChange,
}: {
  mockups: readonly MockupSummary[];
  value: string | null;
  onChange: (mockupId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const current = mockups.find((mockup) => mockup.id === value) ?? null;
  const normalizedQuery = query.trim().toLowerCase();
  const searching = normalizedQuery.length > 0;
  const forest = useMemo(() => {
    const rows = searching
      ? mockups.filter((mockup) =>
          `${mockup.platform} ${mockup.name} ${mockup.name.replace(/[-–—]/g, ' ')}`
            .toLowerCase()
            .includes(normalizedQuery),
        )
      : mockups;
    return buildMockupForest(rows);
  }, [mockups, normalizedQuery, searching]);

  function expandCurrent() {
    const next = new Set<string>();
    if (current) {
      const platform = current.platform || 'unknown';
      next.add(`platform:${platform}`);
      const pathParts: string[] = [];
      for (const segment of splitMockupChain(current.name)) {
        pathParts.push(segment);
        next.add(`${platform}\u0000${pathParts.join('\u001f')}`);
      }
    }
    setExpanded(next);
  }

  function toggle(key: string) {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function renderNode(node: MockupTreeNode, platform: string, depth: number) {
    const nodeKey = `${platform}\u0000${node.key}`;
    const hasChildren = node.children.size > 0;
    const nodeOpen = searching || expanded.has(nodeKey);
    const pad = 10 + depth * 14;
    return (
      <div key={nodeKey} role="group" data-mockup-tree-node={node.segment}>
        {hasChildren ? (
          <button
            type="button"
            aria-expanded={nodeOpen}
            onClick={() => toggle(nodeKey)}
            className="hover:bg-muted flex w-full items-center gap-1 rounded px-1 py-1 text-left text-xs"
            style={{ paddingLeft: pad }}
          >
            {nodeOpen ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
            <span className="truncate">{node.segment}</span>
            <span className="text-muted-foreground ml-auto shrink-0 text-[10px]">{node.count}</span>
          </button>
        ) : null}
        {node.pages.map((page) => {
          const selected = page.id === value;
          return (
            <button
              key={page.id}
              type="button"
              role="treeitem"
              aria-selected={selected}
              title={page.name}
              data-mockup-tree-leaf={page.id}
              onClick={() => {
                onChange(page.id);
                setOpen(false);
              }}
              className={cn(
                'flex w-full items-center gap-1.5 rounded px-1 py-1 text-left text-xs',
                selected ? 'bg-accent text-accent-foreground font-medium' : 'hover:bg-muted',
              )}
              style={{ paddingLeft: pad + (hasChildren ? 14 : 0) }}
            >
              <span className="size-1.5 shrink-0 rounded-full bg-current opacity-60" />
              <span className="truncate">{hasChildren ? `${node.segment}（本页）` : node.segment}</span>
              {page.containsKey ? (
                <Badge variant="muted" className="ml-auto shrink-0 text-[10px]">
                  含当前 Key
                </Badge>
              ) : null}
            </button>
          );
        })}
        {hasChildren && nodeOpen
          ? [...node.children.values()].map((child) => renderNode(child, platform, depth + 1))
          : null}
      </div>
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setQuery('');
          expandCurrent();
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          data-mockup-picker-trigger
          className="w-[220px] justify-between"
          title={current ? `${current.name} · ${current.platform}` : '选择界面'}
        >
          <span className="truncate">{current ? current.name : '选择界面'}</span>
          <ChevronDown data-icon="inline-end" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[360px] max-w-[calc(100vw-2rem)] p-0" data-mockup-tree-picker>
        <div className="border-b p-2">
          <div className="relative">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
            <Input
              data-mockup-tree-search
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索页面名称或链路…"
              className="h-8 pl-7 text-xs"
              aria-label="搜索 UI 页面"
            />
          </div>
        </div>
        <div className="max-h-[360px] overflow-y-auto p-1" role="tree" data-mockup-tree>
          {forest.length ? (
            forest.map((group) => {
              const platformKey = `platform:${group.platform}`;
              const platformOpen = searching || expanded.has(platformKey);
              return (
                <div key={group.platform} role="group" data-mockup-tree-platform={group.platform}>
                  <button
                    type="button"
                    aria-expanded={platformOpen}
                    onClick={() => toggle(platformKey)}
                    className="hover:bg-muted flex w-full items-center gap-1 rounded px-1.5 py-1.5 text-left text-xs font-medium"
                  >
                    {platformOpen ? (
                      <ChevronDown className="size-3.5 shrink-0" />
                    ) : (
                      <ChevronRight className="size-3.5 shrink-0" />
                    )}
                    <span>{platformLabel(group.platform)}</span>
                    <span className="text-muted-foreground ml-auto text-[10px]">{group.count}</span>
                  </button>
                  {platformOpen ? group.roots.map((root) => renderNode(root, group.platform, 1)) : null}
                </div>
              );
            })
          ) : (
            <div className="text-muted-foreground p-4 text-center text-xs">没有匹配的 UI 页面</div>
          )}
        </div>
        <div className="text-muted-foreground border-t px-3 py-2 text-[10px]">按平台和页面链路（页面名称中的 “-”）分组</div>
      </PopoverContent>
    </Popover>
  );
}
