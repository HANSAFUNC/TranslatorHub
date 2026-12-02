import { describe, expect, it } from 'vitest';
import { frameFill, layoutIssues, parseColour, readLayout } from '../mockup-layout';

/**
 * The replica path's geometric checks, tested where they live.
 *
 * All of them read a page the way a browser nests it — not the way the marker reader does — because the
 * questions are about what a browser paints: which box is on top of which, what colour is behind the
 * text, and how much of the frame the page drew at all. The page below is deliberately written the way the guide tells callers to write one:
 * every element absolutely positioned with four px numbers.
 */
function page(body: string, style = ''): string {
  return `<!doctype html><html><head>${style ? `<style>${style}</style>` : ''}</head><body>${body}</body></html>`;
}

function box(left: number, top: number, width: number, height: number, extra = ''): string {
  return `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;${extra}`;
}

/**
 * The contrast and overlap verdict, without the checks the fixture is not about.
 *
 * Most fixtures below are bare pages: text with no `data-key`, and a few boxes in a mostly empty frame —
 * which is exactly what `TEXT_WITHOUT_KEY` and `FRAME_UNDERFILLED` are for, and not what those tests are
 * asking about. Each of the two has its own describe block at the bottom.
 */
const geometric = (issues: readonly { code: string }[]) =>
  issues.filter((issue) => issue.code !== 'TEXT_WITHOUT_KEY' && issue.code !== 'FRAME_UNDERFILLED');

describe('readLayout', () => {
  it('resolves an inline box, a colour and the text of an element', () => {
    const elements = readLayout(page(`<div style="${box(0, 0, 100, 20, 'color:#123456;')}">你好</div>`));
    const div = elements.find((element) => element.tag === 'div')!;
    expect(div.box).toEqual({ left: 0, top: 0, width: 100, height: 20 });
    expect(div.color).toBe('#123456');
    expect(div.text).toBe('你好');
  });

  it('resolves a class rule and lets the inline style win', () => {
    const elements = readLayout(
      page(
        `<div class="card" style="left:9px">卡片</div>`,
        `.card{position:absolute;left:0px;top:0px;width:300px;height:80px;background-color:white}`,
      ),
    );
    const div = elements.find((element) => element.tag === 'div')!;
    expect(div.box).toEqual({ left: 9, top: 0, width: 300, height: 80 });
    expect(div.background).toBe('#ffffff');
  });

  it('lets the more specific rule win, whatever order the rules were written in', () => {
    const elements = readLayout(
      page(
        `<div class="card" id="main">卡片</div>`,
        // The tag rule is written last and would win if source order alone decided.
        `.card{position:absolute;left:1px;top:0px;width:10px;height:10px}#main{left:2px}div{left:3px}`,
      ),
    );
    expect(elements.find((element) => element.tag === 'div')!.box?.left).toBe(2);
  });

  it('resolves a descendant selector', () => {
    const elements = readLayout(
      page(`<div class="card"><span class="title">标题</span></div>`, `.card .title{position:absolute;left:4px;top:6px;width:90px;height:18px}`),
    );
    const span = elements.find((element) => element.tag === 'span')!;
    expect(span.box).toEqual({ left: 4, top: 6, width: 90, height: 18 });
  });

  it('nests a self-closing non-void tag the way a browser does, not the way JSX does', () => {
    // `<div/>` is a common JSX habit. A browser ignores the slash and nests what follows.
    const elements = readLayout(page(`<div style="${box(0, 0, 50, 50)}"/><span>后面的字</span></div>`));
    const div = elements.find((element) => element.tag === 'div')!;
    const span = elements.find((element) => element.tag === 'span')!;
    expect(span.parent).toBe(div.index);
    // The text node is inside the span, so it is the span's own text and the div's deep text — the
    // shape a browser gives this markup, not the flat one a JSX reading would.
    expect(div.text).toBe('');
    expect(div.deepText).toBe('后面的字');
  });

  it('does not read a comment, a style block or a script as text', () => {
    const elements = readLayout(
      page(`<!-- 注释 --><style>.x{color:red}</style><script>var a=1</script><p style="${box(0, 0, 10, 10)}">字</p>`),
    );
    expect(elements.find((element) => element.tag === 'p')!.text).toBe('字');
    for (const tag of ['style', 'script']) {
      expect(elements.find((element) => element.tag === tag)!.text).toBe('');
    }
  });
});

describe('low contrast', () => {
  it('reports white text on a white box', () => {
    const issues = layoutIssues(
      readLayout(page(`<div style="${box(0, 0, 200, 40, 'background-color:#ffffff;')}"><span style="color:#fff">白字</span></div>`)),
    );
    const issue = issues.find((entry) => entry.code === 'LOW_CONTRAST')!;
    expect(issue.count).toBe(1);
    expect(issue.worst).toBeCloseTo(1, 5);
  });

  it('uses the inherited colour and the nearest declared background', () => {
    const low = layoutIssues(
      readLayout(page(`<div style="${box(0, 0, 200, 40, 'background-color:#f2f2f2;color:#f4f4f4;')}"><span>灰字</span></div>`)),
    );
    expect(low.map((issue) => issue.code)).toContain('LOW_CONTRAST');
    const fine = layoutIssues(
      readLayout(page(`<div style="${box(0, 0, 200, 40, 'background-color:#222222;color:#f4f4f4;')}"><span>浅字</span></div>`)),
    );
    expect(geometric(fine)).toEqual([]);
  });

  it('says what the words sit on, and lets one spot be declared design', () => {
    // One page, two hits: white on the product's own orange tag (design) and white on the canvas (no
    // background arrived). The per-element declaration clears the first without hiding the second.
    const issues = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 200, 40, 'background-color:#ff7744;')}"><span data-contrast-ok="1" style="color:#ffffff">设计色</span></div>` +
            `<span style="${box(0, 60, 200, 20, 'color:#fdfdfd;')}">画布上的白字</span>`,
        ),
      ),
    );
    const issue = issues.find((entry) => entry.code === 'LOW_CONTRAST')!;
    expect(issue.count).toBe(1);
    expect(issue.samples[0]).toContain('背景 画布白底');
    // Without the declaration the orange pair is reported too, with the colour it was measured against.
    const declared = layoutIssues(
      readLayout(
        page(`<div style="${box(0, 0, 200, 40, 'background-color:#ff7744;')}"><span style="color:#ffffff">白字</span></div>`),
      ),
    );
    expect(declared.find((entry) => entry.code === 'LOW_CONTRAST')!.samples[0]).toContain('背景 #ff7744');
  });

  it('treats an undeclared background as the white canvas a browser paints', () => {
    const issues = layoutIssues(readLayout(page(`<span style="${box(0, 0, 80, 18, 'color:#fdfdfd;')}">几乎白的字</span>`)));
    expect(issues.map((issue) => issue.code)).toContain('LOW_CONTRAST');
  });

  it('stays quiet when a picture sits between the text and the colour behind it', () => {
    // The app's case: white text on a card whose background is a picture. The platform cannot know
    // what colour that picture is, and a guess here would be a finding about the checker.
    const issues = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 200, 90, 'background-color:#ffffff;')}">` +
            `<img src="data:image/png;base64,AAAA" style="${box(0, 0, 200, 90)}">` +
            `<span style="${box(20, 30, 80, 20, 'color:#ffffff;')}">白字</span></div>`,
        ),
      ),
    );
    expect(geometric(issues)).toEqual([]);
  });

  it('stays quiet about a picture sized by its HTML attributes, which is how a cut-out is written', () => {
    // The field case: a card's cut-out is `<img src="data:…" width="358" height="138">` — the numbers
    // in the *attributes*, not in a style. A browser honours those as presentational hints, so the
    // picture covers the text and the contrast check has nothing it can read; reading only CSS left
    // the picture with no box, so `1200/2000` was compared against the page's own background and a
    // finished frame came back with three findings about colours it cannot see.
    const issues = layoutIssues(
      readLayout(
        page(
          `<img src="data:image/png;base64,AAAA" width="358" height="138" style="position:absolute;left:16px;top:100px">` +
            `<div style="position:absolute;left:20px;top:118px;width:90px;height:16px;color:#FF7744">1200/2000</div>`,
        ),
      ),
    );
    expect(geometric(issues)).toEqual([]);
  });

  it('reads the attributes only where a browser honours them, and only bare numbers', () => {
    // A `<div width="200">` is markup a browser ignores, so reading it would put a box where nothing
    // is painted — and a size that is not a number (`width="50%"`) is one this reader cannot work out.
    const ignored = layoutIssues(
      readLayout(
        page(
          `<div width="200" height="40" style="position:absolute;left:0;top:0"></div>` +
            `<span style="${box(0, 0, 80, 18, 'color:#fdfdfd;')}">几乎白的字</span>`,
        ),
      ),
    );
    expect(ignored.map((issue) => issue.code)).toContain('LOW_CONTRAST');

    const percent = layoutIssues(
      readLayout(
        page(
          `<img src="data:image/png;base64,AAAA" width="50%" height="100%" style="position:absolute;left:0;top:0">` +
            `<span style="${box(0, 0, 80, 18, 'color:#fdfdfd;')}">几乎白的字</span>`,
        ),
      ),
    );
    expect(percent.map((issue) => issue.code)).toContain('LOW_CONTRAST');
  });

  it('lets the CSS size win over the attribute, which is what a browser does with both', () => {
    // `width` CSS beats the `width` attribute, so a picture whose style says 40×40 covers nothing.
    const issues = layoutIssues(
      readLayout(
        page(
          `<img src="data:image/png;base64,AAAA" width="200" height="90" style="${box(0, 0, 40, 40)}">` +
            `<span style="${box(0, 0, 80, 18, 'color:#fdfdfd;')}">几乎白的字</span>`,
        ),
      ),
    );
    expect(issues.map((issue) => issue.code)).toContain('LOW_CONTRAST');
  });

  it('says nothing about text that is not shown', () => {
    const issues = layoutIssues(
      readLayout(page(`<div style="${box(0, 0, 200, 40, 'background-color:#ffffff;display:none;')}"><span style="color:#fff">白字</span></div>`)),
    );
    expect(issues).toEqual([]);
  });
});

describe('holes and escaped text', () => {
  const frame = { width: 390, height: 844 };

  it('reports text that would print a backslash and an n, and honours the literal declaration', () => {
    // Android strings and hierarchy dumps carry \\n as two characters; copied into pre-wrap HTML the
    // reader shows exactly that instead of a line break.
    const issues = layoutIssues(
      readLayout(page(`<span style="${box(10, 10, 200, 20, 'color:#111;')}">第一行\\n第二行</span>`)),
    );
    expect(issues.find((issue) => issue.code === 'ESCAPED_TEXT')?.count).toBe(1);
    const literal = layoutIssues(
      readLayout(page(`<span data-literal-text="1" style="${box(10, 10, 200, 20, 'color:#111;')}">第一行\\n第二行</span>`)),
    );
    expect(literal.map((issue) => issue.code)).not.toContain('ESCAPED_TEXT');
  });

  it('leaves Windows paths alone', () => {
    const issues = layoutIssues(
      readLayout(page(`<span style="${box(10, 10, 200, 20, 'color:#111;')}">C:\\temp\\new</span>`)),
    );
    expect(issues.map((issue) => issue.code)).not.toContain('ESCAPED_TEXT');
  });

  it('reports a large box with nothing in it, unless something is painted over it or it is declared decorative', () => {
    const empty = layoutIssues(
      readLayout(page(`<div style="${box(0, 0, 390, 844, 'background:#edf0f5;')}"></div>`)),
      frame,
    );
    expect(empty.find((issue) => issue.code === 'EMPTY_REGION')?.count).toBe(1);
    // A background sibling with words on top is the ordinary layer pattern, not a hole.
    const withText = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 390, 844, 'background:#edf0f5;')}"></div>` +
            `<span style="${box(20, 100, 200, 20, 'color:#111;')}">有内容</span>`,
        ),
      ),
      frame,
    );
    expect(withText.map((issue) => issue.code)).not.toContain('EMPTY_REGION');
    const decorative = layoutIssues(
      readLayout(page(`<div data-decorative="1" style="${box(0, 0, 390, 844, 'background:#edf0f5;')}"></div>`)),
      frame,
    );
    expect(decorative.map((issue) => issue.code)).not.toContain('EMPTY_REGION');
  });
});

describe('text overlap', () => {
  it('reports two text boxes that share a place', () => {
    const issues = layoutIssues(
      readLayout(
        page(
          `<span style="${box(10, 10, 100, 20, 'color:#111;')}">结业考试</span>` +
            `<span style="${box(40, 14, 100, 20, 'color:#111;')}">课程进度</span>`,
        ),
      ),
    );
    const issue = issues.find((entry) => entry.code === 'TEXT_OVERLAP')!;
    expect(issue.count).toBe(1);
    expect(issue.samples[0]).toContain('结业考试');
  });

  it('says nothing about words an opaque layer painted after them hides', () => {
    // A modal sheet covers the page behind it; the words behind are not what the reader sees, so the
    // two texts underneath are not an overlap on this page any more.
    const behind =
      `<span style="${box(10, 10, 100, 20, 'color:#111;')}">结业考试</span>` +
      `<span style="${box(40, 14, 100, 20, 'color:#111;')}">课程进度</span>`;
    const sheet = `<div style="${box(0, 0, 390, 844, 'background-color:#222222;')}"></div>`;
    const covered = layoutIssues(readLayout(page(behind + sheet)));
    expect(covered.map((issue) => issue.code)).not.toContain('TEXT_OVERLAP');
    // Same two boxes with nothing over them: a real overlap.
    const exposed = layoutIssues(readLayout(page(behind)));
    expect(exposed.map((issue) => issue.code)).toContain('TEXT_OVERLAP');
  });

  it('ignores a box that contains the other, and a box that merely touches it', () => {
    const nested = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 200, 60, 'color:#111;')}">外面的字<span style="${box(4, 4, 40, 16, 'color:#111;')}">里面的字</span></div>`,
        ),
      ),
    );
    expect(geometric(nested)).toEqual([]);
    const touching = layoutIssues(
      readLayout(
        page(
          `<span style="${box(0, 0, 100, 20, 'color:#111;')}">甲</span>` +
            `<span style="${box(99, 19, 100, 20, 'color:#111;')}">乙</span>`,
        ),
      ),
    );
    expect(geometric(touching)).toEqual([]);
  });

  it('accepts an overlap the page declares with z-index', () => {
    const issues = layoutIssues(
      readLayout(
        page(
          `<span style="${box(10, 10, 100, 20, 'color:#111;')}">角标</span>` +
            `<span style="${box(60, 14, 100, 20, 'color:#111;z-index:2;')}">标题</span>`,
        ),
      ),
    );
    expect(geometric(issues)).toEqual([]);
  });

  it('ignores boxes with no text, and text that is not shown', () => {
    const issues = layoutIssues(
      readLayout(
        page(
          `<div style="${box(10, 10, 100, 20, 'background-color:#eee;')}"></div>` +
            `<span style="${box(60, 14, 100, 20, 'color:#111;')}">字</span>`,
        ),
      ),
    );
    expect(issues).toEqual([]);
  });
});

/**
 * The reading itself, on the inputs a review found it getting wrong.
 *
 * Each of these was reproduced against the code first. The rule the reader is held to is the one the
 * whole file exists for: it has to agree with the browser that renders the page, and a check that
 * guesses is a finding about the checker.
 */
describe('reading a page the way a browser reads it', () => {
  it('resolves a child selector, a formatter-wrapped selector list, and a comment before them', () => {
    const elements = readLayout(
      page(
        `<div class="card"><span class="panel">字</span></div>`,
        `/* 深色底 */\n.card > .panel,\n.title {\n  background-color: #111111;\n}`,
      ),
    );
    expect(elements.find((element) => element.tag === 'span')!.background).toBe('#111111');
  });

  it('does not report white on a dark panel reached by a child selector', () => {
    const issues = layoutIssues(
      readLayout(
        page(
          `<div class="card"><span class="panel" style="${box(0, 0, 120, 20, 'color:#ffffff;')}">白字在深色面板上</span></div>`,
          `.card > .panel{background-color:#111111}`,
        ),
      ),
    );
    expect(geometric(issues)).toEqual([]);
  });

  it('reads a colour that a rule marks important, and one written as percentages', () => {
    const issues = layoutIssues(
      readLayout(
        page(
          `<div class="panel" style="${box(0, 0, 200, 40, 'background-color:#ffffff;')}"><span>白字</span></div>`,
          `.panel span{color:#ffffff !important}`,
        ),
      ),
    );
    expect(issues.map((issue) => issue.code)).toContain('LOW_CONTRAST');
    expect(parseColour('rgb(100%, 100%, 100%)')).toBe('#ffffff');
  });

  it('places a child at its containing block, not at the frame', () => {
    // The guide asks for `position:relative` containers, so two cards each holding a `left:16px` child
    // are 200px apart on screen; comparing declared numbers called them overlapping.
    const issues = layoutIssues(
      readLayout(
        page(
          `<div style="position:relative;left:0px;top:0px;width:200px;height:60px">` +
            `<span style="${box(16, 10, 100, 20, 'color:#111;')}">张三的课程</span></div>` +
            `<div style="position:relative;left:200px;top:0px;width:200px;height:60px">` +
            `<span style="${box(16, 10, 100, 20, 'color:#111;')}">李四的课程</span></div>`,
        ),
      ),
    );
    expect(geometric(issues)).toEqual([]);
  });

  it('reads `</ div>` and a bare `<` as the text a browser paints', () => {
    const elements = readLayout(page(`<p style="${box(0, 0, 200, 20)}">小于 < 5 分钟</ span>的字</p>`));
    expect(elements.find((element) => element.tag === 'p')!.deepText).toContain('小于 < 5 分钟');
    expect(elements.find((element) => element.tag === 'p')!.deepText).toContain('的字');
  });

  it('takes the `hidden` attribute as the same statement as display:none', () => {
    const issues = layoutIssues(
      readLayout(
        page(
          `<span hidden style="${box(10, 10, 100, 20, 'color:#111;')}">隐藏的标题</span>` +
            `<span style="${box(60, 14, 100, 20, 'color:#111;')}">可见的字</span>`,
        ),
      ),
    );
    expect(geometric(issues)).toEqual([]);
  });

  it('counts every overlapping pair but keeps only the three worst', () => {
    // All forty in one place, so every pair really does collide — the count is what the finding is
    // about, and the samples are only ever the three worst.
    const rows = Array.from({ length: 40 }, (_, at) => `<span style="${box(10, 10, 200, 20, 'color:#111;')}">第${at}块文字</span>`).join('');
    const issue = layoutIssues(readLayout(page(rows))).find((entry) => entry.code === 'TEXT_OVERLAP')!;
    expect(issue.count).toBe((40 * 39) / 2);
    expect(issue.samples).toHaveLength(3);
  });

  it('says nothing at all about a page too big to be a screen', () => {
    // Both checks compare boxes in pairs, and an upload is a stranger's page: past the cap the work is
    // unbounded, inside the transaction that expires after five seconds.
    const rows = Array.from(
      { length: 4100 },
      (_, at) =>
        `<div style="${box(at % 390, at % 844, 100, 20, 'color:#ffffff;background-color:#ffffff;')}">第 ${at} 行</div>`,
    ).join('');
    expect(layoutIssues(readLayout(page(rows)))).toEqual([]);
  });
});

/**
 * The four shapes a real Agent reported, each now a test.
 *
 * All four came in through the platform's own feedback loop (STATUS §1.86) against the first version of
 * these checks, and each is a way the check was wrong about a page that was written correctly.
 */
describe('what a reported page taught the two checks', () => {
  it('does not call a left-aligned title and a right-aligned value an overlap', () => {
    // 一行「标题（左对齐、盒宽 240）+ 值（右对齐、盒宽 337）」：两个盒子几何上完全重叠，文字却各站一边。
    const issues = layoutIssues(
      readLayout(
        page(
          `<span style="${box(0, 0, 240, 20, 'color:#111;')}">手机号</span>` +
            `<span style="${box(0, 0, 337, 20, 'color:#111;text-align:right;')}">138****8888</span>`,
        ),
      ),
    );
    expect(geometric(issues)).toEqual([]);
  });

  it('still reports two pieces of text written into the same place', () => {
    const issues = layoutIssues(
      readLayout(
        page(
          `<span style="${box(0, 0, 240, 20, 'color:#111;')}">手机号加注</span>` +
            `<span style="${box(6, 2, 240, 20, 'color:#111;')}">138****8888</span>`,
        ),
      ),
    );
    expect(issues.map((issue) => issue.code)).toContain('TEXT_OVERLAP');
  });

  it('finds the background when it is a sibling painted before the words', () => {
    // 底色画成兄弟节点（DOM 顺序在前）：白字压在深色面板上是对的，只有面板是白的才是错的。
    const onDark = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 200, 40, 'background-color:#111111;')}"></div>` +
            `<span style="${box(0, 12, 200, 20, 'color:#ffffff;')}">白字在深色面板上</span>`,
        ),
      ),
    );
    expect(geometric(onDark)).toEqual([]);
    const onWhite = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 200, 40, 'background-color:#ffffff;')}"></div>` +
            `<span style="${box(0, 12, 200, 20, 'color:#ffffff;')}">白字在白面板上</span>`,
        ),
      ),
    );
    expect(onWhite.map((issue) => issue.code)).toContain('LOW_CONTRAST');
  });

  it('does not compare one whole-screen layer against the next', () => {
    // 一页里放了同一屏的四个状态（每层都占满画框、叠在同一处）：层与层之间的重逢不是「两块字叠着」。
    const layer = (at: number) =>
      `<div style="${box(0, 0, 390, 844, `background-color:#fff;`)}">` +
      `<span style="${box(24, 120, 180, 24, 'color:#101828;')}">第 ${at} 个状态</span></div>`;
    const stacked = layoutIssues(readLayout(page(layer(1) + layer(2) + layer(3) + layer(4))), {
      width: 390,
      height: 844,
    });
    expect(geometric(stacked)).toEqual([]);
    // …but two pieces of text inside one layer still are.
    const inside = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 390, 844, 'background-color:#fff;')}">` +
            `<span style="${box(24, 120, 180, 24, 'color:#101828;')}">结业考试</span>` +
            `<span style="${box(40, 126, 180, 24, 'color:#101828;')}">课程进度</span></div>`,
        ),
      ),
      { width: 390, height: 844 },
    );
    expect(inside.map((issue) => issue.code)).toContain('TEXT_OVERLAP');
  });
});

/**
 * Copy with no key: the one failure this path could not see at all.
 *
 * Everything the platform knows about a screen's words comes from `data-key`, so a line drawn without
 * one is invisible — not in the marker list, not in the editor, not in any translation — while the page
 * still looks finished. A project went a whole round with a headline that had no key and nothing said
 * so. The reader has the text; the platform has the heuristic; this is the two together.
 */
describe('text that belongs to no key', () => {
  it('reports copy that no key covers, and names it', () => {
    const issues = layoutIssues(readLayout(page(`<div style="${box(0, 0, 200, 24)}">结业考试</div>`)));
    const issue = issues.find((entry) => entry.code === 'TEXT_WITHOUT_KEY')!;
    expect(issue.count).toBe(1);
    expect(issue.samples[0]).toContain('结业考试');
  });

  it('is satisfied by a key on the element itself or anywhere above it', () => {
    const onSelf = layoutIssues(readLayout(page(`<div data-key="a" style="${box(0, 0, 200, 24)}">结业考试</div>`)));
    expect(onSelf.find((entry) => entry.code === 'TEXT_WITHOUT_KEY')).toBeUndefined();
    // A marker's text is the whole subtree, so a key above covers what is below it.
    const above = layoutIssues(
      readLayout(page(`<div data-key="a" style="${box(0, 0, 200, 24)}"><span>结业考试</span></div>`)),
    );
    expect(above.find((entry) => entry.code === 'TEXT_WITHOUT_KEY')).toBeUndefined();
  });

  it('is satisfied by data-not-copy, which is how a caller answers once', () => {
    const issues = layoutIssues(
      readLayout(page(`<div data-not-copy="1" style="${box(0, 0, 200, 24)}">共 3 门课程</div>`)),
    );
    expect(issues).toEqual([]);
  });

  it('leaves numbers, dates and values alone — those have no letters in them', () => {
    // S8's list: a number, a date, a ratio, a masked phone number. None of them is copy, and none of
    // them carries a letter, which is the line this check draws.
    const issues = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 200, 20)}">2026-11-25</div>` +
            `<div style="${box(0, 30, 200, 20)}">3/5</div>` +
            `<div style="${box(0, 60, 200, 20)}">138****8888</div>` +
            `<div style="${box(0, 90, 200, 20)}">—</div>`,
        ),
      ),
    );
    expect(issues).toEqual([]);
  });

  it('leaves document metadata alone: a <title> is a tab label, not copy', () => {
    // Reported from the field the day after this check shipped: every page has a title, so every page
    // came back with one finding about it. The caller worked it out from the text being its own title.
    const head = readLayout(
      page(`<div data-key="a" style="${box(0, 0, 200, 24)}">课程进度</div>`).replace(
        '<head>',
        '<head><title>账号绑定 · 院制课</title><meta name="description" content="说明">',
      ),
    );
    const issues = layoutIssues(head);
    expect(issues.find((entry) => entry.code === 'TEXT_WITHOUT_KEY')).toBeUndefined();
    // A stray `<title>` in the body is the same thing: it paints nothing either.
    const stray = layoutIssues(
      readLayout(
        page(`<title>掉在正文里的标题</title><div data-key="a" style="${box(0, 0, 200, 24)}">课程进度</div>`),
      ),
    );
    expect(stray.find((entry) => entry.code === 'TEXT_WITHOUT_KEY')).toBeUndefined();
  });

  it('counts every place but names each text once, and skips what is not shown', () => {
    const issues = layoutIssues(
      readLayout(
        page(
          `<div style="${box(0, 0, 200, 20)}">结业考试</div>` +
            `<div style="${box(0, 30, 200, 20)}">结业考试</div>` +
            `<div hidden style="${box(0, 60, 200, 20)}">看不见的文案</div>`,
        ),
      ),
    );
    const issue = issues.find((entry) => entry.code === 'TEXT_WITHOUT_KEY')!;
    expect(issue.count).toBe(2);
    expect(issue.samples).toEqual(['「结业考试」']);
  });
});

/**
 * How much of the screen a page actually draws.
 *
 * The field round: 238 Android screens arrived as full-page replicas and about a third of them drew a
 * 44px system bar and nothing else — the agent's generator wrote 「（列表，见工程 layout）」 where the
 * content should be. The checks all passed, because nothing in this reader ever asked whether the page
 * had drawn a screen at all: text colour, overlap and keys are questions about the parts that *are*
 * there. So this is the question that was missing, and the tests below are the two shapes it has to
 * tell apart — a page that draws a fragment, and a page that is legitimately thin (a phone-number
 * entry screen is two lines and a lot of white, and flagging it would be the checker inventing a rule).
 */
describe('how much of the frame the page filled', () => {
  const FRAME = { width: 412, height: 915 };
  const fill = (body: string) => frameFill(readLayout(page(body)), FRAME);
  const under = (body: string) => layoutIssues(readLayout(page(body)), FRAME).find((issue) => issue.code === 'FRAME_UNDERFILLED');

  it('measures a page that drew only its system bar', () => {
    const measured = fill(`<div style="${box(0, 24, 412, 44, 'background:#fff;')}"></div>`);
    expect(measured.painted).toBe(1);
    expect(measured.filled).toBeLessThan(0.1);
    expect(measured.content).toEqual({ left: 0, top: 24, width: 412, height: 44 });
  });

  it('does not count the backdrop the frame itself paints as something drawn', () => {
    // Every one of these pages opens with `.screen{width:412px;height:915px;background:#ffffff}`. If the
    // backdrop counted, every page would measure 100% and the check would never fire — which is exactly
    // how a full-page replica of a system bar measured "complete" for a month.
    const bare = fill(`<div style="${box(0, 0, 412, 915, 'background:#ffffff;')}"></div>`);
    expect(bare.painted).toBe(0);
    expect(bare.filled).toBe(0);
    expect(bare.content).toBeNull();

    // The same backdrop with a title bar on it: the bar is the drawing.
    const withBar = fill(
      `<div style="${box(0, 0, 412, 915, 'background:#ffffff;')}">` +
        `<div style="${box(0, 24, 412, 44, 'background:#edf0f5;')}"></div></div>`,
    );
    expect(withBar.painted).toBe(1);
    expect(withBar.content).toEqual({ left: 0, top: 24, width: 412, height: 44 });
  });

  it('reports a fragment, naming the numbers', () => {
    const issue = under(`<div style="${box(0, 24, 412, 44, 'background:#edf0f5;')}"></div>`)!;
    expect(issue.count).toBe(1);
    expect(issue.samples[0]).toContain('412×44');
    expect(issue.samples[0]).toContain('412×915');
  });

  it('says nothing about a page that fills its frame', () => {
    expect(under(`<div style="${box(0, 0, 412, 500, 'background:#ffffff;')}"></div>`)).toBeUndefined();
  });

  it('measures the thin screen that is correct, because measuring is not accusing', () => {
    // A phone-number entry screen: an app bar, a label, an input, and white — 8%, and right. The platform
    // has no way to tell this from a fragment whose list did not come along: the difference is a fact
    // about the app, not about the markup. So the number is reported and the *verdict* is left out —
    // what the number is worth is a question for the report, which files it as `info`.
    const thin =
      `<div style="${box(0, 24, 412, 44, 'background:#fff;')}"></div>` +
      `<div style="${box(0, 88, 34, 36, 'color:#333;')}" data-key="phone.area">区号</div>` +
      `<div style="${box(88, 78, 300, 56, 'color:#333;')}" data-key="phone.number">请填写您的电话</div>`;
    const issue = under(thin)!;
    expect(issue.samples[0]).toContain('画框 412×915');
    expect(issue.count).toBe(3);
  });

  it('lets the caller say the page is a fragment on purpose', () => {
    const declared = `<div data-sparse="1"><div style="${box(0, 24, 412, 44, 'background:#edf0f5;')}"></div></div>`;
    expect(under(declared)).toBeUndefined();
    // On an ancestor, like `data-not-copy`: the mark is about the page, and a caller writing it once
    // should not have to repeat it on the element the platform happened to count.
    const inherited = `<div data-sparse="1"><div><div style="${box(0, 24, 412, 44, 'background:#edf0f5;')}"></div></div></div>`;
    expect(under(inherited)).toBeUndefined();
  });
});

/**
 * Two ways the reader used to mis-colour a page.
 *
 * Both came back from the field as "1:1 on something that is obviously not 1:1", and both were the
 * reader's mistake, not the page's. `left:0;top:0` is legal CSS and every other page writes it; a
 * background with an alpha is a grey panel, not a black one.
 */
describe('a page written the way CSS actually works', () => {
  const FRAME = { width: 390, height: 844 };
  const issues = (html: string) => layoutIssues(readLayout(page(html)), FRAME);

  it('measures a box positioned with a unitless zero, which CSS allows', () => {
    // The reported case: a full-screen base written `left:0;top:0`, with the button's own colours on
    // it. The base had no box at all, so white text on an orange card was compared to the white canvas
    // and printed as 1:1 — a finding about the checker, on a page that is correct.
    const html =
      `<div style="position:absolute;left:0;top:0;width:390px;height:844px;background:#ff7744">` +
      `<span style="position:absolute;left:100px;top:400px;width:120px;height:24px;color:#ffffff">去学习</span></div>`;
    const elements = readLayout(page(html));
    const base = elements.find((element) => element.tag === 'div')!;
    expect(base.box).toEqual({ left: 0, top: 0, width: 390, height: 844 });
    const contrast = issues(`<div style="position:absolute;left:0;top:0;width:390px;height:844px;background:#ff7744"><span style="position:absolute;left:100px;top:400px;width:120px;height:24px;color:#ffffff">去学习</span></div>`).find(
      (issue) => issue.code === 'LOW_CONTRAST',
    )!;
    // 2.63:1 — below the 3:1 floor, and *that* is the number the report must print.
    expect(contrast.worst).toBeCloseTo(2.63, 1);
  });

  it('composites a translucent background onto what is behind it', () => {
    const translucentBlack = (extra = '') =>
      `<div style="position:absolute;left:0;top:0;width:390px;height:844px;background:#ffffff">` +
      `<div style="position:absolute;left:0;top:0;width:390px;height:400px;background:rgba(0,0,0,0.5)${extra}"></div>` +
      `<span style="position:absolute;left:20px;top:40px;width:200px;height:24px;color:#222222">字</span></div>`;
    // Half-black over white is grey: #222 on grey is about 3.7:1 and readable, so nothing is reported.
    expect(issues(translucentBlack()).find((issue) => issue.code === 'LOW_CONTRAST')).toBeUndefined();

    // Change the text to light grey: on the same grey panel it is now genuinely invisible, and that
    // finding is the compositing doing its job rather than the alpha being ignored either way.
    const faint = translucentBlack().replace('color:#222222', 'color:#bbbbbb');
    expect(issues(faint).find((issue) => issue.code === 'LOW_CONTRAST')).toBeTruthy();
  });

  it('still refuses to guess when a picture is behind the translucent layer', () => {
    const html =
      `<div style="position:absolute;left:0;top:0;width:390px;height:844px;background:#ffffff">` +
      `<img src="data:image/png;base64,AA" style="position:absolute;left:0;top:0;width:390px;height:400px">` +
      `<div style="position:absolute;left:0;top:0;width:390px;height:400px;background:rgba(0,0,0,0.2)"></div>` +
      `<span style="position:absolute;left:20px;top:40px;width:200px;height:24px;color:#f0f0f0">字</span></div>`;
    expect(issues(html).find((issue) => issue.code === 'LOW_CONTRAST')).toBeUndefined();
  });
});
