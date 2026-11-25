import { declaredBox, declarations, readLayout, styleRuleBodies, type LayoutBox, type LayoutElement } from './mockup-layout';

/**
 * The one way a page can be cut by something other than the frame.
 *
 * A card's vector decoration sits at a negative offset and is wider than the screen, because the app's
 * own `clipsToBounds` is what cuts it — that is how the app is drawn, not a page laid out for another
 * canvas. Written faithfully, a replica of it was refused: drawn at its true box it runs past the frame
 * (`FRAME_OVERFLOW`, 422), and wrapped in `overflow:hidden` it is warned about (`CLIPPED_BOX`) — so the
 * caller hand-cropped the asset instead, which renders right and is geometrically a lie.
 *
 * `data-clipped-by-parent` is how a caller says "this cut is the app's own". The whole weight of it is
 * that **the platform verifies what it can before believing it**, because `FRAME_OVERFLOW` and
 * `CLIPPED_BOX` exist to catch two failures that look fine in a report and ruin the picture a translator
 * then reads: a page laid out for another canvas (19 of 29 Android uploads, before that check existed)
 * and copy discarded before anything was drawn (a screen whose 844px box hid 27 of its 42 marked
 * strings).
 *
 * So the mark is honoured only when every link in the chain is checkable from the page itself:
 *
 * 1. it is written on the drawing element (`<img>`, `<image>`, `<svg>`) — a tag that cannot hold copy,
 *    which is the thing the copy-loss warning protects;
 * 2. that element states a box of its own, and no other element states the same one, so the declaration
 *    block this exempts is unambiguously that element's;
 * 3. an ancestor states `overflow:hidden` and a box of its own — a layer that really will cut it;
 * 4. what is left after that cut is non-empty, smaller than the box, and **inside the frame**: the
 *    visible part is what the reader sees, and if it reaches past the frame then something else is
 *    wrong (a unit mistake, a page built for another canvas) and the refusal has to stand.
 *
 * An earlier attempt at this shipped the mark but read "carries no copy" out of the marker parser's
 * view of the page, which is narrower than a browser's: a self-closed `<div/>` (a JSX habit — a browser
 * ignores the slash and nests the rest of the page inside it), `{…}` left in the source, `<input value>`,
 * `<noscript>` and CSS `content:` all put text on the screen that the parser never saw. Each was a route
 * to hiding the copy the warning exists for, so that attempt was withdrawn. This one reads the page the
 * way a browser nests it and refuses anything it cannot see the whole of.
 */

/** The attribute a caller writes on artwork the app itself clips. */
export const CLIPPED_BY_PARENT_ATTRIBUTE = 'data-clipped-by-parent';

/** Tags that draw and cannot hold copy, whatever the writer does with them. */
const PICTURE_ELEMENTS = new Set(['img', 'image', 'svg']);

/** Attributes a browser paints text from. Copy that lives in one of these is copy all the same. */
const TEXT_ATTRIBUTES = ['value', 'placeholder', 'alt', 'title'];

/** One mark the platform would not honour, and why, in the caller's words. */
export interface ClipRefusal {
  label: string;
  reason: string;
}

export interface ClipAllowance {
  /** Marks honoured. */
  honoured: number;
  /** Marks refused, with the reason the caller has to fix. */
  refused: ClipRefusal[];
  /**
   * The declarations of elements the frame fit must leave out.
   *
   * Handed over as the element's own resolved declarations rather than as a block of text: the fit
   * reads declaration blocks, and a block belongs to an element when every property it states agrees
   * with what that element resolves to. Reformatted, reordered, or overridden by a later rule, the
   * match still holds.
   */
  frameExempt: Map<string, string>[];
  /** The declarations of clipping boxes that must not count as `clipped`. */
  clippers: Map<string, string>[];
}

export const NO_ALLOWANCE: ClipAllowance = { honoured: 0, refused: [], frameExempt: [], clippers: [] };

function boxKey(box: LayoutBox): string {
  return `${box.left},${box.top},${box.width},${box.height}`;
}

function area(box: LayoutBox): number {
  return box.width * box.height;
}

function intersects(a: LayoutBox, b: LayoutBox): LayoutBox | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.left + a.width, b.left + b.width);
  const bottom = Math.min(a.top + a.height, b.top + b.height);
  // A shared edge is not an overlap: the tolerance is the same half-pixel the frame fit uses.
  if (right - left <= 0.5 || bottom - top <= 0.5) return null;
  return { left, top, width: right - left, height: bottom - top };
}

/** Is `inner` inside `outer`, allowing the half-pixel a rounding error can leave behind? */
function inside(inner: LayoutBox, outer: LayoutBox): boolean {
  return (
    inner.left >= outer.left - 0.5 &&
    inner.top >= outer.top - 0.5 &&
    inner.left + inner.width <= outer.left + outer.width + 0.5 &&
    inner.top + inner.height <= outer.top + outer.height + 0.5
  );
}

function marked(element: LayoutElement): boolean {
  const value = element.attributes[CLIPPED_BY_PARENT_ATTRIBUTE]?.trim().toLowerCase();
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

/** A recognisable name for the place the mark is on, for the finding that refuses it. */
function labelOf(element: LayoutElement): string {
  const key = element.attributes['data-key'] ?? element.attributes['data-i18n-key'];
  const src = element.attributes.src ?? '';
  const asset = /^data:image\/(\w+)/.exec(src)?.[1];
  return key ? `「${key}」` : asset ? `<${element.tag} ${asset}>` : `<${element.tag}>`;
}

/** The nearest ancestor that will really cut what is inside it. */
function clippingAncestor(element: LayoutElement, elements: readonly LayoutElement[]): LayoutElement | null {
  let current = element.parent === null ? null : elements[element.parent];
  while (current) {
    if (current.clips && current.box) return current;
    current = current.parent === null ? null : elements[current.parent];
  }
  return null;
}

/** True for the element or anything under it: text a browser would paint that is not a text node. */
function carriesTextInAttributes(element: LayoutElement, elements: readonly LayoutElement[]): boolean {
  for (const candidate of elements) {
    let current: LayoutElement | undefined = candidate;
    let insideMarked = false;
    while (current) {
      if (current.index === element.index) {
        insideMarked = true;
        break;
      }
      current = current.parent === null ? undefined : elements[current.parent];
    }
    if (!insideMarked) continue;
    if (TEXT_ATTRIBUTES.some((attribute) => candidate.attributes[attribute])) return true;
  }
  return false;
}

/** True when a declaration written on the element itself states this exact px value. */
function declaresInline(element: LayoutElement, property: string, value: string | undefined): boolean {
  if (value === undefined) return false;
  return declarations(element.attributes.style ?? '').get(property) === value;
}

/** True when the element or anything under it would fetch something the browser may fail to render. */
function reachesOutside(element: LayoutElement, elements: readonly LayoutElement[]): boolean {
  for (const candidate of elements) {
    if (candidate.index !== element.index && !descendsFrom(candidate, element, elements)) continue;
    for (const attribute of ['src', 'href', 'xlink:href']) {
      const value = candidate.attributes[attribute];
      if (value !== undefined && value !== '' && !/^data:|^#/.test(value)) return true;
    }
    if (candidate.backgroundPicture && /url\(/.test(candidate.style.get('background-image') ?? candidate.style.get('background') ?? '')) {
      const url = /url\(\s*['"]?([^'")]+)/.exec(candidate.style.get('background-image') ?? candidate.style.get('background') ?? '');
      if (url && !/^data:/.test(url[1]!)) return true;
    }
  }
  return false;
}

/** True when a rule that matches this element or anything under it asks for generated text. */
function generatesText(element: LayoutElement, elements: readonly LayoutElement[]): boolean {
  for (const candidate of elements) {
    if (candidate.index !== element.index && !descendsFrom(candidate, element, elements)) continue;
    if (candidate.generatedText) return true;
  }
  return false;
}

function refusal(
  element: LayoutElement,
  elements: readonly LayoutElement[],
  boxCounts: Map<string, number>,
  frame: LayoutBox,
  ruleBodies: readonly string[],
): string | null {
  if (!PICTURE_ELEMENTS.has(element.tag)) {
    return '标记要写在**那块图自己**身上（`<img>` / `<image>` / `<svg>`）：收口的容器和别的东西身上都不算';
  }
  if (!element.box) {
    return '这块图没有自己的盒子：把 `left/top/width/height` 写在它自己的 `style` 上（四个数都要 px）';
  }
  if (!element.frameBox) {
    return (
      '它画在哪里算不出来：上面有一层是定位的（`position` 不是 `static`），但这一层自己没有能读出 px 的 ' +
      '`left/top`（百分比、`right`/`bottom` 定位、或是从别的规则继承来的值都算）——平台不知道那一层把内容挪到了哪儿。' +
      '给那一层写上 px 的 `left/top`（哪怕它是 `position:relative` 只当容器），或把这块图挪到有盒子的那一层里'
    );
  }
  // The four numbers have to be on the element itself. A box that comes from a class rule is shared
  // with every other element that class names, and the fit leaves a *declaration block* out — so an
  // exemption earned by one element would quietly cover its twins.
  const box = element.box;
  const inline =
    declaresInline(element, 'left', `${box.left}px`) &&
    declaresInline(element, 'top', `${box.top}px`) &&
    declaresInline(element, 'width', `${box.width}px`) &&
    declaresInline(element, 'height', `${box.height}px`);
  if (!inline) {
    return '这块图的四条边不是写在它自己的 `style` 上的：把 `left/top/width/height` 内联到这块图上，别靠类规则（同一个类名别处也在用时，豁免会连带盖住别的元素）';
  }
  if ((boxCounts.get(boxKey(box)) ?? 0) > 1) {
    return '这一页里有别的元素声明了同样的盒子：把这一块的四条边写成只属于它的数值';
  }
  // The frame fit reads declaration *blocks*, so a rule that states the same four numbers is measured
  // whatever element it belongs to — and the exemption, which is about this element, would be beaten by
  // a block nobody asked about. Refused with the reason rather than honoured and ineffective, because
  // "the mark is on, and the upload is refused anyway" is a worse thing to hand a caller.
  const clash = ruleBodies.find((body) => declaredBox(body) === boxKey(box));
  if (clash !== undefined) {
    return '页面里还有一条样式规则也在声明同样四条边：把这块图的坐标只留在它自己的 `style` 上（那条规则删掉或改掉），否则画框测量会从那条规则读到同一个盒子';
  }
  if (element.deepText !== '' || carriesTextInAttributes(element, elements)) {
    return '这块图里带着文字：被裁掉的文案后面找不回来，所以标记了也不能放行——把文字移出这一块，或改成不带文字的画法';
  }
  if (generatesText(element, elements)) {
    return '这一块（或它里面）有 CSS `content:` 生成的字：生成的内容平台量不到位置，被裁掉也看不见';
  }
  if (reachesOutside(element, elements)) {
    return '这一块（或它里面）引用了外链素材：取不到时浏览器画出来的东西（`alt`、破图框）平台算不准，先内联成 `data:` URI';
  }
  const clipper = clippingAncestor(element, elements);
  if (!clipper?.frameBox) {
    return '它上面没有一层写着 `overflow:hidden` 并且自己有盒子的容器：没有哪一层会真的把它裁掉，按真实坐标画就只是出框';
  }
  // The clipping box's own numbers, inline too, for the same reason as the picture's: the exemption
  // it earns is a declaration block, and a shared rule would hand it to every element that uses it.
  const clip = clipper.box;
  const inlineClip =
    clip != null &&
    declaresInline(clipper, 'overflow', 'hidden') &&
    declaresInline(clipper, 'left', `${clip.left}px`) &&
    declaresInline(clipper, 'top', `${clip.top}px`) &&
    declaresInline(clipper, 'width', `${clip.width}px`) &&
    declaresInline(clipper, 'height', `${clip.height}px`);
  if (!inlineClip) {
    return '收口容器的 `overflow:hidden` 和四条边要写在它自己的 `style` 上（内联）：写在类规则里时，豁免会连带盖住别处用同一个类的盒子';
  }
  const visible = intersects(element.frameBox, clipper.frameBox);
  if (!visible) return '按坐标算，这一块整个都在收口容器的外面：裁完什么都不剩，标记不做任何事';
  if (area(visible) >= area(element.frameBox) - 0.5) return '收口容器并没有真的裁到它：这个标记此刻不做任何事，按没标记读也一样';
  if (!inside(visible, frame)) {
    return (
      '裁完可见的那一块仍然落在画框外：这不是「App 自己的裁剪」，而是这一页的坐标整体出框了（先核对单位与画框尺寸）'
    );
  }
  return null;
}

/** The clipping box holds nothing but honoured marked pictures: nothing else can be cut. */
function clipsOnlyMarkedPictures(
  clipper: LayoutElement,
  elements: readonly LayoutElement[],
  honouredIndices: ReadonlySet<number>,
): boolean {
  // Text written straight into the clipping box belongs to the box itself, and nothing below can
  // account for where it lands: one run of it and the box is not "only marked pictures" any more.
  if (clipper.text !== '') return false;
  for (const candidate of elements) {
    if (candidate.index === clipper.index) continue;
    if (!descendsFrom(candidate, clipper, elements)) continue;
    // A descendant that is marked but was refused is not accounted for — the refusal is why it is
    // not in this set.
    if (honouredIndices.has(candidate.index)) continue;
    // What is *inside* a honoured picture is part of that picture: an inline `<svg>` is all children
    // (`<rect>`, `<path>`), and reading them as unaccounted content would leave the only shape a
    // vector decoration can take unable to earn the exemption at all.
    if (elements.some((picture) => honouredIndices.has(picture.index) && descendsFrom(candidate, picture, elements))) {
      continue;
    }
    return false;
  }
  return true;
}

function descendsFrom(element: LayoutElement, ancestor: LayoutElement, elements: readonly LayoutElement[]): boolean {
  let current = element.parent;
  while (current !== null) {
    if (current === ancestor.index) return true;
    current = elements[current]?.parent ?? null;
  }
  return false;
}

/**
 * What this page's clip marks earn, read from the page itself.
 *
 * `elements` is one page (`readLayout`'s output); `analyseClips` is the same for a whole document.
 */
export function clipsInPage(
  elements: readonly LayoutElement[],
  frame: { width: number; height: number },
  html: string,
): ClipAllowance {
  const allowance: ClipAllowance = { honoured: 0, refused: [], frameExempt: [], clippers: [] };
  const frameBox: LayoutBox = { left: 0, top: 0, width: frame.width, height: frame.height };
  const boxCounts = new Map<string, number>();
  for (const element of elements) {
    if (!element.box) continue;
    boxCounts.set(boxKey(element.box), (boxCounts.get(boxKey(element.box)) ?? 0) + 1);
  }

  // Read once, for the "some other rule declares this box" refusal: the frame fit sees blocks.
  const ruleBodies = styleRuleBodies(html);
  const honoured: LayoutElement[] = [];
  for (const element of elements) {
    if (!marked(element)) continue;
    const why = refusal(element, elements, boxCounts, frameBox, ruleBodies);
    if (why) {
      allowance.refused.push({ label: labelOf(element), reason: why });
      continue;
    }
    honoured.push(element);
    allowance.frameExempt.push(element.style);
  }
  allowance.honoured = honoured.length;

  // A clipping box earns its own exemption only when the marked pictures are the whole of its content:
  // then nothing inside it can be copy, and the warning it would otherwise raise is about a cut the
  // caller has declared, verified and bounded.
  const honouredIndices = new Set(honoured.map((element) => element.index));
  for (const picture of honoured) {
    const clipper = clippingAncestor(picture, elements);
    if (!clipper || !clipsOnlyMarkedPictures(clipper, elements, honouredIndices)) continue;
    if (!allowance.clippers.includes(clipper.style)) allowance.clippers.push(clipper.style);
  }
  return allowance;
}

/** One page's allowance, for a caller that has not already read the page. */
export function analyseClips(
  frames: readonly string[],
  frame: { width: number; height: number },
): ClipAllowance {
  let merged: ClipAllowance = { honoured: 0, refused: [], frameExempt: [], clippers: [] };
  for (const html of frames) merged = mergeAllowances([merged, clipsInPage(readLayout(html), frame, html)]);
  return merged;
}

export function mergeAllowances(list: readonly ClipAllowance[]): ClipAllowance {
  const merged: ClipAllowance = { honoured: 0, refused: [], frameExempt: [], clippers: [] };
  for (const one of list) {
    merged.honoured += one.honoured;
    merged.refused.push(...one.refused);
    merged.frameExempt.push(...one.frameExempt);
    merged.clippers.push(...one.clippers);
  }
  return merged;
}

/**
 * Does this declaration block belong to the element the allowance names?
 *
 * Every property the block states has to agree with what that element resolves to — so a block that
 * declares something the element does not (a colour, a radius, an extra edge) is a different block, and
 * one that states the same values in another order or another spelling is the same one.
 */
export function blockBelongsTo(block: string, signature: Map<string, string>): boolean {
  const stated = declarations(block);
  if (!stated.size) return false;
  for (const [name, value] of stated) if (signature.get(name) !== value) return false;
  return true;
}

export function allowanceCovers(blocks: readonly Map<string, string>[], block: string): boolean {
  return blocks.some((signature) => blockBelongsTo(block, signature));
}
