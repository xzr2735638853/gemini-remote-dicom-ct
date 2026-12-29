export type WindowPresetName =
  | "abdomen"
  | "urinary"
  | "bone"
  | "lung"
  | "mediastinum"
  | "brain"
  | "liver"
  | "default";

export interface CtSeriesSummary {
  seriesNumber: string;
  description: string;
  sliceCount: number;
  sliceThickness: number | null;
  isThinCandidate: boolean;
}

export interface CtSlicePayload {
  seriesNumber: string;
  sliceIndex: number;
  totalSlices: number;
  instanceId: string;
  sliceLocation: number | null;
  sliceThickness: number | null;
  ww: number;
  wl: number;
  windowLabel: string;
  minHu: number;
  maxHu: number;
  rows: number;
  cols: number;
  imageDataUrl: string;
}

export interface CtViewerState {
  studyKey: string;
  modality: string;
  studyDate: string;
  checkItems: string;
  patientSex: string;
  patientAge: string;
  recommendedThinSeriesNumber: string;
  series: CtSeriesSummary[];
  activeSlice: CtSlicePayload;
  updatedAt: string;
}
