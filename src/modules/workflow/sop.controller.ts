import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ConfigService } from '../../config/config.service';
import { ApiDoc } from '../../docs/api-doc';
import { downloadUrlResponseSchema, startUploadResponseSchema, versionResponseSchema } from '../files/file-response';
import type { UploadResponse, VersionResponse, FileResponse } from '../files/file-response';
import { uploadSchemas } from '../files/files.controller';
import { FilesService } from '../files/files.service';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { WorkflowsService } from './workflows.service';

const idSchema = z.uuid();
const keySchema = z.string().min(1).max(100);

/** What a step's instructions upload takes: a name, a type and a size; it is always a `document`. */
export const sopUploadSchema = (maxBytes: number) => uploadSchemas(maxBytes).version;

/**
 * Step instructions (SOPs). People who edit workflows upload them here without needing the files routes; the
 * file belongs to the workflow, and a step takes it by `sop_file_version_id` when the steps are saved.
 */
@Controller('workflow/workflows/:id')
export class SopController {
  private readonly uploadSchema: ReturnType<typeof sopUploadSchema>;

  constructor(
    private readonly files: FilesService,
    private readonly workflows: WorkflowsService,
    config: ConfigService,
  ) {
    this.uploadSchema = sopUploadSchema(config.get('FILE_MAX_BYTES'));
  }

  @ApiDoc({
    summary: "Start an upload of a step's instructions document, and get a signed upload link.",
    description:
      'PUT the bytes to `upload.url` with exactly `upload.headers`, before `upload.expires_at`, then complete the ' +
      "upload. The finished upload's `version.id` goes in a step's `sop_file_version_id` when the steps are saved.",
    body: ({ fileMaxBytes }) => sopUploadSchema(fileMaxBytes),
    response: startUploadResponseSchema,
    errors: [400, 404],
  })
  @RequirePermission('workflow.write')
  @Post('sop-uploads')
  start(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Body() body: unknown,
  ): Promise<{ file: FileResponse; version: VersionResponse; upload: UploadResponse }> {
    const input = this.uploadSchema.parse(body);
    return this.files.start(
      auth,
      { kind: 'document', name: input.name, contentType: input.content_type, size: input.size },
      { type: 'workflow', id },
    );
  }

  @ApiDoc({
    summary: "Complete an upload of a step's instructions once the bytes are in storage.",
    description:
      'Checks the stored object against the declared size and type. A mismatch, or an upload that is missing, is a 409.',
    response: versionResponseSchema,
    errors: [400, 404, 409],
  })
  @RequirePermission('workflow.write')
  @Post('sop-uploads/:fileId/versions/:versionId/complete')
  @HttpCode(200)
  async complete(
    @CurrentUser() auth: TenantAuth,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Param('fileId', new ZodValidationPipe(idSchema)) fileId: string,
    @Param('versionId', new ZodValidationPipe(idSchema)) versionId: string,
  ): Promise<VersionResponse> {
    const { version, completedNow } = await this.files.completeReporting(auth.tenantId, fileId, versionId, { type: 'workflow', id });
    // Only the call that finished the upload audits it, so completing twice records it once.
    if (completedNow) {
      await this.workflows.recordSopUpload(auth, id, fileId, versionId);
    }
    return version;
  }

  @ApiDoc({
    summary: "A short-lived download link for a step's instructions in the workflow's current version.",
    description:
      'A step without instructions, or a step the current version does not have, is a 404. Instructions whose ' +
      'upload is not complete yet are a 409.',
    response: downloadUrlResponseSchema,
    errors: [400, 404, 409],
  })
  @RequirePermission('workflow.read')
  @Get('steps/:key/sop')
  download(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
    @Param('key', new ZodValidationPipe(keySchema)) key: string,
  ): Promise<{ url: string; expires_at: string }> {
    return this.workflows.sop(tenantId, id, key);
  }
}
