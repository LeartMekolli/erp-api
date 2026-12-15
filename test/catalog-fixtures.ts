import { newId } from '../src/common/ids/uuid';
import type { PrismaService } from '../src/database/prisma.service';

/**
 * A design file with one version, written straight to the database as the
 * measuring job would leave it: a 10 mm cube by default. `customerId` makes
 * it that customer's own file.
 */
export async function measuredDesign(
  prisma: PrismaService,
  tenantId: string,
  userId: string,
  options: {
    status?: string;
    measures?: [string, string, string][];
    customerId?: string;
    partnerId?: string;
    /** A workflow's step instructions: a `document` that belongs to the workflow. */
    workflowId?: string;
  } = {},
): Promise<{ fileId: string; versionId: string }> {
  const measures = options.measures ?? [
    ['volume', '1000', 'mm3'],
    ['surface_area', '600', 'mm2'],
    ['bounding_box_x', '10', 'mm'],
    ['bounding_box_y', '10', 'mm'],
    ['bounding_box_z', '10', 'mm'],
  ];
  return prisma.inTenant(tenantId, async (tx) => {
    const file = await tx.file.create({
      data: {
        // A partner's own file is a photo: its moves take only images.
        kind: options.workflowId ? 'document' : options.partnerId ? 'image' : 'design',
        name: 'part.stl',
        declaredUnit: 'mm',
        createdByUserId: userId,
        ...(options.workflowId ? { ownerType: 'workflow', ownerId: options.workflowId } : {}),
        ...(options.customerId ? { ownerType: 'customer', ownerId: options.customerId } : {}),
        // A partner's own file, such as the QC photo its moves attach.
        ...(options.partnerId ? { ownerType: 'partner', ownerId: options.partnerId } : {}),
      },
    });
    const version = await tx.fileVersion.create({
      data: {
        fileId: file.id,
        number: 1,
        storageKey: `test/${tenantId}/${newId()}`,
        originalName: 'part.stl',
        contentType: 'model/stl',
        size: 684,
        status: options.status ?? 'measured',
        uploadedByUserId: userId,
        completedAt: new Date(),
      },
    });
    await tx.measure.createMany({
      data: measures.map(([type, value, unit]) => ({ fileVersionId: version.id, type, value, unit })),
    });
    return { fileId: file.id, versionId: version.id };
  });
}
