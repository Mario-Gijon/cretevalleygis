import type { GeoJSONMultiPolygon, GeoJSONPolygon } from "ol/format/GeoJSON.js";

export type TerrainAnalysisGeometry = GeoJSONPolygon | GeoJSONMultiPolygon;
export type TerrainAnalysisJobStatus =
  | "queued"
  | "checking_data"
  | "preparing_elevation"
  | "generating_derivatives"
  | "calculating_statistics"
  | "completed"
  | "failed";

export type TerrainAnalysisDataStatus = "available" | "partial_data" | "coverage_unverified" | "no_valid_data";
export type TerrainVariableStatus = "available" | "partial_data" | "coverage_unverified" | "no_data";

export type TerrainStatisticSummary = {
  minimum: number;
  maximum: number;
  mean: number;
  standard_deviation: number;
  range: number;
  maximum_relief_m?: number;
};

export type TerrainDistributionCategory = {
  id: string;
  label: string;
  direction?: string;
  pixel_count: number;
  percentage: number | null;
};

export type TerrainVariableAnalysis = {
  status: TerrainVariableStatus;
  unit: "m" | "%" | "degrees";
  statistics: TerrainStatisticSummary | null;
  quality: {
    included_pixel_count: number;
    valid_pixel_count: number;
    valid_coverage_percent: number | null;
    effective_valid_coverage_percent?: number | null;
    coverage_state?: "complete" | "partial" | "unverified" | "no_data";
    coverage_method?: string;
    valid_pixel_fraction_of_included_percent: number;
    valid_surface_area_m2: number | null;
    raster_footprint_coverage_percent?: number | null;
    direction_pixel_count?: number;
    resolution_m: { x: number; y: number };
    crs: string;
    source: string | null;
    nodata: number | null;
    north_reference?: "grid_north";
  };
  warnings: string[];
  distribution?: {
    denominator: string;
    denominator_pixel_count: number;
    north_reference?: "grid_north";
    categories: TerrainDistributionCategory[];
  };
  flat_pixel_count?: number;
};

export type ZonalTerrainStatistics = {
  schema_version: string;
  geometry_type: "Polygon" | "MultiPolygon";
  polygon_area_m2: number;
  pixel_inclusion: {
    method: "pixel_center_inside_polygon";
    included_pixel_count: number;
    included_surface_area_m2: number;
    raster_coverage_percent: number;
    window_width_pixels?: number;
    window_height_pixels?: number;
    window_cell_count?: number;
    distribution_denominator: string;
  };
  crs: {
    code: string;
    horizontal_units: string;
    resolution_m: { x: number; y: number };
    aspect_reference: "grid_north";
  };
  elevation: TerrainVariableAnalysis;
  slope: TerrainVariableAnalysis;
  aspect: TerrainVariableAnalysis;
  warnings: string[];
};

export function effectiveTerrainVariableStatus(variable: TerrainVariableAnalysis): TerrainVariableStatus {
  if (variable.status !== "no_data" && variable.quality.coverage_state === "unverified") return "coverage_unverified";
  return variable.status;
}

export type TerrainAnalysisStatusResponse = {
  analysis_id: string;
  status: TerrainAnalysisJobStatus;
  stage: string;
  data_status: TerrainAnalysisDataStatus | null;
  area_name: string;
  bbox_wgs84: [number, number, number, number];
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  reused: boolean;
  status_url: string;
  result_url: string | null;
  error: { code: string; message: string } | null;
};

export type TerrainAnalysisResultResponse = {
  analysis_id: string;
  status: "completed";
  data_status: TerrainAnalysisDataStatus;
  area_name: string;
  geometry: TerrainAnalysisGeometry;
  bbox_wgs84: [number, number, number, number];
  calculated_at: string;
  schema_version: string;
  source: string;
  resolution_m: number;
  horizontal_crs: string;
  terrain_reused?: boolean;
  derivatives_reused?: boolean;
  result: ZonalTerrainStatistics;
  execution_fingerprint?: string;
  reused?: boolean;
  persistent?: {
    id: string;
    geometry_id: string;
    geometry_revision: number;
    current_geometry_revision: number;
    result_fingerprint: string;
    compatible_with_current_analysis: boolean;
    is_latest_current_for_type: boolean;
    recovered: boolean;
  };
};

export type AnalysisPersistenceState = "pending" | "saving" | "saved" | "recovered" | "error" | "uncertain";
export type AnalysisHydrationState = "loading" | "none" | "recovered" | "error";

export type AreaAnalysisState = {
  geometryRevision: number;
  state: "idle" | "invalidated" | "submitting" | "running" | "tracking-error" | "completed" | "error";
  stage?: string;
  message: string;
  analysisId?: string;
  reused?: boolean;
  mode?: "temporary" | "persistent";
  persistence?: {
    state: AnalysisPersistenceState;
    analysisUuid?: string;
    geometryId?: string;
    projectId?: string;
    geometryRevision?: number;
    resultFingerprint?: string;
    compatible?: boolean;
    errorCode?: string;
    errorMessage?: string;
    modelAvailability?: "available" | "unavailable" | "incompatible" | "unknown" | "no_valid_data";
    modelUnavailableReason?: string;
  };
  retryMode?: "submit" | "resume";
  errorCode?: string;
  result?: TerrainAnalysisResultResponse;
};

export type AreaAnalysisHydration = {
  geometryRevision: number;
  state: AnalysisHydrationState;
  message?: string;
};

export type TerrainAnalysisBatchPhase = "running" | "stopping" | "stopped" | "blocked" | "completed";

export type TerrainAnalysisBatchError = {
  areaId: string;
  areaName: string;
  message: string;
};

export type TerrainAnalysisBatchState = {
  phase: TerrainAnalysisBatchPhase;
  areaIds: string[];
  criterionIds: string[];
  selectedAreaCount: number;
  reusableCount: number;
  totalWorkCount: number;
  finishedCount: number;
  currentAreaId?: string;
  currentAreaName?: string;
  currentStage?: string;
  errors: TerrainAnalysisBatchError[];
  message: string;
};
