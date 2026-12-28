import { Body, Controller, Param, Post } from '@nestjs/common';
import { Role, localeTagSchema } from '@localehub/contracts';
import { AiService } from '@localehub/domain';
import { z } from 'zod';
import { Actor, RequireRole, type ActorContext } from '../../common/auth';
import { zodBody } from '../../common/zod.pipe';
import { PrismaService } from '../../common/prisma.service';

const translateImageSchema = z.object({
  /** Base64 or data URL; the real format and size are checked from the decoded bytes. */
  imageBase64: z.string().min(1),
  mimeType: z.string().max(100).optional(),
  /** Omitted means every active target locale of the project. */
  targetLocales: z.array(localeTagSchema).max(80).optional(),
});

@Controller('projects/:projectId/materials')
export class MaterialsController {
  constructor(private readonly prisma: PrismaService) {}

  @Post('translate-image')
  @RequireRole(Role.TRANSLATOR)
  async translateImage(
    @Actor() actor: ActorContext,
    @Param('projectId') projectId: string,
    @Body(zodBody(translateImageSchema)) body: z.infer<typeof translateImageSchema>,
  ) {
    const service = new AiService(this.prisma);
    return service.translateMaterialImage(actor, projectId, body);
  }
}
