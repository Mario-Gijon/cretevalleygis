import type { StoredGeometry } from "./projects-api.js";

export type WorkspaceIdentity = { projectId: string | null; generation: number };

export type PersistenceOperationToken = {
  localId: string;
  projectId: string;
  generation: number;
  operationId: number;
};

/** Small synchronous gate shared by every persistence action in a workspace. */
export class PersistenceOperationGate {
  private generation = 0;
  private sequence = 0;
  private projectId: string | null = null;
  private transitioning = false;
  private readonly active = new Map<string, PersistenceOperationToken>();
  private readonly latest = new Map<string, number>();
  private readonly reservedCandidates = new Map<string, string>();

  get activeCount(): number { return this.active.size; }
  get isTransitioning(): boolean { return this.transitioning; }
  isBusy(localId: string): boolean { return this.active.has(localId); }

  beginTransition(): boolean {
    if (this.active.size > 0) return false;
    this.transitioning = true;
    return true;
  }

  cancelTransition(): void { this.transitioning = false; }

  setWorkspace(projectId: string | null): boolean {
    if (this.active.size > 0) return false;
    this.generation += 1;
    this.projectId = projectId;
    this.transitioning = false;
    this.latest.clear();
    this.reservedCandidates.clear();
    return true;
  }

  captureWorkspace(): WorkspaceIdentity {
    return { projectId: this.projectId, generation: this.generation };
  }

  isWorkspaceCurrent(identity: WorkspaceIdentity): boolean {
    return identity.generation === this.generation && identity.projectId === this.projectId;
  }

  begin(localId: string, projectId: string): PersistenceOperationToken | null {
    if (this.transitioning || this.active.has(localId)) return null;
    const token = { localId, projectId, generation: this.generation, operationId: ++this.sequence };
    this.active.set(localId, token);
    this.latest.set(localId, token.operationId);
    return token;
  }

  isCurrent(token: PersistenceOperationToken): boolean {
    return token.generation === this.generation && this.active.get(token.localId) === token;
  }

  canApply(token: PersistenceOperationToken): boolean {
    return token.generation === this.generation && this.latest.get(token.localId) === token.operationId;
  }

  reserveCandidate(localId: string, geometryId: string): boolean {
    const owner = this.reservedCandidates.get(geometryId);
    if (owner && owner !== localId) return false;
    this.reservedCandidates.set(geometryId, localId);
    return true;
  }

  releaseCandidate(localId: string, geometryId: string): void {
    if (this.reservedCandidates.get(geometryId) === localId) this.reservedCandidates.delete(geometryId);
  }

  finish(token: PersistenceOperationToken): void {
    if (this.active.get(token.localId) === token) this.active.delete(token.localId);
  }
}

export function canAssociateCandidate(
  bindings: Record<string, { projectId: string; geometryId: string }>,
  localId: string,
  projectId: string,
  candidate: StoredGeometry,
): boolean {
  if (candidate.project_id !== projectId) return false;
  return !Object.entries(bindings).some(([boundLocalId, binding]) =>
    boundLocalId !== localId && binding.projectId === projectId && binding.geometryId === candidate.id);
}
