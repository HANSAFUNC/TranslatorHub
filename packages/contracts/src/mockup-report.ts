/**
 * What is wrong with a sketch, said plainly.
 *
 * A sketch is uploaded by someone who cannot see what the platform made of it, and the failures are
 * quiet: an image referenced by URL becomes a grey box, a page whose colours live in a stylesheet
 * arrives monochrome, four "states" that were copied from each other fill the board with the same
 * picture. None of that is an error — the upload succeeds — so the caller never learns.
 *
 * This reads the finished picture and the markers and reports what a person looking at it would
 * notice, with the one thing a report is worth having for: what to do about it.
 *
 * It reads the *stored* sketch rather than the input, so it works on everything already uploaded, and
 * it describes what a reader sees rather than what the caller meant.
 *
 * There are two readers here, because there are two kinds of screen. `analyzeSketch` judges a picture
 * the platform drew from a description; `analyzeDocument` judges a page the platform is holding as it
 * was sent. Both answer the same question — what will the translator see that the caller did not
 * intend — and neither invents a finding it cannot see in the artefact itself.
 */

import { documentAssets, documentFrameFit, framesAreCopies, markupComponents } from './mockup-document';
import { allowanceCovers, clipsInPage, mergeAllowances, NO_ALLOWANCE } from './mockup-clip';
import { clippersThatCut, frameFill, layoutIssues, readLayout, type LayoutElement, type LayoutIssue } from './mockup-layout';
import { visibleKey, type KeySpellingNote } from './key-spelling';

/**
 * What the caller asserts about the screen it is uploading.
 *
 * The report is the platform's reading of the artefact, and some of what it reports is a fact rather
 * than a defect: a dialog made of text and rounded corners really does have no pictures. `NO_PICTURES`
 * is there to catch artwork that failed to travel, and its advice already told the caller to ignore it
 * in that case — but an ignored finding still counts, so `clean` was unreachable and could not be used
 * as a delivery gate. A declaration is how "ignore this" becomes something a caller can say.
 *
 * Stored with the screen rather than applied at upload, because a page's report is recomputed on every
 * read: the claim has to persist or the finding returns.
 */
export interface MockupExpectations {
  /** The screen has no pictures at all, so their absence is not a defect here. */
  noImages?: boolean;
  /**
   * The screen's colours are the product's own, so a low-contrast pair is a design decision and not a
   * copying mistake.
   *
   * A white label on `#ff7744` is 2.63:1 — below the 3:1 floor, and exactly what the app ships. The
   * report has no way to tell that from a colour that was mistyped, and the caller's own rule is to copy
   * the app's colours exactly, so the two rules deadlock: fidelity says keep the colour, the delivery
   * gate says `clean` needs no warnings. This is the declaration that says which one wins, once, the same
   * way `noImages` does for pictures.
   */
  contrastOk?: boolean;
  /**
   * The screen is genuinely shorter than its frame, so "not much of the frame is painted" is a fact
   * about the app rather than about the replica.
   *
   * Same declaration as `data-sparse="1"` in the markup, offered as an upload parameter for callers
   * whose delivery gate is "no findings at all" and who would rather not touch the page for it.
   */
  shortPage?: boolean;
}

export interface MockupFinding {
  code: FindingCode;
  severity: 'warning' | 'info';
  /** One line naming what is missing, in the reader's words. */
  title: string;
  /** What to do about it, naming the actual field, flag or command. */
  advice: string;
  count?: number;
  /**
   * The things the finding is about, when naming them is cheap and being vague is not.
   *
   * `MISSING_KEYS` is the one that needs it: "1 key is missing" leaves the caller probing the key list
   * one guess at a time, and the names are already in hand.
   */
  keys?: string[];
  /**
   * The misses that are only a difference in how an escape is written — the platform holds the key, the
   * caller spelled it another way.
   *
   * Carried as data beside the sentence that describes it, because a caller acting on this needs the
   * exact characters the platform matched and not a paraphrase of them: the two spellings print the
   * same in a terminal, which is what makes the mistake survive a reading of the key list.
   */
  nearMisses?: KeySpellingNote[];
}

/**
 * Every finding the report can carry.
 *
 * Both a type and a runtime list, because two things have to be checked against it: that each code is
 * reachable (a code nothing emits is a promise the report does not keep) and that the guide explains
 * each one (a code a caller cannot look up is a message it cannot act on). Only the list can be
 * iterated, so the type is derived from it rather than written beside it.
 */
export const FINDING_CODES = [
  'NO_PICTURES',
  'PLACEHOLDER_PICTURES',
  'NO_SOURCE_COLOURS',
  'IDENTICAL_FRAMES',
  'MISSING_KEYS',
  'NO_COMPONENTS',
  // The replica path (`document`): the page is stored as it was sent, so what can go wrong is
  // different — nothing was redrawn, but the page may name assets nobody can resolve, keys that are
  // not in the markup, or scripts that will not run.
  'NO_KEYS',
  'ASSETS_NOT_INLINED',
  'REMOTE_ASSETS',
  'SCRIPTS_NOT_RUN',
  'NO_STYLE',
  'DRAWN_SHAPES',
  'FLOW_LAYOUT',
  'CLIPPED_BOX',
  // Two things a page can be wrong about without any other number changing: text painted the same
  // colour as what is behind it, and two pieces of text in one place. Both are stated in the page —
  // its own `color`, its own boxes — so both are readable without a layout engine.
  'LOW_CONTRAST',
  'TEXT_OVERLAP',
  // Copy that belongs to no key. Everything the platform knows about a screen's words comes from
  // `data-key`, so a line drawn without one is invisible — not in the marker list, not in the editor,
  // not in any translation, while the page still looks finished.
  'TEXT_WITHOUT_KEY',
  // Text that will visibly print a backslash and an `n`: Android strings and hierarchy dumps carry
  // `\n` as two characters, and copying them into `white-space:pre-wrap` shows exactly that.
  'ESCAPED_TEXT',
  // How much of the frame the page draws at all. Reported as a measurement (`info`): a phone-number
  // screen is two lines and a lot of white, and the platform cannot tell that from a page whose list
  // never came along. What it can do is count, name the shape, and take `data-sparse="1"` as an answer.
  'FRAME_UNDERFILLED',
  // The hole rather than the whole frame: a large box with no text, no picture, and nothing painted on
  // top of it — the shape a missing custom view / WebView / list leaves in a hand-built replica.
  'EMPTY_REGION',
  // The frame. A replica is rendered into one fixed phone size per platform, so a page laid out for a
  // different canvas arrives clipped — or, past a whole screen's worth, arrives blank.
  'FRAME_OVERFLOW',
  'CANVAS_MISMATCH',
  // A screen filed under an end the project has no keys for. Not a defect in the screen: the platform
  // does not own the caller's choice of `platform`, and a project may legitimately have screens before
  // it has that end's keys. It is reported because the cost is invisible from where the caller sits —
  // every marker wears a 「Key 在 x，不在 y」 badge, and per-end reads file the screen elsewhere.
  'PLATFORM_HAS_NO_KEYS',
  // A mark the caller wrote that the platform would not honour. Reported rather than dropped: a mark
  // that silently does nothing leaves the caller reading `FRAME_OVERFLOW` with no way to find out why.
  'CLIP_NOT_HONORED',
  // A picture the platform cannot read. An SVG is markup, so a sketch can be inspected element by
  // element; a PNG or JPEG is pixels, and none of the sketch checks can see inside it. Saying which
  // of the two was stored is the difference between "we checked this" and "we stored this".
  'CAPTURED_IMAGE',
] as const;

export type FindingCode = (typeof FINDING_CODES)[number];

export interface MockupReportStats {
  /** Pictures actually drawn: embedded vectors and inline rasters. */
  pictures: number;
  /** Picture slots that came out as our placeholder. */
  placeholders: number;
  /** Distinct colours the page itself contributed (anything outside the platform's palette). */
  sourceColours: number;
  frames: number;
  markers: number;
  missingKeys: number;
  components: number;
  /** Distinct (namespace, key) pairs the markers name. Only counted on the replica path. */
  keys?: number;
  /** Assets carried inside the markup, as `data:` URIs or inline SVG. */
  inlineAssets?: number;
  /** Assets the viewer's browser fetches from the network. */
  remoteAssets?: number;
  /** Assets referenced by a path nothing can resolve — the replica would show a broken image. */
  localAssets?: number;
  /** `<script>` elements. They travel with the page and never run. */
  scripts?: number;
  /**
   * Inline `<svg>` shapes on the replica path — drawn in the markup rather than brought from the
   * project.
   *
   * Counted apart from `pictures` on purpose. A screen whose photos, icons and illustration are all
   * hand-written paths renders as a wireframe, and calling those "pictures" is how such an upload came
   * back with nothing to say about itself.
   */
  shapes?: number;
  /**
   * Elements the page places at a coordinate (`position: absolute` / `fixed`), and elements it leaves to
   * the layout engine (`display: flex` / `grid`).
   *
   * Worth printing because the two together are what makes a replica judgeable at all: a page of
   * coordinates shows a wrong number as overlap or overflow, while a flow-laid page hides it.
   */
  positioned?: number;
  flow?: number;
  /** Boxes with a fixed height and `overflow: hidden`: whatever does not fit them is not in the picture. */
  clipped?: number;
  /**
   * The fixed frame the page is rendered into, and how far its own coordinates run past it.
   *
   * `frameOverflow` counts boxes whose right or bottom edge is outside; `frameRatio` is the worst edge
   * as a multiple of the frame (1 = fits, 2.04 = laid out for a canvas twice as wide). Both are absent
   * for a drawn sketch, whose canvas grows to its content by design.
   */
  frameWidth?: number;
  frameHeight?: number;
  frameOverflow?: number;
  frameRatio?: number;
  /** Boxes the checker could measure, and boxes whose position it could not (see `documentFrameFit`). */
  measuredBoxes?: number;
  unmeasuredBoxes?: number;
  /** The first few unmeasurable boxes, named, so the caller does not have to diff the page to find them. */
  unmeasuredSamples?: { selector: string; missing: string[] }[];
  /**
   * Frames that actually carry markers, alongside `frames` (the frames the platform was sent).
   *
   * Both, because they answer different questions: "did every frame arrive" and "how many of them can a
   * translator click through". Reporting only the second reads as a lost frame and earns a re-upload.
   */
  framesWithMarkers?: number;
  /**
   * Whether the platform read the picture's contents, or only stored them.
   *
   * Absent means read — the platform drew the sketch, or parsed the page. A captured screenshot is
   * bytes the platform never decodes, and `pictures` / `sourceColours` are 0 for every one of them for
   * exactly that reason. Without this flag a reader would take those zeros at face value and set about
   * "fixing" a screen that is a faithful photograph of a working app.
   */
  inspected?: boolean;
}

export interface MockupReport {
  findings: MockupFinding[];
  stats: MockupReportStats;
  /** True when nothing needs saying. */
  /**
   * Nothing to fix: no finding of `warning` severity.
   *
   * `info` findings are the platform saying something it noticed — a script that will not run, assets
   * that live on the network, a page filed under an end this project has no keys for — and none of them
   * is a reason to hold a screen back. They used to count, which made `clean` a gate that a caller could
   * not reach while one of them was true: a project mid-import could never deliver a screen, and the
   * field report that produced this change was exactly that ("clean 不可达，没法当交付闸门用").
   */
  clean: boolean;
}

export interface ReportMarker {
  key: string;
  namespace?: string | null;
  frame?: string | null;
  component?: string | null;
  text?: string | null;
  /** True when the platform has no such key: the marker points at nothing a translator can open. */
  missing?: boolean;
}

/** The fills the renderer uses when the page said nothing — anything else came from the page. */
const PLATFORM_COLOURS = new Set([
  '#ffffff',
  '#09090b',
  '#18181b',
  '#3f3f46',
  '#52525b',
  '#71717a',
  '#a1a1aa',
  '#d4d4d8',
  '#e4e4e7',
  '#f4f4f5',
  '#fafafa',
  '#f5f5f5',
]);

/** The placeholder's diagonal mark, which is how a picture slot that drew nothing looks. */
const PLACEHOLDER_MARK = /opacity="0\.55"/g;

function countMatches(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length;
}

/** Markers pointing at keys the platform does not have are stored, not refused — so they are said, not fixed. */
function missingKeyFinding(missingKeys: readonly string[], nearMisses: readonly KeySpellingNote[] = []): MockupFinding | null {
  if (!missingKeys.length) return null;
  const spelled = nearMisses.length
    ? ' 其中 ' +
      `${nearMisses.length} 条平台里有只差转义写法的同一条 key：\n` +
      nearMisses
        .map((note) => `  · 平台侧 \`${visibleKey(note.existing)}\` —— ${note.difference}（你写的是 \`${visibleKey(note.reported)}\`）`)
        .join('\n') +
      '\n平台比的是 key 的字面内容，不解释转义——data-key 要照平台侧一字不差地写。' +
      '拿不准就先 `search_translation_keys` 看一眼：平台侧是真换行就写真换行，是字面的 `\\`+`n` 就写字面。'
    : '';
  return {
    code: 'MISSING_KEYS',
    severity: 'info',
    count: missingKeys.length,
    keys: [...missingKeys],
    ...(nearMisses.length ? { nearMisses: [...nearMisses] } : {}),
    title: `${missingKeys.length} 个标记指向平台还没有的 Key`,
    advice:
      '标记会存下来，导入语言文件后自动对上；要让它们一开始就对，用 import_translations 把 key 导进来，' +
      '或在 HTML 里给元素加 data-key="checkout.pay" 明确写上是哪条 key。' +
      spelled,
  };
}

function componentFinding(components: number): MockupFinding | null {
  if (components) return null;
  return {
    code: 'NO_COMPONENTS',
    severity: 'info',
    title: '元素没有组件名，图例是空的',
    advice:
      '给组件的根加上名字：JSX 里用组件名（<PrimaryButton>），HTML 里用类名（class="policy-card"）或 ' +
      'data-component="PrimaryButton"。平台会给每个实例编号并在图上标出来，编辑器旁边就能按组件高亮。',
  };
}

/** Two states drawn from the same content are not two states — the board is then copies of one screen. */
function identicalFrameFinding(duplicated: number): MockupFinding | null {
  if (duplicated <= 1) return null;
  return {
    code: 'IDENTICAL_FRAMES',
    severity: 'warning',
    count: duplicated,
    title: `有 ${duplicated} 帧内容完全相同`,
    advice:
      '帧要画的是不同状态：空列表、加载中、校验失败、无权限、禁用……复制出来的几帧只会让画布变宽，' +
      '读的人还要逐个比对。把重复的删掉，或者把每帧真正不同的地方补上。',
  };
}

/** How many markers sit in each frame, keyed by the frame's title. */
function frameSignatures(markers: readonly ReportMarker[]): Map<string, string[]> {
  const signatures = new Map<string, string[]>();
  for (const marker of markers) {
    const frame = marker.frame;
    if (!frame) continue;
    const list = signatures.get(frame) ?? [];
    list.push(`${marker.namespace ?? ''}\u0000${marker.key}\u0000${marker.text ?? ''}`);
    signatures.set(frame, list);
  }
  return signatures;
}

/** Frames whose marker sets are byte-identical to another frame's, counted per frame. */
function duplicatedFrames(markers: readonly ReportMarker[]): number {
  const counts = new Map<string, number>();
  for (const list of frameSignatures(markers).values()) {
    const key = [...list].sort().join('\u0001');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.values()].filter((count) => count > 1).reduce((sum, count) => sum + count, 0);
}

function distinctFrames(markers: readonly ReportMarker[]): string[] {
  return [...new Set(markers.map((marker) => marker.frame).filter((frame): frame is string => Boolean(frame)))];
}

/**
 * Read a finished sketch and say what a reader would notice.
 *
 * Deliberately conservative: every finding here is something the picture itself shows, so the report
 * cannot claim a problem that is not there. Silence is a valid answer.
 */
/**
 * The end a screen was filed under, against the ends the project actually has keys for.
 *
 * Not a defect, and not the platform's call to make: a project can have screens before it has keys for
 * that end, and `platform` is the caller's field. What the caller cannot see from inside its own
 * upload is what the mismatch costs — every marker on the screen wears 「Key 在 web，不在 ios」 in the
 * editor, and the per-end reads (`get_screen_coverage` with `platform`) file the screen under an end its
 * keys are not in. Measured on this platform it is nearly always the wrong `platform` rather than a
 * project mid-import: a mobile web page was uploaded as `ios` because that was the only phone-shaped
 * frame the platform had (see `effectiveFrame`).
 *
 * Info, not warning. Nothing here is broken, and a warning would make the honest sequence — screens
 * first, that end's keys after — impossible to complete without a red mark on every screen.
 */
/** Nothing to fix: see `MockupReport.clean`. */
function isClean(findings: readonly MockupFinding[]): boolean {
  return findings.every((finding) => finding.severity !== 'warning');
}

function platformEndsFinding(platform: string | undefined, projectEnds: readonly string[] | undefined): MockupFinding | null {
  if (!platform || !projectEnds?.length) return null;
  if (projectEnds.includes(platform)) return null;
  const ends = [...projectEnds].sort();
  return {
    code: 'PLATFORM_HAS_NO_KEYS',
    severity: 'info',
    count: ends.length,
    title: `这一页按 ${platform} 传的，但项目里的 key 都在 ${ends.join('、')}：每条标记都会标出这个不一致`,
    advice:
      '不是错误——项目可以先有屏幕、后有某一端的 key——但代价是编辑器里每条标记都会带上「Key 在 ' +
      `${ends[0]}，不在 ${platform}」，按端做的读（get_screen_coverage 的 platform 过滤）也会把这一页算到别的端上。` +
      '这一页其实是 web 的页面（手机宽度的 Web 页面也算 web）就把 platform 传成 web——页面自己声明了画布时按声明渲染，' +
      '不会再因为比平台画框高而被拒；确实是别的端的一屏，就用 import_translations 把那一端的 key 导进来。',
    keys: ends,
  };
}

export function analyzeSketch(input: {
  svg: string;
  /** What the caller asserts about this screen. See `MockupExpectations`. */
  expectations?: MockupExpectations;
  markers: readonly ReportMarker[];
  /** The component numbering the picture carries; empty means the board named no components. */
  legend?: readonly { name: string }[];
  /** The end this screen was filed under, and the ends the project has keys for. See `platformEndsFinding`. */
  platform?: string;
  projectEnds?: readonly string[];
  /**
   * Keys the platform holds that the caller's missing keys differ from only in how an escape is
   * written. See `key-spelling.ts` — the platform never rewrites a key, so the report says what it
   * holds instead.
   */
  nearMisses?: readonly KeySpellingNote[];
}): MockupReport {
  const { svg } = input;
  const findings: MockupFinding[] = [];

  // Pictures: an inline raster draws as `<image href>`, an embedded vector as a nested `<svg x=…>`.
  const pictures = countMatches(svg, /<image\s/g) + countMatches(svg, /<svg x="/g);
  const placeholders = countMatches(svg, PLACEHOLDER_MARK);
  const colours = new Set(
    [...svg.matchAll(/(?:fill|stroke)="(#[0-9a-f]{3,8})"/gi)].map((match) => match[1]!.toLowerCase()),
  );
  const sourceColours = [...colours].filter((colour) => !PLATFORM_COLOURS.has(colour)).length;

  const frames = distinctFrames(input.markers);
  const missingKeys = [...new Set(input.markers.filter((marker) => marker.missing).map((marker) => marker.key))];
  const components = input.legend?.length ?? 0;

  // Placeholders are always a defect — they mean artwork was referenced and did not resolve. Only the
  // bare "there are no pictures here" is something a caller may assert, because only that one can be
  // true of a screen that never had any.
  if (pictures === 0 && (placeholders > 0 || !input.expectations?.noImages)) {
    findings.push({
      code: placeholders ? 'PLACEHOLDER_PICTURES' : 'NO_PICTURES',
      severity: 'warning',
      count: placeholders || undefined,
      title: placeholders
        ? `图里 ${placeholders} 个图片位是空占位框，认不出是什么`
        : '这张图里没有任何图片或图标素材',
      advice:
        '平台不联网取图，所以图要跟载荷一起上来：行内 <svg> 现在会直接画出来（图标、插图最常见的形式）；' +
        '位图要内联成 data: URI；仓库里的图用 localehub mockup --page 生成（会自动内联小图）。' +
        '要像素级还原，就改用 document（整页复刻）：把页面的 HTML 连素材一起传，平台不重画。',
    });
  }

  if (sourceColours === 0) {
    findings.push({
      code: 'NO_SOURCE_COLOURS',
      severity: 'warning',
      title: '颜色全部来自平台默认，看不出是哪个 App',
      advice:
        '页面里没有可读的样式：把颜色所在的那份样式表用 css 字段一起传（:root 变量会解析），' +
        '或者用 theme: {"accent": "品牌色", "background": "页面底色"} 说一次。' +
        '类名写成 Tailwind 的（bg-blue-600 / text-slate-900）或 inline style 都能读到。' +
        '样式在别处、或者还原度要求高时，改传 document（整页复刻）。',
    });
  }

  const copies = duplicatedFrames(input.markers);
  const identical = identicalFrameFinding(copies);
  if (frames.length > 1 && identical) findings.push(identical);

  const missing = missingKeyFinding(missingKeys, input.nearMisses);
  if (missing) findings.push(missing);
  const noComponents = componentFinding(components);
  if (noComponents) findings.push(noComponents);

  const platformEnds = platformEndsFinding(input.platform, input.projectEnds);
  if (platformEnds) findings.push(platformEnds);

  return {
    findings,
    stats: {
      pictures,
      placeholders,
      sourceColours,
      frames: frames.length,
      markers: input.markers.length,
      missingKeys: input.markers.filter((marker) => marker.missing).length,
      components,
    },
    clean: isClean(findings),
  };
}

/**
 * Read a picture the platform does not decode, and say only what is true of it.
 *
 * Three kinds of screen arrive as bytes: a design draft someone exported, a screenshot someone took,
 * and — the one that matters most — a capture of the app actually running on a device, whose element
 * boxes came from the same moment as its pixels. All three are opaque here: `analyzeSketch` reads SVG
 * markup and `analyzeDocument` reads HTML, and neither can read a PNG.
 *
 * So this reports what the markers and the legend say and nothing about the picture's contents. It
 * exists because the alternative was tried and is worse: raster bytes were handed to the sketch
 * analyzer, whose regexes found no `<image>`, no `<svg>` and no colours, and every screenshot came back
 * "no pictures, no colours of its own — looks like a wireframe" with advice to go and build a replica
 * instead. A caller who believed that would redo a screen that was already perfect.
 */
export function analyzeRasterImage(input: {
  mimeType: string;
  /** The image's real size, read from its header — so the count of boxes is anchored to something. */
  width?: number | null;
  height?: number | null;
  markers: readonly ReportMarker[];
  legend?: readonly { name: string }[];
  /**
   * Keys the platform holds that the caller's missing keys differ from only in how an escape is
   * written. See `key-spelling.ts` — the platform never rewrites a key, so the report says what it
   * holds instead.
   */
  nearMisses?: readonly KeySpellingNote[];
}): MockupReport {
  const findings: MockupFinding[] = [];
  const missingKeys = [...new Set(input.markers.filter((marker) => marker.missing).map((marker) => marker.key))];

  const missing = missingKeyFinding(missingKeys, input.nearMisses);
  if (missing) findings.push(missing);

  const size = input.width && input.height ? `${input.width}×${input.height}` : '尺寸未知';
  findings.push({
    code: 'CAPTURED_IMAGE',
    severity: 'info',
    title: `这是一张位图（${size}）：平台存下来直接用，不解析里面的像素`,
    advice:
      '所以「有没有素材、颜色是不是平台的」这些检查对它不成立——真要那些结论，就传 `document`（整页复刻，浏览器渲染）' +
      '或 `ui`（平台自己重画）。这张图的价值在别处：标记框是量出来的真实位置，译者看到的也就是真机上的样子。' +
      '用 `localehub mockup capture --confirm` 从设备直接取，框和像素来自同一时刻。',
  });

  return {
    findings,
    stats: {
      // Zeros, and `inspected: false` to say why: these are not measurements of a picture with nothing
      // in it, they are the absence of a measurement.
      pictures: 0,
      placeholders: 0,
      sourceColours: 0,
      frames: distinctFrames(input.markers).length,
      markers: input.markers.length,
      missingKeys: input.markers.filter((marker) => marker.missing).length,
      components: input.legend?.length ?? 0,
      inspected: false,
    },
    clean: isClean(findings),
  };
}

/**
 * Read a stored page and say what a reader of the replica would notice.
 *
 * A different set of failures from a drawn sketch, because nothing was redrawn: the page is what the
 * caller sent. What can still be wrong is what the *page* needs and did not bring — an asset named by
 * a relative path (nothing resolves it in the viewer's browser), no key attributes to hang markers on,
 * a stylesheet that never arrived, scripts that will not run.
 *
 * The last one is not a defect but a promise: scripts travel with the page and are never executed, so
 * a view whose data comes from a fetch shows what the markup says. The finding exists so that a caller
 * reads it from the platform rather than discovering it in a screenshot.
 */
export function analyzeDocument(input: {
  document: { frames: readonly { title: string; html: string }[] };
  markers: readonly ReportMarker[];
  legend?: readonly { name: string }[];
  /** What the caller asserts about this page. See `MockupExpectations`. */
  expectations?: MockupExpectations;
  /**
   * The frame this page is rendered into. Absent means the caller had no frame to measure against, and
   * then nothing is said about the fit — a finding invented without the frame would be a guess.
   */
  frame?: { width: number; height: number };
  /** The end this page was filed under, and the ends the project has keys for. See `platformEndsFinding`. */
  platform?: string;
  projectEnds?: readonly string[];
  /**
   * Keys the platform holds that the caller's missing keys differ from only in how an escape is
   * written. See `key-spelling.ts` — the platform never rewrites a key, so the report says what it
   * holds instead.
   */
  nearMisses?: readonly KeySpellingNote[];
}): MockupReport {
  const findings: MockupFinding[] = [];
  // One reading of each page, shared by everything below: the clip analysis, the two layout checks,
  // and — through the allowance — the asset counts and the frame fit, which must agree with it about
  // which declaration block belongs to which element.
  const pages = input.document.frames.map((frame) => readLayout(frame.html));
  const allowance = input.frame
    ? mergeAllowances(
        pages.map((elements, at) => clipsInPage(elements, input.frame!, input.document.frames[at]!.html)),
      )
    : NO_ALLOWANCE;
  const assets = documentAssets({ frames: [...input.document.frames] }, allowance);
  const fit = input.frame ? documentFrameFit(input.document, input.frame, allowance) : null;
  const keys = new Set(input.markers.map((marker) => `${marker.namespace ?? ''}\u0000${marker.key}`)).size;
  const missingKeys = [...new Set(input.markers.filter((marker) => marker.missing).map((marker) => marker.key))];
  // Read from the markup, not from the legend. The legend is built out of the *markers*, so a component
  // named on an element that carries no key contributed nothing to it — and the platform then told the
  // caller its elements had no component names while the names were sitting in the markup.
  const components = markupComponents({ frames: [...input.document.frames] });
  const frames = input.document.frames.length;
  const framesWithMarkers = distinctFrames(input.markers).length;

  if (keys === 0) {
    findings.push({
      code: 'NO_KEYS',
      severity: 'warning',
      title: '整页里没有一处 data-key，标记落不到元素上',
      advice:
        '复刻的页面要标出「这句话在哪」，靠的是元素上的 key 属性：给每个要翻译的元素加 data-key="policy.view"' +
        '（或 data-i18n-key）。平台按这些属性在渲染出来的页面上量位置，所以标记一定落在那个元素上；' +
        '一个都没有时，编辑器只能显示页面，指不出任何一条译文的位置。',
    });
  }

  if (assets.local > 0) {
    findings.push({
      code: 'ASSETS_NOT_INLINED',
      severity: 'warning',
      count: assets.local,
      title: `${assets.local} 个素材是相对路径，浏览器取不到（会显示成破图）`,
      advice:
        '页面里 src/href/url() 指向本地文件时，只有调用端读得到那些文件：把它们换成 data: URI 再传' +
        '（localehub mockup --page 会自动内联：<link rel=stylesheet>、<img src>、srcset 与 CSS url()），' +
        '或者换成能公开访问的 https 地址。平台自己不去取图——不会替调用端联网。',
    });
  }

  if (fit && input.frame) {
    const frame = `${input.frame.width}×${input.frame.height}`;
    const overrun = fit.pastRight + fit.pastBottom;
    if (overrun > 0) {
      // The edge that overflowed, not the furthest edge overall: a box sitting inside the frame at
      // its bottom edge would otherwise be reported as the thing that ran over.
      const worst = Math.round(Math.max(fit.pastRight > 0 ? fit.maxRight : 0, fit.pastBottom > 0 ? fit.maxBottom : 0));
      const ratio = fit.ratio >= 1.5 ? `，最远到 ${worst}px（${fit.ratio} 倍）` : '';
      findings.push({
        code: 'FRAME_OVERFLOW',
        severity: 'warning',
        count: overrun,
        title: `${overrun} 处坐标落在 ${frame} 的画框外${ratio}`,
        advice:
          `这一页要画在 ${frame} 的框里：画框由 \`platform\` 决定（复刻的是"一屏"），上传方改不了。` +
          '落到框外的内容在编辑器和图里都不存在。最常见的来源是单位搞混：安卓的布局数值是 dp，' +
          `而同一屏的截图通常是 2× 或 2.625×（${input.frame.width}dp 的屏，2× 截图宽 ` +
          `${input.frame.width * 2}px，1080p 的截图则是 2.625×）——把截图像素当 dp 抄，整页就放大一倍。` +
          `按 ${frame} 重画（见指南 §9 的 S1/S3），或把从截图量的数值先除以截图倍数。`,
      });
    }
    if (fit.declared && (Math.abs(fit.declared.width - input.frame.width) > 1 || Math.abs(fit.declared.height - input.frame.height) > 1)) {
      findings.push({
        code: 'CANVAS_MISMATCH',
        severity: 'warning',
        title: `页面自己声明了 ${fit.declared.width}×${fit.declared.height} 的画布（${fit.declared.selector}），而它在 ${frame} 的框里渲染`,
        advice:
          `把这一页的画布改成 ${frame}——样式里声明画布的那条规则（示例里是 \`${fit.declared.selector}\`）的 ` +
          '`width`/`height`，否则框外的部分谁也看不到：平台按 `platform` 固定画框，不会跟着页面声明的尺寸走。',
      });
    }
  }

  if (assets.pictures === 0 && assets.shapes === 0 && !input.expectations?.noImages) {
    findings.push({
      code: 'NO_PICTURES',
      severity: 'warning',
      title: '这一页里没有任何图片、图标或背景图',
      advice:
        '如果页面上本来有图，说明它们没跟着上来：<img>/background-image 里的地址要能被浏览器解析，' +
        '本地文件请内联成 data: URI。如果页面确实没有图，这条可以忽略。',
    });
  }

  // Artwork the caller drew rather than the project supplied. This is the difference between a replica
  // of the screen and a wireframe of it, and it is invisible in every other number the report prints:
  // the page has style, keys and layout, and looks nothing like the app.
  if (assets.pictures === 0 && assets.shapes > 0) {
    findings.push({
      code: 'DRAWN_SHAPES',
      severity: 'warning',
      count: assets.shapes,
      title: `${assets.shapes} 处图形是手画的形状，这一页一张真素材都没有`,
      advice:
        '手画的形状是示意图，不是那个界面：App 里的头像、照片、插画、图标在工程里都有源文件，把它们内联成 ' +
        'data: URI 一起传（iOS 从 Assets.xcassets / android 从 res/drawable 取；位图用 <img src="data:image/png;base64,…">，' +
        '矢量图标可以直接内联 <svg>…</svg> 但要照抄工程里那份 path，不要自己画一个像的）。' +
        '这一步做完，看图的译者才认得出这是哪个页面。',
    });
  }

  if (assets.styles === 0 && assets.colours === 0) {
    findings.push({
      code: 'NO_STYLE',
      severity: 'warning',
      title: '页面没有带任何样式，渲染出来是浏览器默认的样子',
      advice:
        '整页复刻不会替页面补样式：把样式表一起传（<style> 内联、或 <link rel=stylesheet> 指向的文件内联成 <style>），' +
        '否则配色、圆角、字号全丢，看起来不像那个 App。',
    });
  }

  if (assets.remote > 0) {
    findings.push({
      code: 'REMOTE_ASSETS',
      severity: 'info',
      count: assets.remote,
      title: `${assets.remote} 个素材走的是网络地址，看图的人要能访问那个域名`,
      advice:
        '这些素材由查看页面的浏览器去取（平台不取），所以内网地址、需要登录的地址、已经下线的地址都会是破图。' +
        '要保证任何环境下都一样，就把它们内联成 data: URI。',
    });
  }

  // Arranged by the layout engine rather than by coordinates. This is the difference between a page
  // that can be judged and one that cannot: with everything placed by flow, a wrong number is absorbed
  // into a layout that still looks plausible, so "it does not look like the app" is unanswerable. Place
  // every element at the coordinate the project gives it and the mistakes become visible as overlap,
  // gap and overflow — which is the only way fidelity can be checked at all.
  if (assets.flow > 0 && assets.positioned === 0) {
    findings.push({
      code: 'FLOW_LAYOUT',
      severity: 'warning',
      count: assets.flow,
      title: `${assets.flow} 处用 flex/grid 排版，整页没有一处绝对定位：这是重排，不是那一屏`,
      advice:
        '整页复刻要的是「每个元素在工程给它的坐标上」，不是「让浏览器排得差不多」：字体、字号、行高只要有一点不同，' +
        '流式排版就会把整块挪走，而且错得不明显。按工程里的真实数值写成绝对定位——容器 position:relative，' +
        '每个元素 position:absolute + left/top/width/height（Auto Layout 的 frame、layout_*、Flutter 的 padding ' +
        '都直接给你这些数）。这样排版与字体无关，框重叠、超出屏幕这类错也会直接看出来。' +
        '固定尺寸的屏幕（390×844）本来就该这样写。',
    });
  }

  // The one kind of loss nothing downstream can undo. Every other finding describes something a reader
  // can still see in the picture; this one describes copy that was thrown away before the picture was
  // drawn — a screen arrived with a 844px box hiding its overflow and 1507px of content, and 27 of its 42
  // marked strings were simply gone.
  //
  // Counted from **boxes**, not from declarations. A fixed-height box with `overflow:hidden` is only a
  // loss if something is actually outside it, and on a page that is absolutely positioned (the guide's
  // own rule) that is a question with an exact answer. Two field reports were boxes that declared the
  // clip and cut nothing; the warning now stays quiet for those. A page whose boxes cannot be measured
  // keeps the old, textual count — there the question genuinely needs a layout engine, and the advice
  // says so.
  const exemptClipper = (element: LayoutElement): boolean =>
    element.inlineStyle !== '' && allowanceCovers(allowance.clippers, element.inlineStyle);
  const measuredClipping = pages.reduce((sum, elements) => sum + clippersThatCut(elements, exemptClipper), 0);
  const anyMeasured = pages.some((elements) => elements.some((element) => element.frameBox !== null));
  const clipped = anyMeasured ? measuredClipping : assets.clipped;
  if (clipped > 0) {
    findings.push({
      code: 'CLIPPED_BOX',
      severity: 'warning',
      count: clipped,
      title: `${clipped} 处盒子设了固定高度 + overflow:hidden：排到它外面的内容，图上不存在`,
      advice:
        '这一条比别的重要，因为它丢掉的东西**后面找不回来**——复刻出来的图就是唯一的产物，被裁掉的文案在渲染之前就没了。' +
        '典型的样子：容器写了 `height:844px` + `overflow:hidden`，内容却排到 1500px，于是下半屏的控件和文案全部消失，' +
        '而右侧列表里照样列着它们，看图的人只会觉得「漏了很多文案」。' +
        '**判据是盒子**：这一页里有一个 `overflow:hidden` 的盒子，它某个子元素的盒子越过了它的边——所以这里数的是「真的挡在外面」，' +
        '不是「写了就会裁」。只有全部盒子都量不到时（宽度写成百分比、或者整页流式排版）才按声明计，那要排版引擎，请自己跑 ' +
        '`localehub mockup --page` 生成预览、或把 HTML 在浏览器里打开看一眼。' +
        '改法不变：**内容多高，盒子就多高**（`height` 跟着内容，或写实际内容高度），不要用 `overflow:hidden` 收口；' +
        '确实需要滚动的一屏，把下面的内容作为另一帧传。',
    });
  }

  // What the page states about itself, read back the way a browser nests it: text painted the same
  // colour as what is behind it, and two pieces of text in one place. A replica came back `clean: true`
  // with its data panel painted white-on-white, three rows of numbers pushed into the margins and a
  // button drawn in the project's colours nowhere — none of which changes a single number the report
  // already printed, and all of which is written down in the markup.
  const layout: LayoutIssue[] = [];
  for (const elements of pages) layout.push(...layoutIssues(elements, input.frame));

  // How full the frames are, as a percentage — the number behind `FRAME_UNDERFILLED`, kept in the stats
  // as well so a reader of the report can see it without parsing the finding. The thinnest frame is the
  // one worth knowing about on a board of several: one fragment among four states is still a fragment.
  const filled = input.frame
    ? Math.min(...pages.map((elements) => Math.round(frameFill(elements, input.frame!).filled * 100)))
    : null;

  const contrast = layout.find((issue) => issue.code === 'LOW_CONTRAST');
  // Declared as the product's own colours (see `MockupExpectations.contrastOk`): nothing to report,
  // and nothing to silence for the rest of the page — the declaration is about this screen.
  if (contrast && !input.expectations?.contrastOk) {
    findings.push({
      code: 'LOW_CONTRAST',
      severity: 'warning',
      count: contrast.count,
      title: `${contrast.count} 处文字和它背后的颜色几乎同色（最低 ${contrast.worst}:1），在图上等于看不见`,
      advice:
        '文字颜色（没写就是浏览器默认的黑）与最近一层背景色（没写就是画布的白色）的对比度低于 3:1，' +
        '这一处在复刻图上读不出来（白字白底是 1:1）。最常见的来源是工程里它压在一张图上，而那张图没跟着上来' +
        '（见 `NO_PICTURES` / `ASSETS_NOT_INLINED`）——把素材内联成 `data:` URI，或把 `color` 改成工程里的真实取值，' +
        '再传一次。压在图上、图也在的位置不算对比度：平台看不出图里是什么颜色，不猜。' +
        '样本括号里是平台读到的底色：`画布白底` 表示这段字没有任何可读的底色盖住——通常正是该有的背景图/卡片图没画出来' +
        '（复刻缺陷，先查 `NO_PICTURES` / `ASSETS_NOT_INLINED`）；是具体的 `#rrggbb` 则是页面自己写下的真实底色。' +
        '如果颜色与工程**完全一致**、这对比度就是产品本来的设计（例如品牌橙底上的白字），按处放行：' +
        '在那一处文字元素（或它的容器）上写 `data-contrast-ok="1"`，只跳过这一处；整页都是设计色时再传 ' +
        '`expect_no_contrast: true`（只影响 LOW_CONTRAST，`clean` 不会被它挡住）。',
      keys: contrast.samples.slice(0, 3),
    });
  }

  const overlap = layout.find((issue) => issue.code === 'TEXT_OVERLAP');
  if (overlap) {
    findings.push({
      code: 'TEXT_OVERLAP',
      severity: 'warning',
      count: overlap.count,
      title: `${overlap.count} 处文字盒子互相重叠（${overlap.samples[0]}），复刻出来两块字会叠在一起`,
      advice:
        '两个都带文字的盒子占了同一块位置（交付标准 S6）：多半是 `left`/`top` 写错了，或者宽度写小了把文字挤到旁边——' +
        '按工程里的 frame 核对这两个盒子的四个数，重画一次。如果这里本来就是叠着的（角标、浮层），' +
        '给压在**上面**的那个元素写 `z-index`，这条就不会再报。',
      keys: overlap.samples.slice(0, 3),
    });
  }

  // A mark the platform would not honour. It is not a defect in the page — it is a defect in the
  // *claim*: saying "the app cuts this" and then leaving the coordinates out, or marking a box that
  // holds copy, reads as unmarked everywhere below, and the caller would otherwise only see the
  // refusal the mark was meant to answer.
  if (allowance.refused.length) {
    const first = allowance.refused[0]!;
    findings.push({
      code: 'CLIP_NOT_HONORED',
      severity: 'warning',
      count: allowance.refused.length,
      title: `${allowance.refused.length} 处 data-clipped-by-parent 没有生效（${first.label}），这一页按没标记读`,
      advice:
        '这个标记只在平台能自己核实的时候生效：写在**那块被裁的图**身上（`<img>` / `<image>` / `<svg>`），' +
        '图要有只属于它自己的一条盒子、收口的容器要内联 `overflow:hidden` 与四条边（都写在元素自己的 `style` 上，' +
        '写在共用类规则里会连带豁免别的盒子），容器要真的裁到它、裁完可见的那一块要在画框之内，' +
        '而且这一块里不能带文字（被裁掉的文案后面找不回来，平台不会因为一个标记放过它）。写法见指南 §9。' +
        '不生效时这一页按没标记读，越界的坐标照旧会被拒（`FRAME_OVERFLOW`）。每一条没生效的原因：\n' +
        allowance.refused
          .slice(0, 3)
          .map((entry) => `· ${entry.label}：${entry.reason}`)
          .join('\n'),
    });
  }

  // Silence when the page carries no keys at all: `NO_KEYS` already says the one thing that matters
  // there, and listing every line of copy underneath it would bury that message.
  const unkeyed = layout.find((issue) => issue.code === 'TEXT_WITHOUT_KEY');
  if (unkeyed && keys > 0) {
    findings.push({
      code: 'TEXT_WITHOUT_KEY',
      severity: 'warning',
      count: unkeyed.count,
      title: `${unkeyed.count} 处看起来是文案、却没有 data-key：编辑器里指不到它们`,
      advice:
        '整页复刻靠元素上的 `data-key`（或 `data-i18n-key`）把译文挂到界面上：**没有 key 的文字平台看不见**——' +
        '它不在标记列表里、不在编辑器里、也不会进翻译，而这一页看起来仍然是完整的。给这些文字所在的元素写上工程里的真实 key（§9 S7）；' +
        '确实是数字、日期、`3/5`、`—` 这类不该翻译的东西，在那个元素上写 `data-not-copy="1"`（整棵子树都算），平台就不再问。' +
        '这条报的是**候选**：判据是「看起来像文案」，拿不准的宁可报出来让你决定一次。',
      keys: unkeyed.samples.slice(0, 3),
    });
  }

  const escapedText = layout.find((issue) => issue.code === 'ESCAPED_TEXT');
  if (escapedText) {
    findings.push({
      code: 'ESCAPED_TEXT',
      severity: 'warning',
      count: escapedText.count,
      title: `${escapedText.count} 处文字里有字面的 \\n / \\t：画出来是反斜杠加字母，不是换行`,
      advice:
        '安卓 strings.xml、层级 dump 里的换行写的是 `\\n` 两个字符；抄进 HTML 后没有变成真正的换行，' +
        '`white-space:pre-wrap` 会把这两个字符原样画出来（把文本拆成两个元素，或用真正的换行 + `white-space:pre-line`）。' +
        '确实要展示这两个字符（教程类页面）就在那个元素上写 `data-literal-text="1"`。',
      keys: escapedText.samples.slice(0, 3),
    });
  }

  // How much of the frame the page drew. The field round: a third of one project's 238 Android replicas
  // drew a 44px system bar and nothing else — the caller's generator wrote 「（列表，见工程 layout）」 in
  // place of the list — and every check above passed, because a question about the parts that *are*
  // there cannot notice the parts that are not. Information, not a verdict: a thin screen is often
  // correct, so this says what it counted and leaves the judgement to the reader.
  const underfilled = layout.find((issue) => issue.code === 'FRAME_UNDERFILLED');
  // Declared as a page that is short by design (see `MockupExpectations.shortPage`) — the same answer
  // as `data-sparse="1"`, stated once for the upload instead of in the markup.
  if (underfilled && !input.expectations?.shortPage) {
    findings.push({
      code: 'FRAME_UNDERFILLED',
      severity: 'info',
      count: underfilled.count,
      title: `这一页只画了画框的一小块（${underfilled.samples[0]}），编辑器里看到的就是这一小块`,
      advice:
        '这一屏的画框是平台按端定死的，页面里画了多少，译者就只看到多少。' +
        '常见的原因是这一屏只画了系统栏/标题栏，或者只画了一个弹窗，底下的内容没有跟着上来——' +
        '整页复刻要的是这一屏**完整的样子**（弹窗类页面连背后的内容一起画，或按 §10⑥ 把状态拆成多帧）。' +
        '如果这一屏本来就长这样（纯提示页、启动页、只有一个输入框的页面），' +
        '在页面根元素上写 `data-sparse="1"` 说一声，这条就不再出现；也可以上传时传 `expect_short_page: true`（同一件事）。' +
        '这条是 **info**，本来就不挡 `clean`；只有把「findings 为空」当交付口径时，才需要用它消掉。' +
        '数字是平台按页面自己写的盒子算的：只统计有文字/有图/有底色的元素，整屏那层纯色底不算，' +
        '所以「画了多少」按的是内容，不是背景。',
      keys: underfilled.samples.slice(0, 3),
    });
  }

  const emptyRegion = layout.find((issue) => issue.code === 'EMPTY_REGION');
  if (emptyRegion) {
    findings.push({
      code: 'EMPTY_REGION',
      severity: 'warning',
      count: emptyRegion.count,
      title: `${emptyRegion.count} 块大面积空白：盒子里没有文字/图片，页面上也没有内容画在上面`,
      advice:
        '这一块占了画框的 15% 以上，里面却什么都没有——多半是自定义 View / WebView / 视频 / 列表没有画出来，' +
        '或者正文被一个空 div 代替了。把这一块的内容逐元素画出来；画不出来的（视频面、地图、Canvas 自绘），' +
        '从真机或设计稿截图里按真实 bounds 裁下这一块，作为 `data:` 图片放进去（`<img>` 或 background-image），' +
        '不要留空、也不要用灰色占位。确实是装饰性留白时，在这个盒子上写 `data-decorative="1"`。',
      keys: emptyRegion.samples.slice(0, 3),
    });
  }

  if (assets.scripts > 0) {
    findings.push({
      code: 'SCRIPTS_NOT_RUN',
      severity: 'info',
      count: assets.scripts,
      title: `${assets.scripts} 段脚本不会执行：复刻的是外观，不是行为`,
      advice:
        '沙箱里不跑脚本，所以由接口填的数据（列表、金额、"加载中"）不会出现——这正是「动态数据除外」。' +
        '要让某个状态有内容，就把那个状态写成独立的 frame，用静态标记把内容写进去。',
    });
  }

  const identical = identicalFrameFinding(framesAreCopies({ frames: [...input.document.frames] }));
  if (frames > 1 && identical) findings.push(identical);

  const missing = missingKeyFinding(missingKeys, input.nearMisses);
  if (missing) findings.push(missing);
  const noComponents = componentFinding(components);
  if (noComponents) findings.push(noComponents);

  const platformEnds = platformEndsFinding(input.platform, input.projectEnds);
  if (platformEnds) findings.push(platformEnds);

  return {
    findings,
    stats: {
      pictures: assets.pictures,
      placeholders: 0,
      sourceColours: assets.colours,
      frames,
      framesWithMarkers,
      markers: input.markers.length,
      missingKeys: input.markers.filter((marker) => marker.missing).length,
      components,
      keys,
      inlineAssets: assets.inline,
      remoteAssets: assets.remote,
      localAssets: assets.local,
      scripts: assets.scripts,
      shapes: assets.shapes,
      positioned: assets.positioned,
      flow: assets.flow,
      clipped,
      ...(fit && input.frame
        ? {
            frameWidth: input.frame.width,
            frameHeight: input.frame.height,
            frameOverflow: fit.pastRight + fit.pastBottom,
            frameRatio: fit.ratio,
            measuredBoxes: fit.measured,
            unmeasuredBoxes: fit.unmeasured,
            unmeasuredSamples: fit.unmeasuredSamples,
            filled,
          }
        : {}),
    },
    clean: isClean(findings),
  };
}
