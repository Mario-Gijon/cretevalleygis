import type { CartographicLayerId } from "@/lib/cartographic-layers";

export type CartographicLoadId = "base-map" | CartographicLayerId;
export type CartographicLoad = { id: CartographicLoadId; label: string };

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
  layerIds: CartographicLoadId[];
};

export type CartographicLoadingScheduler = {
  now: () => number;
  setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
};

const browserScheduler: CartographicLoadingScheduler = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
};

function uniqueLoads(loads: readonly CartographicLoad[]): CartographicLoad[] {
  const seen = new Set<CartographicLoadId>();
  return loads.filter((load) => {
    if (seen.has(load.id)) return false;
    seen.add(load.id);
    return true;
  });
}

function presentationMessage(loads: readonly CartographicLoad[], prolonged: boolean): string {
  if (loads.length === 1) {
    const label = loads[0].label;
    return prolonged ? `La carga de ${label} continúa…` : `Cargando ${label}…`;
  }
  const count = loads.length;
  return prolonged
    ? `El mapa sigue actualizándose · ${count} capas`
    : `Actualizando mapa · ${count} capas`;
}

/** Deduplicates requests by logical layer before applying the compact timing policy. */
export class CartographicLoadRegistry {
  private readonly requests = new Map<CartographicLoadId, Set<object>>();
  private readonly onChange: (layerIds: CartographicLoadId[]) => void;

  constructor(onChange: (layerIds: CartographicLoadId[]) => void) {
    this.onChange = onChange;
  }

  begin(id: CartographicLoadId, request: object): boolean {
    let active = this.requests.get(id);
    if (!active) {
      active = new Set<object>();
      this.requests.set(id, active);
    }
    const wasPending = active.size > 0;
    active.add(request);
    if (!wasPending && active.size > 0) this.publish();
    return !wasPending && active.size > 0;
  }

  finish(id: CartographicLoadId, request: object): boolean {
    const active = this.requests.get(id);
    if (!active?.delete(request)) return false;
    if (active.size === 0) {
      this.requests.delete(id);
      this.publish();
      return true;
    }
    return false;
  }

  clear(id: CartographicLoadId): void {
    if (!this.requests.delete(id)) return;
    this.publish();
  }

  clearAll(): void {
    if (this.requests.size === 0) return;
    this.requests.clear();
    this.publish();
  }

  snapshot(): CartographicLoadId[] {
    return [...this.requests.keys()];
  }

  private publish(): void {
    this.onChange(this.snapshot());
  }
}

type CartographicSourceEvent = { tile?: object; image?: object };
type CartographicSourceEventTarget = {
  on: (eventType: string, listener: (event: CartographicSourceEvent) => void) => unknown;
  un: (eventType: string, listener: (event: CartographicSourceEvent) => void) => void;
};

export type CartographicSourceLoadBinding = {
  cleanup: () => void;
  clearPending: () => void;
};

/** Tracks all outstanding image/tile requests while publishing only logical layer IDs. */
export function trackCartographicSourceLoads(
  source: object | null,
  kind: "tile" | "image",
  registry: CartographicLoadRegistry,
  getLayerIds: () => CartographicLoadId[],
  watchdogMs = CARTOGRAPHIC_LOADING_TIMING.requestWatchdogMs,
): CartographicSourceLoadBinding {
  if (!source) return { cleanup: () => {}, clearPending: () => {} };
  const eventTarget = source as CartographicSourceEventTarget;
  const startName = kind === "tile" ? "tileloadstart" : "imageloadstart";
  const finishNames = kind === "tile" ? ["tileloadend", "tileloaderror"] : ["imageloadend", "imageloaderror"];
  type RequestRecord = { token: object; layerIds: CartographicLoadId[]; watchdog: ReturnType<typeof setTimeout> };
  const activeResources = new globalThis.Map<object, RequestRecord[]>();
  const activeRecords = new Set<RequestRecord>();
  let disposed = false;

  const finishRecord = (record: RequestRecord) => {
    clearTimeout(record.watchdog);
    if (!activeRecords.delete(record)) return;
    record.layerIds.forEach((id) => registry.finish(id, record.token));
    for (const [resource, records] of activeResources) {
      const next = records.filter((candidate) => candidate !== record);
      if (next.length !== records.length) {
        if (next.length) activeResources.set(resource, next);
        else activeResources.delete(resource);
      }
    }
  };
  const onStart = (event: CartographicSourceEvent) => {
    const resource = kind === "tile" ? event.tile : event.image;
    if (!resource || disposed) return;
    const layerIds = [...new Set(getLayerIds())];
    if (!layerIds.length) return;
    const record = { token: {}, layerIds, watchdog: setTimeout(() => finishRecord(record), watchdogMs) };
    const records = activeResources.get(resource) ?? [];
    records.push(record);
    activeResources.set(resource, records);
    activeRecords.add(record);
    layerIds.forEach((id) => registry.begin(id, record.token));
  };
  const onFinish = (event: CartographicSourceEvent) => {
    const resource = kind === "tile" ? event.tile : event.image;
    if (!resource) return;
    const records = activeResources.get(resource);
    const record = records?.shift();
    if (!record) return;
    if (records?.length === 0) activeResources.delete(resource);
    finishRecord(record);
  };
  eventTarget.on(startName, onStart);
  finishNames.forEach((eventName) => eventTarget.on(eventName, onFinish));

  const clearPending = () => {
    activeRecords.forEach((record) => {
      clearTimeout(record.watchdog);
      record.layerIds.forEach((id) => registry.finish(id, record.token));
    });
    activeRecords.clear();
    activeResources.clear();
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

/** Delays brief loads, keeps shown feedback readable, and never invents progress. */
export class CartographicLoadPresentationController {
  private readonly onChange: (state: CartographicLoadingPresentation | null) => void;
  private readonly scheduler: CartographicLoadingScheduler;
  private readonly timing: typeof CARTOGRAPHIC_LOADING_TIMING;
  private loads: CartographicLoad[] = [];
  private shownAt: number | null = null;
  private isVisible = false;
  private prolonged = false;
  private appearanceTimer: ReturnType<typeof setTimeout> | null = null;
  private minimumTimer: ReturnType<typeof setTimeout> | null = null;
  private prolongedTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    onChange: (state: CartographicLoadingPresentation | null) => void,
    scheduler: CartographicLoadingScheduler = browserScheduler,
    timing: typeof CARTOGRAPHIC_LOADING_TIMING = CARTOGRAPHIC_LOADING_TIMING,
  ) {
    this.onChange = onChange;
    this.scheduler = scheduler;
    this.timing = timing;
  }

  update(nextLoads: readonly CartographicLoad[]): void {
    if (this.disposed) return;
    const next = uniqueLoads(nextLoads);
    const wasLoading = this.loads.length > 0;
    const wasVisible = this.isVisible;
    const previousKey = this.loads.map(({ id }) => id).join("\u0000");
    const nextKey = next.map(({ id }) => id).join("\u0000");
    this.loads = next;

    if (next.length === 0) {
      this.clearTimer("appearanceTimer");
      this.clearTimer("prolongedTimer");
      this.prolonged = false;
      if (this.isVisible && this.minimumTimer === null) {
        const elapsed = this.scheduler.now() - (this.shownAt ?? this.scheduler.now());
        const minimumRemaining = Math.max(0, this.timing.minimumVisibleMs - elapsed);
        const delay = Math.max(minimumRemaining, this.timing.completionGraceMs);
        this.minimumTimer = this.scheduler.setTimeout(() => {
          this.minimumTimer = null;
          if (this.loads.length === 0) this.hide();
        }, delay);
      } else if (!this.isVisible) {
        this.emit(null);
      }
      return;
    }

    this.clearTimer("minimumTimer");
    if (!wasLoading) {
      this.prolonged = false;
      this.appearanceTimer = this.scheduler.setTimeout(() => {
        this.appearanceTimer = null;
        if (this.loads.length > 0) this.show();
      }, this.timing.appearanceDelayMs);
      this.prolongedTimer = this.scheduler.setTimeout(() => {
        this.prolongedTimer = null;
        if (this.loads.length === 0) return;
        this.prolonged = true;
        if (this.isVisible) this.publish();
      }, this.timing.prolongedAfterMs);
    }

    if (wasVisible && previousKey !== nextKey) this.publish();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer("appearanceTimer");
    this.clearTimer("minimumTimer");
    this.clearTimer("prolongedTimer");
    this.loads = [];
    this.isVisible = false;
    this.emit(null);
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
    this.prolonged = false;
    this.emit(null);
  }

  private publish(): void {
    if (!this.isVisible || this.loads.length === 0) return;
    this.emit({
      visible: true,
      message: presentationMessage(this.loads, this.prolonged),
      prolonged: this.prolonged,
      layerIds: this.loads.map(({ id }) => id),
    });
  }

  private emit(state: CartographicLoadingPresentation | null): void {
    this.onChange(state);
  }

  private clearTimer(key: "appearanceTimer" | "minimumTimer" | "prolongedTimer"): void {
    const timer = this[key];
    if (timer !== null) {
      this.scheduler.clearTimeout(timer);
      this[key] = null;
    }
  }
}
