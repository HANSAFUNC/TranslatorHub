import { describe, expect, it } from 'vitest';
import { analyseClips, blockBelongsTo, clipsInPage, type ClipAllowance } from '../mockup-clip';
import { readLayout } from '../mockup-layout';

/**
 * The clipped-decoration mark, tested against the failures it must not open.
 *
 * Each refusal below is a way the mark could have been used to hide something the two findings exist to
 * catch — a page built for another canvas, or copy cut before anything was drawn. A mark that is refused
 * has to leave the report exactly as it was, so every case asserts the allowance is empty, not merely
 * that a count is lower.
 */
const FRAME = { width: 390, height: 844 };

function page(body: string, style = ''): string {
  return `<!doctype html><html><head>${style ? `<style>${style}</style>` : ''}</head><body>${body}</body></html>`;
}

function clip(body: string, style = ''): ClipAllowance {
  const html = page(body, style);
  return clipsInPage(readLayout(html), FRAME, html);
}

/** The card's own clipping: a 390×230 window at y=8. */
const CARD = 'position:absolute;left:0px;top:8px;width:390px;height:230px;overflow:hidden;';
/** A decoration whose real box runs past the card on three sides and past the frame on two. */
const DECOR = 'position:absolute;left:-11px;top:-52px;width:421px;height:236px;';
const ASSET = 'data:image/svg+xml;base64,AAAA';

describe('a clip the platform can verify', () => {
  it('honours the decoration and its clipping box', () => {
    const allowance = clip(
      `<div style="${CARD}"><img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div>`,
    );
    expect(allowance.refused).toEqual([]);
    expect(allowance.honoured).toBe(1);
    // Both halves of the pair: the frame fit leaves the decoration out, and the clipping box stops
    // being counted as a box that may be throwing copy away.
    expect(allowance.frameExempt).toHaveLength(1);
    expect(allowance.clippers).toHaveLength(1);
  });

  it('is not refused by generated text somewhere else on the page', () => {
    // The tooltip three cards away is not inside this picture, and refusing on it pointed the caller
    // at the wrong thing to fix.
    const allowance = clip(
      `<div style="${CARD}"><img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div>`,
      `.badge::after{content:"新"}`,
    );
    expect(allowance.refused).toEqual([]);
    expect(allowance.honoured).toBe(1);
  });

  it('exempts a clipping box holding several honoured pictures, and nothing else', () => {
    const allowance = clip(
      `<div style="${CARD}">` +
        `<img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/>` +
        `<img data-clipped-by-parent="1" src="${ASSET}" style="position:absolute;left:300px;top:200px;width:200px;height:90px;"/>` +
        `</div>`,
    );
    expect(allowance.honoured).toBe(2);
    expect(allowance.clippers).toHaveLength(1);
  });

  it('keeps the warning when the clipping box holds anything else', () => {
    const allowance = clip(
      `<div style="${CARD}">` +
        `<img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/>` +
        `<span style="position:absolute;left:20px;top:20px;width:120px;height:20px;">已完成 3 门</span>` +
        `</div>`,
    );
    // The decoration's own box is verified, so the frame fit may leave it out — but a box that also
    // holds copy can still be cutting that copy, and the platform cannot see where text lands.
    expect(allowance.honoured).toBe(1);
    expect(allowance.clippers).toEqual([]);
  });

  it('keeps the warning when text is written straight into the clipping box', () => {
    const allowance = clip(`<div style="${CARD}">一些说明文字<img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div>`);
    expect(allowance.honoured).toBe(1);
    expect(allowance.clippers).toEqual([]);
  });

  it('reads a self-closing wrapper the way a browser does, not the way JSX does', () => {
    // `<div … />` is a JSX habit: a browser nests everything after it inside that div. Read as
    // self-closing, the decoration would look like a sibling of an empty box.
    const allowance = clip(
      `<div style="${CARD}"/>` + `<img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/>` + `</div>`,
    );
    expect(allowance.honoured).toBe(1);
    expect(allowance.clippers).toHaveLength(1);
  });
});

describe('a clip the platform cannot verify', () => {
  const cases: { name: string; body: string; style?: string }[] = [
    {
      name: 'the mark is on the clipping box instead of the drawing',
      body: `<div data-clipped-by-parent="1" style="${CARD}"><img src="${ASSET}" style="${DECOR}"/></div>`,
    },
    {
      name: 'the drawing states no box of its own',
      body: `<div style="${CARD}"><img data-clipped-by-parent="1" src="${ASSET}"/></div>`,
    },
    {
      name: 'another element states the same box',
      body:
        `<div style="${CARD}"><img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/>` +
        `<span style="${DECOR}">说明</span></div>`,
    },
    {
      name: 'the drawing carries text',
      body: `<div style="${CARD}"><svg data-clipped-by-parent="1" style="${DECOR}"><text x="4" y="20">文字</text></svg></div>`,
    },
    {
      name: 'the drawing carries text in an attribute',
      body: `<div style="${CARD}"><img data-clipped-by-parent="1" alt="插图" src="${ASSET}" style="${DECOR}"/></div>`,
    },
    {
      name: 'a matching rule asks for generated text',
      body: `<div style="${CARD}"><img class="deco" data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div>`,
      style: `.deco{content:"新"}`,
    },
    {
      name: 'the asset is a link the browser may fail to load',
      body: `<div style="${CARD}"><img data-clipped-by-parent="1" src="./deco.svg" style="${DECOR}"/></div>`,
    },
    {
      name: 'no layer states overflow:hidden',
      body: `<div style="position:absolute;left:0px;top:8px;width:390px;height:230px;"><img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div>`,
    },
    {
      name: 'the clipping box does not actually cut it',
      body: `<div style="${CARD}"><img data-clipped-by-parent="1" src="${ASSET}" style="position:absolute;left:10px;top:20px;width:100px;height:60px;"/></div>`,
    },
    {
      name: 'the visible part is still outside the frame',
      body:
        // The card itself was laid out for a wider canvas: what the clip leaves visible still runs off
        // the right edge, which is the unit mistake the frame refusal exists for.
        `<div style="position:absolute;left:0px;top:8px;width:600px;height:230px;overflow:hidden;">` +
        `<img data-clipped-by-parent="1" src="${ASSET}" style="position:absolute;left:0px;top:0px;width:600px;height:200px;"/></div>`,
    },
  ];

  for (const testCase of cases) {
    it(`refuses when ${testCase.name}`, () => {
      const allowance = clip(testCase.body, testCase.style ?? '');
      expect(allowance.honoured).toBe(0);
      expect(allowance.frameExempt).toEqual([]);
      expect(allowance.clippers).toEqual([]);
      expect(allowance.refused).toHaveLength(1);
      expect(allowance.refused[0]!.reason.length).toBeGreaterThan(8);
    });
  }
});

describe('matching a declaration block to its element', () => {
  it('accepts a reformatted or reordered block, and rejects one that says something else', () => {
    const signature = new Map([
      ['position', 'absolute'],
      ['left', '-11px'],
      ['top', '-52px'],
      ['width', '421px'],
      ['height', '236px'],
      ['overflow', 'hidden'],
    ]);
    expect(blockBelongsTo('left:-11px;top:-52px;width:421px;height:236px', signature)).toBe(true);
    expect(blockBelongsTo('WIDTH: 421px;\n  left: -11px; top: -52px; height: 236px', signature)).toBe(true);
    expect(blockBelongsTo('left:-11px;top:-52px;width:421px;height:236px;background:#f00', signature)).toBe(false);
    expect(blockBelongsTo('left:0px;top:-52px;width:421px;height:236px', signature)).toBe(false);
    expect(blockBelongsTo('', signature)).toBe(false);
  });

  it('reads a whole document, so every frame gets its own allowance', () => {
    const allowance = analyseClips(
      [
        page(`<div style="${CARD}"><img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div>`),
        page(`<div style="${CARD}"><img data-clipped-by-parent="1" src="./x.svg" style="${DECOR}"/></div>`),
      ],
      FRAME,
    );
    expect(allowance.honoured).toBe(1);
    expect(allowance.refused).toHaveLength(1);
  });
});

/**
 * The routes a review opened on the first version of this mark, each now a test.
 *
 * Every one of them was reproduced against the code before it was fixed, and every one of them is a way
 * a page could have been made to look as if the clip it declares is the whole of what it cuts.
 */
describe('a clip the platform cannot be talked into', () => {
  it('refuses a clipping box whose overflow and edges come from a shared rule', () => {
    // One rule, two boxes: exempting the block would silence the warning for the second one, whose
    // span really is laid out past the clip and would really be discarded.
    const allowance = clip(
      `<div class="panel" style="position:absolute;left:0px;top:8px;width:390px;height:230px">` +
        `<img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div>` +
        `<div class="panel" style="position:absolute;left:0px;top:300px;width:390px;height:230px">` +
        `<span style="position:absolute;left:0px;top:1200px;width:200px;height:20px">这行文案排在盒子外会被裁掉</span>` +
        `</div>`,
      `.panel{overflow:hidden;height:230px}`,
    );
    expect(allowance.honoured).toBe(0);
    expect(allowance.frameExempt).toEqual([]);
    expect(allowance.clippers).toEqual([]);
    expect(allowance.refused[0]!.reason).toContain('style');
  });

  it('refuses when another rule states the same four numbers', () => {
    // The frame fit reads declaration blocks, not elements: a rule that states this box is measured
    // whatever it belongs to, and `state it and the upload is refused anyway` is worse than a refusal
    // that names the rule.
    const allowance = clip(
      `<div style="${CARD}"><img class="deco" data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div>`,
      `.deco{position:absolute;left:-11px;top:-52px;width:421px;height:236px}`,
    );
    expect(allowance.honoured).toBe(0);
    expect(allowance.frameExempt).toEqual([]);
    expect(allowance.refused[0]!.reason).toContain('规则');
  });

  it('does not let `<!-->` hide the copy sitting next to the picture', () => {
    // A browser ends a comment at that first `>` and renders everything after it — including a line
    // that the clip then cuts. Reading it as a comment opened a hole in which the box looked empty.
    const allowance = clip(
      `<div style="${CARD}"><img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/>` +
        `<!--><div style="position:absolute;top:600px;width:300px;height:20px">已完成 3 门</div>--></div>`,
    );
    expect(allowance.clippers).toEqual([]);
  });

  it('does not let a bogus `</ div>` close the clipping box early', () => {
    const allowance = clip(
      `<div style="${CARD}"><img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></ span></ div>` +
        `<div style="position:absolute;top:600px;width:300px;height:20px">已完成 3 门</div></div>`,
    );
    expect(allowance.clippers).toEqual([]);
  });

  it('lets an inline svg decoration earn both halves', () => {
    // The only shape a vector decoration can take is an element with children, and a clipping box was
    // never "only marked pictures" while those children counted as unaccounted content.
    const allowance = clip(
      `<div style="${CARD}"><svg data-clipped-by-parent="1" style="${DECOR}"><rect width="421" height="236" fill="#fff"/></svg></div>`,
    );
    expect(allowance.refused).toEqual([]);
    expect(allowance.honoured).toBe(1);
    expect(allowance.clippers).toHaveLength(1);
  });

  it('refuses an svg whose picture would have to be fetched', () => {
    const allowance = clip(
      `<div style="${CARD}"><svg data-clipped-by-parent="1" style="${DECOR}">` +
        `<image href="https://cdn.example.com/deco.png" width="421" height="236"/></svg></div>`,
    );
    expect(allowance.honoured).toBe(0);
  });
});

/** A positioned layer with no size still places what is inside it — and the refusal has to say which. */
describe('the layer above the picture', () => {
  const SCREEN = 'position:relative;left:0px;top:0px;width:390px;height:844px;';
  const WRAP = 'position:relative;left:0px;top:8px;';

  const CLIPBOX = 'position:absolute;left:0px;top:0px;width:390px;height:230px;overflow:hidden;';

  it('honours a decoration inside a positioned wrapper that states offsets but no size', () => {
    // The reported shape: a full-screen layer, then a `position:relative` wrapper that only offsets —
    // it states `left/top` and no size. Reading "no box" as "no position" refused a correct page.
    const allowance = clip(
      `<div style="${SCREEN}"><div style="${WRAP}"><div style="${CLIPBOX}">` +
        `<img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div></div></div>`,
    );
    expect(allowance.refused).toEqual([]);
    expect(allowance.honoured).toBe(1);
  });

  it('names the layer, not the picture, when that layer states an offset it cannot read', () => {
    const allowance = clip(
      `<div style="${SCREEN}"><div style="position:relative;left:50%;"><div style="${CLIPBOX}">` +
        `<img data-clipped-by-parent="1" src="${ASSET}" style="${DECOR}"/></div></div></div>`,
    );
    expect(allowance.honoured).toBe(0);
    expect(allowance.refused[0]!.reason).toContain('定位');
    expect(allowance.refused[0]!.reason).not.toContain('这块图没有自己的盒子');
  });
});
