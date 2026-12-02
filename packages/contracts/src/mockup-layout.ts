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

import { KEY_ATTRIBUTES, NOT_COPY_ATTRIBUTE, looksLikeUiText } from './ui-extract';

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

/**
 * Elements that are never painted in the frame, whatever they contain.
 *
 * `<head>` is document metadata: a `<title>` is the browser tab's label, not a line on the screen, and
 * neither the editor nor a reader's frame ever shows it. Reading its text as copy made the unkeyed-copy
 * check fire on every page that has a title — which is every page — and the first caller to hit it
 * worked that out from the text being its own page title. The test lives here rather than in that one
 * check because "painted nowhere" is what all three of them mean by hidden.
 */
const NOT_PAINTED_TAGS = new Set(['head', 'title', 'meta', 'link', 'base']);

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
   * Where this element's box *starts* in the frame's coordinates, or null when that cannot be worked out.
   *
   * Kept apart from `box` because the two answer different questions and only one of them needs a size.
   * A positioned layer that states `left/top` but no width or height still *offsets* everything inside
   * it — a wrapper around one decoration is exactly that shape — and reading "it has no box" as "its
   * children have no position" refused a declaration that was correct, with a message blaming the
   * picture rather than the layer above it. So this already carries the element's own `left/top`, and
   * `frameBox` pairs it with the size rather than adding the offset a second time.
   */
  origin: { left: number; top: number } | null;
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
  /** The size its text is drawn at, in px — the browser's own default when the page states none. */
  fontSize: number;
  /** Which edge its text starts from: what a box wider than its words says about where they sit. */
  textAlign: 'left' | 'right' | 'center';
  /** The colour it states for its own text, or null to inherit. */
  color: string | null;
  /** The colour it states for its own background. */
  background: string | null;
  /** That colour's alpha: below 1 the layer is see-through and what is behind it counts. */
  backgroundAlpha: number;
  /** The raw `style` attribute, for the checks that match a declaration block by its text. */
  inlineStyle: string;
  /** True when it paints something a colour cannot be read from: an image, a gradient, a shape. */
  backgroundPicture: boolean;
  /**
   * Painted nowhere: `display:none`, `visibility:hidden` or `opacity:0` on it or on an ancestor, or it
   * is document metadata (`<head>` and what lives there), which no frame ever shows.
   */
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
  code: 'LOW_CONTRAST' | 'TEXT_OVERLAP' | 'TEXT_WITHOUT_KEY' | 'FRAME_UNDERFILLED' | 'ESCAPED_TEXT' | 'EMPTY_REGION';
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

/**
 * `0` with no unit, which CSS allows for a length and real pages write constantly.
 *
 * It used to be rejected — `left:0;top:0` read as "this box states no position" — so every container
 * written that way vanished from the measurement: its background never counted as what was behind the
 * text (white on white came back 1:1), the frame measured as almost empty (`FRAME_UNDERFILLED` on a
 * full screen), and `measuredBoxes` sat below `positioned` with nothing to explain the difference.
 * A field report traced four separate findings to this one line.
 */
const ZERO = /^-?0+(?:\.0+)?$/;

/**
 * Tags whose `width`/`height` **attributes** a browser honours, as presentational hints.
 *
 * `<img src="data:…" width="358" height="138">` is how a cut-out arrives — the numbers in the
 * attributes, no style at all — and the picture then paints at that size. Reading only the CSS left it
 * with no box, which is not a neutral mistake: whatever the picture hides became visible to the checks,
 * and a text box drawn on top of one was compared against the colour *behind* the picture.
 *
 * Only these tags, because a `width` attribute on a `<div>` is markup a browser ignores, and putting a
 * box where nothing is painted is the same mistake in the other direction. `svg`/`image` are geometry
 * attributes, `table`/`td`/`th`/`col` the legacy presentational ones a browser still honours.
 */
const DIMENSION_ATTRIBUTE_TAGS = new Set([
  'img',
  'image',
  'svg',
  'video',
  'canvas',
  'iframe',
  'embed',
  'object',
  'input',
  'table',
  'td',
  'th',
  'col',
  'hr',
]);

/** A px length as a number, or null when the value is absent or not one this reader can read. */
function pxOrNull(value: string | undefined): number | null {
  if (value === undefined) return null;
  if (ZERO.test(value)) return 0;
  if (!PX.test(value)) return null;
  return Number.parseFloat(value);
}

/**
 * An HTML dimension attribute as a number, or null.
 *
 * A bare integer is px (`width="358"`, what every export writes). Percentages are legal there
 * (`width="50%"`) and are not a size this reader can work out, so they read as no size at all — the
 * safe direction, like `offsetOr` for `left`.
 */
function attributeSize(tag: string, value: string | undefined): number | null {
  if (value === undefined || !DIMENSION_ATTRIBUTE_TAGS.has(tag)) return null;
  const text = value.trim();
  return /^\d+$/.test(text) ? Number.parseInt(text, 10) : null;
}

/**
 * The box an element states, or null when the page does not give all four numbers in px.
 *
 * `width`/`height` can be written twice — as CSS properties and as HTML attributes — and CSS wins,
 * which is what a browser does with both.
 */
function boxOf(style: Map<string, string>, attributes: Record<string, string>, tag: string): LayoutBox | null {
  const left = pxOrNull(style.get('left'));
  const top = pxOrNull(style.get('top'));
  const width = pxOrNull(style.get('width')) ?? attributeSize(tag, attributes.width);
  const height = pxOrNull(style.get('height')) ?? attributeSize(tag, attributes.height);
  if (left === null || top === null || width === null || height === null) return null;
  return { left, top, width, height };
}

/* --------------------------------------------------------------- colour */

/** `#rrggbb` (or `#rgb`) for a colour the page names, or null when it is not one the platform reads. */
export function parseColour(value: string | null): string | null {
  const parsed = parseColourLayer(value);
  return parsed ? parsed.hex : null;
}

/**
 * A stated colour with the alpha that goes with it.
 *
 * `rgba(0,0,0,0.5)` used to be read as `#000000` — the alpha was dropped as soon as it was not zero.
 * That is the wrong colour by a wide margin once something sits behind it: the report called a
 * dark-grey-on-white panel 1.32:1 when the panel is half-transparent black over white and the text
 * reads at 3.7:1. Kept apart from `parseColour` so the callers that only want the hex still get one,
 * and the one that needs to composite (the contrast check) can see through it.
 */
export function parseColourLayer(value: string | null): { hex: string; alpha: number } | null {
  if (!value) return null;
  const text = value.trim().toLowerCase();
  if (text === 'transparent' || text === 'currentcolor' || text === 'inherit' || text === 'unset') return null;
  const named = NAMED_COLOURS[text];
  if (named) return { hex: named, alpha: 1 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(text);
  if (hex) {
    const digits = hex[1]!;
    const alpha = (pair: string): number => Number.parseInt(pair, 16) / 255;
    if (digits.length === 3) return { hex: `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`, alpha: 1 };
    if (digits.length === 6) return { hex: `#${digits}`, alpha: 1 };
    if (digits.length === 4) {
      const amount = alpha(`${digits[3]}${digits[3]}`);
      if (amount === 0) return null;
      return { hex: `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`, alpha: amount };
    }
    if (digits.length === 8) {
      const amount = alpha(digits.slice(6));
      if (amount === 0) return null;
      return { hex: `#${digits.slice(0, 6)}`, alpha: amount };
    }
    return null;
  }
  const rgb = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(text);
  if (rgb) {
    const raw = rgb[4];
    const amount = raw === undefined ? 1 : raw.endsWith('%') ? Number.parseFloat(raw) / 100 : Number.parseFloat(raw);
    if (!(amount > 0)) return null;
    const channel = (value: string): string => {
      // `rgb(100%, 100%, 100%)` is white: the percentage form is what several design tools export.
      const scaled = value.endsWith('%') ? (Number.parseFloat(value) / 100) * 255 : Number.parseFloat(value);
      return Math.max(0, Math.min(255, Math.round(scaled)))
        .toString(16)
        .padStart(2, '0');
    };
    return { hex: `#${channel(rgb[1]!)}${channel(rgb[2]!)}${channel(rgb[3]!)}`, alpha: Math.min(1, amount) };
  }
  return null;
}

/** Source-over in sRGB, which is what a browser does for a translucent background on a plain surface. */
function blendOver(top: { hex: string; alpha: number }, below: string): string {
  if (top.alpha >= 1) return top.hex;
  const channels = (colour: string): number[] => [1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16));
  const upper = channels(top.hex);
  const lower = channels(below);
  const mixed = upper.map((value, index) => Math.round(value * top.alpha + lower[index]! * (1 - top.alpha)));
  return `#${mixed.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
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
      origin: null,
      frameBox: null,
      fontSize: 14,
      textAlign: 'left',
      color: null,
      background: null,
      backgroundAlpha: 1,
      inlineStyle: attributes.style ?? '',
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
    const resolved = new Map([...normal, ...important]);
    applyStyle(element, resolved);
    // Parents come first in this array, so both are always known by the time a child needs them.
    const base = frameOrigin(element.parent === null ? null : elements[element.parent]!, elements);
    // A positioned element offsets itself from its containing block; a static one ignores left/top and
    // sits where the flow put it, which this reader cannot know — it takes the containing block's
    // origin and says so in the checks that care (see `paintedBox`).
    const offset = element.positioned
      ? { left: offsetOr(resolved.get('left')), top: offsetOr(resolved.get('top')) }
      : { left: 0, top: 0 };
    element.origin =
      base === null || offset.left === null || offset.top === null
        ? null
        : { left: base.left + offset.left, top: base.top + offset.top };
    element.frameBox =
      element.box && element.origin
        ? { left: element.origin.left, top: element.origin.top, width: element.box.width, height: element.box.height }
        : null;
    // Hiddenness inherits: a span inside a `display:none` card is painted nowhere, and none of the
    // three checks may report on it — nor may they report on what `<head>` carries, which is never
    // painted at all. Parents always come first in this array, so one pass settles both.
    if (element.parent !== null && elements[element.parent]!.hidden) element.hidden = true;
    if (NOT_PAINTED_TAGS.has(element.tag)) element.hidden = true;
  }
  return elements;
}

/**
 * Where a positioned element's coordinates start from: its nearest positioned ancestor's origin.
 *
 * The ancestor's own `origin` already carries its offset, so a layer that states `left/top` and no
 * size — a wrapper around one decoration, which is the ordinary shape — still places what is inside it
 * correctly. Only an ancestor whose offset this reader cannot read (a percentage, a `right:`-anchored
 * layer) leaves the origin unknown, and then it is null rather than a guess.
 */
function frameOrigin(
  element: LayoutElement | null,
  elements: readonly LayoutElement[],
): { left: number; top: number } | null {
  let current = element;
  while (current) {
    if (current.positioned) return current.origin;
    current = current.parent === null ? null : elements[current.parent]!;
  }
  return { left: 0, top: 0 };
}

/**
 * An offset this reader can actually read: nothing declared means none, a px value means that number,
 * and anything else — a percentage, an `em`, a `calc()` — means the position is unknown.
 *
 * The distinction is the whole safety of the clip path: assuming 0 for `left:50%` would place the
 * picture somewhere the browser never puts it, and the visible rect the platform then verifies would be
 * a rect for a page that does not exist.
 */
function offsetOr(value: string | undefined): number | null {
  if (value === undefined) return 0;
  if (ZERO.test(value)) return 0;
  return PX.test(value) ? Number.parseFloat(value) : null;
}

/** A rule that asks for generated text: a string, a counter, an attribute — anything but "nothing". */
const GENERATES_TEXT = /content\s*:\s*(?!\s*(?:none\b|normal\b|''|""))/;

function applyStyle(element: LayoutElement, style: Map<string, string>): void {
  element.style = style;
  element.box = boxOf(style, element.attributes, element.tag);
  element.color = parseColour(style.get('color') ?? null);
  const stated = parseColourLayer(style.get('background-color') ?? null);
  const shorthand = style.get('background') ?? '';
  const fromShorthandStated = stated ?? parseColourLayer(colourOfShorthand(shorthand));
  element.background = fromShorthandStated?.hex ?? null;
  element.backgroundAlpha = fromShorthandStated?.alpha ?? 1;
  element.backgroundPicture = /url\(|gradient\(/.test(style.get('background-image') ?? '') || /url\(|gradient\(/.test(shorthand);
  const overflow = `${style.get('overflow') ?? ''} ${style.get('overflow-x') ?? ''} ${style.get('overflow-y') ?? ''}`;
  element.clips = /\b(?:hidden|clip)\b/.test(overflow);
  const display = style.get('display');
  const visibility = style.get('visibility');
  const opacity = style.get('opacity');
  const position = style.get('position');
  element.positioned = position !== undefined && position !== 'static';
  const fontSize = style.get('font-size');
  if (fontSize !== undefined && PX.test(fontSize)) element.fontSize = Number.parseFloat(fontSize);
  const align = style.get('text-align');
  element.textAlign = align === 'right' || align === 'center' ? align : 'left';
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

/** True when the outer box covers all but a sliver of the inner one. */
function covers(outer: LayoutBox, inner: LayoutBox): boolean {
  const width = Math.min(outer.left + outer.width, inner.left + inner.width) - Math.max(outer.left, inner.left);
  const height = Math.min(outer.top + outer.height, inner.top + inner.height) - Math.max(outer.top, inner.top);
  if (width <= 0 || height <= 0) return false;
  return (width * height) / (inner.width * inner.height) >= 0.95;
}

/**
 * What is painted behind this box, read as a paint order rather than as a family tree.
 *
 * The first version only climbed the ancestors, and a page that draws the background as a *sibling* —
 * a rounded panel, then the words on top of it, which is how half the cards in the world are written —
 * was told its white text sat on white. Paint order is what the question is actually about: everything
 * that comes before the text in document order, plus the element's own background, is behind it.
 *
 * `z-index` is not modelled, so a page that stacks with it is read in document order. That is a ceiling
 * this reader states rather than guesses at, and it errs the way the caller would expect: what they
 * wrote first is what they meant to be underneath.
 */
function layerBehind(
  element: LayoutElement,
  box: LayoutBox,
  elements: readonly LayoutElement[],
): { kind: 'colour'; value: string } | { kind: 'picture' } | { kind: 'canvas' } {
  // Translucent layers are see-through: `rgba(0,0,0,.5)` over white is a grey panel, not a black one,
  // and the contrast has to be measured against what the eye sees. Each such layer is remembered and
  // composited onto the first opaque one behind it (or onto the white canvas) — and if a picture is
  // what lies behind them, the result is still a colour nobody can read, so it stays "picture".
  const translucent: { hex: string; alpha: number }[] = [];
  let sawLayer = false;
  for (let at = element.index; at >= 0; at -= 1) {
    const other = elements[at]!;
    if (other.hidden || !other.frameBox) continue;
    if (!other.background && !other.backgroundPicture && !PICTURE_TAGS.has(other.tag)) continue;
    if (!covers(other.frameBox, box)) continue;
    sawLayer = true;
    // A picture is a colour the platform cannot read: guessing one would be a finding about the checker.
    if (other.backgroundPicture || PICTURE_TAGS.has(other.tag)) return { kind: 'picture' };
    if (other.backgroundAlpha < 1) {
      translucent.push({ hex: other.background!, alpha: other.backgroundAlpha });
      continue;
    }
    let colour = other.background!;
    for (let index = translucent.length - 1; index >= 0; index -= 1) colour = blendOver(translucent[index]!, colour);
    return { kind: 'colour', value: colour };
  }
  if (!sawLayer) return { kind: 'canvas' };
  // Everything behind was translucent: the canvas is white, so that is what they sit on.
  let colour = '#ffffff';
  for (let index = translucent.length - 1; index >= 0; index -= 1) colour = blendOver(translucent[index]!, colour);
  return { kind: 'colour', value: colour };
}

/**
 * Where the element's text is painted: its own frame box, or the nearest ancestor's.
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

/** A short, recognisable name for a place on the page: its words, or its tag. */
function name(text: string, element: LayoutElement): string {
  const words = text.length > 14 ? `${text.slice(0, 14)}…` : text;
  return words ? `「${words}」` : `<${element.tag}>`;
}

function contrastIssues(elements: readonly LayoutElement[]): LayoutIssue[] {
  const byIndex = (index: number): LayoutElement | undefined => elements[index];
  const hits: { label: string; ratio: number; background: string }[] = [];
  for (const element of elements) {
    if (element.hidden || !element.text) continue;
    // Declared as the product's own colour pair at this spot (see `data-contrast-ok`): not a finding.
    if (declaresAttribute(element, elements, CONTRAST_OK_ATTRIBUTE)) continue;
    // Nothing placed anywhere above it: the page hands its layout to the engine, so where this text
    // lands is not something this path can say — and `FLOW_LAYOUT` is already telling the caller that.
    const box = paintedBox(element, elements);
    if (!box) continue;
    const behind = layerBehind(element, box, elements);
    if (behind.kind === 'picture') continue;
    const foreground = inheritedColour(element, byIndex) ?? '#000000';
    const background = behind.kind === 'colour' ? behind.value : '#ffffff';
    const ratio = contrastRatio(foreground, background);
    // 3:1 is the floor even large text is allowed: below it, nothing is readable. The band between
    // 3 and 4.5 is where deliberate grey-on-white designs live, and a finding there would be an
    // opinion about a designer's choice rather than about a mistake.
    //
    // The sample carries what was behind the words. "Canvas" means no readable layer covered them —
    // which is the shape of a missing background picture — while a hex value is a real background the
    // page stated, and a low ratio there is often the product's own colour pair.
    if (ratio < 3) {
      hits.push({
        label: name(element.text, element),
        ratio,
        background: behind.kind === 'colour' ? behind.value : '画布白底',
      });
    }
  }
  if (!hits.length) return [];
  hits.sort((a, b) => a.ratio - b.ratio);
  return [
    {
      code: 'LOW_CONTRAST',
      count: hits.length,
      worst: Math.round(hits[0]!.ratio * 100) / 100,
      samples: hits
        .slice(0, 3)
        .map((hit) => `${hit.label} ${Math.round(hit.ratio * 100) / 100}:1（背景 ${hit.background}）`),
    },
  ];
}

/**
 * Roughly how wide the words are, which is the one thing a box says nothing about.
 *
 * The check used to compare boxes, and a row written the ordinary way — a title against its left edge,
 * a value against its right, both boxes as wide as the row — is two boxes in the same place with a
 * hundred pixels of nothing between the words. A page reported six of those as "两段文字叠在一起",
 * which is how a check stops being believed. Estimates are what this path has instead of a layout
 * engine: CJK around one em per character, Latin around half, and the estimate is only ever used to
 * decide *whether to look*, never printed as a measurement. `font-size` is what the page states, and
 * the browser's own 14px when it states none.
 */
function estimatedTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code > 0x2e80) width += 1;
    else if (character === ' ') width += 0.3;
    else if (code >= 0x30 && code <= 0x39) width += 0.55;
    else width += 0.5;
  }
  return width * fontSize;
}

/** Where the words sit inside their box, given the edge they are aligned to. */
function textRect(element: LayoutElement, box: LayoutBox): LayoutBox {
  const width = Math.min(box.width, estimatedTextWidth(element.text, element.fontSize));
  const left =
    element.textAlign === 'right'
      ? box.left + box.width - width
      : element.textAlign === 'center'
        ? box.left + (box.width - width) / 2
        : box.left;
  return { left, top: box.top, width, height: box.height };
}

/**
 * Which whole-screen layer an element is drawn in, or null when the page has no such layers.
 *
 * Some pages carry several states of one screen in a single document: four layers, each the size of the
 * frame, stacked at the same origin. Every row of one sits on top of the row below it in the next, so a
 * state board came back with ninety-five overlaps — all of them true about the boxes and none of them
 * about the picture the reader sees, because only one layer is meant to be looked at. Two elements in
 * different layers are therefore not compared; two inside one layer still are.
 */
function layerOf(
  element: LayoutElement,
  elements: readonly LayoutElement[],
  frame: { width: number; height: number },
): number | null {
  let current: LayoutElement | null = element;
  while (current) {
    if (
      current.positioned &&
      current.frameBox &&
      current.frameBox.width >= frame.width - 1 &&
      current.frameBox.height >= frame.height - 1
    ) {
      return current.index;
    }
    current = current.parent === null ? null : elements[current.parent]!;
  }
  return null;
}

function overlapIssues(
  elements: readonly LayoutElement[],
  frame?: { width: number; height: number },
): LayoutIssue[] {
  // Only elements that paint their own words. A container whose text lives in its children is not a
  // box of text, and every child would otherwise be reported against it.
  const boxes = elements
    .filter((element) => element.frameBox && element.text && !element.hidden && !element.zIndex)
    .map((element) => ({
      element,
      rect: textRect(element, element.frameBox!),
      layer: frame ? layerOf(element, elements, frame) : null,
    }));
  // Opaque layers that can hide the words beneath them: a modal sheet, a full-bleed picture, a card
  // painted over the page. A field report had a pop-up covering the page behind it and the platform
  // still reporting the overlap of the two texts underneath — the reader sees the pop-up, not them.
  const opaqueLayers = elements.filter(
    (element) =>
      element.frameBox &&
      !element.hidden &&
      !element.zIndex &&
      (element.backgroundPicture ||
        PICTURE_TAGS.has(element.tag) ||
        (element.background !== null && element.backgroundAlpha >= 1)),
  );
  // The suppression is one more pass per pair. A page dense enough for that pass to matter is already
  // outside what a screen-sized page looks like, and the verdict falls back to the plain box check
  // rather than spending the upload's transaction on it.
  const checkCover = boxes.length <= 300 && opaqueLayers.length <= 100;
  // Every pair is counted, but only the three worst are kept: a page of 12000 boxes has hundreds of
  // thousands of overlapping pairs, and the record for each one is a string nobody will ever read.
  // The whole page is one caller's upload, and the count is what the finding is about.
  let count = 0;
  const best: { label: string; share: number }[] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      if (a.layer !== null && b.layer !== null && a.layer !== b.layer) continue;
      if (isAncestor(a.element, b.element, elements) || isAncestor(b.element, a.element, elements)) continue;
      const first = a.rect;
      const second = b.rect;
      const width = Math.min(first.left + first.width, second.left + second.width) - Math.max(first.left, second.left);
      const height = Math.min(first.top + first.height, second.top + second.height) - Math.max(first.top, second.top);
      // A shared edge or a rounding error is not an overlap; something a reader would see is.
      if (width < 4 || height < 4) continue;
      const share = (width * height) / Math.min(first.width * first.height, second.width * second.height);
      if (share < 0.25) continue;
      if (checkCover) {
        const overlap = {
          left: Math.max(first.left, second.left),
          top: Math.max(first.top, second.top),
          width,
          height,
        };
        // Painted after the earlier text and not its own background: whatever sits here covers the
        // earlier words. It does not have to be after *both* — a template thumbnail between a poster
        // and the lock label drawn on top of the thumbnail hides the poster, and the label is not an
        // overlap with something the reader cannot see. An ancestor of the earlier text paints its
        // background before its children and cannot hide them.
        const hiddenBehind = opaqueLayers.some(
          (cover) =>
            cover.index > a.element.index &&
            covers(cover.frameBox!, overlap) &&
            !isAncestor(cover, a.element, elements),
        );
        if (hiddenBehind) continue;
      }
      count += 1;
      if (best.length < 3 || share > best[best.length - 1]!.share) {
        best.push({ label: `${name(a.element.text, a.element)} 压在 ${name(b.element.text, b.element)} 上`, share });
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
/**
 * Text that reads as copy and belongs to no key.
 *
 * The one failure this path could not see at all. Everything the platform knows about a screen's words
 * comes from `data-key`, so a line of copy drawn without one is invisible: it is not in the marker
 * list, not in the editor, not in any translation, and the page still looks complete. A project went
 * through a whole round with a screen whose headline had no key, and nothing anywhere said so.
 *
 * The reader already has the text of every element, and the platform already has the heuristic for
 * "does this look like copy" (`looksLikeUiText`, built for the fragment path). This is the two
 * together. It is a *candidate* list, not a verdict: the heuristic has always been a trade, so the
 * finding names the text it means and the caller can answer with `data-not-copy` — the same shape as
 * every other declaration in this vocabulary.
 *
 * Three things it deliberately does not report: text inside an element that carries a key (that key
 * covers the whole subtree, which is what a marker's text is), anything with no letter in it at all
 * (a date, `3/5`, a phone number — S8 says those are not copy to begin with), and pages that carry no
 * keys anywhere (`NO_KEYS` is the finding for that, and one message is enough).
 */
function unkeyedCopyIssues(elements: readonly LayoutElement[]): LayoutIssue[] {
  const declared = (element: LayoutElement, attribute: string): boolean =>
    element.attributes[attribute] !== undefined && element.attributes[attribute] !== '0' && element.attributes[attribute] !== 'false';

  const covered = (element: LayoutElement): boolean => {
    let current: LayoutElement | null = element;
    while (current) {
      if (KEY_ATTRIBUTES.some((attribute) => declared(current!, attribute))) return true;
      if (declared(current, NOT_COPY_ATTRIBUTE)) return true;
      current = current.parent === null ? null : elements[current.parent]!;
    }
    return false;
  };

  const found: string[] = [];
  const samples: string[] = [];
  for (const element of elements) {
    if (element.hidden || !element.text) continue;
    if (covered(element)) continue;
    if (!/\p{L}/u.test(element.text)) continue;
    if (!looksLikeUiText(element.text)) continue;
    found.push(element.text);
    const words = element.text.length > 14 ? `${element.text.slice(0, 14)}…` : element.text;
    if (!samples.includes(`「${words}」`)) samples.push(`「${words}」`);
  }
  if (!found.length) return [];
  return [{ code: 'TEXT_WITHOUT_KEY', count: found.length, samples: samples.slice(0, 3) }];
}

/**
 * How many boxes that say `overflow:hidden` actually have something sticking out of them.
 *
 * The warning used to count *declarations*: any fixed-height box with `overflow:hidden` was reported,
 * whether or not anything was outside it — and two field reports said so («内容一点没被裁，也会被判警告»,
 * «绝对定位子节点不参与父盒高度……必报»). Every page this platform accepts is absolutely positioned, so
 * where a descendant sits is known exactly: a box only clips when a descendant's box goes past one of
 * its edges. An element with no measurable box (a percentage width, or flow layout) is not counted —
 * `FLOW_LAYOUT` and the unmeasured-box report are the ones that speak for those.
 */
export function clippersThatCut(
  elements: readonly LayoutElement[],
  exempt: (clipper: LayoutElement) => boolean = () => false,
): number {
  let count = 0;
  for (const clipper of elements) {
    if (!clipper.clips || !clipper.frameBox || clipper.hidden) continue;
    // A clip the app itself makes, declared by the caller and verified by the clip analysis: that box
    // is *meant* to cut, and warning about it was the whole reason the mark exists.
    if (exempt(clipper)) continue;
    const outer = clipper.frameBox;
    const cuts = elements.some((element) => {
      if (element.index === clipper.index || element.hidden || !element.frameBox) return false;
      // Inside the clipper's subtree: walk the parent chain rather than trusting document order.
      let parent = element.parent;
      let inside = false;
      while (parent !== null) {
        if (parent === clipper.index) { inside = true; break; }
        parent = elements[parent]?.parent ?? null;
      }
      if (!inside) return false;
      const inner = element.frameBox;
      const slop = 1;
      return (
        inner.left + inner.width > outer.left + outer.width + slop ||
        inner.top + inner.height > outer.top + outer.height + slop ||
        inner.left < outer.left - slop ||
        inner.top < outer.top - slop
      );
    });
    if (cuts) count += 1;
  }
  return count;
}

/**
 * What a page drew, as a picture of the frame rather than a list of elements.
 *
 * `filled` is how much of the frame has anything on it, measured on a coarse grid so a page with a
 * thousand elements costs the same as one with ten. Two things are deliberately not counted:
 *
 * - the frame's own backdrop — the `.screen{width:412px;height:915px;background:#ffffff}` every replica
 *   opens with. Counting it would make every page 100% and the measurement would say nothing at all.
 * - elements that paint nothing of their own (no text, no picture, no colour): a positioning wrapper is
 *   not content, and a page of wrappers is an empty page.
 *
 * A page whose content is a fragment — the field case: 238 Android replicas, a third of them drawing a
 * 44px system bar and nothing else — measures a few per cent, with an element count and a content box
 * to match. A page that is legitimately thin (a phone-number field is two lines and a lot of white)
 * measures the same and *is* thin, which is why the number is reported and the verdict is not: what it
 * is worth is a question for the report.
 */
export interface FrameFill {
  /** Elements that paint something of their own. */
  painted: number;
  /** How much of the frame they cover, 0…1. */
  filled: number;
  /** The box everything painted fits inside, or null when the page paints nothing. */
  content: LayoutBox | null;
}

export function frameFill(
  elements: readonly LayoutElement[],
  frame: { width: number; height: number },
  cells = 24,
): FrameFill {
  const grid = new Uint8Array(cells * cells);
  let painted = 0;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const element of elements) {
    if (element.hidden || !element.frameBox) continue;
    const box = element.frameBox;
    const text = element.text.trim();
    const picture = PICTURE_TAGS.has(element.tag) || element.backgroundPicture;
    const backdrop = box.width >= frame.width * 0.95 && box.height >= frame.height * 0.95 && !text && !picture;
    if (backdrop) continue;
    if (!text && !picture && !element.background) continue;
    painted += 1;
    minX = Math.min(minX, box.left);
    minY = Math.min(minY, box.top);
    maxX = Math.max(maxX, box.left + box.width);
    maxY = Math.max(maxY, box.top + box.height);
    const x0 = Math.max(0, Math.floor((box.left / frame.width) * cells));
    const x1 = Math.min(cells - 1, Math.ceil(((box.left + box.width) / frame.width) * cells) - 1);
    const y0 = Math.max(0, Math.floor((box.top / frame.height) * cells));
    const y1 = Math.min(cells - 1, Math.ceil(((box.top + box.height) / frame.height) * cells) - 1);
    for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) grid[y * cells + x] = 1;
  }

  let covered = 0;
  for (const cell of grid) covered += cell;
  return {
    painted,
    filled: covered / (cells * cells),
    content: painted ? { left: minX, top: minY, width: maxX - minX, height: maxY - minY } : null,
  };
}

/** Below this much of the frame painted, a page is worth a word. See `FRAME_UNDERFILLED`. */
const UNDERFILLED_LIMIT = 0.3;

/** `data-sparse="1"` on the element or anywhere above it: this screen is thin on purpose. */
const SPARSE_ATTRIBUTE = 'data-sparse';

function declaresSparse(elements: readonly LayoutElement[]): boolean {
  return elements.some((element) => {
    const value = element.attributes[SPARSE_ATTRIBUTE];
    return value !== undefined && value !== '0' && value !== 'false';
  });
}

/**
 * The page drew a fraction of the screen it claims to be.
 *
 * Reported as a measurement, not as a defect: a phone-number screen really is two lines in a lot of
 * white, and the platform cannot tell that from a fragment whose list never came along — the difference
 * is a fact about the app, not about the markup. What it *can* do is say what it counted, name the
 * shape (a content box a fraction of the frame), and offer the way out for a screen that is meant to be
 * thin. Every number here is read from the page's own boxes; nothing is inferred from pixels.
 */
function underfilledIssue(
  elements: readonly LayoutElement[],
  frame: { width: number; height: number },
): LayoutIssue | null {
  const fill = frameFill(elements, frame);
  if (fill.filled >= UNDERFILLED_LIMIT || !fill.content) return null;
  if (declaresSparse(elements)) return null;
  const percent = Math.max(1, Math.round(fill.filled * 100));
  const box = fill.content;
  return {
    code: 'FRAME_UNDERFILLED',
    count: fill.painted,
    samples: [
      `${percent}% 有内容（外框 ${Math.round(box.left)},${Math.round(box.top)} ${Math.round(box.width)}×${Math.round(box.height)}，` +
        `画框 ${frame.width}×${frame.height}）`,
    ],
  };
}

/**
 * How much of the frame a single box must cover before an empty box is worth reporting.
 *
 * A 44px system bar or a 68px tab bar is not "missing content"; a 353×290 hole in the middle of a
 * lesson page is. 15% sits between them on the pages this has been measured against.
 */
const EMPTY_REGION_LIMIT = 0.15;

/** `data-literal-text="1"`: this text is supposed to show the characters `\n`, not a line break. */
const LITERAL_TEXT_ATTRIBUTE = 'data-literal-text';
/**
 * `data-contrast-ok="1"`: this spot's colour pair is the product's own design value.
 *
 * The screen-level `expect_no_contrast` is all-or-nothing, and a field report showed why that is not
 * enough: one screen had a real missing-background hit (a white card image that never arrived) and a
 * design-value hit (grey `#778ccc` on the product's `#edf0f6` tag), and clearing the first with the
 * screen-level switch would have hidden the second. This declaration is per element.
 */
const CONTRAST_OK_ATTRIBUTE = 'data-contrast-ok';
/** `data-decorative="1"`: this empty box is deliberate decoration, not content that went missing. */
const DECORATIVE_ATTRIBUTE = 'data-decorative';

/**
 * Literal escape sequences in visible text.
 *
 * Android strings and view-hierarchy dumps carry `\n` as two characters; copied into HTML with
 * `white-space:pre-wrap` they render as a backslash and an `n`, which is what a field upload did to a
 * course title. The lookahead keeps Windows paths (`C:\temp`, `C:\new`) out of it — an escape is
 * followed by a non-word character or the end of the text.
 */
const ESCAPED_TEXT_SEQUENCE = /\\[nrt](?![A-Za-z0-9_])|\\u[0-9a-fA-F]{4}/;

function declaresAttribute(element: LayoutElement, elements: readonly LayoutElement[], attribute: string): boolean {
  let current: LayoutElement | null = element;
  while (current) {
    const value = current.attributes[attribute];
    if (value !== undefined && value !== '0' && value !== 'false') return true;
    current = current.parent === null ? null : elements[current.parent]!;
  }
  return false;
}

function escapedTextIssues(elements: readonly LayoutElement[]): LayoutIssue[] {
  const hits = elements.filter(
    (element) =>
      !element.hidden &&
      element.text !== '' &&
      ESCAPED_TEXT_SEQUENCE.test(element.text) &&
      !declaresAttribute(element, elements, LITERAL_TEXT_ATTRIBUTE),
  );
  if (!hits.length) return [];
  return [
    {
      code: 'ESCAPED_TEXT',
      count: hits.length,
      samples: hits.slice(0, 3).map((element) => name(element.text, element)),
    },
  ];
}

function paintsOwnContent(element: LayoutElement): boolean {
  return element.text !== '' || PICTURE_TAGS.has(element.tag) || element.backgroundPicture;
}

/** The share of `inner` that lies inside `outer`. */
function insideShare(inner: LayoutBox, outer: LayoutBox): number {
  const width = Math.min(inner.left + inner.width, outer.left + outer.width) - Math.max(inner.left, outer.left);
  const height = Math.min(inner.top + inner.height, outer.top + outer.height) - Math.max(inner.top, outer.top);
  if (width <= 0 || height <= 0 || inner.width <= 0 || inner.height <= 0) return 0;
  return (width * height) / (inner.width * inner.height);
}

/**
 * A large box with nothing in it and nothing painted over it.
 *
 * The field failure: an Android replica drew the whole body of an old screen as one empty div with a
 * background colour, and another left a 353×290 transparent box where a video/custom view should be.
 * `FRAME_UNDERFILLED` is about the whole frame; this is about the *hole*: a box that claims a piece of
 * the screen and fills none of it. A box is not empty if its own subtree paints text/pictures, or if a
 * picture/text element is painted mostly on top of it (the page's own background-sibling pattern), and
 * `data-decorative="1"` says the hole is deliberate.
 */
function emptyRegionIssues(
  elements: readonly LayoutElement[],
  frame: { width: number; height: number },
): LayoutIssue[] {
  const children = new Map<number, number[]>();
  for (const element of elements) {
    if (element.parent === null) continue;
    const list = children.get(element.parent) ?? [];
    list.push(element.index);
    children.set(element.parent, list);
  }
  const contentMemo = new Map<number, boolean>();
  const hasContent = (element: LayoutElement): boolean => {
    const cached = contentMemo.get(element.index);
    if (cached !== undefined) return cached;
    let value = paintsOwnContent(element);
    if (!value) {
      for (const child of children.get(element.index) ?? []) {
        if (hasContent(elements[child]!)) {
          value = true;
          break;
        }
      }
    }
    contentMemo.set(element.index, value);
    return value;
  };
  const contentBoxes = elements.filter((element) => !element.hidden && element.frameBox && paintsOwnContent(element));
  const limit = frame.width * frame.height * EMPTY_REGION_LIMIT;
  const hits: string[] = [];
  for (const element of elements) {
    if (element.hidden || !element.frameBox) continue;
    if (PICTURE_TAGS.has(element.tag) || element.backgroundPicture) continue;
    const box = element.frameBox;
    if (box.width * box.height < limit) continue;
    if (hasContent(element)) continue;
    if (declaresAttribute(element, elements, DECORATIVE_ATTRIBUTE)) continue;
    const covered = contentBoxes.some(
      (other) =>
        other.index !== element.index &&
        !isAncestor(other, element, elements) &&
        insideShare(other.frameBox!, box) >= 0.5,
    );
    if (covered) continue;
    hits.push(`${Math.round(box.width)}×${Math.round(box.height)} 的空白区域（${Math.round(box.left)},${Math.round(box.top)}）`);
  }
  if (!hits.length) return [];
  return [{ code: 'EMPTY_REGION', count: hits.length, samples: hits.slice(0, 3) }];
}

export function layoutIssues(
  elements: readonly LayoutElement[],
  frame?: { width: number; height: number },
): LayoutIssue[] {
  // Both checks compare boxes in pairs, and an upload is a stranger's page: past this many elements
  // the page is not a screen any more (a dense one is a few hundred) and the work is unbounded — the
  // upload runs inside a transaction that expires after five seconds, and the report is recomputed on
  // every read of the screen. Nothing is reported for such a page rather than something invented.
  if (elements.length > MAX_LAYOUT_ELEMENTS) return [];
  const underfilled = frame ? underfilledIssue(elements, frame) : null;
  return [
    ...contrastIssues(elements),
    ...overlapIssues(elements, frame),
    ...unkeyedCopyIssues(elements),
    ...escapedTextIssues(elements),
    ...(underfilled ? [underfilled] : []),
    ...(frame ? emptyRegionIssues(elements, frame) : []),
  ];
}
