export type Verdict =
  | 'club_a'
  | 'club_b'
  | 'both'
  | 'other'
  | 'cant_tell'
  | 'quiet';

export type SceneId = 'a_louder' | 'b_louder' | 'same_song' | 'one_off';

export interface SourceEstimate {
  db: number | null;
  share: number | null;
  heard: boolean;
  delay_ms?: number | null;
  /** Clubs only: false when no phone was listening there. */
  has_ref?: boolean;
}

export interface SplitResult {
  verdict: Verdict;
  reason: string | null;
  home_db: number;
  similarity: number;
  clubs_together: {
    db: number | null;
    share: number;
  };
  sources: {
    club_a: SourceEstimate;
    club_b: SourceEstimate;
    other: SourceEstimate;
  };
  window_s: number;
}

export interface TruthSource {
  db: number | null;
  share: number;
}

export interface DemoTruth {
  club_a: TruthSource;
  club_b: TruthSource;
  other: TruthSource;
  home_db: number;
}

export interface DemoWaves {
  home: number[];
  club_a: number[];
  club_b: number[];
}

export interface DemoResponse {
  scene: SceneId;
  a: number;
  b: number;
  t: number;
  truth: DemoTruth;
  result: SplitResult;
  waves: DemoWaves;
  compute_ms: number;
}

export interface HealthResponse {
  ok: boolean;
  live: boolean;
}

export interface HistoryPoint {
  t: number;
  verdict: Verdict;
  home_db: number;
  club_a: { db: number | null; share: number | null };
  club_b: { db: number | null; share: number | null };
  other: { db: number | null; share: number | null };
  clubs_together_share?: number;
}

export type Role = 'club_a' | 'club_b' | 'home';

export interface RoleStatus {
  connected: boolean;
  level_db: number | null;
}

export interface LiveStateResponse {
  t: number;
  roles: {
    home: RoleStatus;
    club_a: RoleStatus;
    club_b: RoleStatus;
  };
  waiting: string | null;
  result: SplitResult | null;
  history: HistoryPoint[];
}

export interface LiveInfoResponse {
  urls: string[];
}

export interface TimeResponse {
  t: number;
}
