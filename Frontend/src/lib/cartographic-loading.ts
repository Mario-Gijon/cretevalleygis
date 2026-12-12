import type { CartographicLayerId } from "@/lib/cartographic-layers";

export type CartographicLoadId = "base-map" | CartographicLayerId;
export type CartographicLoadStatus = "active" | "uncertain" | "finished" | "error" | "cancelled";
type PendingCartographicLoadStatus = Extract<CartographicLoadStatus, "active" | "uncertain">;
export type CartographicLoadSnapshot = {
  id: CartographicLoadId;
  status: CartographicLoadStatus;
  /** Changes when a new request generation for this logical layer starts. */
  revision: number;
};
export type CartographicLoad = {
  id: CartographicLoadId;
  label: string;
  status?: CartographicLoadStatus;
  revision?: number;
};

const CARTOGRAPHIC_LOAD_LABELS: Record<CartographicLoadId, string> = {
  "base-map": "mapa",
  "high-resolution-imagery": "imágenes de satélite",
  "nasa-observation": "imágenes NASA",
  "solar-irradiation": "energía solar",
  "topography:elevation": "relieve",
  "topography:slope": "pendientes",
  "topography:aspect": "orientación",
  "topography:hillshade": "relieve sombreado",
  "geographic:boundaries": "límites",
  "geographic:localities": "localidades",
  "geographic:rivers": "ríos",
  "geographic:lakes": "lagos",
  "geographic:contours": "curvas de nivel",
};

export function cartographicLoadLabel(id: CartographicLoadId): string {
  return CARTOGRAPHIC_LOAD_LABELS[id];
}

export const CARTOGRAPHIC_LOADING_TIMING = {
  appearanceDelayMs: 300,
  minimumVisibleMs: 400,
  prolongedAfterMs: 5_000,
  completionGraceMs: 180,
  requestWatchdogMs: 20_000,
} as const;

export type CartographicLoadingPresentation = {
  visible: boolean;
  message: string;
  prolonged: boolean;
  uncertain: boolean;
  uncertainLayerIds: CartographicLoadId[];
  layerIds: CartographicLoadId[];
};

export type CartographicLayerIndicatorState = {
  id: CartographicLoadId;
  uncertain: boolean;
};

export type CartographicLoadingScheduler = {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
};

export const browserCartographicLoadingScheduler: CartographicLoadingScheduler = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
};

function uniqueLoads(loads: readonly CartographicLoad[]): CartographicLoad[] {
  const seen = new Set<CartographicLoadId>();
  return loads.filter((load) => {
    if (load.status === "finished" || load.status === "error" || load.status === "cancelled" || seen.has(load.id)) return false;
    seen.add(load.id);
    return true;
  });
}

function presentationMessage(
  loads: readonly CartographicLoad[],
  prolongedIds: ReadonlySet<CartographicLoadId>,
  uncertainIds: ReadonlySet<CartographicLoadId>,
): string {
  if (loads.length === 1) {
    const { id, label } = loads[0];
    if (uncertainIds.has(id)) return `La respuesta de ${label} sigue pendiente…`;
    return prolongedIds.has(id) ? `La carga de ${label} continúa…` : `Cargando ${label}…`;
  }
  const uncertainCount = loads.filter(({ id }) => uncertainIds.has(id)).length;
  if (uncertainCount === loads.length) return `Respuestas pendientes · ${loads.length} capas`;
  if (uncertainCount > 0) return `Actualizando mapa · ${loads.length} capas`;
  return prolongedIds.size > 0
    ? `El mapa sigue actualizándose · ${loads.length} capas`
    : `Actualizando mapa · ${loads.length} capas`;
}

/** Deduplicates requests by logical layer and keeps timeout requests explicitly uncertain. */
export class CartographicLoadRegistry {
  private readonly requests = new Map<CartographicLoadId, Map<object, CartographicLoadStatus>>();
  private readonly revisions = new Map<CartographicLoadId, number>();
  private readonly terminal = new Map<CartographicLoadId, Exclude<CartographicLoadStatus, PendingCartographicLoadStatus>>();
  private readonly onChange: (loads: CartographicLoadSnapshot[]) => void;

  constructor(onChange: (loads: CartographicLoadSnapshot[]) => void) {
    this.onChange = onChange;
  }

  begin(id: CartographicLoadId, request: object): boolean {
    let active = this.requests.get(id);
    if (!active) {
      active = new Map<object, CartographicLoadStatus>();
      this.requests.set(id, active);
    }
    if (active.has(request)) return false;
    const startsNewGeneration = ![...active.values()].some((status) => status === "active");
    this.terminal.delete(id);
    active.set(request, "active");
    if (startsNewGeneration) this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    this.publish();
    return true;
  }

  markUncertain(id: CartographicLoadId, request: object): boolean {
    const active = this.requests.get(id);
    if (!active?.has(request) || active.get(request) === "uncertain") return false;
    active.set(request, "uncertain");
    this.publish();
    return true;
  }

  finish(id: CartographicLoadId, request: object, status: Exclude<CartographicLoadStatus, PendingCartographicLoadStatus> = "finished"): boolean {
    const active = this.requests.get(id);
    if (!active?.delete(request)) return false;
    if (active.size === 0) {
      this.requests.delete(id);
      this.terminal.set(id, status);
    }
    this.publish();
    return true;
  }

  clear(id: CartographicLoadId): void {
    const pendingChanged = this.requests.delete(id);
    const terminalChanged = this.terminal.delete(id);
    const changed = pendingChanged || terminalChanged;
    if (!changed) return;
    this.publish();
  }

  clearAll(): void {
    if (this.requests.size === 0 && this.terminal.size === 0) return;
    this.requests.clear();
    this.terminal.clear();
    this.publish();
  }

  snapshot(): CartographicLoadSnapshot[] {
    const pending = [...this.requests].map(([id, requests]) => ({
      id,
      status: [...requests.values()].some((status) => status === "active") ? "active" : "uncertain",
      revision: this.revisions.get(id) ?? 0,
    } satisfies CartographicLoadSnapshot));
    const pendingIds = new Set(pending.map(({ id }) => id));
    const terminal = [...this.terminal].flatMap(([id, status]) => pendingIds.has(id) ? [] : [{
      id,
      status,
      revision: this.revisions.get(id) ?? 0,
    } satisfies CartographicLoadSnapshot]);
    return [...pending, ...terminal];
  }

  private publish(): void {
    this.onChange(this.snapshot());
  }
}

type CartographicSourceEvent = { tile?: object; image?: object; type?: string };
type CartographicSourceEventTarget = {
  on: (eventType: string, listener: (event: CartographicSourceEvent) => void) => unknown;
  un: (eventType: string, listener: (event: CartographicSourceEvent) => void) => void;
};

export type CartographicSourceLoadBinding = {
  cleanup: () => void;
  clearPending: () => void;
};

/** Tracks image/tile attempts by object identity. Duplicate starts are ignored while active; after a terminal event or watchdog, a new start is a new attempt. */
export function trackCartographicSourceLoads(
  source: object | null,
  kind: "tile" | "image",
  registry: CartographicLoadRegistry,
  getLayerIds: () => CartographicLoadId[],
  watchdogMs = CARTOGRAPHIC_LOADING_TIMING.requestWatchdogMs,
  scheduler: CartographicLoadingScheduler = browserCartographicLoadingScheduler,
): CartographicSourceLoadBinding {
  if (!source) return { cleanup: () => {}, clearPending: () => {} };
  const eventTarget = source as CartographicSourceEventTarget;
  const startName = kind === "tile" ? "tileloadstart" : "imageloadstart";
  const finishNames = kind === "tile" ? ["tileloadend", "tileloaderror"] : ["imageloadend", "imageloaderror"];
  type RequestRecord = {
    resource: object;
    token: object;
    layerIds: CartographicLoadId[];
    status: CartographicLoadStatus;
    watchdog: ReturnType<typeof setTimeout> | null;
  };
  const activeResources = new Map<object, RequestRecord[]>();
  const activeRecords = new Set<RequestRecord>();
  let disposed = false;

  const finishRecord = (record: RequestRecord, status: "finished" | "error" | "cancelled" = "finished") => {
    if (record.watchdog !== null) scheduler.clearTimeout(record.watchdog);
    if (!activeRecords.delete(record)) return;
    record.layerIds.forEach((id) => registry.finish(id, record.token, status));
    const records = activeResources.get(record.resource);
    if (!records) return;
    const remaining = records.filter((candidate) => candidate !== record);
    if (remaining.length) activeResources.set(record.resource, remaining);
    else activeResources.delete(record.resource);
  };
  const markRecordUncertain = (record: RequestRecord) => {
    if (!activeRecords.has(record) || record.status === "uncertain") return;
    record.watchdog = null;
    record.status = "uncertain";
    record.layerIds.forEach((id) => registry.markUncertain(id, record.token));
  };
  const onStart = (event: CartographicSourceEvent) => {
    const resource = kind === "tile" ? event.tile : event.image;
    if (!resource || disposed) return;
    const records = activeResources.get(resource) ?? [];
    if (records.some((record) => record.status === "active")) return;
    const layerIds = [...new Set(getLayerIds())];
    if (!layerIds.length) return;
    const record = {
      resource,
      token: {},
      layerIds,
      status: "active" as const,
      watchdog: null,
    } as RequestRecord;
    record.watchdog = scheduler.setTimeout(() => markRecordUncertain(record), watchdogMs);
    records.push(record);
    activeResources.set(resource, records);
    activeRecords.add(record);
    layerIds.forEach((id) => registry.begin(id, record.token));
  };
  const onFinish = (event: CartographicSourceEvent) => {
    const resource = kind === "tile" ? event.tile : event.image;
    if (!resource) return;
    const records = activeResources.get(resource);
    const record = records?.[0];
    if (record) finishRecord(record, event.type?.endsWith("error") ? "error" : "finished");
  };
  eventTarget.on(startName, onStart);
  finishNames.forEach((eventName) => eventTarget.on(eventName, onFinish));

  const clearPending = () => {
    [...activeRecords].forEach((record) => finishRecord(record, "cancelled"));
  };
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    eventTarget.un(startName, onStart);
    finishNames.forEach((eventName) => eventTarget.un(eventName, onFinish));
    clearPending();
  };
  return { cleanup, clearPending };
}

/** Delays brief loads, keeps shown feedback readable, and represents uncertainty without an endless spinner. */
export class CartographicLoadPresentationController {
  private readonly onChange: (state: CartographicLoadingPresentation | null) => void;
  private readonly scheduler: CartographicLoadingScheduler;
  private readonly timing: typeof CARTOGRAPHIC_LOADING_TIMING;
  private loads: CartographicLoad[] = [];
  private shownAt: number | null = null;
  private isVisible = false;
  private readonly prolongedIds = new Set<CartographicLoadId>();
  private readonly uncertainIds = new Set<CartographicLoadId>();
  private readonly stateTimers = new Map<CartographicLoadId, {
    prolonged: ReturnType<typeof setTimeout> | null;
    uncertain: ReturnType<typeof setTimeout> | null;
  }>();
  private appearanceTimer: ReturnType<typeof setTimeout> | null = null;
  private minimumTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    onChange: (state: CartographicLoadingPresentation | null) => void,
    scheduler: CartographicLoadingScheduler = browserCartographicLoadingScheduler,
    timing: typeof CARTOGRAPHIC_LOADING_TIMING = CARTOGRAPHIC_LOADING_TIMING,
  ) {
    this.onChange = onChange;
    this.scheduler = scheduler;
    this.timing = timing;
  }

  update(nextLoads: readonly CartographicLoad[]): void {
    if (this.disposed) return;
    const next = uniqueLoads(nextLoads);
    const previousById = new Map(this.loads.map((load) => [load.id, load]));
    const nextById = new Map(next.map((load) => [load.id, load]));
    const wasLoading = this.loads.length > 0;
    const wasVisible = this.isVisible;
    const previousKey = this.loads.map(({ id, status, revision }) => `${id}:${status}:${revision}`).join("\u0000");
    const nextKey = next.map(({ id, status, revision }) => `${id}:${status}:${revision}`).join("\u0000");
    this.loads = next;

    [...this.stateTimers.keys()].forEach((id) => {
      if (!nextById.has(id)) this.clearLayerTimers(id);
    });
    for (const load of next) {
      const previous = previousById.get(load.id);
      const newGeneration = previous && load.revision !== previous.revision;
      const status = load.status ?? "active";
      const recovered = previous?.status === "uncertain" && status === "active";
      if (status === "uncertain") {
        this.clearLayerTimers(load.id);
        this.uncertainIds.add(load.id);
        continue;
      }
      if (!previous || newGeneration || recovered) this.clearLayerTimers(load.id);
      this.ensureLayerTimers(load.id, load.revision === undefined);
    }

    if (next.length === 0) {
      this.clearTimer("appearanceTimer");
      if (this.isVisible && this.minimumTimer === null) {
        const elapsed = this.scheduler.now() - (this.shownAt ?? this.scheduler.now());
        const minimumRemaining = Math.max(0, this.timing.minimumVisibleMs - elapsed);
        const delay = Math.max(minimumRemaining, this.timing.completionGraceMs);
        this.minimumTimer = this.scheduler.setTimeout(() => {
          this.minimumTimer = null;
          if (this.loads.length === 0) this.hide();
        }, delay);
      } else if (!this.isVisible) this.emit(null);
      return;
    }

    this.clearTimer("minimumTimer");
    if (!wasLoading) {
      this.appearanceTimer = this.scheduler.setTimeout(() => {
        this.appearanceTimer = null;
        if (this.loads.length > 0) this.show();
      }, this.timing.appearanceDelayMs);
    }
    if (wasVisible && previousKey !== nextKey) this.publish();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer("appearanceTimer");
    this.clearTimer("minimumTimer");
    [...this.stateTimers.keys()].forEach((id) => this.clearLayerTimers(id));
    this.loads = [];
    this.isVisible = false;
    this.emit(null);
  }

  private ensureLayerTimers(id: CartographicLoadId, localWatchdog: boolean): void {
    if (this.uncertainIds.has(id)) return;
    let timers = this.stateTimers.get(id);
    if (!timers) {
      timers = { prolonged: null, uncertain: null };
      timers.prolonged = this.scheduler.setTimeout(() => {
        if (timers) timers.prolonged = null;
        if (!this.loads.some((load) => load.id === id)) return;
        this.prolongedIds.add(id);
        if (this.isVisible) this.publish();
      }, this.timing.prolongedAfterMs);
      this.stateTimers.set(id, timers);
    }
    if (localWatchdog && timers.uncertain === null) {
      timers.uncertain = this.scheduler.setTimeout(() => {
        if (timers) timers.uncertain = null;
        if (!this.loads.some((load) => load.id === id)) return;
        this.prolongedIds.delete(id);
        this.uncertainIds.add(id);
        if (this.isVisible) this.publish();
      }, this.timing.requestWatchdogMs);
    }
  }

  private clearLayerTimers(id: CartographicLoadId): void {
    const timers = this.stateTimers.get(id);
    if (timers?.prolonged !== null && timers?.prolonged !== undefined) this.scheduler.clearTimeout(timers.prolonged);
    if (timers?.uncertain !== null && timers?.uncertain !== undefined) this.scheduler.clearTimeout(timers.uncertain);
    this.stateTimers.delete(id);
    this.prolongedIds.delete(id);
    this.uncertainIds.delete(id);
  }

  private show(): void {
    if (this.isVisible || this.loads.length === 0) return;
    this.isVisible = true;
    this.shownAt = this.scheduler.now();
    this.publish();
  }

  private hide(): void {
    if (!this.isVisible) return;
    this.isVisible = false;
    this.shownAt = null;
    this.emit(null);
  }

  private publish(): void {
    if (!this.isVisible || this.loads.length === 0) return;
    const uncertainLayerIds = this.loads.filter(({ id }) => this.uncertainIds.has(id)).map(({ id }) => id);
    this.emit({
      visible: true,
      message: presentationMessage(this.loads, this.prolongedIds, this.uncertainIds),
      prolonged: this.loads.some(({ id }) => this.prolongedIds.has(id) || this.uncertainIds.has(id)),
      uncertain: uncertainLayerIds.length === this.loads.length,
      uncertainLayerIds,
      layerIds: this.loads.map(({ id }) => id),
    });
  }

  private emit(state: CartographicLoadingPresentation | null): void {
    this.onChange(state);
  }

  private clearTimer(key: "appearanceTimer" | "minimumTimer"): void {
    const timer = this[key];
    if (timer !== null) {
      this.scheduler.clearTimeout(timer);
      this[key] = null;
    }
  }
}

/** Runs an independent delay/minimum-duration policy for each visible layer card. */
export class CartographicLayerIndicatorController {
  private readonly onChange: (states: CartographicLayerIndicatorState[]) => void;
  private readonly scheduler: CartographicLoadingScheduler;
  private readonly timing: typeof CARTOGRAPHIC_LOADING_TIMING;
  private readonly entries = new Map<CartographicLoadId, {
    controller: CartographicLoadPresentationController;
    presentation: CartographicLoadingPresentation | null;
  }>();
  private eligibleIds: CartographicLoadId[] = [];
  private lastPublishedKey = "";
  private disposed = false;

  constructor(
    onChange: (states: CartographicLayerIndicatorState[]) => void,
    scheduler: CartographicLoadingScheduler = browserCartographicLoadingScheduler,
    timing: typeof CARTOGRAPHIC_LOADING_TIMING = CARTOGRAPHIC_LOADING_TIMING,
  ) {
    this.onChange = onChange;
    this.scheduler = scheduler;
    this.timing = timing;
  }

  update(loads: readonly CartographicLoad[], eligibleIds: readonly CartographicLoadId[]): void {
    if (this.disposed) return;
    const nextEligible = [...new Set(eligibleIds)];
    const eligible = new Set(nextEligible);
    const loadsById = new Map(uniqueLoads(loads).map((load) => [load.id, load]));
    [...this.entries].forEach(([id, entry]) => {
      if (eligible.has(id)) return;
      this.entries.delete(id);
      entry.controller.dispose();
    });
    this.eligibleIds = nextEligible;
    for (const id of nextEligible) {
      let entry = this.entries.get(id);
      if (!entry) {
        entry = { controller: null as unknown as CartographicLoadPresentationController, presentation: null };
        const currentEntry = entry;
        currentEntry.controller = new CartographicLoadPresentationController((state) => {
          if (this.entries.get(id) !== currentEntry) return;
          currentEntry.presentation = state;
          this.publish();
        }, this.scheduler, this.timing);
        this.entries.set(id, entry);
      }
      entry.controller.update(loadsById.has(id) ? [loadsById.get(id)!] : []);
    }
    this.publish();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    entries.forEach(({ controller }) => controller.dispose());
    this.eligibleIds = [];
    this.lastPublishedKey = "";
    this.onChange([]);
  }

  private publish(): void {
    if (this.disposed) return;
    const states = this.eligibleIds.flatMap((id) => {
      const presentation = this.entries.get(id)?.presentation;
      return presentation?.visible ? [{ id, uncertain: presentation.uncertain }] : [];
    });
    const key = states.map(({ id, uncertain }) => `${id}:${uncertain}`).join("\u0000");
    if (key === this.lastPublishedKey) return;
    this.lastPublishedKey = key;
    this.onChange(states);
  }
}
