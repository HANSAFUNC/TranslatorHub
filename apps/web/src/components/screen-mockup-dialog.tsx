'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, CheckCheck, ChevronDown, ExternalLink, ImageIcon, ListTodo, Monitor, Pencil, Plus, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { EmptyState } from '@/components/empty-state';
import { ErrorAlert } from '@/components/error-alert';
import { StatusBadge } from '@/components/status-badge';
import { useAsync, timeAgo } from '@/components/use-async';
import { API_BASE, del, fetchObjectUrl, get, post, type MockupDetail, type MockupMarker, type MockupSummary } from '@/lib/api';
import { canDeleteMockup } from '@/lib/project-access';
import { localeDisplayName } from '@localehub/contracts/locale';
import { controlCategoryLabel } from '@localehub/contracts/mockup-control';
import { CUSTOM_STYLE_PREFIX, MIN_TRANSLATION_OPTIONS, TRANSLATION_STYLES } from '@localehub/contracts/translation-style';
import { cn } from '@/lib/utils';

import { SketchCanvas } from './sketch-canvas';

/**
 * The 90% detail view: the screen on the left, the translations on the right.
 *
 * A translation key says what a string is, never where it lives, so `checkout.pay_now` reaches a
 * translator as three words with no button under them. This dialog puts back the missing half. The
 * sketch on the left is what the caller saw; each numbered box is a key's text at its position on
 * that screen. The list on the right is the same keys with their translations in the locale being
 * reviewed.
 *
 * The two panes are linked both ways, which is the whole point: click a marker and its rows scroll
 * into view and light up; click a row and its markers light up. Numbers are what tie them together —
 * the same number appears on the box and on the row.
 */

/**
 * Load a binary resource as an object URL, revoking it when the source changes.
 *
 * `<img src>` pointing straight at the API is not reliable (the credential and the CORS rules depend
 * on the deployment), so the image travels the same path as every other request. What comes back is
 * an object URL for raster sketches and a data URL for SVG ones (see `fetchObjectUrl`); only the
 * former needs releasing, and not releasing it leaks the whole blob for the life of the tab, so a
 * reviewer clicking through ten screens would leak ten of them.
 */
/** Only object URLs are ours to release; a `data:` URL is a string with nothing to free. */
function revokeIfObjectUrl(url: string | null): void {
  if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
}

function useObjectUrl(path: string | null): { url: string | null; error: unknown } {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let revoked = false;
    let created: string | null = null;
    if (!path) {
      setUrl(null);
      return;
    }
    void (async () => {
      try {
        created = await fetchObjectUrl(path);
        if (revoked) {
          revokeIfObjectUrl(created);
          return;
        }
        setUrl(created);
        setError(null);
      } catch (err) {
        if (!revoked) setError(err);
      }
    })();
    return () => {
      revoked = true;
      revokeIfObjectUrl(created);
      setUrl(null);
    };
  }, [path]);

  return { url, error };
}

/**
 * The number's own size, in the picture's pixels.
 *
 * Not a fraction: a badge is a printed label, so it is the same size on screen whatever the screen is
 * — a phone sketch and a 1440-wide replica get the same chip. It is in the picture's coordinate space
 * because that is what the canvas scales, so zooming in grows it with the picture like the annotation
 * it is.
 */
const BADGE_WIDTH = 17;
const BADGE_HEIGHT = 17;
/** Clearance between a number and the outline it belongs to, in screen pixels. */
const BADGE_GAP = 2;

/**
 * The identity the two panes agree on: a key plus its namespace.
 *
 * Nothing invisible in the separator. The DOM attributes below are read back with `CSS.escape`, which
 * replaces a NUL byte with U+FFFD — so an identity built with `\u0000` matched no element and every
 * click through `querySelector` silently did nothing. A character a namespace cannot contain (it is a
 * `.strings` table name) is both safe in a selector and readable in the inspector.
 */
/**
 * One marker's identity: the key, its namespace, and the frame it is in.
 *
 * The frame matters as soon as a board shows several states: the same key is on screen in each of them,
 * and identifying markers by key alone made four boxes and four rows light up at once — clicking one
 * occurrence looked like the panel had selected the whole board.
 */
function markerKey(marker: { key: string; namespace: string; frame?: string | null }): string {
  return `${marker.namespace}\u001f${marker.key}\u001f${marker.frame ?? ''}`;
}

/** What the AI call needs to know about one string: its entry when it has one, else its key. */
interface AiTarget {
  entryId: string | null;
  key: string;
  namespace: string;
}

type MockupQueueStatus = 'pending' | 'translating' | 'error';

/** One string the reader picked on a UI page, waiting to be translated together with the others. */
interface MockupQueueItem {
  id: string;
  key: string;
  namespace: string;
  locale: string;
  source: string | null;
  value: string | null;
  /** The entry this string has in the project, once it has one (or already had one when queued). */
  entryId: string | null;
  /** Its review status (DRAFT / PENDING_REVIEW / APPROVED / …); null while untranslated. */
  entryStatus: string | null;
  /** Control category inferred from the UI page, shown on the row and used by AI conditions. */
  category: string | null;
  /** The copy as drawn on the UI page, when it differs from the project's source string. */
  text: string | null;
  /** Per-string instruction typed by the reader; sent only with this string's translation. */
  rule: string;
  /** The translation before this queue run, kept to show the change once translated. */
  initialValue: string | null;
  /** True once this queue run has written a translation for the string. */
  translated: boolean;
  /** Checked for unified translation and batch approval; new items start selected. */
  selected: boolean;
  status: MockupQueueStatus;
  error: string | null;
}

/** The same key on two markers, in one locale, is one thing to translate. */
function queueItemId(locale: string, namespace: string, key: string): string {
  return JSON.stringify([locale, namespace, key]);
}

/** Strings per model request: small enough to show progress, large enough not to call per row. */
const QUEUE_BATCH_SIZE = 3;
/** Matches the API's per-key rule cap (`AI_KEY_RULE_MAX`). */
const QUEUE_RULE_MAX = 500;

/** The changed middle between two strings, with their shared prefix and suffix kept for display. */
function diffPieces(before: string, after: string): { prefix: string; removed: string; added: string; suffix: string } {
  const a = Array.from(before);
  const b = Array.from(after);
  let start = 0;
  const maxStart = Math.min(a.length, b.length);
  while (start < maxStart && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  return {
    prefix: a.slice(0, start).join(''),
    removed: a.slice(start, endA).join(''),
    added: b.slice(start, endB).join(''),
    suffix: a.slice(endA).join(''),
  };
}

/** Old -> new translation with the changed middle highlighted, for the queue's diff panel. */
function TranslationChange({ before, after }: { before: string | null; after: string | null }) {
  const oldText = before ?? '';
  const newText = after ?? '';
  if (oldText === newText) return <div className="text-muted-foreground text-xs">译文未变</div>;
  const diff = diffPieces(oldText, newText);
  return (
    <div className="flex flex-col gap-1 text-xs">
      <div className="flex items-start gap-1.5">
        <span className="text-muted-foreground w-12 shrink-0">旧译文</span>
        <span className="min-w-0 break-words">
          {oldText ? (
            <>
              {diff.prefix}
              {diff.removed ? (
                <del className="bg-destructive/10 text-destructive rounded px-0.5 line-through">{diff.removed}</del>
              ) : null}
              {diff.suffix}
            </>
          ) : (
            <span className="text-muted-foreground italic">（未翻译）</span>
          )}
        </span>
      </div>
      <div className="flex items-start gap-1.5">
        <span className="text-muted-foreground w-12 shrink-0">新译文</span>
        <span className="min-w-0 break-words">
          {diff.prefix}
          {diff.added ? (
            <ins className="bg-success-muted text-success rounded px-0.5 no-underline">{diff.added}</ins>
          ) : null}
          {diff.suffix}
        </span>
      </div>
    </div>
  );
}

export function ScreenMockupDialog({
  projectId,
  open,
  onOpenChange,
  locales,
  sourceLocale,
  defaultLocale,
  focusEntryId,
  focusKey,
  focusNamespace,
  role,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  locales: { code: string; name: string }[];
  sourceLocale: string | undefined;
  /** The locale the editor is filtered to, so the dialog opens on the same one. */
  defaultLocale: string | null;
  /** The entry selected in the editor, focused when the dialog opens. */
  focusEntryId: string | null;
  focusKey: string | null;
  /** Namespace of the focused key: (namespace, key) is the identity, a bare key is not. */
  focusNamespace?: string | null;
  /** The caller's role on this project, so a delete button is offered to the people the API allows it. */
  role?: string | null;
}) {
  const [mockupId, setMockupId] = useState<string | null>(null);
  const [locale, setLocale] = useState<string | null>(defaultLocale);
  const [selected, setSelected] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLElement>());
  // Deleting a screen: which one the confirmation is about (null means closed), whether it is in
  // flight, and the error a refused delete came back with. A screen is deletable only by somebody the
  // API would allow — `role` is the same effective role every other button here is gated on.
  const [deleteTarget, setDeleteTarget] = useState<MockupSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  // The translation queue picked from the marker rows: held while the reader browses screens, then
  // translated together as drafts from the 「待翻译」 dialog.
  const [queue, setQueue] = useState<MockupQueueItem[]>([]);
  const [queueOpen, setQueueOpen] = useState(false);
  const [queueRunning, setQueueRunning] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [approvingBatch, setApprovingBatch] = useState(false);
  const [queueProgress, setQueueProgress] = useState<{ done: number; total: number } | null>(null);
  const [queueSummary, setQueueSummary] = useState<string | null>(null);
  const [queueError, setQueueError] = useState<string | null>(null);

  const targetLocales = useMemo(() => locales.filter((entry) => entry.code !== sourceLocale), [locales, sourceLocale]);

  // A queue belongs to the project whose strings were picked; the dialog stays mounted as the page's
  // project changes, so reset rather than carry another project's keys over.
  useEffect(() => {
    setQueue([]);
    setQueueOpen(false);
    setQueueRunning(false);
    setApprovingId(null);
    setApprovingBatch(false);
    setQueueProgress(null);
    setQueueSummary(null);
    setQueueError(null);
  }, [projectId]);

  // Reset on each open: the dialog is opened for a specific entry, and the state from the last visit
  // (a screen the reader has since left, a locale they were comparing) is noise, not a preference.
  useEffect(() => {
    if (!open) return;
    setSelected(null);
    // Also forgotten: the screen. Keeping the previous choice meant the list refetched with the new
    // key but the dialog stayed on the screen the reader looked at last time, so the containsKey
    // answer it had just asked for was ignored from the second open onwards.
    setMockupId(null);
    setLocale((current) => {
      if (defaultLocale && targetLocales.some((entry) => entry.code === defaultLocale)) return defaultLocale;
      if (current && targetLocales.some((entry) => entry.code === current)) return current;
      return targetLocales[0]?.code ?? null;
    });
  }, [open, defaultLocale, targetLocales]);

  // `containsKey` answers "which screen is the entry I have selected on?" — the dialog should open on
  // that one rather than on whichever sketch was uploaded last.
  const { data: mockups, error: listError, loading: listLoading, reload: reloadMockups } = useAsync(
    () =>
      open
        ? get<MockupSummary[]>(
            `/projects/${projectId}/mockups${
              focusKey ? `?key=${encodeURIComponent(focusKey)}&namespace=${encodeURIComponent(focusNamespace ?? '')}` : ''
            }`,
          )
        : Promise.resolve([]),
    [projectId, open, focusKey, focusNamespace],
  );

  useEffect(() => {
    if (!open || !mockups?.length) {
      if (open && mockups && !mockups.length) setMockupId(null);
      return;
    }
    setMockupId((current) => {
      if (current && mockups.some((mockup) => mockup.id === current)) return current;
      return (mockups.find((mockup) => mockup.containsKey) ?? mockups[0]!).id;
    });
  }, [open, mockups]);

  const {
    data: detail,
    error: detailError,
    loading: detailLoading,
    reload: reloadDetail,
  } = useAsync(
    () =>
      open && mockupId
        ? get<MockupDetail>(`/projects/${projectId}/mockups/${mockupId}${locale ? `?locale=${encodeURIComponent(locale)}` : ''}`)
        : Promise.resolve(null),
    [projectId, open, mockupId, locale],
  );

  /**
   * Delete the screen the confirmation is about.
   *
   * The API is the boundary (DEVELOPER on the project, `sync.push` for a token) and it audits the call;
   * this button exists because the endpoint did and the UI did not, which left removing a wrongly
   * uploaded screen to curl. After it succeeds the list is fetched again and the dialog moves to
   * whatever screen is left — the effect above picks the next one, and the detail hook follows.
   */
  const removeMockup = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await del<{ deleted: boolean }>(`/projects/${projectId}/mockups/${deleteTarget.id}`);
      setDeleteTarget(null);
      setMockupId(null);
      setSelected(null);
      await reloadMockups();
    } catch (error) {
      // Kept open on purpose: a refused delete has to say why while the button is still on screen.
      setDeleteError(error);
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, projectId, reloadMockups]);

  /** A replica has no picture of ours to fetch: the page travels to the frame below. */
  const isReplica = detail?.mockup.kind === 'document';
  const { url: imageUrl, error: imageError } = useObjectUrl(
    open && detail && !isReplica ? detail.mockup.imagePath : null,
  );

  const markers = useMemo(() => detail?.markers ?? [], [detail]);

  /**
   * Save a translation from the screen it belongs to.
   *
   * The reader is looking at the page, at the string, with the surrounding context in front of them —
   * sending them to the editor to type the value loses exactly the thing that made them open this. The
   * call is the editor's own (`POST /translations/:id/draft`), so a draft written here and a draft
   * written there are the same draft: same endpoint, same revision check, same review workflow.
   */
  /**
   * Ask the platform's AI for several drafts of one string, in the locale being reviewed.
   *
   * `writeDrafts: false` on purpose: the reader is choosing, and three candidates written straight into
   * the entry would leave the two that were not chosen nowhere. The chosen one goes through the ordinary
   * draft call below, so the entry it lands in is indistinguishable from one the reader typed — same
   * endpoint, same revision check, same DRAFT status — and the model never approves anything.
   *
   * The style travels with the request as the same vocabulary the API documents (`concise` / `playful`
   * / `formal` / `custom:…`), so "简短" here and "简短" from an agent are the same instruction.
   */
  const draftWithAi = useCallback(
    async (
      target: AiTarget,
      targetLocale: string,
      style: string,
    ): Promise<{ options: string[]; styleLabel: string } | null> => {
      const result = await post<{
        styleLabel: string;
        results: { value: string; options?: string[]; error?: string }[];
      }>(`/projects/${projectId}/ai/translate`, {
        // An entry when the string already has one, a key when it does not: a screen is mostly keys
        // nobody has translated yet, and those were the ones the button used to refuse to open on.
        ...(target.entryId ? { entryIds: [target.entryId] } : { keys: [{ key: target.key, namespace: target.namespace }] }),
        targetLocales: [targetLocale],
        writeDrafts: false,
        style,
        options: MIN_TRANSLATION_OPTIONS,
      });
      const row = result.results?.[0];
      if (!row) throw new Error('平台里找不到这条 Key（可能已归档或不属于当前项目）');
      if (row.error && !row.options?.length) throw new Error(row.error);
      const options = (row.options?.length ? row.options : [row.value]).filter(Boolean);
      return options.length ? { options, styleLabel: result.styleLabel } : null;
    },
    [projectId],
  );

  /**
   * Write the candidate the reader chose.
   *
   * Two roads, one outcome: an entry that already exists is written through the editor's own draft call
   * (so the row's value, link and status all update the way a typed draft does), and a key with no entry
   * yet goes back to the AI endpoint in *adopt* mode — the value is the reader's, the model is not asked
   * again, and the entry is created as a DRAFT.
   */
  const adoptAiOption = useCallback(
    async (target: AiTarget, targetLocale: string, text: string): Promise<void> => {
      if (target.entryId) {
        await post(`/projects/${projectId}/translations/${target.entryId}/draft`, { value: text });
      } else {
        await post(`/projects/${projectId}/ai/translate`, {
          keys: [{ key: target.key, namespace: target.namespace }],
          targetLocales: [targetLocale],
          writeDrafts: true,
          chosen: text,
        });
      }
      await reloadDetail();
    },
    [projectId, reloadDetail],
  );

  const saveMarkerValue = useCallback(
    async (entryId: string, value: string): Promise<void> => {
      await post(`/projects/${projectId}/translations/${entryId}/draft`, { value });
      await reloadDetail();
    },
    [projectId, reloadDetail],
  );

  const queuedIds = useMemo(() => new Set(queue.map((item) => item.id)), [queue]);
  const selectedCount = useMemo(() => queue.filter((item) => item.selected).length, [queue]);
  const allSelected = queue.length > 0 && selectedCount === queue.length;
  const translatableCount = useMemo(
    () => queue.filter((item) => item.selected && item.entryStatus !== 'APPROVED').length,
    [queue],
  );
  const reviewableItems = useMemo(
    () =>
      queue.filter(
        (item) =>
          item.selected &&
          item.entryId !== null &&
          (item.entryStatus === 'DRAFT' || item.entryStatus === 'PENDING_REVIEW'),
      ),
    [queue],
  );

  const addToQueue = useCallback((marker: MockupMarker, targetLocale: string) => {
    if (!targetLocale) return;
    const id = queueItemId(targetLocale, marker.namespace, marker.key);
    setQueueSummary(null);
    setQueueError(null);
    setQueue((current) =>
      current.some((item) => item.id === id)
        ? current
        : [
            ...current,
            {
              id,
              key: marker.key,
              namespace: marker.namespace,
              locale: targetLocale,
              source: marker.source,
              value: marker.entry?.value ?? null,
              entryId: marker.entry?.entryId ?? null,
              entryStatus: marker.entry?.status ?? null,
              category: marker.category ?? null,
              text: marker.text,
              rule: '',
              initialValue: marker.entry?.value ?? null,
              translated: false,
              selected: true,
              status: 'pending',
              error: null,
            },
          ],
    );
  }, []);

  const removeFromQueue = useCallback((id: string) => {
    setQueueSummary(null);
    setQueue((current) => current.filter((item) => item.id !== id));
  }, []);

  const updateQueueRule = useCallback((id: string, rule: string) => {
    setQueueSummary(null);
    setQueue((current) => current.map((item) => (item.id === id ? { ...item, rule } : item)));
  }, []);

  const setQueueSelected = useCallback((id: string, selected: boolean) => {
    setQueueSummary(null);
    setQueue((current) => current.map((item) => (item.id === id ? { ...item, selected } : item)));
  }, []);

  const selectAllQueue = useCallback((selected: boolean) => {
    setQueueSummary(null);
    setQueue((current) => current.map((item) => ({ ...item, selected })));
  }, []);

  const clearQueue = useCallback(() => {
    setQueueSummary(null);
    setQueueError(null);
    setQueue([]);
  }, []);

  /** Approve a translated string from its row; the status badge turns APPROVED and the button goes. */
  const approveQueueItem = useCallback(
    async (item: MockupQueueItem) => {
      if (!item.entryId || approvingId || approvingBatch) return;
      setApprovingId(item.id);
      setQueueError(null);
      try {
        await post(`/projects/${projectId}/translations/review`, {
          entryIds: [item.entryId],
          decision: 'APPROVE',
        });
        setQueue((current) =>
          current.map((candidate) =>
            candidate.id === item.id ? { ...candidate, entryStatus: 'APPROVED' } : candidate,
          ),
        );
        toast.success(`已审核通过：${item.key}（${item.locale}）`);
        await reloadDetail();
      } catch (error) {
        setQueueError(error instanceof Error ? error.message : String(error));
      } finally {
        setApprovingId(null);
      }
    },
    [approvingBatch, approvingId, projectId, reloadDetail],
  );

  /** Approve every selected, reviewable translation in one review call. */
  const approveSelectedQueue = useCallback(async () => {
    if (approvingId || approvingBatch || !reviewableItems.length) return;
    const entryIds = reviewableItems
      .map((item) => item.entryId)
      .filter((id): id is string => Boolean(id));
    if (!entryIds.length) return;
    setApprovingBatch(true);
    setQueueError(null);
    try {
      const result = await post<{ results: { entryId: string }[] }>(`/projects/${projectId}/translations/review`, {
        entryIds,
        decision: 'APPROVE',
      });
      const approved = new Set(entryIds);
      setQueue((current) =>
        current.map((item) =>
          item.entryId && approved.has(item.entryId) ? { ...item, entryStatus: 'APPROVED' } : item,
        ),
      );
      toast.success(`已审核通过 ${result.results?.length ?? entryIds.length} 条`);
      await reloadDetail();
    } catch (error) {
      setQueueError(error instanceof Error ? error.message : String(error));
    } finally {
      setApprovingBatch(false);
    }
  }, [approvingBatch, approvingId, projectId, reviewableItems, reloadDetail]);

  /**
   * Translate every queued string together, through the same AI endpoint the row's AI button uses.
   *
   * Requests are batched and grouped by locale and namespace: the endpoint takes one set of target
   * locales and returns a key without its namespace, so one request only answers one pair of them.
   * Strings already APPROVED are left alone; translated ones stay in the list with their status and
   * a review button, while failures keep their message so they can be retried.
   */
  const translateQueue = useCallback(async () => {
    if (queueRunning) return;
    const items = queue.filter((item) => item.selected && item.entryStatus !== 'APPROVED');
    if (!items.length) return;
    const itemIds = new Set(items.map((item) => item.id));
    const groups = new Map<string, MockupQueueItem[]>();
    for (const item of items) {
      const groupKey = JSON.stringify([item.locale, item.namespace]);
      const group = groups.get(groupKey);
      if (group) group.push(item);
      else groups.set(groupKey, [item]);
    }
    setQueueRunning(true);
    setQueueError(null);
    setQueueSummary(null);
    setQueueProgress({ done: 0, total: items.length });
    setQueue((current) =>
      current.map((item) => (itemIds.has(item.id) ? { ...item, status: 'pending', error: null } : item)),
    );
    let translated = 0;
    let failed = 0;
    let processed = 0;
    try {
      for (const group of groups.values()) {
        for (let index = 0; index < group.length; index += QUEUE_BATCH_SIZE) {
          const chunk = group.slice(index, index + QUEUE_BATCH_SIZE);
          const chunkIds = new Set(chunk.map((item) => item.id));
          setQueue((current) =>
            current.map((item) => (chunkIds.has(item.id) ? { ...item, status: 'translating', error: null } : item)),
          );
          const rules = chunk
            .map((item) => ({ key: item.key, namespace: item.namespace, rule: item.rule.trim() }))
            .filter((entry) => entry.rule.length > 0);
          const result = await post<{
            results: {
              entryId?: string | null;
              key: string;
              locale: string;
              value: string;
              written: boolean;
              error?: string;
            }[];
          }>(`/projects/${projectId}/ai/translate`, {
            keys: chunk.map((item) => ({ key: item.key, namespace: item.namespace })),
            targetLocales: [chunk[0]!.locale],
            writeDrafts: true,
            options: MIN_TRANSLATION_OPTIONS,
            ...(rules.length ? { rules } : {}),
          });
          const rows = result.results ?? [];
          const successes = new Map<string, { entryId: string | null; value: string }>();
          const failures = new Map<string, string>();
          for (const item of chunk) {
            const row = rows.find((candidate) => candidate.key === item.key && candidate.locale === item.locale);
            if (row && !row.error && row.written) {
              successes.set(item.id, { entryId: row.entryId ?? item.entryId, value: row.value });
            } else {
              failures.set(item.id, row?.error ?? 'AI 没有返回译文（这条 Key 可能还没有原文）');
            }
          }
          translated += successes.size;
          failed += failures.size;
          processed += chunk.length;
          setQueue((current) =>
            current.map((item) => {
              const success = successes.get(item.id);
              if (success) {
                return {
                  ...item,
                  entryId: success.entryId,
                  value: success.value,
                  entryStatus: 'DRAFT',
                  translated: true,
                  status: 'pending' as const,
                  error: null,
                };
              }
              const failure = failures.get(item.id);
              return failure ? { ...item, status: 'error' as const, error: failure } : item;
            }),
          );
          setQueueProgress({ done: processed, total: items.length });
        }
      }
      setQueueSummary(
        `统一翻译完成：${translated} 条草稿${failed ? `，${failed} 条失败（保留在队列里，可重试）` : '，可在行内点「审核通过」'}`,
      );
      if (translated) toast.success(`统一翻译完成：${translated} 条草稿${failed ? `，${failed} 条失败` : ''}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setQueueError(message);
      setQueue((current) =>
        current.map((item) =>
          item.status === 'translating' ? { ...item, status: 'error' as const, error: message } : item,
        ),
      );
    } finally {
      setQueueRunning(false);
      setQueueProgress(null);
      if (translated) await reloadDetail();
    }
  }, [projectId, queue, queueRunning, reloadDetail]);

  /**
   * The replica's frame, and what the browser measured inside it.
   *
   * A page's layout belongs to a browser, and the platform is not one — so a replica's markers carry
   * no coordinates at all. The frame is rendered here, and its elements are measured here, which is
   * also the only way a box can be right for a font the platform has never seen. The measurement lands
   * in fractions of the page, the same coordinate system a drawn sketch uses, so everything downstream
   * (rendering, zooming, linking a marker to a row) is the same code.
   */
  /** What the canvas is currently scaled by, so the number labels can stay a constant screen size. */
  const [canvasScale, setCanvasScale] = useState(1);
  const replicaFrameRef = useRef<HTMLIFrameElement | null>(null);
  const replicaFrames = useMemo(() => detail?.mockup.frames ?? [], [detail]);
  const [replicaFrame, setReplicaFrame] = useState<string | null>(null);
  const [measured, setMeasured] = useState<{
    width: number;
    height: number;
    /**
     * One entry per place the marker appears.
     *
     * A key can legitimately be on a page twice — a label repeated in two rows — and collapsing those
     * into one union rectangle would draw a box over everything between them.
     */
    boxes: Map<string, { x: number; y: number; width: number; height: number }[]>;
  } | null>(null);

  useEffect(() => {
    setReplicaFrame(replicaFrames[0] ?? null);
    setMeasured(null);
  }, [detail?.mockup.id, replicaFrames]);

  const replicaViewport = useMemo(() => {
    const width = detail?.mockup.width ?? 390;
    const height = detail?.mockup.height ?? 800;
    return { width, height };
  }, [detail?.mockup.width, detail?.mockup.height]);

  /** Read the rendered page: its size, and the rectangle of every element that names a key. */
  const measureReplica = useCallback(() => {
    const doc = replicaFrameRef.current?.contentDocument;
    const root = doc?.documentElement;
    if (!doc || !root) return;
    const width = Math.max(1, root.scrollWidth);
    const height = Math.max(1, root.scrollHeight);
    const boxes = new Map<string, { x: number; y: number; width: number; height: number }[]>();
    const attributes = ['data-key', 'data-i18n-key', 'i18n-key', 'data-i18n'];
    for (const node of doc.querySelectorAll(attributes.map((name) => `[${name}]`).join(','))) {
      const key = attributes.map((name) => node.getAttribute(name)?.trim()).find(Boolean);
      if (!key) continue;
      // Which marker this element is: the same key in the frame on screen. An element that declares
      // its own namespace picks the marker in it, so a project with two `.strings` tables that both
      // hold `title` measures the right one.
      const declared = node.getAttribute('data-namespace')?.trim();
      const inFrame = markers.filter(
        (marker) => marker.key === key && (!replicaFrame || !marker.frame || marker.frame === replicaFrame),
      );
      const marker = (declared ? inFrame.find((candidate) => (candidate.namespace || '') === declared) : undefined) ?? inFrame[0];
      if (!marker) continue;
      const rect = node.getBoundingClientRect();
      const identity = markerKey(marker);
      const list = boxes.get(identity) ?? [];
      list.push({
        x: rect.left / width,
        y: rect.top / height,
        width: rect.width / width,
        height: rect.height / height,
      });
      boxes.set(identity, list);
    }
    setMeasured({ width, height, boxes });
  }, [markers, replicaFrame]);

  useEffect(() => {
    if (!isReplica) setMeasured(null);
  }, [isReplica]);

  /**
   * The picture's own pixel size, which is what the canvas scales.
   *
   * The sketch is drawn at this size and transformed, never re-laid-out: every marker is a percentage
   * of it, so a re-layout would move the text out from under its boxes.
   */
  const natural = useMemo(() => {
    // A replica's size is not stored anywhere: a responsive page is as wide as the viewport it is
    // laid out at and as tall as its content, and only a browser knows the second number. Until the
    // frame has loaded, the stored viewport stands in so the canvas has something to reserve.
    if (isReplica) return measured ? { width: measured.width, height: measured.height } : replicaViewport;
    const width = detail?.mockup.width;
    const height = detail?.mockup.height;
    return width && height ? { width, height } : null;
  }, [detail?.mockup.width, detail?.mockup.height, isReplica, measured, replicaViewport]);

  /**
   * The state (frame) or component the reader has picked out.
   *
   * A board of four states and a legend of six components is a lot of picture: picking one dims
   * everything that is not it, which is how "where does this button appear?" gets answered.
   */
  const [highlight, setHighlight] = useState<{ kind: 'frame' | 'component'; value: string } | null>(null);

  useEffect(() => {
    setHighlight(null);
  }, [detail?.mockup.id]);

  /** The states this board shows, in the order the picture draws them (markers are in reading order). */
  const frames = useMemo(() => {
    // A replica lists its states from the document itself — the caller sent them in order, and a state
    // with no keys at all is still a state worth showing. A drawn sketch can only list the states its
    // markers are in, because the picture is the only thing that knows them.
    if (isReplica && replicaFrames.length) return replicaFrames;
    const seen: string[] = [];
    for (const marker of markers) if (marker.frame && !seen.includes(marker.frame)) seen.push(marker.frame);
    return seen;
  }, [markers, isReplica, replicaFrames]);

  const components = detail?.mockup.components ?? [];

  const isDimmed = (marker: MockupMarker): boolean => {
    // A replica shows one state at a time, so everything belonging to another state is beside the
    // point while it is on screen.
    if (isReplica && replicaFrame && marker.frame && marker.frame !== replicaFrame) return true;
    if (!highlight) return false;
    return highlight.kind === 'frame' ? marker.frame !== highlight.value : marker.component !== highlight.value;
  };

  /**
   * Where each number goes: outside its box, and never on top of another number.
   *
   * The number used to sit inside the box, over the very text it was pointing at — which is what made
   * a marked-up screen unreadable: the annotation covered the thing it annotated, and two boxes close
   * together put their numbers on top of each other. So the box is now a bare red outline and the
   * number is placed *outside* it, in the first position that collides with neither another number nor
   * the box it belongs to. Positions are fractions of the stage, like everything else here, with the
   * badge's own size expressed in the picture's pixels so it stays the same size on screen.
   */
  const badgePlacements = useMemo(() => {
    const placements = new Map<string, { x: number; y: number }>();
    if (!natural) return placements;
    // The stage is scaled to fit, so a badge sized in the picture's pixels would come out 9px wide on
    // a tall page — the label has to be the same size on screen whatever the zoom, which means its
    // picture-space size is its screen size divided by the current scale.
    const width = BADGE_WIDTH / canvasScale / natural.width;
    const height = BADGE_HEIGHT / canvasScale / natural.height;
    const taken: { x: number; y: number; width: number; height: number }[] = [];

    const entries: { key: string; box: { x: number; y: number; width: number | null; height: number | null } }[] = [];
    for (const marker of markers) {
      const identity = markerKey(marker);
      const boxes = isReplica
        ? (measured?.boxes.get(identity) ?? [])
        : [{ x: marker.x, y: marker.y, width: marker.width, height: marker.height }];
      boxes.forEach((box, occurrence) => entries.push({ key: `${marker.id}-${occurrence}`, box }));
    }
    // Reading order, so the numbers run the way the eye does.
    entries.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);

    const boxesOfOthers = entries.map((entry) => ({
      x: entry.box.x,
      y: entry.box.y,
      width: entry.box.width ?? 0,
      height: entry.box.height ?? 0,
    }));

    for (const entry of entries) {
      const boxWidth = entry.box.width ?? 0;
      const boxHeight = entry.box.height ?? 0;
      // A hair of clearance, so the number reads as a label *beside* the outline rather than as part
      // of it — touching is not overlapping, but at 18px it looks like a mistake.
      const gap = BADGE_GAP / canvasScale / natural.height;
      const candidates = [
        { x: entry.box.x, y: entry.box.y - height - gap }, // above the box, outside it
        { x: entry.box.x + boxWidth - width, y: entry.box.y - height - gap }, // above, at its right edge
        { x: entry.box.x, y: entry.box.y + boxHeight + gap }, // below the box
        { x: entry.box.x + boxWidth - width, y: entry.box.y + boxHeight + gap }, // below, at its right edge
        { x: entry.box.x, y: entry.box.y }, // inside, only when the stage leaves no room outside
      ];
      // The best candidate is the one that covers the least: never another number (four times as bad —
      // a number hidden behind a number is a number lost), and preferably not another control's
      // outline either. Off the stage at all is worst, because there it cannot be read.
      const share = (
        a: { x: number; y: number; width: number; height: number },
        b: { x: number; y: number; width: number; height: number },
      ): number =>
        Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
        Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
      const cost = (candidate: { x: number; y: number }): number => {
        const rect = { ...candidate, width, height };
        const outside =
          Math.max(0, -candidate.x) + Math.max(0, -candidate.y) + Math.max(0, candidate.x + width - 1) + Math.max(0, candidate.y + height - 1);
        const onBadge = taken.reduce((sum, other) => sum + share(rect, other), 0);
        const onBox = boxesOfOthers.reduce((sum, other) => sum + share(rect, other), 0);
        return outside * 1000 + onBadge * 4 + onBox * 3;
      };
      const chosen = candidates.reduce((best, candidate) => (cost(candidate) < cost(best) ? candidate : best), candidates[0]!);
      taken.push({ ...chosen, width, height });
      placements.set(entry.key, chosen);
    }
    return placements;
  }, [markers, isReplica, measured, natural, canvasScale]);

  /** Which key the panes agree is current: the marker list, or the entry the editor had selected. */
  const activeKey = useMemo(() => {
    if (selected) return selected;
    if (focusKey) {
      // Identity is key *and* namespace: comparing the key name alone picked a marker in another
      // namespace on a project whose iOS keys repeat across `.strings` tables, and highlighted the
      // wrong row. Done here rather than through the contract's `markerMatchesKey` because the web
      // bundle imports only the zod-free contract subpaths, and pulling that module in for two lines
      // would ship zod to the browser.
      const namespace = focusNamespace ?? '';
      const match = markers.find((marker) => marker.key === focusKey && (marker.namespace || '') === namespace);
      if (match) return markerKey(match);
    }
    const focused = markers.find((marker) => marker.entry?.entryId === focusEntryId);
    return focused ? markerKey(focused) : null;
  }, [selected, focusKey, focusNamespace, focusEntryId, markers]);

  const select = useCallback((identity: string) => setSelected(identity), []);

  // Both directions scroll: a marker clicked on the left has to bring its row into view, and a row
  // clicked on the right has to bring its box into view. Only the highlighted half is scrolled, so
  // clicking never yanks the pane the reader is already looking at.
  useEffect(() => {
    if (!activeKey) return;
    rowRefs.current.get(activeKey)?.scrollIntoView({ block: 'nearest' });
    document.querySelector(`[data-marker="${CSS.escape(activeKey)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeKey]);

  return (
    <>
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setQueueOpen(false);
        onOpenChange(next);
      }}
    >
      {/* The width is stated twice on purpose: `DialogContent` ships `sm:max-w-lg`, so a plain
          `max-w-[94vw]` would lose to it above 640px and pin the dialog to 32rem — the opposite of
          the 90% this view exists for. */}
      <DialogContent
        className="flex h-[92svh] w-[94vw] max-w-[94vw] flex-col gap-0 overflow-hidden p-0 sm:h-[90svh] sm:w-[90vw] sm:max-w-[90vw]"
      >
        <DialogHeader className="flex shrink-0 flex-row flex-wrap items-center justify-between gap-3 border-b px-6 py-4 pr-14 text-left">
          <div className="min-w-0">
            <DialogTitle className="flex items-center gap-2 text-base">
              <ImageIcon className="size-4" />
              UI 页面
            </DialogTitle>
            <DialogDescription className="truncate">
              {detail
                ? `${detail.mockup.name} · ${detail.mockup.platform} · ${detail.mockup.locale}${
                    detail.mockup.kind === 'document'
                      ? ` · 整页复刻${isReplica && measured ? ` · ${measured.width}×${measured.height}` : ''}${
                          replicaFrames.length > 1 ? ` · ${replicaFrames.length} 个状态` : ''
                        }`
                      : ` · UI 页面${detail.mockup.width ? ` ${detail.mockup.width}×${detail.mockup.height}` : ''}`
                  } · 更新于 ${timeAgo(detail.mockup.updatedAt)}`
                : isReplica
                  ? '左侧是调用端上传的整页复刻（沙箱渲染，脚本不执行），右侧是对应译文；点标记或条目会互相跳转'
                  : '左侧是调用端上传的UI 页面，右侧是对应译文；点标记或条目会互相跳转'}
            </DialogDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              data-mockup-queue-open
              data-mockup-queue-count={queue.length}
              onClick={() => {
                setQueueSummary(null);
                setQueueError(null);
                setQueueOpen(true);
              }}
            >
              <ListTodo data-icon="inline-start" />
              待翻译
              <Badge variant={queue.length ? 'default' : 'muted'} className="ml-0.5 text-[10px]">
                {queue.length}
              </Badge>
            </Button>
            {detail && canDeleteMockup(role) ? (
              <Button
                variant="ghost"
                size="sm"
                data-delete-mockup
                onClick={() => {
                  setDeleteError(null);
                  setDeleteTarget(detail.mockup);
                }}
                title="删除这张 UI 页面（标记一并删除，不影响 Key 与译文）"
              >
                <Trash2 />
                删除
              </Button>
            ) : null}
            {mockups && mockups.length > 1 ? (
              <Select value={mockupId ?? undefined} onValueChange={(value) => { setMockupId(value); setSelected(null); }}>
                <SelectTrigger size="sm" className="w-[180px]">
                  <SelectValue placeholder="选择界面" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {mockups.map((mockup) => (
                      <SelectItem key={mockup.id} value={mockup.id}>
                        {mockup.name} · {mockup.platform}
                        {mockup.containsKey ? ' · 含当前 Key' : ''}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            ) : null}
            <Select
              value={locale ?? undefined}
              onValueChange={(value) => { setLocale(value); setSelected(null); }}
            >
              <SelectTrigger size="sm" className="w-[190px]">
                <SelectValue placeholder="选择目标语言" />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {targetLocales.map((entry) => (
                    <SelectItem key={entry.code} value={entry.code}>
                      {entry.code} · {entry.name || localeDisplayName(entry.code)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        </DialogHeader>

        <ErrorAlert error={listError ?? detailError ?? imageError} />

        {/* The platform's own reading of the sketch: the failures here are quiet ones (a picture that
            came out as a grey box, a page that contributed no colour, four states that are copies), so
            the dialog says them out loud, with what to do about each. */}
        {/* Shown for `info` as well: `clean` means "nothing to fix", and a reader still wants to see
            what the platform noticed (a script that will not run, an end with no keys here). */}
        {detail?.mockup.report && detail.mockup.report.findings.length ? (
          <div className="bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900 mx-4 mt-2 flex flex-col gap-1 rounded-md border px-3 py-2 text-xs">
            <span className="font-medium">这个 UI 页面有 {detail.mockup.report.findings.length} 处可以改进</span>
            {detail.mockup.report.findings.map((finding) => (
              <div key={finding.code} className="flex flex-col gap-0.5">
                <span>
                  {finding.severity === 'warning' ? '⚠ ' : '· '}
                  {finding.title}
                </span>
                {/* Pre-line: an advice that names the keys the platform holds is a list, and a list run
                    together into one paragraph is the shape that made the caller guess in the first place. */}
                <span className="text-muted-foreground pl-3 whitespace-pre-line">{finding.advice}</span>
              </div>
            ))}
          </div>
        ) : detail?.mockup.report ? (
          // A page the platform read and had nothing to say about still has to say *that*. The panel used
          // to disappear when there were no findings, which reads exactly like a page nothing ever
          // looked at — and the field round was 「画面看着不对，平台一句话都没有」. The numbers are the
          // report's own: how many markers it matched, how much of the frame carries content.
          <div className="bg-muted/40 text-muted-foreground mx-4 mt-2 rounded-md border px-3 py-2 text-xs">
            平台读了这一页：没发现问题
            {detail.mockup.report.stats ? (
              <>
                （{detail.mockup.report.stats.markers ?? 0} 个标记
                {typeof detail.mockup.report.stats.filled === 'number' ? `·画框里 ${detail.mockup.report.stats.filled}% 有内容` : ''}
                {detail.mockup.report.stats.missingKeys ? `·${detail.mockup.report.stats.missingKeys} 个标记指向平台没有的 Key` : ''}）
              </>
            ) : null}
          </div>
        ) : null}

        {!listLoading && mockups && mockups.length === 0 ? (
          <div className="p-6">
            <EmptyState
              icon={<ImageIcon />}
              title="这个项目还没有UI 页面"
              description={
                <>
                  UI 页面由能看见界面的一方上传：Agent 在仓库里画出界面（SVG 最省事），用 Remote MCP 的{' '}
                  <span className="font-mono">upload_screen_mockup</span> 连同每个 Key 的位置一起传上来，
                  标出文案在界面上的位置。坐标是相对图片的比例（0~1），不是像素。
                </>
              }
            />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
            {/* Left: the sketch, on a canvas that pans and zooms. A board of states is wider than the
                dialog and a phone screen is taller, so "fit" shows the shape and 1:1 shows the print. */}
            {detailLoading || !detail || !natural ? (
              <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-4">
                <Skeleton className="h-64 w-full max-w-xl" />
              </div>
            ) : (
              <SketchCanvas
                width={natural.width}
                height={natural.height}
                label={`${detail.mockup.name} ${mockupId ?? ''}`}
                onScaleChange={setCanvasScale}
                controls={
                  <>
                    {frames.length > 1 ? (
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-muted-foreground text-xs">状态</span>
                        {frames.map((frame) => (
                          <button
                            key={frame}
                            type="button"
                            /* A drawn board is one picture, so picking a state dims the others. A replica
                               is a pile of pages, so picking a state shows that one — there is no picture
                               holding them side by side to dim. */
                            onClick={() =>
                              isReplica
                                ? setReplicaFrame(frame)
                                : setHighlight(highlight?.kind === 'frame' && highlight.value === frame ? null : { kind: 'frame', value: frame })
                            }
                            className={cn(
                              'rounded-full border px-2 py-0.5 text-xs transition-colors',
                              (isReplica ? replicaFrame === frame : highlight?.kind === 'frame' && highlight.value === frame)
                                ? 'border-primary bg-primary text-primary-foreground'
                                : 'hover:bg-muted',
                            )}
                          >
                            {frame}
                          </button>
                        ))}
                      </span>
                    ) : null}
                    {components.length ? (
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-muted-foreground text-xs">组件</span>
                        {components.map((item) => (
                          <button
                            key={item.name}
                            type="button"
                            data-component={item.name}
                            onClick={() =>
                              setHighlight(highlight?.kind === 'component' && highlight.value === item.name ? null : { kind: 'component', value: item.name })
                            }
                            className={cn(
                              'flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors',
                              highlight?.kind === 'component' && highlight.value === item.name ? 'border-primary bg-primary text-primary-foreground' : 'hover:bg-muted',
                            )}
                          >
                            <span
                              className={cn(
                                'flex size-4 items-center justify-center rounded-full text-[10px] font-medium tabular-nums',
                                highlight?.kind === 'component' && highlight.value === item.name ? 'bg-primary-foreground text-primary' : 'bg-muted text-muted-foreground',
                              )}
                            >
                              {item.index}
                            </span>
                            {item.name}
                            {item.count > 1 ? <span className="text-muted-foreground">×{item.count}</span> : null}
                          </button>
                        ))}
                      </span>
                    ) : null}
                    {!frames.length && !components.length ? (
                      <span className="text-muted-foreground text-xs">
                        {isReplica ? '标记位置由浏览器实测。拖动平移，滚轮缩放' : '拖动平移，滚轮缩放'}
                      </span>
                    ) : null}
                    <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
                      <span className="inline-block size-2 rounded-full bg-red-500" />
                      待译
                      <span className="bg-amber-500 inline-block size-2 rounded-full" />
                      译文还是空的
                    </span>
                  </>
                }
              >
                {isReplica ? (
                  /* The page itself, in a frame that cannot run anything. `allow-same-origin` and
                     nothing else: no scripts, no forms, no popups — while still letting this component
                     (its parent) read the rendered elements to place the markers, which is the only
                     way a page can be measured without the platform running a browser. */
                  <iframe
                    ref={replicaFrameRef}
                    key={replicaFrame ?? replicaFrames[0] ?? 'frame'}
                    title={`${detail.mockup.name} 复刻`}
                    sandbox="allow-same-origin"
                    src={`${API_BASE}${detail.mockup.imagePath}${replicaFrame ? `?frame=${encodeURIComponent(replicaFrame)}` : ''}`}
                    onLoad={measureReplica}
                    className="absolute inset-0 h-full w-full rounded-md border-0 bg-white"
                  />
                ) : imageUrl ? (
                  <img src={imageUrl} alt={`${detail.mockup.name} UI 页面`} className="absolute inset-0 h-full w-full rounded-md" />
                ) : (
                  <Skeleton className="absolute inset-0" />
                )}
                <div className="absolute inset-0">
                  {markers.map((marker, index) => {
                    const identity = markerKey(marker);
                    const isActive = identity === activeKey;
                    // "This one still needs a translation" is a property of the entry, not of the
                    // outline — so it colours the number outside the box, where it cannot hide the
                    // text the outline is drawn around.
                    const untranslated = marker.source !== null && (!marker.entry || !marker.entry.value);
                    // A replica's box is wherever the browser found the element. Until the frame has
                    // loaded there is nowhere to draw it — and a marker with no element on the page
                    // at all stays in the list beside, which is how a key that is not really on this
                    // screen becomes visible instead of silently absent.
                    const boxes = isReplica
                      ? (measured?.boxes.get(identity) ?? [])
                      : [{ x: marker.x, y: marker.y, width: marker.width, height: marker.height }];
                    return boxes.map((box, occurrence) => {
                      const key = `${marker.id}-${occurrence}`;
                      const anchored = Boolean(box.width || box.height);
                      const badge = badgePlacements.get(key);
                      const title = `${marker.key}${marker.frame ? `
状态：${marker.frame}` : ''}${marker.text ? `
UI 页面：${marker.text}` : ''}`;
                      return (
                        <span key={key}>
                          {/* A bare outline: nothing is painted over the screen, so the control it
                              marks is still readable — which is the whole point of marking it. */}
                          <button
                            type="button"
                            data-marker={identity}
                            onClick={() => select(identity)}
                            title={title}
                            style={{
                              left: `${box.x * 100}%`,
                              top: `${box.y * 100}%`,
                              width: box.width ? `${box.width * 100}%` : undefined,
                              height: box.height ? `${box.height * 100}%` : undefined,
                            }}
                            className={cn(
                              'absolute rounded-[4px] border-2 border-red-500 bg-transparent text-left transition',
                              anchored ? '' : 'size-4 -translate-x-1/2 -translate-y-1/2 rounded-full',
                              isDimmed(marker) ? 'opacity-20' : 'hover:bg-red-500/10',
                              isActive ? 'border-red-600 ring-2 ring-red-500/40' : '',
                            )}
                          />
                          {badge ? (
                            /* The number, outside the outline and, as far as the stage allows, off
                               every other number. Clicking it selects the same entry the box does. */
                            <button
                              type="button"
                              data-badge={identity}
                              onClick={() => select(identity)}
                              title={title}
                              style={{
                                left: `${badge.x * 100}%`,
                                top: `${badge.y * 100}%`,
                                width: BADGE_WIDTH / canvasScale,
                                height: BADGE_HEIGHT / canvasScale,
                                fontSize: Math.max(8, 11 / canvasScale),
                              }}
                              className={cn(
                                'absolute flex items-center justify-center rounded-full font-semibold leading-none text-white tabular-nums shadow-sm ring-1 ring-white/70 transition',
                                untranslated ? 'bg-amber-500' : 'bg-red-500',
                                isDimmed(marker) ? 'opacity-20' : 'hover:brightness-110',
                                isActive ? 'ring-2 ring-red-500/50' : '',
                              )}
                            >
                              {index + 1}
                            </button>
                          ) : null}
                        </span>
                      );
                    });
                  })}
                </div>
              </SketchCanvas>
            )}

            {/* Right: the same keys, with the translation for the locale under review. */}
            <div className="flex min-h-0 flex-1 flex-col border-t lg:max-w-[38rem] lg:border-l lg:border-t-0">
              <div className="text-muted-foreground flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2 text-xs">
                <span>
                  {markers.length} 个标记
                  {frames.length > 1 ? ` · ${frames.length} 个状态` : ''} · 目标语言{' '}
                  <span className="font-mono">{locale ? localeDisplayName(locale) : '—'}</span>
                </span>
                <span className="hidden sm:inline">点标记 ↔ 点条目，两侧互相跳转</span>
              </div>
              {detailLoading || !detail ? (
                <div className="flex flex-col gap-2 p-4">
                  {Array.from({ length: 4 }).map((_, index) => (
                    <Skeleton key={index} className="h-16" />
                  ))}
                </div>
              ) : (
                <ScrollArea className="min-h-0 flex-1">
                  <ul className="flex flex-col divide-y">
                    {markers.map((marker, index) => (
                      <MarkerRow
                        key={marker.id}
                        index={index}
                        marker={marker}
                        screenPlatform={detail.mockup.platform}
                        sketchLocale={detail.mockup.locale}
                        sourceLocale={sourceLocale}
                        active={markerKey(marker) === activeKey}
                        dimmed={isDimmed(marker)}
                        onHighlight={setHighlight}
                        onSelect={() => select(markerKey(marker))}
                        queued={Boolean(locale && queuedIds.has(queueItemId(locale, marker.namespace, marker.key)))}
                        queueBusy={queueRunning}
                        onQueue={() => addToQueue(marker, locale ?? '')}
                        onSave={saveMarkerValue}
                        onAiDraft={draftWithAi}
                        onAdopt={adoptAiOption}
                        locale={locale ?? ''}
                        register={(node) => {
                          if (node) rowRefs.current.set(markerKey(marker), node);
                          else rowRefs.current.delete(markerKey(marker));
                        }}
                      />
                    ))}
                  </ul>
                </ScrollArea>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>

    {/* The queue the rows feed: the strings are shown before any model call so the reader can check
        them, remove one and choose a register. Successful strings leave as drafts are written and the
        page reloads behind; failures stay with their message so they can be retried. */}
    <Dialog
      open={queueOpen}
      onOpenChange={(next) => {
        if (!next && queueRunning) return;
        setQueueOpen(next);
      }}
    >
      <DialogContent
        data-mockup-queue-dialog
        className="flex h-[60vh] max-h-[60vh] w-[60vw] max-w-[60vw] flex-col gap-3 max-sm:h-[85svh] max-sm:max-h-[85svh] max-sm:w-[94vw] max-sm:max-w-[94vw] sm:max-w-[60vw]"
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>待翻译文案（{queue.length}）</DialogTitle>
          <DialogDescription>
            从 UI 页面加入的文案集中在这里，默认全选；每行可填写翻译规则，统一翻译后可查看翻译变动，并按状态审核通过。
          </DialogDescription>
        </DialogHeader>
        {queueRunning && queueProgress ? (
          <div
            data-mockup-queue-progress
            className="bg-muted/50 flex shrink-0 items-center gap-2 rounded-md border px-3 py-2 text-xs"
          >
            <Spinner />
            统一翻译中… 已完成 {queueProgress.done}/{queueProgress.total}
          </div>
        ) : null}
        {queueError ? (
          <div
            data-mockup-queue-error
            className="border-destructive/30 bg-destructive/5 text-destructive shrink-0 rounded-md border px-3 py-2 text-xs"
          >
            操作失败：{queueError}
          </div>
        ) : null}
        {queueSummary ? (
          <div data-mockup-queue-summary className="bg-muted/50 shrink-0 rounded-md border px-3 py-2 text-xs">
            {queueSummary}
          </div>
        ) : null}
        {queue.length ? (
          <div className="text-muted-foreground flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <Checkbox
                id="mockup-queue-select-all"
                data-mockup-queue-select-all
                checked={allSelected ? true : selectedCount > 0 ? 'indeterminate' : false}
                onCheckedChange={(checked) => selectAllQueue(checked === true)}
                disabled={queueRunning}
                aria-label="全选待翻译条目"
              />
              <Label htmlFor="mockup-queue-select-all">
                全选（已选 {selectedCount}/{queue.length}）
              </Label>
            </div>
            <span>只有勾选的条目参与统一翻译和批量审核</span>
          </div>
        ) : null}
        <div data-mockup-queue-list className="min-h-0 flex-1 overflow-y-auto rounded-md border">
          {queue.length ? (
            <ul className="divide-y">
              {queue.map((item, index) => (
                <li key={item.id} data-mockup-queue-item={item.id} className="flex items-start gap-2 px-3 py-2">
                  <Checkbox
                    checked={item.selected}
                    onCheckedChange={(checked) => setQueueSelected(item.id, checked === true)}
                    disabled={queueRunning}
                    aria-label={`选择 ${item.key}`}
                    data-mockup-queue-select={item.id}
                    className="mt-0.5"
                  />
                  <span className="bg-muted text-muted-foreground mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-medium tabular-nums">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-xs">{item.key}</span>
                      {item.namespace ? (
                        <Badge variant="muted" className="text-[10px]">
                          {item.namespace}
                        </Badge>
                      ) : null}
                      <Badge variant="outline" className="text-[10px]">
                        {localeDisplayName(item.locale)}
                      </Badge>
                      <Badge variant="muted" className="text-[10px]" title="控件分类（自动推断）">
                        {item.category ? controlCategoryLabel(item.category) : '未分类'}
                      </Badge>
                      <StatusBadge status={item.entryStatus ?? 'UNTRANSLATED'} className="text-[10px]" />
                      {item.status === 'translating' ? (
                        <Badge variant="info" className="text-[10px]">
                          翻译中…
                        </Badge>
                      ) : item.status === 'error' ? (
                        <Badge variant="destructive" className="text-[10px]">
                          失败
                        </Badge>
                      ) : null}
                    </div>
                    <div className="text-muted-foreground mt-1 truncate text-xs" title={item.source ?? undefined}>
                      原文：{item.source || '原文缺失'}
                    </div>
                    <div className="mt-0.5 truncate text-sm" title={item.value ?? undefined}>
                      当前译文：
                      <span className={item.value ? '' : 'text-muted-foreground italic'}>{item.value || '未翻译'}</span>
                    </div>
                    {item.text && item.text !== item.source ? (
                      <div className="text-muted-foreground mt-0.5 truncate text-xs" title={item.text}>
                        UI 页面文字：{item.text}
                      </div>
                    ) : null}
                    {item.translated ? (
                      <div
                        data-mockup-queue-change={item.id}
                        className="bg-muted/40 mt-2 rounded-md border px-2 py-2"
                      >
                        <div className="text-muted-foreground mb-1 text-xs font-medium">翻译变动</div>
                        <TranslationChange before={item.initialValue} after={item.value} />
                      </div>
                    ) : null}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Label htmlFor={`mockup-queue-rule-${index}`} className="text-muted-foreground shrink-0 text-xs">
                        翻译规则
                      </Label>
                      <Input
                        id={`mockup-queue-rule-${index}`}
                        data-mockup-queue-rule={item.id}
                        value={item.rule}
                        onChange={(event) => updateQueueRule(item.id, event.target.value)}
                        disabled={queueRunning}
                        maxLength={QUEUE_RULE_MAX}
                        placeholder="例如：按钮文案用简短祈使句；品牌名不译"
                        className="h-8 min-w-0 flex-1 text-xs"
                      />
                    </div>
                    {item.error ? <div className="text-destructive mt-1 text-xs">{item.error}</div> : null}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    {item.entryId && (item.entryStatus === 'DRAFT' || item.entryStatus === 'PENDING_REVIEW') ? (
                      <Button
                        type="button"
                        size="sm"
                        data-mockup-queue-approve={item.id}
                        disabled={queueRunning || approvingId !== null || approvingBatch}
                        onClick={() => void approveQueueItem(item)}
                        title="审核通过这条译文（APPROVED）"
                      >
                        {approvingId === item.id ? <Spinner /> : <CheckCheck data-icon="inline-start" />}
                        审核通过
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-mockup-queue-remove={item.id}
                      disabled={queueRunning}
                      onClick={() => removeFromQueue(item.id)}
                    >
                      移出
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-muted-foreground p-6 text-center text-sm">
              队列为空：在 UI 页面的条目上点「加入翻译队列」，文案信息会出现在这里。
            </div>
          )}
        </div>
        <DialogFooter className="shrink-0 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-mockup-queue-clear
            disabled={queueRunning || !queue.length}
            onClick={clearQueue}
          >
            清空队列
          </Button>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" disabled={queueRunning} onClick={() => setQueueOpen(false)}>
              关闭
            </Button>
            {reviewableItems.length ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-mockup-queue-approve-selected
                disabled={queueRunning || approvingId !== null || approvingBatch}
                onClick={() => void approveSelectedQueue()}
              >
                {approvingBatch ? <Spinner /> : <CheckCheck data-icon="inline-start" />}
                审核通过（{reviewableItems.length}）
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              data-mockup-queue-run
              disabled={queueRunning || !translatableCount}
              onClick={() => void translateQueue()}
              title={
                queue.length && !translatableCount
                  ? selectedCount === 0
                    ? '先勾选要翻译的条目'
                    : '已勾选的条目都已审核通过'
                  : undefined
              }
            >
              {queueRunning ? <Spinner /> : <Sparkles data-icon="inline-start" />}
              {queueRunning ? '翻译中…' : `统一翻译（${translatableCount}）`}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    {/* Deleting a screen, with the consequence written out: the numbers on this page are pinned to the
        markers, and the markers go with it. Keys and translations are untouched — a screen is the map,
        not the text. `AlertDialog` portals above the screen dialog, so it reads as one step on top. */}
    <AlertDialog
      open={deleteTarget !== null}
      onOpenChange={(next) => {
        if (!next) {
          setDeleteTarget(null);
          setDeleteError(null);
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>删除「{deleteTarget?.name}」这张 UI 页面？</AlertDialogTitle>
          <AlertDialogDescription>
            {deleteTarget ? `${deleteTarget.platform} · ${deleteTarget.locale} · ${deleteTarget.markerCount} 个标记` : ''}
            。这个操作无法撤销：这张页面和它上面的所有标记会一起删除，Key 和译文不受影响。
            页面本身是由调用端上传的，要再回来只能重新上传一次。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ErrorAlert error={deleteError} />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
          {/* A plain Button, like the project list's delete: `AlertDialogAction` closes on click, which
              would take a refused delete's message with it. */}
          <Button variant="destructive" disabled={deleting} onClick={() => void removeMockup()}>
            {deleting ? <Spinner /> : <Trash2 />}
            删除这张页面
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
}

function MarkerRow({
  index,
  marker,
  screenPlatform,
  sketchLocale,
  sourceLocale,
  active,
  dimmed,
  onHighlight,
  onSelect,
  queued,
  queueBusy,
  onQueue,
  onSave,
  onAiDraft,
  onAdopt,
  locale,
  register,
}: {
  index: number;
  marker: MockupMarker;
  screenPlatform: string;
  /** The language the sketch's text is drawn in. */
  sketchLocale: string;
  /** The project's source locale; drift is only meaningful when the two agree. */
  sourceLocale: string | undefined;
  active: boolean;
  /** Dimmed when the reader has picked out another state or component. */
  dimmed?: boolean;
  onHighlight: (highlight: { kind: 'frame' | 'component'; value: string }) => void;
  onSelect: () => void;
  /** This string is already in the dialog's translation queue for the locale on screen. */
  queued: boolean;
  /** The queue is translating right now; adding or removing waits until it finishes. */
  queueBusy: boolean;
  /** Add this marker's string to the dialog's translation queue. */
  onQueue: () => void;
  /** Write this entry's draft. The editor's own call, so the two cannot disagree. */
  onSave: (entryId: string, value: string) => Promise<void>;
  /**
   * Ask the platform's AI for candidates, in a chosen register. Nothing is written: the row shows them
   * and the one the reader picks goes through `onAdopt`.
   */
  onAiDraft: (target: AiTarget, locale: string, style: string) => Promise<{ options: string[]; styleLabel: string } | null>;
  /** Write the candidate the reader chose — as a draft, whether or not the string had an entry. */
  onAdopt: (target: AiTarget, locale: string, text: string) => Promise<void>;
  /** The locale under review: the one an AI draft would be written into. */
  locale: string;
  register: (node: HTMLElement | null) => void;
}) {
  // `platform === null` is the marker's "this key is not in the project" signal, from the domain's
  // resolution. `source === null` is not the same thing: a key imported only under a non-source
  // locale has a key row and an entry but no SourceVersion, and calling that "平台没有这个 Key" told a
  // reviewer to import a key the editor already lists.
  // Editing happens here rather than somewhere else, so the state lives here: one row, one draft.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [aiRunning, setAiRunning] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  /** The candidates the last call returned, and the register they were asked for. */
  const [aiOptions, setAiOptions] = useState<{ options: string[]; styleLabel: string } | null>(null);
  /** What the menu is currently set to — a named id, or `custom:…` typed below. */
  const [aiStyle, setAiStyle] = useState<string>('default');
  const [customStyle, setCustomStyle] = useState('');
  const [customOpen, setCustomOpen] = useState(false);
  const cancelEdit = (): void => {
    setEditing(false);
    setSaveError(null);
  };
  /**
   * Draft this one string with AI, without leaving the screen.
   *
   * Read-only reviewers cannot do this (the API requires PRODUCT_MANAGER) and the refusal comes back
   * into the row, the same as a manual save's does. What it writes is a DRAFT — AI never approves
   * itself — so the row's badge changing to DRAFT is the honest sign that it ran.
   */
  // A string with an entry goes by its entry; one without goes by its key — which is most of a screen,
  // and the reason the button used to be unreachable for exactly the strings that need it.
  const aiTarget: AiTarget = { entryId: marker.entry?.entryId ?? null, key: marker.key, namespace: marker.namespace };
  const canAi = marker.platform !== null;

  const runAi = async (style: string): Promise<void> => {
    setAiRunning(true);
    setAiError(null);
    setAiOptions(null);
    setAiStyle(style);
    try {
      const result = await onAiDraft(aiTarget, locale, style);
      if (!result) setAiError('AI 没有返回译文（这条 Key 可能还没有原文）');
      else setAiOptions(result);
    } catch (error) {
      setAiError(error instanceof Error ? error.message : String(error));
    } finally {
      setAiRunning(false);
    }
  };

  /** Adopt one candidate: a draft either way — through the entry when there is one, by key when not. */
  const adoptOption = async (value: string): Promise<void> => {
    setSaving(true);
    setSaveError(null);
    try {
      await onAdopt(aiTarget, locale, value);
      setAiOptions(null);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const save = async (): Promise<void> => {
    if (!marker.entry) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(marker.entry.entryId, draft);
      setEditing(false);
    } catch (error) {
      // Shown in the row, next to the box that caused it. A refusal here is usually a role the reader
      // does not have, and "nothing happened" is the one thing that would be worse than saying so.
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const missingKey = marker.platform === null;
  const untranslated = !missingKey && (!marker.entry || !marker.entry.value);
  // The sketch is drawn in its own language (`mockup.locale`), which is often — but not always — the
  // project's source. Comparing against the source text without checking that is how a sketch
  // deliberately drawn in ja-JP gets flagged on every marker as drifting from an en-US original.
  const textDrift = Boolean(
    marker.text && marker.source && sketchLocale === sourceLocale && marker.text !== marker.source,
  );

  return (
    <li
      ref={register}
      // Named for the same reason `data-marker` is: the browser check drives these two panes by
      // clicking them, and "the third <li>" is not a stable way to find a row.
      data-marker-row={markerKey(marker)}
      onClick={onSelect}
      className={cn(
        'cursor-pointer px-4 py-3 transition-colors',
        active ? 'bg-accent/70' : 'hover:bg-muted/50',
        dimmed ? 'opacity-40' : '',
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={cn(
            'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-medium tabular-nums',
            active ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
          )}
        >
          {index + 1}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-mono text-xs">{marker.key}</span>
            {/* Which state this string appears in, and which component it belongs to: on a board of
                frames the same key shows up several times, and the two chips are what tell them apart. */}
            {marker.frame ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onHighlight({ kind: 'frame', value: marker.frame! });
                }}
                className="bg-muted text-muted-foreground hover:bg-accent rounded-full px-2 py-0.5 text-[10px]"
              >
                {marker.frame}
              </button>
            ) : null}
            {marker.component ? (
              <button
                type="button"
                data-row-component={marker.component}
                onClick={(event) => {
                  event.stopPropagation();
                  onHighlight({ kind: 'component', value: marker.component! });
                }}
                className="bg-muted text-muted-foreground hover:bg-accent rounded-full px-2 py-0.5 text-[10px]"
              >
                {marker.component}
              </button>
            ) : null}
            {marker.category ? (
              <Badge variant="muted" className="text-[10px]" title="控件分类（自动推断）">
                {controlCategoryLabel(marker.category)}
              </Badge>
            ) : null}
            {marker.namespace ? <Badge variant="muted" className="text-[10px]">{marker.namespace}</Badge> : null}
            {missingKey ? (
              <Badge variant="outline" className="text-[10px]">平台没有这个 Key</Badge>
            ) : marker.platform !== screenPlatform ? (
              // The key exists, just not on the platform this screen claims. Shown rather than
              // silently resolved: it usually means the sketch or the import named the wrong 端.
              <Badge variant="warning" className="text-[10px]">
                Key 在 {marker.platform}，不在 {screenPlatform}
              </Badge>
            ) : marker.entry ? (
              <StatusBadge status={marker.entry.status} />
            ) : (
              <Badge variant="outline" className="text-[10px]">该语言还没有条目</Badge>
            )}
          </div>

          <div className="mt-1 flex flex-col gap-0.5 text-sm">
            {marker.source ? (
              // 原文：key 自己的源文案，key 没有源版本时取项目源语言那一条（`resolveScreenMarkers`）。
              <div className="text-muted-foreground truncate" title={sourceLocale ? `原文（${sourceLocale}）` : '原文'}>
                {marker.source}
              </div>
            ) : missingKey ? null : (
              // The row has to say this out loud: an absent line reads as "not loaded yet", and a key
              // with no source text anywhere is a fact about the project that somebody has to fix.
              <div className="text-muted-foreground/70 text-xs italic" title={sourceLocale ? `源语言 ${sourceLocale} 里也没有原文` : undefined}>
                原文缺失（这条 key 没有源文案）
              </div>
            )}
            <div className={cn('break-words', untranslated ? 'text-muted-foreground italic' : 'font-medium')}>
              {marker.entry?.value || (missingKey ? '—' : '未翻译')}
            </div>
          </div>

          {textDrift ? (
            <div className="text-muted-foreground mt-1 text-xs">UI 页面里写的是「{marker.text}」，与平台原文不一致</div>
          ) : null}

          {editing ? (
            /* Editing in place, rather than sending the reader to the editor and losing the screen
               they were looking at. The save is the same call the editor makes
               (`POST /translations/:id/draft`), so a value written here is the same draft a value
               written there is — no second path, no second set of rules. */
            <div className="mt-2 flex flex-col gap-2" onClick={(event) => event.stopPropagation()}>
              <Textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') cancelEdit();
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void save();
                }}
                rows={2}
                autoFocus
                aria-label={`${marker.key} 的译文`}
                data-marker-editor={markerKey(marker)}
                className="text-sm"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" disabled={saving || draft === (marker.entry?.value ?? '')} onClick={() => void save()}>
                  {saving ? '保存中…' : '保存'}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={cancelEdit}>
                  取消
                </Button>
                {saveError ? <span className="text-destructive text-xs">{saveError}</span> : null}
                <span className="text-muted-foreground text-xs">⌘/Ctrl + Enter 保存，Esc 取消</span>
              </div>
            </div>
          ) : (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {canAi ? (
                // A menu rather than a button: the register is the first thing a reader wants to choose
                // (「简短」 for a button, 「幽默」 for onboarding copy), and choosing it is the whole
                // request. One click on the trigger offers the styles, a second starts the call.
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-marker-ai={markerKey(marker)}
                      disabled={aiRunning}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <Sparkles data-icon="inline-start" />
                      {aiRunning ? '生成中…' : 'AI 翻译'}
                      <ChevronDown data-icon="inline-end" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-60" onClick={(event) => event.stopPropagation()}>
                    <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
                      语气（每次给 {MIN_TRANSLATION_OPTIONS} 条候选）
                    </DropdownMenuLabel>
                    {TRANSLATION_STYLES.map((option) => (
                      <DropdownMenuItem
                        key={option.id}
                        data-ai-style={option.id}
                        onSelect={() => void runAi(option.id)}
                      >
                        <div className="flex flex-col">
                          <span className="flex items-center gap-2">
                            {option.label}
                            {aiStyle === option.id && aiOptions ? <Check className="size-3" /> : null}
                          </span>
                          <span className="text-muted-foreground text-xs">{option.hint}</span>
                        </div>
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel
                      className="flex items-center justify-between text-muted-foreground text-xs font-normal"
                      onClick={(event) => {
                        event.preventDefault();
                        setCustomOpen((open) => !open);
                      }}
                    >
                      <span className="flex items-center gap-1">
                        <Pencil className="size-3" /> 自定义
                      </span>
                      <span>{customOpen ? '收起' : '展开'}</span>
                    </DropdownMenuLabel>
                    {/* A field inside a menu is unusual; it is here because the alternative is a dialog
                        on top of a dialog for one sentence, and because the api accepts `custom:…` as
                        one value — what is typed here is exactly what a caller would send. */}
                    {customOpen ? (
                      <div
                        className="flex flex-col gap-2 px-2 pb-2"
                        onClick={(event) => event.stopPropagation()}
                        onKeyDown={(event) => event.stopPropagation()}
                      >
                        <Label htmlFor={`ai-custom-${markerKey(marker)}`} className="sr-only">
                          自定义语气
                        </Label>
                        <Input
                          id={`ai-custom-${markerKey(marker)}`}
                          value={customStyle}
                          onChange={(event) => setCustomStyle(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && customStyle.trim()) void runAi(`${CUSTOM_STYLE_PREFIX}${customStyle.trim()}`);
                          }}
                          maxLength={200}
                          placeholder="例如：偏口语，像客服说话"
                          className="h-8 text-sm"
                        />
                        <Button
                          type="button"
                          size="sm"
                          data-ai-style-custom
                          disabled={!customStyle.trim() || aiRunning}
                          onClick={() => void runAi(`${CUSTOM_STYLE_PREFIX}${customStyle.trim()}`)}
                        >
                          用这个语气生成
                        </Button>
                      </div>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              <Button
                type="button"
                variant={queued ? 'secondary' : 'outline'}
                size="sm"
                data-marker-queue={markerKey(marker)}
                data-queued={queued ? 'true' : undefined}
                disabled={queued || queueBusy || missingKey || !locale}
                title={
                  queued
                    ? '已加入待翻译队列，可在对话框顶部「待翻译」里移出或统一翻译'
                    : missingKey
                      ? '平台没有这个 Key，无法加入翻译队列'
                      : !locale
                        ? '先选择目标语言'
                        : '加入待翻译队列，稍后在「待翻译」里统一翻译'
                }
                onClick={(event) => {
                  event.stopPropagation();
                  onQueue();
                }}
              >
                {queued ? <Check data-icon="inline-start" /> : <Plus data-icon="inline-start" />}
                {queued ? '已加入' : '加入翻译队列'}
              </Button>
              {aiError ? <span className="text-destructive text-xs">{aiError}</span> : null}
              {marker.entry ? (
                <Button
                  type="button"
                  variant={active ? 'default' : 'outline'}
                  size="sm"
                  data-marker-edit={markerKey(marker)}
                  onClick={(event) => {
                    event.stopPropagation();
                    setDraft(marker.entry!.value);
                    setSaveError(null);
                    setEditing(true);
                  }}
                >
                  <Pencil data-icon="inline-start" />
                  编辑
                </Button>
              ) : marker.entry ? null : (
                <span className="text-muted-foreground flex items-center gap-1 text-xs">
                  <ExternalLink className="size-3" />
                  导入该 Key 后即可编辑
                </span>
              )}
              {marker.note ? <span className="text-muted-foreground truncate text-xs">{marker.note}</span> : null}
            </div>
          )}

          {/* The candidates, once the model has answered. Choosing one writes it as an ordinary draft
              (the same call the 编辑 box uses), so adopting a candidate is a save, not a second AI
              action — and the three are shown side by side because what the reader is choosing between
              *is* the difference in register. */}
          {aiOptions && !editing ? (
            <div className="bg-muted/40 mt-2 flex flex-col gap-1 rounded-md border px-2 py-2" data-ai-options={markerKey(marker)}>
              <span className="text-muted-foreground text-xs">
                {aiOptions.styleLabel} · {aiOptions.options.length} 条候选（采用哪条就写哪条，仍是草稿）
              </span>
              {aiOptions.options.map((option, index) => (
                <div key={`${index}:${option}`} className="flex items-start justify-between gap-2">
                  <span className="text-sm break-words">{option}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    data-ai-adopt={index}
                    disabled={saving}
                    onClick={(event) => {
                      event.stopPropagation();
                      void adoptOption(option);
                    }}
                  >
                    采用
                  </Button>
                </div>
              ))}
              {saveError ? <span className="text-destructive text-xs">{saveError}</span> : null}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={aiRunning}
                  onClick={(event) => {
                    event.stopPropagation();
                    void runAi(aiStyle);
                  }}
                >
                  <RefreshCw data-icon="inline-start" size={12} />
                  换一批
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={(event) => {
                    event.stopPropagation();
                    setAiOptions(null);
                  }}
                >
                  收起
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </li>
  );
}

/** The button the editor puts in its header. Lives here so the two stay in step. */
export function ScreenMockupButton({ count, onClick }: { count: number | null; onClick: () => void }) {
  return (
    <Button variant="outline" onClick={onClick}>
      <Monitor />
      UI 页面
      {count ? <Badge variant="muted" className="ml-1 text-[10px]">{count}</Badge> : null}
    </Button>
  );
}
