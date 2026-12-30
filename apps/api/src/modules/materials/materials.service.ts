import { Injectable } from '@nestjs/common';
import { ErrorCode, LocaleHubError, Role, contentHash } from '@localehub/contracts';
import { assertRole, type ActorContext } from '@localehub/permissions';
import { AiService, decodeMaterialImage } from '@localehub/domain';
import { Prisma } from '@localehub/database';
import { PrismaService } from '../../common/prisma.service';

const MATERIAL_SELECT = {
  id: true,
  projectId: true,
  name: true,
  mimeType: true,
  byteSize: true,
  contentHash: true,
  sourceLocale: true,
  targetLocales: true,
  segments: true,
  provider: true,
  recognizedAt: true,
  translatedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface BaseSegment {
  zh: string;
  en: string;
}

function readBaseSegments(value: Prisma.JsonValue): BaseSegment[] | null {
  if (!Array.isArray(value)) return null;
  const segments: BaseSegment[] = [];
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    segments.push({
      zh: typeof record.zh === 'string' ? record.zh : '',
      en: typeof record.en === 'string' ? record.en : '',
    });
  }
  return segments;
}

/**
 * Image material translation, persisted per project.
 *
 * Upload stores the image; recognize produces editable Chinese and English bases; translate uses
 * those two bases to fill the project's other target languages. Results are saved on the row so the
 * list survives a refresh. No review status, translation memory or repository sync is involved.
 */
@Injectable()
export class MaterialsService {
  constructor(private readonly prisma: PrismaService) {}

  private dto(row: {
    id: string;
    projectId: string;
    name: string;
    mimeType: string;
    byteSize: number;
    contentHash: string;
    sourceLocale: string;
    targetLocales: string[];
    segments: Prisma.JsonValue;
    provider: string | null;
    recognizedAt: Date | null;
    translatedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      mimeType: row.mimeType,
      byteSize: row.byteSize,
      contentHash: row.contentHash,
      sourceLocale: row.sourceLocale,
      targetLocales: row.targetLocales,
      segments: (row.segments as unknown) ?? null,
      provider: row.provider,
      recognizedAt: row.recognizedAt,
      translatedAt: row.translatedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      imagePath: `/projects/${row.projectId}/materials/${row.id}/image`,
    };
  }

  async list(actor: ActorContext, projectId: string) {
    assertRole(actor, projectId, Role.READONLY);
    return this.prisma.tenant.withOrganization(actor.organizationId, async (tx) => {
      const rows = await tx.materialAsset.findMany({
        where: { projectId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: MATERIAL_SELECT,
      });
      return rows.map((row) => this.dto(row));
    });
  }

  async upload(actor: ActorContext, projectId: string, input: { name: string; imageBase64: string }) {
    assertRole(actor, projectId, Role.TRANSLATOR);
    const image = decodeMaterialImage({ imageBase64: input.imageBase64 });
    const bytes = Buffer.from(image.base64, 'base64');
    return this.prisma.tenant.withOrganization(actor.organizationId, async (tx) => {
      const project = await tx.project.findUnique({
        where: { id: projectId },
        select: { sourceLocale: true },
      });
      if (!project) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Project ${projectId} not found`, 404);
      const row = await tx.materialAsset.create({
        data: {
          organizationId: actor.organizationId,
          projectId,
          name: input.name.trim().slice(0, 255) || '素材图片',
          mimeType: image.mimeType,
          byteSize: image.byteSize,
          contentHash: contentHash(image.base64),
          image: new Uint8Array(bytes),
          sourceLocale: project.sourceLocale,
          targetLocales: [],
          createdById: actor.userId,
        },
        select: MATERIAL_SELECT,
      });
      return this.dto(row);
    });
  }

  async recognize(actor: ActorContext, projectId: string, materialId: string) {
    assertRole(actor, projectId, Role.TRANSLATOR);
    const row = await this.prisma.tenant.withOrganization(actor.organizationId, (tx) =>
      tx.materialAsset.findFirst({
        where: { id: materialId, projectId },
        select: { id: true, image: true },
      }),
    );
    if (!row) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Material ${materialId} not found`, 404);
    const base64 = Buffer.from(row.image).toString('base64');
    const result = await new AiService(this.prisma).recognizeMaterialImage(actor, projectId, {
      imageBase64: base64,
    });
    const segments = result.segments.map((segment) => ({ ...segment, translations: {} }));
    const updated = await this.prisma.tenant.withOrganization(actor.organizationId, (tx) =>
      tx.materialAsset.update({
        where: { id: materialId },
        data: {
          sourceLocale: result.sourceLocale,
          segments: segments as unknown as Prisma.InputJsonValue,
          provider: result.provider,
          recognizedAt: new Date(),
          translatedAt: null,
          targetLocales: [],
        },
        select: MATERIAL_SELECT,
      }),
    );
    return this.dto(updated);
  }

  async translate(
    actor: ActorContext,
    projectId: string,
    materialId: string,
    input: { targetLocales?: string[] | null },
  ) {
    assertRole(actor, projectId, Role.TRANSLATOR);
    const row = await this.prisma.tenant.withOrganization(actor.organizationId, (tx) =>
      tx.materialAsset.findFirst({
        where: { id: materialId, projectId },
        select: { id: true, segments: true, recognizedAt: true },
      }),
    );
    if (!row) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Material ${materialId} not found`, 404);
    if (!row.recognizedAt) {
      throw new LocaleHubError(ErrorCode.CONFLICT, '请先识别中英文，再翻译其他语言', 409);
    }
    const base = readBaseSegments(row.segments) ?? [];
    const result = await new AiService(this.prisma).translateMaterialSegments(actor, projectId, {
      segments: base,
      targetLocales: input.targetLocales ?? null,
    });
    const updated = await this.prisma.tenant.withOrganization(actor.organizationId, (tx) =>
      tx.materialAsset.update({
        where: { id: materialId },
        data: {
          sourceLocale: result.sourceLocale,
          targetLocales: result.targetLocales,
          segments: result.segments as unknown as Prisma.InputJsonValue,
          provider: result.provider,
          translatedAt: new Date(),
        },
        select: MATERIAL_SELECT,
      }),
    );
    return this.dto(updated);
  }

  async updateSegments(
    actor: ActorContext,
    projectId: string,
    materialId: string,
    input: { segments: BaseSegment[] },
  ) {
    assertRole(actor, projectId, Role.TRANSLATOR);
    const row = await this.prisma.tenant.withOrganization(actor.organizationId, (tx) =>
      tx.materialAsset.findFirst({
        where: { id: materialId, projectId },
        select: { id: true, recognizedAt: true },
      }),
    );
    if (!row) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Material ${materialId} not found`, 404);
    if (!row.recognizedAt) {
      throw new LocaleHubError(ErrorCode.CONFLICT, '请先识别中英文，再编辑', 409);
    }
    const segments = input.segments.map((segment) => ({
      zh: segment.zh ?? '',
      en: segment.en ?? '',
      translations: {},
    }));
    const updated = await this.prisma.tenant.withOrganization(actor.organizationId, (tx) =>
      tx.materialAsset.update({
        where: { id: materialId },
        data: {
          segments: segments as unknown as Prisma.InputJsonValue,
          targetLocales: [],
          translatedAt: null,
        },
        select: MATERIAL_SELECT,
      }),
    );
    return this.dto(updated);
  }

  async image(actor: ActorContext, projectId: string, materialId: string) {
    assertRole(actor, projectId, Role.READONLY);
    const row = await this.prisma.tenant.withOrganization(actor.organizationId, (tx) =>
      tx.materialAsset.findFirst({
        where: { id: materialId, projectId },
        select: { image: true, mimeType: true, contentHash: true },
      }),
    );
    if (!row) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Material ${materialId} not found`, 404);
    return row;
  }

  async remove(actor: ActorContext, projectId: string, materialId: string) {
    assertRole(actor, projectId, Role.TRANSLATOR);
    return this.prisma.tenant.withOrganization(actor.organizationId, async (tx) => {
      const deleted = await tx.materialAsset.deleteMany({ where: { id: materialId, projectId } });
      if (!deleted.count) throw new LocaleHubError(ErrorCode.NOT_FOUND, `Material ${materialId} not found`, 404);
      return { deleted: true };
    });
  }
}
