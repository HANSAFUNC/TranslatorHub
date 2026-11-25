/**
 * What a page paints, read the way a browser nests it.
 *
 * The replica path stores the caller's page whole, so the only way to check it is to read the markup
 * the way the browser that renders it will: nesting, inheritance, and which box sits on top of which.
 * That reading is what these two questions need — "is this text the same colour as what is behind
 * it" and "do two pieces of text share a place" — and neither needs a layout engine, because the
 * guide already makes callers place every element at a coordinate with four numbers.
 *
 * Two deliberate differences from `parseHtml`, which reads the same page for markers:
 *
 * - **Nesting is the browser's.** `<div … />` is a JSX habit; a browser ignores the slash and nests
 *   everything after it inside that div. Reading it as self-closing is how a safety check ends up
 *   looking at a subtree the browser never had.
 * - **Text is the raw text between tags.** Runs the marker reader classifies as expressions (`{…}`)
 *   or skips as attributes render as visible text, so a check that must not be fooled counts what is
 *   literally there. These two checks are about what is *painted*, and the painted text is the text
 *   in the source that is not a tag.
 *
 * The ceiling is the same one every reader on this path has: a declaration block is what can be seen.
 * A page that positions nothing, or states its colours only through a linked stylesheet, gets no
 * findings from here — a check that guesses would be a finding about the checker.
 */

/**
 * The most elements either layout check will look at.
 *
 * Both compare boxes pairwise, so the work grows with the square of the page. A screen laid out the
 * way the guide asks — every element at a coordinate — is a few hundred elements; a page past this is
 * not a screen, and the two silent failures these checks exist for are not what is wrong with it.
 */
const MAX_LAYOUT_ELEMENTS = 4000;

/** Elements that never have children, in any browser. */
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Elements whose content is not text on the screen. `noscript` is deliberately absent: the replica
 *  renders in a sandbox without scripts, so its content is painted. */
const NON_COPY_TAGS = new Set(['script', 'style', 'template']);

/** Elements whose raw content is not markup, so the scanner must not read tags inside them. */
const RAW_TEXT_TAGS = new Set(['script', 'style']);

/** Elements that paint a picture — something the platform cannot read a colour out of. */
const PICTURE_TAGS = new Set(['img', 'image', 'svg', 'picture', 'video', 'canvas', 'object', 'embed']);

const NAMED_COLOURS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  red: '#ff0000',
  blue: '#0000ff',
  green: '#008000',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  yellow: '#ffff00',
  orange: '#ffa500',
  purple: '#800080',
  pink: '#ffc0cb',
  brown: '#a52a2a',
  navy: '#000080',
  teal: '#008080',
  aqua: '#00ffff',
  cyan: '#00ffff',
  lime: '#00ff00',
  fuchsia: '#ff00ff',
  magenta: '#ff00ff',
  maroon: '#800000',
  olive: '#808000',
  beige: '#f5f5dc',
  ivory: '#fffff0',
};

export interface LayoutBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface LayoutElement {
  index: number;
  parent: number | null;
  tag: string;
  attributes: Record<string, string>;
  classes: string[];
  /** The literal text directly inside this element, whitespace-collapsed. */
  text: string;
  /** The same, plus everything inside its descendants. */
  deepText: string;
  /** The element's own box, when it states one: all four numbers in px, as it wrote them. */
  box: LayoutBox | null;
  /**
   * The same box in the frame's coordinates, or null when that cannot be worked out.
   *
   * An element's numbers are relative to its containing block — the nearest ancestor that is
   * positioned — which is CSS, not a convention this reader invented. The guide tells callers to wrap
   * a group in a `position:relative` container, so two cards each holding a `left:16px` child are 200px
   * apart on screen; comparing declared numbers directly called them overlapping, and a box past the
   * frame was judged against the wrong origin.
   */
  frameBox: LayoutBox | null;
  /** The colour it states for its own text, or null to inherit. */
  color: string | null;
  /** The colour it states for its own background. */
  background: string | null;
  /** True when it paints something a colour cannot be read from: an image, a gradient, a shape. */
  backgroundPicture: boolean;
  /** `display:none`, `visibility:hidden` or `opacity:0` — on it or on an ancestor: painted nowhere. */
  hidden: boolean;
  /** True when the element declares a stacking order, which is how a page says "overlap intended". */
  zIndex: boolean;
  /** True when the element hides what does not fit it: `overflow:hidden`, `overflow:clip`. */
  clips: boolean;
  /** True when the element is placed (`position` other than `static`): a containing block for its children. */
  positioned: boolean;
  /**
   * True when a rule that matches this element asks for generated text (`content:"…"`).
   *
   * Kept per element rather than as one test over the page: a tooltip's `::after` three cards away
   * generates nothing inside the picture a caller marks, and refusing on it pointed the caller at the
   * wrong thing to fix.
   */
  generatedText: boolean;
  /**
   * Everything the element declares, after inheritance from the rules that match it.
   *
   * Kept per element because two readers have to agree on which declaration block belongs to whom:
   * the clip analysis decides *which* element may be cut, and the frame fit then has to leave that
   * element's block out. Matching on the declared properties — a block is the element's when every
   * property it states agrees with what this element resolves to — survives reformatting, property
   * order, and a stylesheet rule that the inline style overrides.
   */
  style: Map<string, string>;
}

export interface LayoutIssue {
  code: 'LOW_CONTRAST' | 'TEXT_OVERLAP';
  count: number;
  /** LOW_CONTRAST only: the worst contrast ratio found (1 is invisible). */
  worst?: number;
  /** Short names of the places the issue is about, worst first. */
  samples: string[];
}

/* --------------------------------------------------------------- declarations */

export interface DeclaredStyles {
  /** `prop` → value, trimmed, lowercased, with `!important` taken off the value. */
  values: Map<string, string>;
  /**
   * The properties this block marks `!important`.
   *
   * Kept apart rather than left in the value string, because `!important` changes *who wins*, not what
   * the value is — and because `color:#ffffff !important` was unreadable as a colour while the marker
   * stayed on the end, which silenced exactly the white-on-white check this reader exists for.
   */
  important: Set<string>;
}

/** One declaration block, read as properties: order, spacing and `!important` all accounted for. */
export function declaredStyles(body: string): DeclaredStyles {
  const values = new Map<string, string>();
  const important = new Set<string>();
  let depth = 0;
  let start = 0;
  const push = (chunk: string): void => {
    const at = chunk.indexOf(':');
    if (at <= 0) return;
    const name = chunk.slice(0, at).trim().toLowerCase();
    let value = chunk.slice(at + 1).trim().toLowerCase();
    if (!name || !value) return;
    if (/!\s*important$/.test(value)) {
      important.add(name);
      value = value.replace(/!\s*important$/, '').trim();
    }
    if (value) values.set(name, value);
  };
  // Split on `;` outside parentheses: `background:url(data:image/svg+xml;base64,…)` is one value.
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]!;
    if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (char === ';' && depth === 0) {
      push(body.slice(start, i));
      start = i + 1;
    }
  }
  push(body.slice(start));
  return { values, important };
}

/** Just the values, for readers that only need to compare a block against an element. */
export function declarations(body: string): Map<string, string> {
  return declaredStyles(body).values;
}

const PX = /^-?\d+(?:\.\d+)?px$/;

/** The box a declaration set states, or null when it does not state all four numbers in px. */
function boxOf(style: Map<string, string>): LayoutBox | null {
  const left = style.get('left');
  const top = style.get('top');
  const width = style.get('width');
  const height = style.get('height');
  if (!left || !top || !width || !height) return null;
  if (!PX.test(left) || !PX.test(top) || !PX.test(width) || !PX.test(height)) return null;
  return {
    left: Number.parseFloat(left),
    top: Number.parseFloat(top),
    width: Number.parseFloat(width),
    height: Number.parseFloat(height),
  };
}

/* --------------------------------------------------------------- colour */

/** `#rrggbb` (or `#rgb`) for a colour the page names, or null when it is not one the platform reads. */
export function parseColour(value: string | null): string | null {
  if (!value) return null;
  const text = value.trim().toLowerCase();
  if (text === 'transparent' || text === 'currentcolor' || text === 'inherit' || text === 'unset') return null;
  const named = NAMED_COLOURS[text];
  if (named) return named;
  const hex = /^#([0-9a-f]{3,8})$/.exec(text);
  if (hex) {
    const digits = hex[1]!;
    if (digits.length === 3) return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
    if (digits.length === 6) return `#${digits}`;
    if (digits.length === 4) {
      if (digits[3] === '0') return null;
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
    }
    if (digits.length === 8) {
      if (digits.slice(6) === '00') return null;
      return `#${digits.slice(0, 6)}`;
    }
    return null;
  }
  const rgb = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(text);
  if (rgb) {
    const alpha = rgb[4];
    if (alpha !== undefined) {
      const amount = alpha.endsWith('%') ? Number.parseFloat(alpha) / 100 : Number.parseFloat(alpha);
      if (amount === 0) return null;
    }
    const channel = (raw: string): string => {
      // `rgb(100%, 100%, 100%)` is white: the percentage form is what several design tools export.
      const amount = raw.endsWith('%') ? (Number.parseFloat(raw) / 100) * 255 : Number.parseFloat(raw);
      return Math.max(0, Math.min(255, Math.round(amount)))
        .toString(16)
        .padStart(2, '0');
    };
    return `#${channel(rgb[1]!)}${channel(rgb[2]!)}${channel(rgb[3]!)}`;
  }
  return null;
}

/** WCAG relative luminance, for the contrast ratio. */
function luminance(colour: string): number {
  const digits = colour.slice(1);
  const channels = [0, 2, 4].map((at) => Number.parseInt(digits.slice(at, at + 2), 16) / 255);
  const [r, g, b] = channels.map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** Contrast between two `#rrggbb` colours: 1 is the same colour, 21 is black on white. */
export function contrastRatio(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

/* --------------------------------------------------------------- stylesheets */

interface Compound {
  tag: string | null;
  id: string | null;
  classes: string[];
}

/**
 * One step of a selector, and how it relates to the step before it.
 *
 * `A B` (descendant), `A > B` (child), `A + B` (next sibling), `A ~ B` (any later sibling) are the
 * whole grammar. Supporting the four is not politeness: the guide tells callers to lay a page out with
 * positioned containers, so `>` shows up in ordinary stylesheets, and dropping such a rule used to cost
 * the element its box *and* its background — which is how a correct page came back with a contrast
 * finding about a colour the checker itself had failed to read.
 */
interface Step {
  part: Compound;
  combinator: ' ' | '>' | '+' | '~';
}

interface Rule {
  steps: Step[];
  body: string;
  specificity: number;
  order: number;
}

/** One compound selector (`div.card#main`), or null when it uses syntax this reader does not do. */
function compound(text: string): Compound | null {
  const trimmed = text.trim();
  // Attribute, pseudo, universal and functional selectors are not read: a rule this reader cannot
  // place is left out rather than guessed at. The combinators are the parser's business, not this one's.
  if (!trimmed || !/^[a-zA-Z0-9.#_-]*$/.test(trimmed)) return null;
  const compoundMatch = /^(?:([a-z][\w-]*))?((?:[.#][-\w]+)*)$/.exec(trimmed);
  if (!compoundMatch) return null;
  const classes: string[] = [];
  let id: string | null = null;
  for (const match of (compoundMatch[2] ?? '').matchAll(/([.#])([-\w]+)/g)) {
    if (match[1] === '#') id = match[2]!;
    else classes.push(match[2]!);
  }
  return { tag: compoundMatch[1] ?? null, id, classes };
}

/** Every rule the page's own `<style>` blocks state, in source order. */
function styleRules(html: string): Rule[] {
  const rules: Rule[] = [];
  let order = 0;
  // Split on `}` rather than matching a whole-rule pattern: the same reading the rest of this path
  // does, and for a measured reason — a `([^{}]*)\{([^{}]*)\}` pattern is quadratic on a page with one
  // large inlined asset.
  for (const sheet of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
    // Comments come off first: one before a selector (or between two rules) made the prelude
    // unreadable, so the rule was dropped and the element lost what the author gave it.
    for (const chunk of sheet[1]!.replace(/\/\*[\s\S]*?\*\//g, '').split('}')) {
      const at = chunk.indexOf('{');
      if (at < 0) continue;
      // Everything since the last `}` is this rule's prelude, newlines and all: a selector list
      // wrapped by a formatter (`\n.card,\n.panel {`) is one prelude, not its last line.
      const prelude = chunk.slice(0, at).trim();
      if (!prelude || prelude.includes('@')) continue;
      const body = chunk.slice(at + 1);
      for (const selector of prelude.split(',')) {
        const steps: Step[] = [];
        let ok = true;
        let combinator: Step['combinator'] = ' ';
        for (const token of selector.trim().split(/([>+~])|\s+/)) {
          if (token === undefined || token === '') continue;
          if (token === '>' || token === '+' || token === '~') {
            combinator = token;
            continue;
          }
          const part = compound(token);
          if (!part) {
            ok = false;
            break;
          }
          steps.push({ part, combinator });
          combinator = ' ';
        }
        if (!ok || !steps.length) continue;
        const specificity = steps.reduce(
          (sum, step) => sum + (step.part.id ? 100 : 0) + step.part.classes.length * 10 + (step.part.tag ? 1 : 0),
          0,
        );
        rules.push({ steps, body, specificity, order: order++ });
      }
    }
  }
  return rules;
}

/**
 * Every rule body the page's own `<style>` blocks carry.
 *
 * The frame fit reads declaration blocks, not elements, so a rule nobody's element uses still counts
 * as a box it measures. A reader that wants to know whether a *rule* is speaking for an element needs
 * the rules themselves, not the elements that happen to match them.
 */
export function styleRuleBodies(html: string): string[] {
  return styleRules(html).map((rule) => rule.body);
}

/**
 * The four px numbers a block states, in the same spelling a box is keyed by, or null.
 *
 * Numbers rather than the text they were written as: `-11px` and `-11` are the same edge, and the
 * comparison this feeds is against boxes that have already been parsed.
 */
export function declaredBox(body: string): string | null {
  const style = declarations(body);
  const edges = ['left', 'top', 'width', 'height'].map((edge) => style.get(edge));
  if (edges.some((value) => value === undefined || !PX.test(value))) return null;
  return edges.map((value) => Number.parseFloat(value!)).join(',');
}

function matchesCompound(part: Compound, element: LayoutElement): boolean {
  if (part.tag && part.tag !== element.tag) return false;
  if (part.id && element.attributes.id !== part.id) return false;
  return part.classes.every((name) => element.classes.includes(name));
}

/** The element just before this one that shares its parent, or null at the start of a group. */
function previousSibling(element: LayoutElement, elements: readonly LayoutElement[]): LayoutElement | null {
  if (element.parent === null) return null;
  const before = elements[element.index - 1];
  return before && before.parent === element.parent ? before : null;
}

/**
 * Does this rule's selector reach this element?
 *
 * Walked from the right, which is what CSS does: the last step has to match the element itself, and
 * each step before it has to satisfy the combinator that sits between it and the step on its right.
 */
function matchesRule(rule: Rule, element: LayoutElement, elements: readonly LayoutElement[]): boolean {
  const last = rule.steps[rule.steps.length - 1]!;
  if (!matchesCompound(last.part, element)) return false;
  let anchor: LayoutElement = element;
  for (let at = rule.steps.length - 2; at >= 0; at -= 1) {
    const combinator = rule.steps[at + 1]!.combinator;
    const part = rule.steps[at]!.part;
    let found: LayoutElement | null = null;
    if (combinator === '>' || combinator === ' ') {
      let cursor: LayoutElement | null = anchor.parent === null ? null : elements[anchor.parent]!;
      while (cursor) {
        if (matchesCompound(part, cursor)) {
          found = cursor;
          break;
        }
        // A child combinator looks at the parent and stops; a descendant keeps climbing.
        if (combinator === '>') break;
        cursor = cursor.parent === null ? null : elements[cursor.parent]!;
      }
    } else {
      let cursor = previousSibling(anchor, elements);
      while (cursor) {
        if (matchesCompound(part, cursor)) {
          found = cursor;
          break;
        }
        if (combinator === '+') break;
        cursor = previousSibling(cursor, elements);
      }
    }
    if (!found) return false;
    anchor = found;
  }
  return true;
}

/**
 * The rules that could possibly match each element, keyed by what its rightmost compound asks for.
 *
 * Trying every rule against every element is quadratic, and this reader runs on upload inside a
 * transaction that expires after five seconds — the same ceiling a whole-page regex once blew through
 * at 64 seconds on a 424 kB upload. A rule can only match an element whose tag, id or class its last
 * compound names, so those three keys are the whole lookup.
 */
function rulesByKey(rules: readonly Rule[]): Map<string, Rule[]> {
  const index = new Map<string, Rule[]>();
  const add = (key: string, rule: Rule): void => {
    const list = index.get(key);
    if (list) list.push(rule);
    else index.set(key, [rule]);
  };
  for (const rule of rules) {
    const last = rule.steps[rule.steps.length - 1]!.part;
    if (last.tag) add(`t:${last.tag}`, rule);
    if (last.id) add(`i:${last.id}`, rule);
    for (const name of last.classes) add(`c:${name}`, rule);
  }
  return index;
}

/* --------------------------------------------------------------- the reader */

/** Where a tag ends, honouring a `>` inside a quoted attribute value. */
function tagEnd(html: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < html.length; i += 1) {
    const char = html[i]!;
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') return i;
  }
  return -1;
}

const ATTRIBUTE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function attributesOf(raw: string, tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const body = raw.slice(1 + tag.length).replace(/\/\s*>$/, '');
  for (const match of body.matchAll(ATTRIBUTE)) {
    const name = match[1]!.toLowerCase();
    if (name === tag) continue;
    out[name] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return out;
}

/**
 * Every element in the page, in source order, with the box and colours it states.
 *
 * Nesting is the browser's: a close tag pops to the nearest open element with that name, a stray close
 * tag is ignored, and everything still open at the end closes there. Text between tags belongs to the
 * innermost open element, and to every ancestor's `deepText`.
 */
export function readLayout(html: string): LayoutElement[] {
  const elements: LayoutElement[] = [];
  const rules = styleRules(html);
  const stack: number[] = [];
  let textStart = 0;

  const flushText = (end: number): void => {
    if (end <= textStart) return;
    const raw = html.slice(textStart, end);
    if (!raw.trim()) return;
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text) return;
    const innermost = stack[stack.length - 1];
    if (innermost !== undefined) {
      const element = elements[innermost]!;
      if (!NON_COPY_TAGS.has(element.tag)) {
        element.text = element.text ? `${element.text} ${text}` : text;
        for (const index of stack) {
          const open = elements[index]!;
          if (NON_COPY_TAGS.has(open.tag)) continue;
          open.deepText = open.deepText ? `${open.deepText} ${text}` : text;
        }
      }
    }
    textStart = end;
  };

  const closeTo = (tag: string): void => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (elements[stack[i]!]!.tag !== tag) continue;
      stack.length = i;
      return;
    }
  };

  let cursor = 0;
  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor);
    if (lt < 0) break;
    flushText(lt);
    if (html.startsWith('<!--', lt)) {
      // A comment ends at the first `>`, `->`, `--!>` or `-->`. Scanning only for `-->` read `<!-->`
      // as a comment that swallows everything up to the next `-->` — while a browser renders all of
      // it, which is one way a marked picture could be made to hide the copy beside it.
      const after = html.slice(lt + 4);
      let length: number;
      if (after.startsWith('>')) length = 5;
      else if (after.startsWith('->')) length = 6;
      else {
        const at = after.search(/--!?>/);
        length = at < 0 ? html.length - lt : 4 + at + (after.startsWith('--!>', at) ? 4 : 3);
      }
      textStart = cursor = lt + length;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      textStart = cursor = end < 0 ? html.length : end + 1;
      continue;
    }
    const end = tagEnd(html, lt);
    if (end < 0) break;
    const raw = html.slice(lt, end + 1);

    // `</ div>` and `< 5 分钟` are text, not markup: a browser reads `</` or `<` followed by anything
    // but a letter as text, and this reader has to agree or the tree it checks is not the tree that
    // gets painted. One character forward, and the run keeps going.
    const closing = /^<\/([a-zA-Z][\w:-]*)/.exec(raw);
    const opening = closing ? null : /^<([a-zA-Z][\w:-]*)/.exec(raw);
    if (!closing && !opening) {
      cursor = lt + 1;
      continue;
    }
    textStart = cursor = end + 1;
    if (closing) {
      closeTo(closing[1]!.toLowerCase());
      continue;
    }
    const tag = opening![1]!.toLowerCase();
    const attributes = attributesOf(raw, opening![1]!);
    const classes = (attributes.class ?? '').split(/\s+/).filter(Boolean);
    const element: LayoutElement = {
      index: elements.length,
      parent: stack.length ? stack[stack.length - 1]! : null,
      tag,
      attributes,
      classes,
      text: '',
      deepText: '',
      box: null,
      frameBox: null,
      color: null,
      background: null,
      backgroundPicture: false,
      hidden: false,
      zIndex: false,
      clips: false,
      positioned: false,
      generatedText: false,
      style: new Map<string, string>(),
    };
    elements.push(element);

    if (RAW_TEXT_TAGS.has(tag)) {
      // The rest of a `<style>` or `<script>` is not markup: jump to its close so a `<` inside a
      // selector or a string is not read as a tag.
      const close = html.toLowerCase().indexOf(`</${tag}`, cursor);
      cursor = textStart = close < 0 ? html.length : close;
      continue;
    }
    if (VOID_TAGS.has(tag)) continue;
    // A `/` before `>` does not close a non-void element in HTML, however JSX-trained the writer is.
    stack.push(element.index);
  }
  flushText(html.length);

  const index = rulesByKey(rules);
  for (const element of elements) {
    // Two piles, because `!important` changes who wins rather than what the value is: the browser
    // applies every important declaration over every normal one, and only then lets specificity and
    // source order settle the rest — with an inline style outranking the rules that are not important.
    const normal = new Map<string, string>();
    const important = new Map<string, string>();
    const candidates = [
      ...(index.get(`t:${element.tag}`) ?? []),
      ...(element.attributes.id ? index.get(`i:${element.attributes.id}`) ?? [] : []),
      ...element.classes.flatMap((name) => index.get(`c:${name}`) ?? []),
    ];
    for (const rule of candidates.sort((a, b) => a.specificity - b.specificity || a.order - b.order)) {
      if (!matchesRule(rule, element, elements)) continue;
      if (GENERATES_TEXT.test(rule.body)) element.generatedText = true;
      const declared = declaredStyles(rule.body);
      for (const [name, value] of declared.values) {
        (declared.important.has(name) ? important : normal).set(name, value);
      }
    }
    const inline = declaredStyles(element.attributes.style ?? '');
    for (const [name, value] of inline.values) {
      (inline.important.has(name) ? important : normal).set(name, value);
    }
    applyStyle(element, new Map([...normal, ...important]));
    // Parents come first in this array, so the origin is always known by the time a child needs it.
    const origin = frameOrigin(element.parent === null ? null : elements[element.parent]!, elements);
    element.frameBox =
      element.box && origin
        ? {
            left: origin.left + element.box.left,
            top: origin.top + element.box.top,
            width: element.box.width,
            height: element.box.height,
          }
        : null;
    // Hiddenness inherits: a span inside a `display:none` card is painted nowhere, and neither check
    // may report on it. Parents always come first in this array, so one pass settles it.
    if (element.parent !== null && elements[element.parent]!.hidden) element.hidden = true;
  }
  return elements;
}

/**
 * Where a positioned element's own coordinates start from.
 *
 * The nearest positioned ancestor, if it states a box of its own; the frame itself when nothing above
 * is positioned. Null when that ancestor states no box: then where this element lands is not something
 * this reader can say, and a check that guessed would be a finding about the checker.
 */
function frameOrigin(
  element: LayoutElement | null,
  elements: readonly LayoutElement[],
): { left: number; top: number } | null {
  let current = element;
  while (current) {
    if (current.positioned) {
      return current.frameBox ? { left: current.frameBox.left, top: current.frameBox.top } : null;
    }
    current = current.parent === null ? null : elements[current.parent]!;
  }
  return { left: 0, top: 0 };
}

/** A rule that asks for generated text: a string, a counter, an attribute — anything but "nothing". */
const GENERATES_TEXT = /content\s*:\s*(?!\s*(?:none\b|normal\b|''|""))/;

function applyStyle(element: LayoutElement, style: Map<string, string>): void {
  element.style = style;
  element.box = boxOf(style);
  element.color = parseColour(style.get('color') ?? null);
  element.background = parseColour(style.get('background-color') ?? null);
  const shorthand = style.get('background') ?? '';
  if (!element.background) element.background = parseColour(colourOfShorthand(shorthand));
  element.backgroundPicture = /url\(|gradient\(/.test(style.get('background-image') ?? '') || /url\(|gradient\(/.test(shorthand);
  const overflow = `${style.get('overflow') ?? ''} ${style.get('overflow-x') ?? ''} ${style.get('overflow-y') ?? ''}`;
  element.clips = /\b(?:hidden|clip)\b/.test(overflow);
  const display = style.get('display');
  const visibility = style.get('visibility');
  const opacity = style.get('opacity');
  const position = style.get('position');
  element.positioned = position !== undefined && position !== 'static';
  // The `hidden` attribute is the same statement as `display:none`, written in the markup.
  element.hidden =
    element.attributes.hidden !== undefined ||
    display === 'none' ||
    visibility === 'hidden' ||
    opacity === '0' ||
    opacity === '0.0' ||
    opacity === '0%';
  const zIndex = style.get('z-index');
  element.zIndex = zIndex !== undefined && zIndex !== 'auto';
}

/** The colour a `background` shorthand carries, if it carries one next to its image. */
function colourOfShorthand(value: string): string | null {
  if (!value) return null;
  const hex = /#[0-9a-f]{3,8}\b/.exec(value);
  if (hex) return hex[0];
  const rgb = /rgba?\([^)]*\)/.exec(value);
  if (rgb) return rgb[0];
  for (const word of value.split(/\s+/)) if (NAMED_COLOURS[word]) return word;
  return null;
}

/* --------------------------------------------------------------- checks */

/** The colour the element's text is painted in: its own, or the nearest ancestor's, or the default. */
function inheritedColour(element: LayoutElement, byIndex: (index: number) => LayoutElement | undefined): string | null {
  let current: LayoutElement | undefined = element;
  while (current) {
    if (current.color) return current.color;
    current = current.parent === null ? undefined : byIndex(current.parent);
  }
  return null; // the browser default, black — stated here so the caller of this function sees why
}

/** What is painted behind the element's text: a colour, or a picture the platform cannot read. */
function backgroundBehind(
  element: LayoutElement,
  byIndex: (index: number) => LayoutElement | undefined,
): { kind: 'colour'; value: string } | { kind: 'picture' } | { kind: 'canvas' } {
  let current: LayoutElement | undefined = element;
  while (current) {
    if (current.backgroundPicture) return { kind: 'picture' };
    if (current.background) return { kind: 'colour', value: current.background };
    current = current.parent === null ? undefined : byIndex(current.parent);
  }
  return { kind: 'canvas' };
}

/**
 * Where the element's text is painted: its own box, or the nearest ancestor that states one.
 *
 * A bare `<span style="color:#fff">` inside a positioned card has no box of its own — that is the
 * ordinary shape of a page that positions its containers and leaves the words inside them to flow.
 * Reading only boxes written on the text element itself would skip exactly the pages these checks are
 * for, so an element with no box of its own is placed where its nearest placed ancestor is.
 */
function paintedBox(element: LayoutElement, elements: readonly LayoutElement[]): LayoutBox | null {
  let current: LayoutElement | null = element;
  while (current) {
    if (current.frameBox) return current.frameBox;
    current = current.parent === null ? null : elements[current.parent]!;
  }
  return null;
}

/** The pictures on the page that are painted at all, collected once rather than found per text box. */
function picturesIn(elements: readonly LayoutElement[]): LayoutElement[] {
  return elements.filter(
    (element) => !element.hidden && element.frameBox && (PICTURE_TAGS.has(element.tag) || element.backgroundPicture),
  );
}

/** True when one of these pictures covers the whole of the box. */
function pictureOver(box: LayoutBox, element: LayoutElement, pictures: readonly LayoutElement[]): boolean {
  for (const other of pictures) {
    if (other.index === element.index || !other.frameBox) continue;
    const width =
      Math.min(box.left + box.width, other.frameBox.left + other.frameBox.width) - Math.max(box.left, other.frameBox.left);
    const height =
      Math.min(box.top + box.height, other.frameBox.top + other.frameBox.height) - Math.max(box.top, other.frameBox.top);
    if (width <= 0 || height <= 0) continue;
    if ((width * height) / (box.width * box.height) >= 0.95) return true;
  }
  return false;
}

/** A short, recognisable name for a place on the page: its words, or its tag. */
function name(text: string, element: LayoutElement): string {
  const words = text.length > 14 ? `${text.slice(0, 14)}…` : text;
  return words ? `「${words}」` : `<${element.tag}>`;
}

function contrastIssues(elements: readonly LayoutElement[]): LayoutIssue[] {
  const byIndex = (index: number): LayoutElement | undefined => elements[index];
  const pictures = picturesIn(elements);
  const hits: { label: string; ratio: number }[] = [];
  for (const element of elements) {
    if (element.hidden || !element.text) continue;
    // Nothing placed anywhere above it: the page hands its layout to the engine, so where this text
    // lands is not something this path can say — and `FLOW_LAYOUT` is already telling the caller that.
    const box = paintedBox(element, elements);
    if (!box) continue;
    const behind = backgroundBehind(element, byIndex);
    if (behind.kind === 'picture') continue;
    if (pictureOver(box, element, pictures)) continue;
    const foreground = inheritedColour(element, byIndex) ?? '#000000';
    const background = behind.kind === 'colour' ? behind.value : '#ffffff';
    const ratio = contrastRatio(foreground, background);
    // 3:1 is the floor even large text is allowed: below it, nothing is readable. The band between
    // 3 and 4.5 is where deliberate grey-on-white designs live, and a finding there would be an
    // opinion about a designer's choice rather than about a mistake.
    if (ratio < 3) hits.push({ label: name(element.text, element), ratio });
  }
  if (!hits.length) return [];
  hits.sort((a, b) => a.ratio - b.ratio);
  return [
    {
      code: 'LOW_CONTRAST',
      count: hits.length,
      worst: Math.round(hits[0]!.ratio * 100) / 100,
      samples: hits.slice(0, 3).map((hit) => `${hit.label} ${Math.round(hit.ratio * 100) / 100}:1`),
    },
  ];
}

function overlapIssues(elements: readonly LayoutElement[]): LayoutIssue[] {
  // Only elements that paint their own words. A container whose text lives in its children is not a
  // box of text, and every child would otherwise be reported against it.
  const boxes = elements.filter((element) => element.frameBox && element.text && !element.hidden && !element.zIndex);
  // Every pair is counted, but only the three worst are kept: a page of 12000 boxes has hundreds of
  // thousands of overlapping pairs, and the record for each one is a string nobody will ever read.
  // The whole page is one caller's upload, and the count is what the finding is about.
  let count = 0;
  const best: { label: string; share: number }[] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const first = a.frameBox!;
      const second = b.frameBox!;
      if (isAncestor(a, b, elements) || isAncestor(b, a, elements)) continue;
      const width = Math.min(first.left + first.width, second.left + second.width) - Math.max(first.left, second.left);
      const height = Math.min(first.top + first.height, second.top + second.height) - Math.max(first.top, second.top);
      // A shared edge or a rounding error is not an overlap; something a reader would see is.
      if (width < 4 || height < 4) continue;
      const share = (width * height) / Math.min(first.width * first.height, second.width * second.height);
      if (share < 0.25) continue;
      count += 1;
      if (best.length < 3 || share > best[best.length - 1]!.share) {
        best.push({ label: `${name(a.text, a)} 压在 ${name(b.text, b)} 上`, share });
        best.sort((left, right) => right.share - left.share);
        if (best.length > 3) best.pop();
      }
    }
  }
  if (!count) return [];
  return [
    {
      code: 'TEXT_OVERLAP',
      count,
      samples: best.map((hit) => `${hit.label}（约 ${Math.round(hit.share * 100)}%）`),
    },
  ];
}

function isAncestor(maybe: LayoutElement, element: LayoutElement, elements: readonly LayoutElement[]): boolean {
  let current = element.parent;
  while (current !== null) {
    if (current === maybe.index) return true;
    current = elements[current]?.parent ?? null;
  }
  return false;
}

/**
 * The two things a replica can be wrong about without any other number changing: text the same colour
 * as what is behind it, and two pieces of text in one place. Both are statements about what the page
 * itself declares — which is the only thing this path can see, and exactly what the reader sees.
 */
export function layoutIssues(elements: readonly LayoutElement[]): LayoutIssue[] {
  // Both checks compare boxes in pairs, and an upload is a stranger's page: past this many elements
  // the page is not a screen any more (a dense one is a few hundred) and the work is unbounded — the
  // upload runs inside a transaction that expires after five seconds, and the report is recomputed on
  // every read of the screen. Nothing is reported for such a page rather than something invented.
  if (elements.length > MAX_LAYOUT_ELEMENTS) return [];
  return [...contrastIssues(elements), ...overlapIssues(elements)];
}
