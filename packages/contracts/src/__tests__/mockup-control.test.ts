import { describe, expect, it } from 'vitest';

import { classifyControlCategory, controlCategoryLabel, isControlCategory } from '../mockup-control';
import { documentDeclaredControls, documentMarkerCategories } from '../mockup-document';

describe('control categories', () => {
  it('names the ten kinds a reviewer filters by', () => {
    expect(isControlCategory('button')).toBe(true);
    expect(isControlCategory('buttons')).toBe(false);
    expect(controlCategoryLabel('hint')).toBe('提示');
    expect(controlCategoryLabel(null)).toBe('其他');
  });

  it('lets the caller say what a control is, and reads the markup otherwise', () => {
    expect(classifyControlCategory({ explicit: 'badge', component: 'IMUIShareButton' })).toBe('badge');
    expect(classifyControlCategory({ tag: 'button' })).toBe('button');
    expect(classifyControlCategory({ tag: 'input' })).toBe('input');
    expect(classifyControlCategory({ tag: 'h1' })).toBe('title');
    expect(classifyControlCategory({ tag: 'label' })).toBe('label');
    expect(classifyControlCategory({ tag: 'li' })).toBe('listItem');
    expect(classifyControlCategory({ tag: 'small' })).toBe('hint');
  });

  it('reads Android component names: a share button is a button, an app bar is navigation', () => {
    expect(classifyControlCategory({ component: 'IMUIShareButton' })).toBe('button');
    expect(classifyControlCategory({ component: 'IMUITextViewButton' })).toBe('button');
    expect(classifyControlCategory({ component: 'CommonInputView' })).toBe('input');
    expect(classifyControlCategory({ component: 'IMUILoginMobileInput' })).toBe('input');
    expect(classifyControlCategory({ component: 'IMUIAppBarLayout' })).toBe('nav');
    expect(classifyControlCategory({ component: 'TopInformView' })).toBe('hint');
    expect(classifyControlCategory({ component: 'SettingItem' })).toBe('listItem');
    expect(classifyControlCategory({ component: 'IMUIWithTextSwitch' })).toBe('label');
    expect(classifyControlCategory({ component: 'badge-enroll' })).toBe('badge');
  });

  it('reads the drawn node types', () => {
    expect(classifyControlCategory({ nodeType: 'button' })).toBe('button');
    expect(classifyControlCategory({ nodeType: 'tabs' })).toBe('tabs');
    expect(classifyControlCategory({ nodeType: 'tabbar' })).toBe('nav');
    expect(classifyControlCategory({ nodeType: 'text', nodeRole: 'heading' })).toBe('title');
    expect(classifyControlCategory({ nodeType: 'text', nodeRole: 'caption' })).toBe('hint');
  });

  it('takes shape, size and wording when nothing names the control', () => {
    expect(classifyControlCategory({ onRoundedBox: true })).toBe('button');
    expect(classifyControlCategory({ fontSize: 22 })).toBe('title');
    expect(classifyControlCategory({ fontSize: 16, fontWeight: 600, text: '验证身份' })).toBe('title');
    expect(classifyControlCategory({ fontSize: 10 })).toBe('hint');
    expect(classifyControlCategory({ text: '请输入手机号' })).toBe('input');
    expect(classifyControlCategory({ text: '手机号：' })).toBe('label');
    expect(classifyControlCategory({ text: '确定' })).toBe('button');
    expect(classifyControlCategory({ text: '视频生成中，请稍候' })).toBe('other');
  });
});

describe('reading categories off a page', () => {
  const page = (body: string): string => `<!doctype html><html><body>${body}</body></html>`;

  it('classifies the marked elements by tag, component and the rounded box behind the words', () => {
    const html = page(
      '<h1 data-key="k.title" style="position:absolute;left:20px;top:10px;width:200px;height:24px">标题</h1>' +
        '<div data-component="PrimaryButton" style="position:absolute;left:20px;top:60px;width:120px;height:36px;background:#ff7744;border-radius:8px"></div>' +
        '<div data-key="k.pay" style="position:absolute;left:20px;top:60px;width:120px;height:36px;text-align:center;color:#ffffff">支付</div>' +
        '<small data-key="k.hint">提示文案</small>' +
        '<div data-key="k.forced" data-control="badge">角标</div>',
    );
    const map = documentMarkerCategories({ frames: [{ title: '默认', html }] });
    expect(map.get('默认\u0000\u0000k.title')).toBe('title');
    expect(map.get('默认\u0000\u0000k.pay')).toBe('button');
    expect(map.get('默认\u0000\u0000k.hint')).toBe('hint');
    expect(map.get('默认\u0000\u0000k.forced')).toBe('badge');
    // A caller that dropped the frame title still finds the answer.
    expect(map.get('\u0000k.pay')).toBe('button');
  });

  it('reads the explicit data-control declarations, on the element or a component wrapper', () => {
    const html = page(
      '<div data-component="PrimaryButton" data-control="button">' +
        '<span data-key="k.pay">支付</span>' +
        '</div>' +
        '<span data-key="k.raw">没分类</span>' +
        '<span data-key="k.wrong" data-control="buttons">也没分类</span>',
    );
    const declared = documentDeclaredControls({ frames: [{ title: '默认', html }] });
    // Inherited from the `data-component` wrapper — classifying a component classifies its copy.
    expect(declared.get('默认\u0000\u0000k.pay')).toBe('button');
    // Nothing declared, or an invalid id, is not a declaration: the upload error names those.
    expect(declared.has('默认\u0000\u0000k.raw')).toBe(false);
    expect(declared.has('默认\u0000\u0000k.wrong')).toBe(false);
  });
});
