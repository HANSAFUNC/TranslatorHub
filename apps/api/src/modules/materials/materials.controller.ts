import { Body, Controller, Delete, Get, Param, Patch, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Role, localeTagSchema } from '@localehub/contracts';
import { z } from 'zod';
import { Actor, RequireRole, type ActorContext } from '../../common/auth';
import { RawResponse } from '../../common/response.interceptor';
import { zodBody } from '../../common/zod.pipe';
import { MaterialsService } from './materials.service';

const uploadSchema = z.object({
  name: z.string().trim().min(1).max(255),
  /** Base64 or data URL; the real format and size are checked from the decoded bytes. */
  imageBase64: z.string().min(1),
});

const translateSchema = z.object({
  /** Omitted means every active target locale other than Chinese/English. */
  targetLocales: z.array(localeTagSchema).max(80).optional(),
});

const segmentsSchema = z.object({
  segments: z
    .array(
      z.object({
        zh: z.string().max(10000),
        en: z.string().max(10000),
      }),
    )
    .max(2000),
});

@Controller('projects/:projectId/materials')
export class MaterialsController {
  constructor(private readonly materials: MaterialsService) {}

  @Get()
  async list(@Actor() actor: ActorContext, @Param('projectId') projectId: string) {
    return this.materials.list(actor, projectId);
  }

  @Post()
  @RequireRole(Role.TRANSLATOR)
  async upload(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Body(zodBody(uploadSchema)) body: z.infer<typeof uploadSchema>,
  ) {
    return this.materials.upload(actor, projectId, body);
  }

  @Post(':materialId/recognize')
  @RequireRole(Role.TRANSLATOR)
  async recognize(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('materialId') materialId: string,
  ) {
    return this.materials.recognize(actor, projectId, materialId);
  }

  @Post(':materialId/translate')
  @RequireRole(Role.TRANSLATOR)
  async translate(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('materialId') materialId: string,
    @Body(zodBody(translateSchema)) body: z.infer<typeof translateSchema>,
  ) {
    return this.materials.translate(actor, projectId, materialId, body);
  }

  @Patch(':materialId/segments')
  @RequireRole(Role.TRANSLATOR)
  async updateSegments(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('materialId') materialId: string,
    @Body(zodBody(segmentsSchema)) body: z.infer<typeof segmentsSchema>,
  ) {
    return this.materials.updateSegments(actor, projectId, materialId, body);
  }

  @RawResponse()
  @Get(':materialId/image')
  async image(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('materialId') materialId: string,
    @Res() response: Response,
  ) {
    const row = await this.materials.image(actor, projectId, materialId);
    const bytes = Buffer.from(row.image.buffer, row.image.byteOffset, row.image.byteLength);
    const etag = `"${row.contentHash.slice(0, 32)}"`;
    response.setHeader('content-type', row.mimeType);
    response.setHeader('content-length', String(bytes.length));
    response.setHeader('etag', etag);
    response.setHeader('cache-control', 'private, no-cache');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('cross-origin-resource-policy', 'cross-origin');
    response.end(bytes);
  }

  @Delete(':materialId')
  @RequireRole(Role.TRANSLATOR)
  async remove(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Param('materialId') materialId: string,
  ) {
    return this.materials.remove(actor, projectId, materialId);
  }
}
