import { useEffect, useState } from "react";
import { CircleDot, LoaderCircle, MapPin, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InfoTip } from "@/components/CartographicLayerPanel";
import type { GeometryBufferState } from "@/hooks/useGeometryBuffer";
import type { DrawingGeometry } from "@/hooks/useDrawingTools";
import { geometryBufferDirectionIsSupported, type BufferDirection } from "@/lib/geometry-buffer-state";
import { formatArea, formatDistance } from "@/lib/geometry-metrics";
import "@/components/GeometryBufferControl.css";

type GeometryBufferControlProps = {
  sourceGeometryType: DrawingGeometry;
  sourceAreaSquareMeters?: number;
  state?: GeometryBufferState | null;
  formState: GeometryBufferFormState;
  onFormStateChange: (patch: Partial<GeometryBufferFormState>) => void;
  onGenerate: (direction: BufferDirection, distanceMeters: number) => void;
  onConfirm: (name: string, direction: BufferDirection, distanceMeters: number) => void;
  onCancel: () => void;
  onInvalidatePreview?: () => void;
  onCenterResult?: () => void;
  startExpanded?: boolean;
  embedded?: boolean;
};

export type GeometryBufferFormState = {
  distanceValue: string;
  unit: "m" | "km";
  direction: BufferDirection;
  areaName: string;
};

const MAX_DISTANCE_METERS = 50_000;
const percentFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 });

function formattedDistance(distanceMeters: number): string {
  return distanceMeters >= 1000
    ? `${percentFormat.format(distanceMeters / 1000)} km`
    : `${percentFormat.format(distanceMeters)} m`;
}

export function GeometryBufferControl({ sourceGeometryType, sourceAreaSquareMeters, state, formState, onFormStateChange, onGenerate, onConfirm, onCancel, onInvalidatePreview = onCancel, onCenterResult, startExpanded = false, embedded = false }: GeometryBufferControlProps) {
  const { distanceValue, unit, direction, areaName } = formState;
  const [formMessage, setFormMessage] = useState("");
  const [expanded, setExpanded] = useState(startExpanded);
  const isLoading = state?.status === "loading";
  useEffect(() => {
    if (state) setExpanded(true);
  }, [state?.status]);
  const allowsInward = geometryBufferDirectionIsSupported(sourceGeometryType, "inward");
  const currentDistanceMeters = () => {
    const enteredDistance = Number(distanceValue.trim().replace(",", "."));
    return unit === "km" ? enteredDistance * 1000 : enteredDistance;
  };
  const distanceMeters = currentDistanceMeters();
  const hasPreview = state?.status === "preview"
    && Boolean(state.geometry)
    && state.direction === direction
    && state.distanceMeters === distanceMeters;

  const generate = () => {
    if (!geometryBufferDirectionIsSupported(sourceGeometryType, direction)) {
      setFormMessage("El buffer interior solo está disponible para áreas.");
      return;
    }
    if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) {
      setFormMessage("Indica una distancia mayor que cero.");
      return;
    }
    if (distanceMeters > MAX_DISTANCE_METERS) {
      setFormMessage("La distancia máxima es 50 km.");
      return;
    }
    if (!areaName.trim()) {
      setFormMessage("Escribe un nombre para el área resultante.");
      return;
    }
    setFormMessage("");
    onGenerate(direction, distanceMeters);
  };

  const changeDistance = (value: string) => {
    onFormStateChange({ distanceValue: value });
    setFormMessage("");
    if (state) onInvalidatePreview();
  };

  const changeUnit = (value: "m" | "km") => {
    const numericDistance = Number(distanceValue.trim().replace(",", "."));
    if (Number.isFinite(numericDistance) && numericDistance > 0) {
      const converted = unit === "m" && value === "km"
        ? numericDistance / 1000
        : unit === "km" && value === "m"
          ? numericDistance * 1000
          : numericDistance;
      onFormStateChange({ unit: value, distanceValue: String(Number(converted.toPrecision(8))) });
    } else {
      onFormStateChange({ unit: value });
    }
    setFormMessage("");
    if (state) onInvalidatePreview();
  };

  const changeDirection = (value: BufferDirection) => {
    if (value === direction || !geometryBufferDirectionIsSupported(sourceGeometryType, value)) return;
    onFormStateChange({ direction: value });
    setFormMessage("");
    if (state) onInvalidatePreview();
  };

  const sourceAreaIsValid = sourceAreaSquareMeters !== undefined
    && Number.isFinite(sourceAreaSquareMeters)
    && sourceAreaSquareMeters > 0;
  const areaDelta = sourceAreaIsValid && hasPreview && state?.resultAreaSquareMeters !== undefined
    ? state.resultAreaSquareMeters - sourceAreaSquareMeters
    : null;
  const areaDeltaPercent = areaDelta !== null && sourceAreaSquareMeters
    ? Math.abs(areaDelta) / sourceAreaSquareMeters * 100
    : null;

  return (
    <details className={`geometry-buffer-control${embedded ? " geometry-buffer-control--embedded" : ""}`} open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary><h3><CircleDot size={14} aria-hidden="true" /> Zona de influencia</h3></summary>
      <InfoTip label="Sobre la zona de influencia">Exterior amplía la geometría; interior reduce una superficie. La vista previa se calcula en el servidor y no modifica el elemento original.</InfoTip>
      {allowsInward && (
        <div className="geometry-buffer-direction-row">
          <label htmlFor="buffer-direction">Dirección</label>
          <select
            id="buffer-direction"
            value={direction}
            onChange={(event) => changeDirection(event.target.value as BufferDirection)}
            disabled={isLoading}
          >
            <option value="outward">Exterior</option>
            <option value="inward">Interior</option>
          </select>
        </div>
      )}
      <div className="geometry-buffer-distance-row">
        <label htmlFor="buffer-distance">Distancia</label>
        <input
          id="buffer-distance"
          type="number"
          inputMode="decimal"
          min="0.01"
          max={unit === "km" ? MAX_DISTANCE_METERS / 1000 : MAX_DISTANCE_METERS}
          step="any"
          value={distanceValue}
          onChange={(event) => changeDistance(event.target.value)}
          disabled={isLoading}
        />
        <select
          aria-label="Unidad de distancia"
          value={unit}
          onChange={(event) => changeUnit(event.target.value as "m" | "km")}
          disabled={isLoading}
        >
          <option value="m">m</option>
          <option value="km">km</option>
        </select>
      </div>
      <label className="geometry-buffer-name-label" htmlFor="buffer-area-name">Nombre del área resultante</label>
      <input
        id="buffer-area-name"
        className="geometry-buffer-name"
        value={areaName}
        maxLength={80}
        onChange={(event) => {
          onFormStateChange({ areaName: event.target.value });
          setFormMessage("");
        }}
        disabled={isLoading}
      />

      {formMessage && <p className="geometry-buffer-message geometry-buffer-message--error" role="alert">{formMessage}</p>}
      {state?.status === "loading" && <p className="geometry-buffer-message" role="status">Calculando una vista previa en el servidor…</p>}
      {state?.status === "error" && <p className="geometry-buffer-message geometry-buffer-message--error" role="alert">{state.message}</p>}
      {state?.status === "empty" && <p className="geometry-buffer-message" role="status">{state.message ?? "La reducción interior eliminó toda la superficie."}</p>}
      {hasPreview && state && (
        <div className="geometry-buffer-preview-summary" role="status">
          <span>Vista previa · {direction === "inward" ? "Interior" : "Exterior"} · {formattedDistance(state.distanceMeters)}</span>
          <dl className="geometry-buffer-preview-metrics">
            {sourceAreaIsValid && <div><dt>Superficie original</dt><dd>{formatArea(sourceAreaSquareMeters)}</dd></div>}
            <div><dt>Superficie resultante</dt><dd>{formatArea(state.resultAreaSquareMeters ?? 0)}</dd></div>
            {areaDelta !== null && areaDeltaPercent !== null && (
              <div><dt>Variación</dt><dd>{areaDelta > 0 ? "Aumento" : areaDelta < 0 ? "Reducción" : "Sin cambio"} · {formatArea(Math.abs(areaDelta))} ({percentFormat.format(areaDeltaPercent)}%)</dd></div>
            )}
            <div><dt>Perímetro resultante</dt><dd>{formatDistance(state.resultPerimeterMeters ?? 0)}</dd></div>
            <div><dt>Polígonos</dt><dd>{state.resultPolygonCount ?? 0}</dd></div>
            {state.processingCrs && <div><dt>CRS de cálculo</dt><dd>{state.processingCrs}</dd></div>}
          </dl>
        </div>
      )}
      {state?.warnings
        .filter((warning) => state.status !== "empty" || warning !== state.message)
        .map((warning) => <p className="geometry-buffer-message" key={warning}>{warning}</p>)}

      <div className="geometry-buffer-actions">
        {hasPreview ? (
          <>
            {onCenterResult && <Button type="button" variant="outline" size="small" onClick={onCenterResult}>
              <MapPin size={14} aria-hidden="true" /> Centrar resultado
            </Button>}
            <Button type="button" variant="primary" size="small" onClick={() => onConfirm(areaName.trim(), direction, distanceMeters)} disabled={!areaName.trim()}>
              <Sparkles size={14} aria-hidden="true" /> Crear área
            </Button>
            <Button type="button" variant="ghost" size="small" onClick={onCancel}>
              <X size={14} aria-hidden="true" /> Cancelar
            </Button>
          </>
        ) : (
          <>
            <Button type="button" variant="outline" size="small" onClick={generate} disabled={isLoading}>
              {isLoading ? <LoaderCircle size={14} className="spinner" aria-hidden="true" /> : <CircleDot size={14} aria-hidden="true" />}
              {isLoading ? "Calculando…" : "Generar vista previa"}
            </Button>
            {(isLoading || state?.status === "error") && (
              <Button type="button" variant="ghost" size="small" onClick={onCancel}>
                <X size={14} aria-hidden="true" /> Cancelar
              </Button>
            )}
          </>
        )}
      </div>
    </details>
  );
}
