export type SurfaceAnalysisOutcome = "saved" | "temporary" | "partial" | "coverage-unverified" | "no-data" | "unavailable" | "error" | "cancelled";
export type SurfaceAnalysisTaskPhase = "pending" | "recovering" | "calculating" | "saving" | SurfaceAnalysisOutcome;
export type SurfaceAnalysisRunPhase = "running" | "stopping" | "completed" | "completed-with-issues" | "cancelled";

export type SurfaceAnalysisTaskState = {
  id: string;
  label: string;
  phase: SurfaceAnalysisTaskPhase;
  reused?: boolean;
  message?: string;
};

export type SurfaceAnalysisProgress = {
  surfaceId: string;
  surfaceName: string;
  identityKey: string;
  geometryRevision: number;
  phase: SurfaceAnalysisRunPhase;
  completedTasks: number;
  totalTasks: number;
  currentTaskId?: string;
  message?: string;
  tasks: SurfaceAnalysisTaskState[];
};

export type SurfaceAnalysisInspection =
  | { status: "missing" }
  | { status: "reuse"; outcome: Extract<SurfaceAnalysisOutcome, "saved" | "temporary" | "partial" | "coverage-unverified" | "no-data">; message?: string }
  | { status: "unavailable" | "error"; message: string };

export type SurfaceAnalysisTask = {
  id: string;
  label: string;
  inspect: () => Promise<SurfaceAnalysisInspection>;
  execute: (setPhase: (phase: "calculating" | "saving", message?: string) => void, options: { force: boolean }) => Promise<{
    outcome: SurfaceAnalysisOutcome;
    message?: string;
  }>;
};

export type SurfaceAnalysisPlan = {
  surfaceId: string;
  surfaceName: string;
  identityKey: string;
  geometryRevision: number;
  tasks: readonly SurfaceAnalysisTask[];
  isCurrent: () => boolean;
};

export type SurfaceAnalysisRunOptions = {
  force?: boolean;
  retryFailedOnly?: boolean;
};

export function surfaceAnalysisRunLabel(
  phase: SurfaceAnalysisRunPhase,
  tasks: readonly SurfaceAnalysisTaskState[],
): string {
  switch (phase) {
    case "running": return "Análisis en curso";
    case "stopping": return "Deteniendo tras la tarea actual";
    case "completed": return tasks.length > 0 && tasks.every((task) => task.phase === "temporary")
      ? "Análisis temporal completado"
      : "Análisis completado";
    case "completed-with-issues": return "Análisis con incidencias";
    case "cancelled": return "Secuencia detenida";
  }
}

type ActiveRun = {
  planKey: string;
  stopRequested: boolean;
  promise: Promise<void>;
};

function planKey(plan: SurfaceAnalysisPlan): string {
  return `${plan.identityKey}:${plan.surfaceId}:${plan.geometryRevision}`;
}

function isTerminal(phase: SurfaceAnalysisTaskPhase): boolean {
  return phase !== "pending" && phase !== "recovering" && phase !== "calculating" && phase !== "saving";
}

function completedCount(tasks: readonly SurfaceAnalysisTaskState[]): number {
  return tasks.filter((task) => isTerminal(task.phase)).length;
}

function finalPhase(tasks: readonly SurfaceAnalysisTaskState[]): "completed" | "completed-with-issues" {
  return tasks.some((task) => task.phase === "partial" || task.phase === "coverage-unverified" || task.phase === "no-data"
    || task.phase === "unavailable" || task.phase === "error")
    ? "completed-with-issues"
    : "completed";
}

/** Sequential, identity-scoped coordinator for one surface analysis run. */
export class SurfaceAnalysisCoordinator {
  private snapshot: SurfaceAnalysisProgress | null = null;
  private activeRun: ActiveRun | null = null;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): SurfaceAnalysisProgress | null => this.snapshot;

  isRunning = (): boolean => this.activeRun !== null;

  run(plan: SurfaceAnalysisPlan, options: SurfaceAnalysisRunOptions = {}): Promise<void> {
    if (this.activeRun) return this.activeRun.promise;
    if (plan.tasks.length === 0) {
      this.publish({
        surfaceId: plan.surfaceId,
        surfaceName: plan.surfaceName,
        identityKey: plan.identityKey,
        geometryRevision: plan.geometryRevision,
        phase: "completed-with-issues",
        completedTasks: 0,
        totalTasks: 0,
        message: "No hay productos solares autorizados en el catálogo actual.",
        tasks: [],
      });
      return Promise.resolve();
    }

    const sameRun = this.snapshot && this.snapshot.surfaceId === plan.surfaceId
      && this.snapshot.identityKey === plan.identityKey
      && this.snapshot.geometryRevision === plan.geometryRevision;
    const previousTasks = new Map(sameRun ? this.snapshot?.tasks.map((task) => [task.id, task]) : []);
    const selectedTaskIds = options.retryFailedOnly
      ? new Set(plan.tasks.filter((task) => previousTasks.get(task.id)?.phase === "error").map((task) => task.id))
      : new Set(plan.tasks.map((task) => task.id));

    if (selectedTaskIds.size === 0) return Promise.resolve();

    const tasks = plan.tasks.map((task) => {
      const previous = previousTasks.get(task.id);
      return selectedTaskIds.has(task.id)
        ? { id: task.id, label: task.label, phase: "pending" as const }
        : previous ?? { id: task.id, label: task.label, phase: "pending" as const };
    });
    const active: ActiveRun = { planKey: planKey(plan), stopRequested: false, promise: Promise.resolve() };
    this.activeRun = active;
    this.publish({
      surfaceId: plan.surfaceId,
      surfaceName: plan.surfaceName,
      identityKey: plan.identityKey,
      geometryRevision: plan.geometryRevision,
      phase: "running",
      completedTasks: completedCount(tasks),
      totalTasks: tasks.length,
      tasks,
    });

    active.promise = this.execute(active, plan, tasks, selectedTaskIds, options);
    return active.promise;
  }

  /** Stops the remaining sequence after the active task settles. */
  cancel(): void {
    const active = this.activeRun;
    if (!active || active.stopRequested) return;
    active.stopRequested = true;
    if (this.snapshot) this.publish({ ...this.snapshot, phase: "stopping", message: "La tarea actual terminará; no se iniciarán las demás." });
  }

  dispose(): void {
    this.cancel();
    this.listeners.clear();
  }

  private async execute(
    active: ActiveRun,
    plan: SurfaceAnalysisPlan,
    taskStates: SurfaceAnalysisTaskState[],
    selectedTaskIds: ReadonlySet<string>,
    options: SurfaceAnalysisRunOptions,
  ): Promise<void> {
    let invalidated = false;
    let taskCancelled = false;
    try {
      for (const task of plan.tasks) {
        if (!selectedTaskIds.has(task.id)) continue;
        if (active.stopRequested || !plan.isCurrent()) {
          invalidated = !plan.isCurrent();
          this.cancelRemaining(taskStates, task.id, invalidated
            ? "La superficie o su contexto cambió. No se iniciaron las tareas pendientes."
            : "Secuencia detenida. No se iniciaron las tareas pendientes.");
          break;
        }

        this.setTaskPhase(taskStates, task.id, "recovering", "Comprobando resultados vigentes…");
        let inspection: SurfaceAnalysisInspection;
        try {
          inspection = await task.inspect();
        } catch (error) {
          inspection = { status: "error", message: error instanceof Error ? error.message : "No se pudo recuperar el resultado vigente." };
        }
        if (!plan.isCurrent()) {
          invalidated = true;
          this.cancelRemaining(taskStates, task.id, "La superficie o su contexto cambió. No se iniciaron las tareas pendientes.");
          break;
        }
        if (active.stopRequested) {
          this.cancelRemaining(taskStates, task.id, "Secuencia detenida. No se iniciaron las tareas pendientes.");
          break;
        }
        if (inspection.status === "error" || inspection.status === "unavailable") {
          this.setTaskPhase(taskStates, task.id, inspection.status, inspection.message);
          continue;
        }
        if (inspection.status === "reuse" && !options.force) {
          this.setTaskPhase(taskStates, task.id, inspection.outcome, inspection.message, true);
          continue;
        }

        try {
          const result = await task.execute((phase, message) => {
            if (this.activeRun === active && plan.isCurrent()) this.setTaskPhase(taskStates, task.id, phase, message);
          }, { force: options.force === true });
          if (!plan.isCurrent()) {
            invalidated = true;
            this.cancelRemaining(taskStates, task.id, "La superficie o su contexto cambió. No se iniciaron las tareas pendientes.");
            break;
          }
          if (result.outcome === "cancelled") {
            taskCancelled = true;
            this.setTaskPhase(taskStates, task.id, "cancelled", result.message ?? "La tarea se canceló.");
            this.cancelRemaining(taskStates, task.id, "La secuencia se detuvo después de cancelar esta tarea.");
            break;
          }
          this.setTaskPhase(taskStates, task.id, result.outcome, result.message);
        } catch (error) {
          if (!plan.isCurrent()) {
            invalidated = true;
            this.cancelRemaining(taskStates, task.id, "La superficie o su contexto cambió. No se iniciaron las tareas pendientes.");
            break;
          }
          this.setTaskPhase(taskStates, task.id, "error", error instanceof Error ? error.message : "No se pudo completar esta tarea.");
        }
      }

      const phase = invalidated || active.stopRequested || taskCancelled
        ? "cancelled"
        : finalPhase(taskStates);
      this.publish({
        surfaceId: plan.surfaceId,
        surfaceName: plan.surfaceName,
        identityKey: plan.identityKey,
        geometryRevision: plan.geometryRevision,
        phase,
        completedTasks: completedCount(taskStates),
        totalTasks: taskStates.length,
        ...(phase === "cancelled" ? { message: invalidated
          ? "La secuencia se detuvo porque la identidad de la superficie dejó de ser vigente."
          : "Secuencia detenida. La tarea en curso pudo terminar en el servidor." } : {}),
        tasks: [...taskStates],
      });
    } finally {
      if (this.activeRun === active) this.activeRun = null;
    }
  }

  private setTaskPhase(
    tasks: SurfaceAnalysisTaskState[],
    taskId: string,
    phase: SurfaceAnalysisTaskPhase,
    message?: string,
    reused = false,
  ): void {
    const task = tasks.find((item) => item.id === taskId);
    if (!task) return;
    task.phase = phase;
    task.message = message;
    task.reused = reused || undefined;
    const currentTaskId = isTerminal(phase) ? undefined : taskId;
    this.publish({
      ...this.snapshot!,
      phase: this.activeRun?.stopRequested ? "stopping" : "running",
      currentTaskId,
      completedTasks: completedCount(tasks),
      tasks: [...tasks],
      ...(this.activeRun?.stopRequested ? { message: "La tarea actual terminará; no se iniciarán las demás." } : { message: undefined }),
    });
  }

  private cancelRemaining(tasks: SurfaceAnalysisTaskState[], currentTaskId: string, message: string): void {
    const currentTask = tasks.find((task) => task.id === currentTaskId);
    if (currentTask && !isTerminal(currentTask.phase)) {
      currentTask.phase = "cancelled";
      currentTask.message = message;
    }
    let afterCurrent = false;
    for (const task of tasks) {
      if (task.id === currentTaskId) {
        afterCurrent = true;
        continue;
      }
      if (afterCurrent && task.phase === "pending") {
        task.phase = "cancelled";
        task.message = message;
      }
    }
    this.publish({
      ...this.snapshot!,
      phase: "stopping",
      currentTaskId: undefined,
      completedTasks: completedCount(tasks),
      message,
      tasks: [...tasks],
    });
  }

  private publish(snapshot: SurfaceAnalysisProgress): void {
    this.snapshot = snapshot;
    this.listeners.forEach((listener) => listener());
  }
}
