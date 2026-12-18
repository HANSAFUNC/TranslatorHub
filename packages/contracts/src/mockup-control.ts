import { z } from 'zod';

/**
 * What kind of control a piece of copy sits on.
 *
 * A translation key says what a string *is*; a screen says where it is. "Where" has a second half
 * that is cheap to infer and expensive to guess: whether the words are a button label, a field
 * placeholder, a section heading or an explanatory hint. A translator reads 「确定」 differently on a
 * primary button than in a confirmation paragraph, and an AI pass can be pointed at one kind of
 * control without touching the rest (「只翻译按钮和提示」).
 *
 * The taxonomy is deliberately small and stable: ten kinds a reviewer would actually filter by.
 * Inference is best-effort — the markup's tag, class and component name first, then size and weight,
 * then the words themselves — and a caller that knows better can say so with `data-control="button"`
 * on the element, or `category` on a hand-measured marker.
 */
export const CONTROL_CATEGORIES = [
  { id: 'button', label: '按钮' },
  { id: 'title', label: '标题' },
  { id: 'input', label: '输入框' },
  { id: 'label', label: '标签' },
  { id: 'hint', label: '提示' },
  { id: 'nav', label: '导航' },
  { id: 'tabs', label: '标签页' },
  { id: 'listItem', label: '列表项' },
  { id: 'badge', label: '角标' },
  { id: 'other', label: '其他' },
] as const;

export type ControlCategory = (typeof CONTROL_CATEGORIES)[number]['id'];

export const CONTROL_CATEGORY_IDS = CONTROL_CATEGORIES.map((entry) => entry.id) as [
  ControlCategory,
  ...ControlCategory[],
];

export const controlCategorySchema = z.enum(CONTROL_CATEGORY_IDS);

const LABELS = new Map<string, string>(CONTROL_CATEGORIES.map((entry) => [entry.id, entry.label]));

export function isControlCategory(value: unknown): value is ControlCategory {
  return typeof value === 'string' && LABELS.has(value);
}

/** The Chinese label for a category id; the id itself for anything unknown. */
export function controlCategoryLabel(value: string | null | undefined): string {
  return value ? LABELS.get(value) ?? value : '其他';
}

/** The signals a classifier reads. Every one is optional: missing signals simply decide nothing. */
export interface ControlSignals {
  /** `data-control="button"` (or an ancestor's): the caller's own answer, used verbatim when valid. */
  explicit?: string | null;
  /** The element's tag, e.g. `button`, `label`, `div`. */
  tag?: string | null;
  /** The element's `role` attribute. */
  role?: string | null;
  /** `type` of an `<input>` (`text`, `search`, `checkbox`…). */
  inputType?: string | null;
  /** The component name the element belongs to (`IMUIShareButton`, `SettingItem`). */
  component?: string | null;
  /** The class attribute, when there is one. */
  className?: string | null;
  /** The drawn path's node type (`button`, `text`, `input`, `tabs`, …). */
  nodeType?: string | null;
  /** A text node's role on the drawn path (`heading`, `label`, `caption`, …). */
  nodeRole?: string | null;
  /** The words shown — a last resort, for placeholder wording and field-label colons. */
  text?: string | null;
  /** Text size in px, when known. */
  fontSize?: number | null;
  /** Font weight (600, 700…), when known. */
  fontWeight?: number | null;
  /** True when the text is drawn on a rounded filled box of its own size — a button by shape. */
  onRoundedBox?: boolean;
}

/** Split a component/class name into lower-case words: `IMUIAppBarLayout` → imui, app, bar, layout. */
function wordsOf(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

const BUTTON_TEXT =
  /^(返回|关闭|取消|确定|确认|完成|保存|提交|删除|编辑|分享|更多|下一步|上一步|立即|去|查看|好的|知道了|重试|刷新|登录|注册|确定注销|再想想|去开启|去学习)$/;

/**
 * Classify one piece of copy into its control category.
 *
 * Order is specificity: what the caller declared, then what the drawn node already knows, then the
 * tag, then the component and class names, then the shape (a rounded box under the words), then
 * size/weight, and only last the words themselves. Nothing here is authoritative — it is an
 * inference, and `other` is the honest answer when no signal is there.
 */
export function classifyControlCategory(signals: ControlSignals): ControlCategory {
  const explicit = signals.explicit?.trim().toLowerCase();
  if (isControlCategory(explicit)) return explicit;

  const nodeType = (signals.nodeType ?? '').toLowerCase();
  if (nodeType === 'button') return 'button';
  if (nodeType === 'input') return 'input';
  if (nodeType === 'badge') return 'badge';
  if (nodeType === 'tabs') return 'tabs';
  if (nodeType === 'nav' || nodeType === 'tabbar') return 'nav';
  if (nodeType === 'row') return 'listItem';
  if (nodeType === 'switch') return 'label';
  if (nodeType === 'text') {
    const role = (signals.nodeRole ?? '').toLowerCase();
    if (role === 'heading' || role === 'subheading') return 'title';
    if (role === 'label') return 'label';
    if (role === 'caption') return 'hint';
  }

  const tag = (signals.tag ?? '').toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a') return 'button';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return 'input';
  if (/^h[1-6]$/.test(tag)) return 'title';
  if (tag === 'label' || tag === 'legend' || tag === 'dt' || tag === 'summary') return 'label';
  if (tag === 'nav' || tag === 'header') return 'nav';
  if (tag === 'li' || tag === 'td' || tag === 'th' || tag === 'option') return 'listItem';
  if (tag === 'small' || tag === 'caption' || tag === 'figcaption') return 'hint';

  const role = (signals.role ?? '').toLowerCase();
  if (role === 'button' || role === 'link') return 'button';
  if (role === 'tab') return 'tabs';
  if (role === 'heading') return 'title';
  if (role === 'textbox' || role === 'searchbox' || role === 'combobox') return 'input';
  if (role === 'navigation' || role === 'banner') return 'nav';
  if (role === 'listitem') return 'listItem';

  const raw = [signals.component, signals.className].filter(Boolean).join(' ');
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  const words = new Set(wordsOf(raw));
  const hasWord = (...candidates: string[]) => candidates.some((candidate) => words.has(candidate));
  if (compact) {
    // Order matters: a `ButtonView` is a button, not a list item; `AppBarLayout` is navigation, not a
    // layout; `TabBar` is navigation, not a tab.
    if (compact.includes('button') || hasWord('btn')) return 'button';
    if (/(input|textfield|edittext|searchfield|searchbox|textbox|textinput)/.test(compact)) return 'input';
    if (/(appbar|toolbar|navbar|titlebar|topbar|actionbar|navigation|tabbar|bottomnav|bottombar)/.test(compact)) return 'nav';
    if (hasWord('tab', 'tabs', 'segmented')) return 'tabs';
    if (/(badge|chip|pill)/.test(compact)) return 'badge';
    if (hasWord('inform', 'hint', 'tip', 'notice', 'prompt', 'banner', 'toast', 'description', 'desc', 'caption', 'subtitle')) {
      return 'hint';
    }
    if (hasWord('switch', 'toggle')) return 'label';
    if (hasWord('item', 'cell', 'row', 'card', 'entry', 'list', 'setting')) return 'listItem';
    if (hasWord('title', 'heading', 'header')) return 'title';
    if (hasWord('label', 'name')) return 'label';
  }

  // The shape: words drawn on a rounded filled box of their own size are a button, whatever the
  // markup calls it. A big rounded card around the words fails the size test and is not this.
  if (signals.onRoundedBox) return 'button';

  // The words themselves, before size: a field label ends in a colon whatever its font, and a
  // placeholder starts with 请输入 whatever its box.
  const text = (signals.text ?? '').trim();
  if (/^(请输入|请填写|请选择|搜索|输入)/.test(text)) return 'input';
  if (/[：:]$/.test(text)) return 'label';
  if (/^(提示|注意|说明|备注|温馨提示)[：:！!]?/.test(text)) return 'hint';
  if ([...text].length <= 6 && BUTTON_TEXT.test(text)) return 'button';

  const size = typeof signals.fontSize === 'number' && Number.isFinite(signals.fontSize) ? signals.fontSize : null;
  const weight = typeof signals.fontWeight === 'number' && Number.isFinite(signals.fontWeight) ? signals.fontWeight : null;
  if (size !== null && size >= 20) return 'title';
  if (size !== null && size >= 16 && weight !== null && weight >= 600 && [...text].length <= 20) return 'title';
  if (size !== null && size <= 11) return 'hint';

  return 'other';
}
