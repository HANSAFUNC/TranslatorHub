import { Body, Controller, Delete, Get, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  MAX_MARKERS_PER_MOCKUP,
  McpScope,
  Role,
  localeTagSchema,
  markerSchema,
  platformSchema,
  MAX_DOCUMENT_CHARS,
  MAX_MOCKUP_FRAMES,
  MAX_UI_HTML_CHARS,
  uiSpecSchema,
  uiThemeSchema,
} from '@localehub/contracts';
import { z } from 'zod';
import { Actor, RequireRole, RequireScopes, type ActorContext } from '../../common/auth';
import { zodBody } from '../../common/zod.pipe';
import { RawResponse } from '../../common/response.interceptor';
import { MockupsService } from './mockups.service';

const listSchema = z.object({
  platform: platformSchema.optional(),
  /**
   * Adds `containsKey` to each row, for the editor's "does this screen show my entry?" question.
   * `namespace` is part of the answer: an entry is identified by (namespace, key), and matching the
   * key name alone says yes for a screen whose marker sits in a different namespace.
   */
  key: z.string().max(512).optional(),
  namespace: z.string().max(255).optional(),
  /**
   * `?include=unmatched` adds, per screen, how many markers point at a key the project does not have
   * and the finding codes from its report.
   *
   * A caller that uploads screen after screen otherwise keeps that ledger itself: which pages are up,
   * how many strings on each are still unattached, when each was last touched. `qa/issues` is about
   * translations and never covered the screens.
   */
  include: z.enum(['unmatched']).optional(),
});

const documentSchema = z.object({
  /** Which state to serve. Omitted means the first frame the caller sent. */
  frame: z.string().max(60).optional(),
});

const detailSchema = z.object({
  /** The locale whose translations the marker should be joined with. Omitted means source text only. */
  locale: localeTagSchema.optional(),
});

const uploadSchema = z.object({
  name: z.string().min(1).max(120),
  platform: platformSchema.optional(),
  /** The language the sketch's text is drawn in; normally the project's source locale. */
  locale: localeTagSchema,
  /**
   * The screen described as data, for callers that have the page's code rather than a picture. The
   * platform lays it out, draws it and computes the markers. Exactly one of `ui` / `imageBase64` is
   * required, and `resolveMockupInput` is what decides that, so this route and the MCP tool agree.
   */
  /**
   * A screen's states, each its own frame on one canvas. Exclusive with `ui` / `html` / `imageBase64`,
   * and the reason a translator can see what a key reads like when the list is empty.
   */
  frames: z
    .array(
      z.object({
        title: z.string().min(1).max(60),
        html: z.string().max(MAX_DOCUMENT_CHARS).optional(),
        ui: uiSpecSchema.optional(),
        document: z.string().max(MAX_DOCUMENT_CHARS).optional(),
      }),
    )
    .max(MAX_MOCKUP_FRAMES)
    .optional(),
  ui: uiSpecSchema.optional(),
  /**
   * The page's own source.
   *
   * A fragment (a component file, a snippet) is parsed and redrawn — never rendered, never executed —
   * with the same scanner the CLI runs on a checkout. A whole page (a doctype or `<html>`) is *kept*:
   * stored as sent and rendered by the editor in a sandboxed frame, which is what makes the replica a
   * replica instead of the platform's approximation of one.
   */
  html: z.string().max(MAX_DOCUMENT_CHARS).optional(),
  /**
   * The page kept whole, which is the explicit spelling of the same thing a full-page `html` means.
   *
   * Scripts in it travel but never run: the replica is the page's appearance, not its behaviour, so
   * anything that would have been filled in by a fetch is simply absent — 动态数据除外.
   */
  document: z.string().max(MAX_DOCUMENT_CHARS).optional(),
  /** Default namespace for an `html` upload; the same thing as `ui.root.namespace`. */
  namespace: z.string().max(255).optional(),
  /** The page's stylesheet when it lives in another file; see the MCP tool for why it matters. */
  css: z.string().max(MAX_UI_HTML_CHARS).optional(),
  /** Brand colours, for a screen whose own source does not carry any. */
  theme: uiThemeSchema.optional(),
  imageBase64: z.string().min(1).optional(),
  /**
   * Advisory: the format is read from the bytes, and a wrong claim cannot change the stored one. The
   * values are the ones the MCP tool accepts, so the same caller mistake is refused the same way on
   * both surfaces instead of being accepted here and rejected there.
   */
  mimeType: z.enum(['image/svg+xml', 'image/png', 'image/jpeg']).optional(),
  width: z.number().int().positive().max(8192).optional(),
  height: z.number().int().positive().max(8192).optional(),
  markers: z.array(markerSchema).max(MAX_MARKERS_PER_MOCKUP).optional(),
  /**
   * The caller asserts this screen has no pictures at all, so `NO_PICTURES` is not a defect here.
   *
   * A dialog made of text and rounded corners really does have no artwork, and the finding's own advice
   * told the caller to ignore it — but an ignored finding still counts, so `clean` was unreachable.
   */
  expect_no_images: z.boolean().optional(),
  /** 颜色与工程一致、低对比度就是产品设计（见 `MockupExpectations.contrastOk`）。 */
  expect_no_contrast: z.boolean().optional(),
  /** 这一页本来就比画框短（见 `MockupExpectations.shortPage`；等价于页面上的 `data-sparse="1"`）。 */
  expect_short_page: z.boolean().optional(),
  replace: z.boolean().optional(),
});

export type MockupUploadBody = z.infer<typeof uploadSchema>;

/**
 * Screen mockups.
 *
 * The editor's 90% detail view reads three things from here: the list of screens, one screen's markers
 * joined with the translations of a locale, and the image bytes. Uploads arrive on the same paths so
 * the flow can be exercised without an MCP client — the MCP tool and `POST` run the same domain
 * function, so a sketch cannot be valid on one surface and invalid on the other.
 */
@Controller('projects/:projectId/mockups')
export class MockupsController {
  constructor(private readonly mockups: MockupsService) {}

  @Get()
  async list(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Query(zodBody(listSchema)) query: z.infer<typeof listSchema>,
  ) {
    return this.mockups.list(actor, projectId, query);
  }

  @Get(':mockupId')
  async detail(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('mockupId') mockupId: string,
    @Query(zodBody(detailSchema)) query: z.infer<typeof detailSchema>,
  ) {
    return this.mockups.get(actor, projectId, mockupId, query.locale ?? null);
  }

  /**
   * The sketch itself. Raw bytes: an image wrapped in the JSON envelope is not an image.
   *
   * Served from the same origin as the API, which is what lets the dialog render it with a plain
   * `<img>` under the caller's own credentials. The headers are part of the contract, not decoration:
   * an SVG is a document, and a browser that renders one from its own origin would run whatever is
   * inside it. `content-security-policy` with `sandbox` makes that impossible even on direct
   * navigation, `nosniff` stops a browser from second-guessing the content type this route sets, and
   * `cross-origin-resource-policy` allows the documented deployment where the web app calls the API
   * on another origin.
   */
  @RawResponse()
  @Get(':mockupId/image')
  async image(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('mockupId') mockupId: string,
    @Res() response: Response,
  ) {
    const meta = await this.mockups.imageMeta(actor, projectId, mockupId);
    const etag = `"${meta.contentHash.slice(0, 32)}"`;
    const mockup = response.req.headers['if-none-match'] === etag
      ? null
      : await this.mockups.image(actor, projectId, mockupId);
    if (!mockup) {
      // A 304 still has to describe what it is the revalidation of (RFC 9110 §15.4.5): without the
      // ETag and the cache directive, a client or proxy that takes its freshness metadata from this
      // response has nothing to store and may treat the entry as heuristically cacheable — the
      // opposite of what the 200 says.
      response.setHeader('etag', etag);
      response.setHeader('cache-control', 'private, no-cache');
      response.status(304).end();
      return;
    }
    // Handed to the socket as the `Uint8Array` Prisma returned rather than copied into a Buffer: the
    // bytes can be megabytes, and `res.end` accepts a Uint8Array directly.
    const bytes = Buffer.from(mockup.image.buffer, mockup.image.byteOffset, mockup.image.byteLength);
    response.setHeader('content-type', meta.mimeType);
    response.setHeader('content-length', String(bytes.length));
    response.setHeader('etag', etag);
    // `no-cache` means "revalidate", not "do not store": a screen can be replaced under the same name,
    // and the etag above is what makes revalidating cheap.
    response.setHeader('cache-control', 'private, no-cache');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    response.setHeader('cross-origin-resource-policy', 'cross-origin');
    response.end(bytes);
  }

  /**
   * The page itself, for the frame the editor renders.
   *
   * Raw HTML, one frame at a time (`?frame=<title>`, default the first). The headers are the security
   * boundary, not decoration: `sandbox` without `allow-scripts` means nothing in the markup can run
   * even if a browser navigates here directly, `allow-same-origin` is what lets the editor measure the
   * elements to place its markers, and the `img-src`/`style-src` allowlist lets the page paint itself
   * with inlined assets or ones the *viewer's* browser fetches — the platform never fetches anything.
   */
  @RawResponse()
  @Get(':mockupId/document')
  async document(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('mockupId') mockupId: string,
    @Query(zodBody(documentSchema)) query: z.infer<typeof documentSchema>,
    @Res() response: Response,
  ) {
    const frame = await this.mockups.documentFrame(actor, projectId, mockupId, query.frame ?? null);
    const etag = `"${frame.contentHash.slice(0, 28)}-${frame.index}"`;
    response.setHeader('etag', etag);
    response.setHeader('cache-control', 'private, no-cache');
    if (response.req.headers['if-none-match'] === etag) {
      response.status(304).end();
      return;
    }
    const body = Buffer.from(frame.html, 'utf8');
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.setHeader('content-length', String(body.length));
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('cross-origin-resource-policy', 'cross-origin');
    response.setHeader(
      'content-security-policy',
      [
        "default-src 'none'",
        // The page's own look: its inlined assets, its styles, and — deliberately — images, fonts and
        // media it points at on the public internet. What the platform will not do is fetch them.
        "img-src data: blob: https:",
        "style-src 'unsafe-inline' data: https:",
        "font-src data: https:",
        "media-src data: blob: https:",
        "form-action 'none'",
        "base-uri 'none'",
        'sandbox allow-same-origin',
      ].join('; '),
    );
    response.status(200).end(body);
  }

  @Post()
  @RequireRole(Role.DEVELOPER)
  @RequireScopes(McpScope.SYNC_PUSH)
  async upload(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Body(zodBody(uploadSchema)) body: MockupUploadBody,
  ) {
    return this.mockups.upload(actor, projectId, body);
  }

  @Delete(':mockupId')
  @RequireRole(Role.DEVELOPER)
  // The same scope as the upload: a token that may not put a sketch on the platform should not be
  // able to take one off it either.
  @RequireScopes(McpScope.SYNC_PUSH)
  async remove(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('mockupId') mockupId: string,
  ) {
    return this.mockups.remove(actor, projectId, mockupId);
  }
}
