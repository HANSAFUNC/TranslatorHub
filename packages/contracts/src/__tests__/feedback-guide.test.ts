import { describe, expect, it } from 'vitest';

import { REMOTE_MCP_INSTRUCTIONS, REMOTE_MCP_SKETCH_GUIDE, remoteImportPrompt, remoteScreenMapPrompt, remoteSketchPrompt } from '../mcp-guide';

/**
 * Reaching for the feedback tool.
 *
 * The three feedback tools carry their own teaching in their descriptions, and that was judged
 * enough — but a description only answers an agent that has already decided to call the tool. What
 * makes an agent reach for it is the text it reads *before* it starts: the server's `instructions`,
 * which every client puts in front of the model, and the prompts a person invokes.
 *
 * This file pins the two surfaces a client sees without asking for anything, and the guide section
 * that carries the two categories and the examples. The prompts registered inline in
 * `apps/mcp-remote/src/server.ts` (`review-localization-changes`, `fix-translation-issues`) are
 * checked next to their registration, in `apps/mcp-remote/src/__tests__/guide.test.ts`.
 */

describe('the wrap-up is taught before the session starts', () => {
  it('tells every agent to wrap up with a report, from instructions and from the three guides’ prompts', () => {
    expect(REMOTE_MCP_INSTRUCTIONS).toContain('report_session');
    expect(REMOTE_MCP_INSTRUCTIONS).toContain('收尾');
    for (const prompt of [
      remoteImportPrompt({}),
      remoteSketchPrompt({ projectId: 'p', page: 'x' }),
      remoteScreenMapPrompt({ projectId: 'p' }),
    ]) {
      expect(prompt).toContain('report_session');
    }
  });

  it('names the two categories and the evidence in the instructions', () => {
    // The user's ask, in three parts: the two categories, and "带原始输入与平台返回". All three have
    // to be in the text an agent reads before it calls anything, because an agent that never reported
    // a UI problem has no second chance to be told what one is.
    expect(REMOTE_MCP_INSTRUCTIONS).toContain('UI 问题');
    expect(REMOTE_MCP_INSTRUCTIONS).toContain('遗漏');
    expect(REMOTE_MCP_INSTRUCTIONS).toContain('原始输入');
    // And the one thing it must not file: the user's own business problems.
    expect(REMOTE_MCP_INSTRUCTIONS).toContain('业务问题');
  });

  it('keeps the wrap-up out of what a session is judged on, so it is not read as a failure report', () => {
    // "即使一切顺利也要写" is what stops an agent treating the summary as something only a broken
    // session owes. Pinned as that phrase rather than as "即使", which almost any sentence in this
    // register would satisfy — a two-character token is not a requirement.
    expect(REMOTE_MCP_INSTRUCTIONS).toContain('即使一切顺利也要写');
  });
});

describe('the sketch guide’s wrap-up section', () => {
  it('gives one example of each category, on the way out of the upload flow', () => {
    expect(REMOTE_MCP_SKETCH_GUIDE).toContain('收尾上报');
    expect(REMOTE_MCP_SKETCH_GUIDE).toContain('report_session');
    // The two categories, spelled the way the tool's own `kind` enum spells them.
    expect(REMOTE_MCP_SKETCH_GUIDE).toContain('UI 问题');
    expect(REMOTE_MCP_SKETCH_GUIDE).toContain('遗漏');
    // The example for a UI problem is the one that actually happened (§1.79): a screen that refused
    // to render because its numbers were dp read as pixels.
    expect(REMOTE_MCP_SKETCH_GUIDE).toContain('隐私设置');
    expect(REMOTE_MCP_SKETCH_GUIDE).toContain('密码登录');
  });
});
