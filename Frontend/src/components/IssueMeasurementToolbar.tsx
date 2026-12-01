import { Check, Hand, Pentagon, Ruler, Trash2, Undo2, X } from "lucide-react";
import { InfoTooltip } from "@/components/InfoTooltip";
import { Button } from "@/components/ui/button";
import type { useDrawingTools } from "@/hooks/useDrawingTools";
import { formatArea, formatDistance } from "@/lib/geometry-metrics";

const tools = [
  { id: "navigate", name: "Explorar", icon: Hand },
  { id: "measure-distance", name: "Distancia", icon: Ruler },
  { id: "measure-area", name: "Superficie", icon: Pentagon },
] as const;

export function IssueMeasurementToolbar({ toolsState }: { toolsState: ReturnType<typeof useDrawingTools> }) {
  const { activeTool, measurementResult, drawingInProgress, canFinishTrace, canUndoVertex } = toolsState;
  const measuring = activeTool !== "navigate";
  return <div className="drawing-toolbar issue-measure-toolbar" role="toolbar" aria-label="Medición temporal">
    {tools.map(({ id, name, icon: Icon }) => <Button key={id} size="small" variant={activeTool === id ? "primary" : "ghost"}
      aria-label={name} title={name} aria-pressed={activeTool === id} onClick={() => toolsState.setActiveTool(id)}>
      <Icon size={16} aria-hidden="true" /><span className="issue-measure-label">{name}</span>
    </Button>)}
    {measuring && <>
      <Button size="icon" variant="ghost" title="Terminar medición" aria-label="Terminar medición" disabled={!canFinishTrace} onClick={toolsState.finishTrace}><Check size={16} /></Button>
      <Button size="icon" variant="ghost" title="Deshacer último punto" aria-label="Deshacer último punto" disabled={!canUndoVertex} onClick={toolsState.undoLastVertex}><Undo2 size={16} /></Button>
      <Button size="icon" variant="ghost" title="Cancelar medición" aria-label="Cancelar medición" onClick={toolsState.cancelDrawing}><X size={16} /></Button>
    </>}
    {measurementResult && <output className="measurement-readout" aria-label={drawingInProgress ? "Medición provisional" : "Medición"}>
      {measurementResult.kind === "distance" ? formatDistance(measurementResult.value) : formatArea(measurementResult.value)}
    </output>}
    {measurementResult && !measuring && <Button size="icon" variant="ghost" title="Borrar medición" aria-label="Borrar medición" onClick={toolsState.clearMeasurements}><Trash2 size={16} /></Button>}
    <InfoTooltip label="Cómo medir">Marca al menos dos puntos para medir distancia o tres para medir superficie. Termina con Enter. Las mediciones son temporales.</InfoTooltip>
  </div>;
}
