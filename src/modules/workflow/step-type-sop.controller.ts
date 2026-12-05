import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { ConfigService } from '../../config/config.service';
import { ApiDoc } from '../../docs/api-doc';
import { downloadUrlResponseSchema, startUploadResponseSchema, versionResponseSchema } from '../files/file-response';
import type { FileResponse, UploadResponse, VersionResponse } from '../files/file-response';
import { FilesService } from '../files/files.service';
import { CurrentTenant, CurrentUser } from '../identity/auth-context';
import type { TenantAuth } from '../identity/auth-context';
import { RequirePermission } from '../identity/route-markers';
import { sopUploadSchema } from './sop.controller';
import { WorkflowStepTypesService } from './workflow-step-types.service';

const idSchema = z.uuid();

const NEVER_REMOVED = "A step type's SOP files are never removed; a workflow step that copied one keeps its version.";

/**
 * A step type's instructions (SOP). People who edit workflows upload them here without needing the files
 * routes; the file belongs to the step type. The step type takes it by `sop_file_version_id` when it is
 * replaced, and a workflow step of that type may take the same version.
 */
@Controller('workflow/step-types/:id')
export class StepTypeSopController {
  private readonly uploadSchema: ReturnType<typeof sopUploadSchema>;

  constructor(
    private readonly files: FilesService,
    private readonly stepTypes: WorkflowStepTypesService,
    config: ConfigService,
  ) {
    this.uploadSchema = sopUploadSchema(config.get('FILE_MAX_BYTES'));
  }

  @ApiDoc({
    summary: "Start an upload of a step type's instructions document, and get a signed upload link.",
    description:
      'PUT the bytes to `upload.url` with exactly `upload.headers`, before `upload.expires_at`, then complete the ' +
      "upload. The finished upload's `version.id` goes in the step type's `sop_file_version_id` when it is replaced, " +
      "and in a workflow step's `sop_file_version_id` of that step type when the steps are saved. " +
      NEVER_REMOVED,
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
      { type: 'step_type', id },
    );
  }

  @ApiDoc({
    summary: "Complete an upload of a step type's instructions once the bytes are in storage.",
    description:
      'Checks the stored object against the declared size and type. A mismatch, or an upload that is missing, is a 409. ' +
      'Completing again returns the version as it is and records nothing more. ' +
      NEVER_REMOVED,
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
    await this.stepTypes.assertExists(auth.tenantId, id);
    const { version, completedNow } = await this.files.completeReporting(auth.tenantId, fileId, versionId, { type: 'step_type', id });
    // Only the call that finished the upload audits it, so completing twice records it once.
    if (completedNow) {
      await this.stepTypes.recordSopUpload(auth, id, fileId, versionId);
    }
    return version;
  }

  @ApiDoc({
    summary: "A short-lived download link for a step type's instructions.",
    description:
      'A step type without instructions is a 404. Instructions whose upload is not complete yet are a 409. ' +
      NEVER_REMOVED,
    response: downloadUrlResponseSchema,
    errors: [400, 404, 409],
  })
  @RequirePermission('workflow.read')
  @Get('sop')
  download(
    @CurrentTenant() tenantId: string,
    @Param('id', new ZodValidationPipe(idSchema)) id: string,
  ): Promise<{ url: string; expires_at: string }> {
    return this.stepTypes.sop(tenantId, id);
  }
}
