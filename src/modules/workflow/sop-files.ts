/** A finished upload: completing queues file.measure, which moves even a PDF on to measuring, then measured. */
const FINISHED = ['uploaded', 'measuring', 'measured'];

/** Who may own the instructions a workflow step or a step type uses. */
export interface SopOwner {
  type: 'workflow' | 'step_type';
  id: string;
}

/** A file version as read to check it as instructions. */
export interface SopCandidate {
  status: string;
  file: { kind: string; ownerType: string | null; ownerId: string | null };
}

/** Whether `version` is a finished document upload owned by one of `owners`. */
export function isFinishedSop(version: SopCandidate, owners: SopOwner[]): boolean {
  const { kind, ownerType, ownerId } = version.file;
  return (
    FINISHED.includes(version.status) && kind === 'document' && owners.some((owner) => owner.type === ownerType && owner.id === ownerId)
  );
}
