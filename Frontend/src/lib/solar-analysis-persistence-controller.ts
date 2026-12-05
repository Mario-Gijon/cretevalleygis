import type { SolarAnalysisIdentity, SolarZonalStatistics } from "./solar-zonal-analysis.ts";
import {
  getSolarAnalysisSnapshot,
  listSolarAnalysisSnapshots,
  saveSolarAnalysisSnapshot,
  SolarPersistenceApiError,
  SolarPersistenceCompatibilityError,
  SolarPersistenceContractError,
  type SolarAnalysisDetail,
  type SolarAnalysisPage,
  type SolarHistoryFilters,
} from "./solar-analysis-persistence.ts";

export type SolarSaveState =
  | { status: "idle" | "saving" | "saved" | "error" | "uncertain" | "conflict"; message?: string; analysisId?: string; httpStatus?: number };

export type SolarHydrationState = { status: "idle" | "loading" | "loaded" | "error"; message?: string };
export type SolarHistoryState = { status: "idle" | "loading" | "loaded" | "error"; page?: SolarAnalysisPage; message?: string };
export type SolarHistoricalDetailState = { status: "idle" | "loading" | "loaded" | "error"; detail?: SolarAnalysisDetail; message?: string };

type IdentityRecord = {
  hydration: SolarHydrationState;
  currentByProduct: Map<string, SolarAnalysisDetail>;
  saves: Map<string, SolarSaveState>;
  history: SolarHistoryState;
  historyRequestKey: string | null;
  historicalDetail: SolarHistoricalDetailState;
  selectedHistoryId: string | null;
};

export type SolarPersistenceIdentityState = {
  hydration: SolarHydrationState;
  savedForProduct: SolarAnalysisDetail | null;
  save: SolarSaveState;
  history: SolarHistoryState;
  historicalDetail: SolarHistoricalDetailState;
  selectedHistoryId: string | null;
};

export type SolarIdentityCurrentCheck = (requireEligible?: boolean) => boolean;
type Requester = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type ActiveRead = { controller: AbortController; id: number; identityKey: string };
const MAX_CACHED_SURFACES = 16;
const MAX_CURRENT_PRODUCTS_PER_SURFACE = 32;

function identityRecord(): IdentityRecord {
  return {
    hydration: { status: "idle" },
    currentByProduct: new Map(),
    saves: new Map(),
    history: { status: "idle" },
    historyRequestKey: null,
    historicalDetail: { status: "idle" },
    selectedHistoryId: null,
  };
}

function keyFor(identity: SolarAnalysisIdentity): string {
  return identity.key;
}

function safeError(error: unknown, fallback: string): { status: "error" | "uncertain" | "conflict"; message: string; httpStatus?: number } {
  if (error instanceof SolarPersistenceCompatibilityError) return { status: "error", message: error.message };
  if (error instanceof SolarPersistenceContractError) return { status: "error", message: "La respuesta del servidor no coincide con el contrato solar admitido." };
  if (error instanceof SolarPersistenceApiError) {
    if (error.outcomeUncertain) return { status: "uncertain", message: error.message, ...(error.status ? { httpStatus: error.status } : {}) };
    if (error.status === 409 || error.status === 412) return { status: "conflict", message: error.message, httpStatus: error.status };
    return { status: "error", message: error.message, ...(error.status ? { httpStatus: error.status } : {}) };
  }
  return { status: "error", message: fallback };
}

/** Context-scoped store for current snapshots, saves, and paged history. */
export class SolarAnalysisPersistenceController {
  private readonly request: Requester;
  private contextKey = "";
  private identityKeys = new Map<string, string>();
  private records = new Map<string, IdentityRecord>();
  private reads = new Map<string, ActiveRead>();
  private activeSave: { requestKey: string; identityKey: string; id: number; controller: AbortController } | null = null;
  private requestId = 0;
  private version = 0;
  private listeners = new Set<() => void>();
  private disposed = false;

  constructor(request: Requester) {
    this.request = request;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): number => this.version;

  updateSnapshot(contextKey: string, identities: readonly SolarAnalysisIdentity[]): void {
    this.disposed = false;
    const changedContext = contextKey !== this.contextKey;
    if (changedContext) {
      for (const operation of this.reads.values()) operation.controller.abort();
      this.reads.clear();
      this.records.clear();
      this.contextKey = contextKey;
    }
    const next = new Map(identities.map((identity) => [identity.surfaceId, identity.key]));
    for (const [surfaceId, oldKey] of this.identityKeys) {
      if (next.get(surfaceId) !== oldKey) {
        for (const [readKey, operation] of this.reads) {
          if (operation.identityKey === oldKey) {
            operation.controller.abort();
            this.reads.delete(readKey);
          }
        }
        this.records.delete(oldKey);
      }
    }
    this.identityKeys = next;
    // Active writes are deliberately allowed to settle; they may already have committed.
    // Abort the browser wait and use operation tokens so late responses cannot be published elsewhere.
    if (this.activeSave && this.activeSave.identityKey !== [...next.values()].find((key) => key === this.activeSave?.identityKey)) {
      this.activeSave.controller.abort();
    }
    this.notify();
  }

  stateFor(identity: SolarAnalysisIdentity, productId: string): SolarPersistenceIdentityState {
    const record = this.records.get(keyFor(identity));
    if (record) this.touchRecord(identity.key, record);
    return {
      hydration: record?.hydration ?? { status: "idle" },
      savedForProduct: record?.currentByProduct.get(productId) ?? null,
      save: record?.saves.get(productId) ?? { status: "idle" },
      history: record?.history ?? { status: "idle" },
      historicalDetail: record?.historicalDetail ?? { status: "idle" },
      selectedHistoryId: record?.selectedHistoryId ?? null,
    };
  }

  currentProductsFor(identity: SolarAnalysisIdentity): SolarAnalysisDetail[] {
    const record = this.records.get(keyFor(identity));
    if (record) this.touchRecord(identity.key, record);
    return [...(record?.currentByProduct.values() ?? [])];
  }

  hasActiveSave(): boolean {
    return this.activeSave !== null;
  }

  async hydrate(identity: SolarAnalysisIdentity, isCurrent: SolarIdentityCurrentCheck): Promise<void> {
    const persistent = identity.persistentIdentity;
    if (!persistent || !this.isCurrent(identity) || !isCurrent(false)) return;
    const record = this.record(identity);
    if (record.hydration.status === "loading" || record.hydration.status === "loaded") return;
    const controller = new AbortController();
    const readKey = `${identity.key}|hydrate`;
    const op = this.beginRead(readKey, identity.key, controller);
    record.hydration = { status: "loading" };
    this.notify();
    try {
      const currentSummaries = [];
      let offset = 0;
      for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
        if (!this.isReadCurrent(identity, readKey, op, isCurrent)) return;
        const page = await listSolarAnalysisSnapshots(identity, { currentOnly: true, limit: 100, offset }, this.request, controller.signal);
        if (!this.isReadCurrent(identity, readKey, op, isCurrent)) return;
        currentSummaries.push(...page.items.filter((item) => item.is_latest_for_revision_and_product));
        if (!page.has_more || page.next_offset === null) break;
        offset = page.next_offset;
      }
      const latestByProduct = new Map<string, (typeof currentSummaries)[number]>();
      currentSummaries.forEach((item) => {
        const previous = latestByProduct.get(item.product_id);
        if (!previous || Date.parse(item.calculated_at) > Date.parse(previous.calculated_at)
          || (item.calculated_at === previous.calculated_at && Date.parse(item.saved_at) > Date.parse(previous.saved_at))) {
          latestByProduct.set(item.product_id, item);
        }
      });
      const details = await Promise.all([...latestByProduct.values()].map((item) =>
        getSolarAnalysisSnapshot(identity, item.id, this.request, controller.signal)));
      if (!this.isReadCurrent(identity, readKey, op, isCurrent)) return;
      record.currentByProduct.clear();
      details.slice(0, MAX_CURRENT_PRODUCTS_PER_SURFACE).forEach((detail) => {
        if (detail.is_current_revision && detail.is_latest_for_revision_and_product) record.currentByProduct.set(detail.product_id, detail);
      });
      record.hydration = { status: "loaded" };
    } catch (error) {
      if (!this.isReadCurrent(identity, readKey, op, isCurrent)) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      record.hydration = { status: "error", message: safeError(error, "No se pudo recuperar el análisis guardado.").message };
    } finally {
      this.finishRead(readKey, op);
      this.notify();
    }
  }

  async save(
    identity: SolarAnalysisIdentity,
    productId: string,
    result: SolarZonalStatistics,
    executionFingerprint: string | null,
    isCurrent: SolarIdentityCurrentCheck,
  ): Promise<void> {
    const persistent = identity.persistentIdentity;
    if (!persistent || !executionFingerprint || !/^[a-f\d]{64}$/.test(executionFingerprint)
      || result.product.id !== productId || !this.isCurrent(identity) || !isCurrent(true) || this.activeSave) return;
    const record = this.record(identity);
    const requestKey = `${identity.key}|${productId}|${++this.requestId}`;
    const activeSave = { requestKey, identityKey: identity.key, id: ++this.requestId, controller: new AbortController() };
    const operationId = activeSave.id;
    record.saves.set(productId, { status: "saving" });
    this.activeSave = activeSave;
    this.notify();
    try {
      const saved = await saveSolarAnalysisSnapshot(identity, productId, executionFingerprint, this.request, activeSave.controller.signal);
      if (!this.isCurrent(identity) || !isCurrent(true) || this.activeSave !== activeSave || operationId !== activeSave.id) return;
      const detail = saved.detail;
      if (detail.project_id !== persistent.projectId || detail.geometry_id !== persistent.geometryId
        || detail.geometry_revision !== persistent.geometryRevision || detail.product_id !== productId
        || detail.execution_fingerprint !== executionFingerprint) {
        record.saves.set(productId, { status: "conflict", message: "El servidor devolvió un snapshot distinto del análisis solicitado." });
        return;
      }
      if (detail.is_current_revision && detail.is_latest_for_revision_and_product) {
        record.currentByProduct.set(productId, detail);
        record.saves.set(productId, { status: "saved", analysisId: detail.id, httpStatus: saved.status });
        this.abortRead(`${identity.key}|history`);
        record.history = { status: "idle" };
        record.historyRequestKey = null;
      } else {
        record.saves.set(productId, { status: "conflict", message: "La geometría cambió durante el guardado. Recupera la revisión actual y vuelve a analizar." });
      }
    } catch (error) {
      if (!this.isCurrent(identity) || !isCurrent(true) || this.activeSave !== activeSave || operationId !== activeSave.id) return;
      const failure = safeError(error, "No se pudo guardar el análisis solar.");
      record.saves.set(productId, { ...failure, ...(failure.httpStatus ? { httpStatus: failure.httpStatus } : {}) });
    } finally {
      if (this.activeSave === activeSave) this.activeSave = null;
      if (!this.disposed) this.notify();
    }
  }

  retrySave(identity: SolarAnalysisIdentity, productId: string): void {
    const record = this.record(identity);
    const state = record.saves.get(productId);
    if (state?.status === "uncertain") {
      record.saves.set(productId, { status: "idle", message: "Comprueba el historial antes de reintentar el guardado idempotente." });
      this.notify();
    }
  }

  clearConflictForRecalculation(identity: SolarAnalysisIdentity, productId: string): void {
    const record = this.records.get(keyFor(identity));
    if (record?.saves.get(productId)?.status === "conflict") {
      record.saves.set(productId, { status: "idle" });
      this.notify();
    }
  }

  async loadHistory(identity: SolarAnalysisIdentity, filters: SolarHistoryFilters, isCurrent: SolarIdentityCurrentCheck): Promise<void> {
    if (!identity.persistentIdentity || !this.isCurrent(identity) || !isCurrent(false)) return;
    const requestKey = JSON.stringify([filters.productId ?? null, filters.geometryRevision ?? null, filters.currentOnly ?? null, filters.offset ?? 0]);
    const record = this.record(identity);
    if (record.history.status === "loading" && record.historyRequestKey === requestKey) return;
    const controller = new AbortController();
    const readKey = `${identity.key}|history`;
    const op = this.beginRead(readKey, identity.key, controller);
    record.historyRequestKey = requestKey;
    record.history = { status: "loading" };
    record.selectedHistoryId = null;
    record.historicalDetail = { status: "idle" };
    this.notify();
    try {
      const page = await listSolarAnalysisSnapshots(identity, filters, this.request, controller.signal);
      if (!this.isReadCurrent(identity, readKey, op, isCurrent)) return;
      record.history = { status: "loaded", page };
    } catch (error) {
      if (!this.isReadCurrent(identity, readKey, op, isCurrent)) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      record.history = { status: "error", message: safeError(error, "No se pudo consultar el historial solar.").message };
    } finally {
      this.finishRead(readKey, op);
      this.notify();
    }
  }

  async selectHistory(identity: SolarAnalysisIdentity, analysisId: string, isCurrent: SolarIdentityCurrentCheck): Promise<void> {
    if (!identity.persistentIdentity || !this.isCurrent(identity) || !isCurrent(false)) return;
    const record = this.record(identity);
    record.selectedHistoryId = analysisId;
    record.historicalDetail = { status: "loading" };
    const controller = new AbortController();
    const readKey = `${identity.key}|detail`;
    const op = this.beginRead(readKey, identity.key, controller);
    this.notify();
    try {
      const detail = await getSolarAnalysisSnapshot(identity, analysisId, this.request, controller.signal);
      if (!this.isReadCurrent(identity, readKey, op, isCurrent) || record.selectedHistoryId !== analysisId) return;
      record.historicalDetail = { status: "loaded", detail };
      if (detail.is_current_revision && detail.is_latest_for_revision_and_product) {
        record.currentByProduct.set(detail.product_id, detail);
      }
    } catch (error) {
      if (!this.isReadCurrent(identity, readKey, op, isCurrent) || record.selectedHistoryId !== analysisId) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      record.historicalDetail = { status: "error", message: safeError(error, "No se pudo recuperar el snapshot histórico.").message };
    } finally {
      this.finishRead(readKey, op);
      this.notify();
    }
  }

  returnToCurrent(identity: SolarAnalysisIdentity): void {
    const record = this.records.get(keyFor(identity));
    if (!record) return;
    this.abortRead(`${identity.key}|detail`);
    record.selectedHistoryId = null;
    record.historicalDetail = { status: "idle" };
    this.notify();
  }

  dispose(): void {
    this.disposed = true;
    this.reads.forEach((operation) => operation.controller.abort());
    this.reads.clear();
    this.activeSave?.controller.abort();
    this.activeSave = null;
    this.listeners.clear();
  }

  private record(identity: SolarAnalysisIdentity): IdentityRecord {
    let record = this.records.get(identity.key);
    if (!record) {
      record = identityRecord();
      this.records.set(identity.key, record);
      while (this.records.size > MAX_CACHED_SURFACES) {
        const oldestKey = this.records.keys().next().value as string;
        this.records.delete(oldestKey);
        for (const [readKey, operation] of this.reads) {
          if (operation.identityKey === oldestKey) {
            operation.controller.abort();
            this.reads.delete(readKey);
          }
        }
        if (this.activeSave?.identityKey === oldestKey) this.activeSave.controller.abort();
      }
    } else {
      this.touchRecord(identity.key, record);
    }
    return record;
  }

  private touchRecord(identityKey: string, record: IdentityRecord): void {
    this.records.delete(identityKey);
    this.records.set(identityKey, record);
  }

  private isCurrent(identity: SolarAnalysisIdentity): boolean {
    return !this.disposed && identity.contextKey === this.contextKey
      && this.identityKeys.get(identity.surfaceId) === identity.key;
  }

  private beginRead(readKey: string, identityKey: string, controller: AbortController): number {
    this.reads.get(readKey)?.controller.abort();
    const id = ++this.requestId;
    this.reads.set(readKey, { controller, id, identityKey });
    return id;
  }

  private isReadCurrent(identity: SolarAnalysisIdentity, readKey: string, op: number, isCurrent: SolarIdentityCurrentCheck): boolean {
    const active = this.reads.get(readKey);
    return active?.id === op && !active.controller.signal.aborted && this.isCurrent(identity) && isCurrent(false);
  }

  private finishRead(readKey: string, op: number): void {
    if (this.reads.get(readKey)?.id === op) this.reads.delete(readKey);
  }

  private abortRead(readKey: string): void {
    this.reads.get(readKey)?.controller.abort();
    this.reads.delete(readKey);
  }

  private notify(): void {
    if (this.disposed) return;
    this.version += 1;
    this.listeners.forEach((listener) => listener());
  }
}
