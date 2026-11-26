// Type declarations for scripts/lib/aa-bench.mjs (1:1 value exports).

export const BENCH_REPORT_SCHEMA: "bench-report-v1";
export const BENCH_RECORD_SCHEMA: "bench-record-v1";
export const BENCH_RECORD_PREFIX: "BENCH_RECORD=";
export const DEFAULT_REPS: number;
export const DEFAULT_SEED: number;
export const DEFAULT_BOOTSTRAP_ITERATIONS: number;
export const DEFAULT_PER_SLOT_REGRESSION_LIMIT_PCT: number;

export type ProvenanceMode = "live" | "advisory" | "simulated" | "failed";
export type BenchRecordMode = "real" | "twin_null";
export type Regime = "deterministic_pmu_r3" | "stochastic_wall_r5";
export type CacheState = "warm" | "cold" | "unmanaged";
export type AaVerdict = "PASS_AA_ANCHOR" | "FAIL_AA_DRIFT" | "INVALID_BASELINE";
export type VariantVerdict =
	| "PASS_SIGNIFICANT_IMPROVEMENT"
	| "PASS_DETERMINISTIC_DOMINANCE"
	| "INCONCLUSIVE_WITHIN_AA_FLOOR"
	| "FAIL_SLOT_REGRESSION"
	| "FAIL_REGRESSION"
	| "FAIL_PARITY"
	| "FAIL_MULTIPLEXED_PMU"
	| "INVALID_BASELINE";
export type MannWhitneyMethod =
	| "exact_two_sided"
	| "exact_permutation"
	| "normal_tie_corrected"
	| "exempt_regime_a"
	| null;

export interface Provenance {
	timestamp_utc: string;
	mode: ProvenanceMode;
	git_sha: string;
	git_dirty: boolean;
	adapter: string;
	toolchain: string;
	hardware_fingerprint: string;
	kernel_release: string;
	git_diff_sha256?: string | null;
}

export interface Preflight {
	cpu_pinned_to: number[];
	governor: string | null;
	freq_pinned_khz: [number, number] | null;
	turbo_disabled: boolean | null;
	thp_mode: string | null;
	smt_sibling_busy_pct: number | null;
	cpu_temp_start_c: number | null;
	gpu_temp_start_c: number | null;
	perf_event_paranoid: number | null;
	warnings: string[];
}

export interface ExecutionPolicy {
	reps: number;
	regime: Regime;
	schedule: string;
	paired_differential: boolean;
	aa_control_arm: string | null;
	cache_state: CacheState;
	open_loop_interval_ns: number | null;
	per_slot_regression_limit_pct: number;
}

export interface BuildInfo {
	source_sha256: string;
	binary_sha256: string;
	flags: string;
}

export interface ParityInfo {
	passed: boolean;
	oracle: string;
	alloc_bytes: number | null;
}

export interface SlotSamples {
	primary_metric: string;
	higher_is_better: boolean;
	raw_values: number[];
	twin_values: number[];
	net_values: number[];
}

export interface SlotStats {
	min: number;
	median: number;
	iqr: number;
	trimmed_mean_20: number;
	p50: number;
	p99: number;
	hdr_p99: number | null;
	min_real: number | null;
	min_twin: number | null;
	paired_min_net: number | null;
	ci95_median: [number, number] | null;
}

export interface SlotPmu {
	perf_available: boolean;
	multiplexed: boolean;
	instructions_min: number | null;
	cycles_min: number | null;
	ipc: number | null;
	branch_misses_min: number | null;
	llc_misses_min: number | null;
	dtlb_misses_min: number | null;
	page_faults_min: number | null;
}

export interface RecordPmu {
	perf_available: boolean;
	multiplexed: boolean;
	instructions: number | null;
	cycles: number | null;
	time_enabled_ns: number | null;
	time_running_ns: number | null;
	page_faults: number | null;
	branch_misses: number | null;
	llc_load_misses: number | null;
	dtlb_load_misses: number | null;
	errno: number;
}

export interface RecordDisturbance {
	minor_faults: number | null;
	major_faults: number | null;
	voluntary_ctx: number | null;
	involuntary_ctx: number | null;
	migrated: boolean | null;
	vm_hwm_kb?: number | null;
}

export interface SlotDisturbance {
	minor_faults_max: number | null;
	major_faults_max: number | null;
	involuntary_ctx_max: number | null;
	migrated_any: boolean | null;
	vm_hwm_kb: number | null;
	numa_local_hit_pct: number | null;
}

export interface SlotResult {
	slot_id: string;
	params: Record<string, unknown>;
	samples: SlotSamples;
	stats: SlotStats;
	pmu: SlotPmu;
	disturbance: SlotDisturbance;
}

export interface ArmResult {
	build: BuildInfo;
	parity: ParityInfo;
	slots: SlotResult[];
}

export interface AaSlotComparison {
	slot_id: string;
	aa_rel_delta_pct: number;
	aa_iqr_ratio_pct: number;
	aa_noise_floor_pct: number;
}

export interface AaComparison {
	higher_is_better: boolean;
	aa_noise_floor_pct: number;
	verdict: AaVerdict;
	per_slot: AaSlotComparison[];
}

export interface VariantSlotComparison {
	slot_id: string;
	pct_delta: number;
	ci95_diff_pct: [number, number] | null;
	mann_whitney_p: number | null;
	cliffs_delta: number;
	prob_superiority_a12: number;
	exceeds_aa_floor: boolean;
	verdict: VariantVerdict;
}

export interface VariantComparison {
	higher_is_better: boolean;
	aggregate_pct_delta: number;
	ci95_diff_pct: [number, number] | null;
	worst_slot_regression_pct: number;
	mann_whitney_p: number | null;
	mann_whitney_method: MannWhitneyMethod;
	cliffs_delta: number;
	prob_superiority_a12: number;
	exceeds_aa_floor: boolean;
	verdict: VariantVerdict;
	per_slot: VariantSlotComparison[];
}

export interface BenchReportV1 {
	schema: "bench-report-v1";
	run_id: string;
	provenance: Provenance;
	preflight: Preflight;
	execution_policy: ExecutionPolicy;
	arms: Record<string, ArmResult>;
	comparisons_vs_baseline: {
		baseline_aa?: AaComparison;
		[armName: string]: AaComparison | VariantComparison | undefined;
	};
}

export interface RotatedSlotSpec {
	slot_id: string;
	[key: string]: unknown;
}

export interface RotatedScheduleBlock<TSlot extends RotatedSlotSpec> {
	rep: number;
	slotIndex: number;
	slot: TSlot;
	armOrder: string[];
}

export interface DisturbanceSnapshot {
	minorFaults: number;
	majorFaults: number;
	voluntaryCtx: number;
	involuntaryCtx: number;
	maxRssKb: number;
}

export function cleanEnv(
	baseEnv?: Record<string, string | undefined>,
): Record<string, string>;

export function strippedEnvOverrides(
	baseEnv?: Record<string, string | undefined>,
): Record<string, undefined>;

export function sha256Hex(input: string | Uint8Array): string;

export function sha256Files(
	filePaths: readonly string[],
	baseDir?: string,
): string;

export function collectProvenance(options?: {
	repoRoot?: string;
	adapter?: string;
	mode?: ProvenanceMode;
}): Provenance;

export function collectPreflight(): Preflight;

export function nearestRankQuantile(
	sorted: readonly number[],
	q: number,
): number;

export function trimmedMean20(values: readonly number[]): number;

export function ci95Median(
	values: readonly number[],
	options?: { iterations?: number; seed?: number },
): [number, number];

export function summarizeSamples(options: {
	primaryMetric: string;
	higherIsBetter: boolean;
	rawValues: readonly number[];
	twinValues?: readonly number[];
	pairedDifferential?: boolean;
	hdrSamples?: readonly number[] | null;
	seed?: number;
	bootstrapIterations?: number;
}): { samples: SlotSamples; stats: SlotStats };

export function buildRotatedSchedule<TSlot extends RotatedSlotSpec>(
	armOrder: readonly string[],
	reps: number,
	slots: readonly TSlot[],
): Array<RotatedScheduleBlock<TSlot>>;

export function runRotatedInterleaved<
	TSlot extends RotatedSlotSpec,
	TMeasurement,
>(options: {
	arms: readonly string[];
	slots: readonly TSlot[];
	reps?: number;
	warmupReps?: number;
	runMeasurement: (ctx: {
		arm: string;
		slot: TSlot;
		slotIndex: number;
		rep: number;
		orderIndex: number;
		warmup: boolean;
	}) => Promise<TMeasurement> | TMeasurement;
}): Promise<Map<string, Map<string, TMeasurement[]>>>;

export function assertIdenticalArtifactControl(
	baselineArm: ArmResult,
	aaArm: ArmResult,
): void;

export function computeAaNoiseFloor(
	baselineValues: readonly number[],
	aaValues: readonly number[],
): {
	valid: boolean;
	aa_rel_delta_pct: number;
	aa_iqr_ratio_pct: number;
	aa_noise_floor_pct: number;
};

export function exactMannWhitneyU(
	baseValues: readonly number[],
	varValues: readonly number[],
	higherIsBetter?: boolean,
): {
	pValue: number;
	method: "exact_two_sided" | "normal_tie_corrected";
	cliffsDelta: number;
	probSuperiorityA12: number;
};

export function kaliberaJonesRatioCI(
	slotPairs: ReadonlyArray<{
		baseValues: readonly number[];
		varValues: readonly number[];
	}>,
	options?: { iterations?: number; seed?: number },
): [number, number] | null;

export function judgeRegimeB(options: {
	arms: Record<string, ArmResult>;
	pairedDifferential?: boolean;
	perSlotRegressionLimitPct?: number;
	mode?: ProvenanceMode;
	seed?: number;
	bootstrapIterations?: number;
}): BenchReportV1["comparisons_vs_baseline"];

export function defaultSlotPmu(): SlotPmu;

export function defaultRecordPmu(): RecordPmu;

export function captureDisturbanceSnapshot(): DisturbanceSnapshot;

export function diffDisturbance(
	before: DisturbanceSnapshot,
	after: DisturbanceSnapshot,
): RecordDisturbance;

export function aggregateSlotDisturbance(
	records: readonly RecordDisturbance[],
): SlotDisturbance;

export function formatBenchRecord(options: {
	arm: string;
	slotId: string;
	rep: number;
	mode?: BenchRecordMode;
	primaryMetric: string;
	higherIsBetter: boolean;
	rawValue: number;
	wallNs?: number | null;
	binarySha256?: string | null;
	pmu?: RecordPmu | null;
	disturbance?: RecordDisturbance | null;
}): string;

export function buildBenchReportV1(options: {
	runId: string;
	provenance: Provenance;
	preflight: Preflight;
	reps?: number;
	regime?: Regime;
	pairedDifferential?: boolean;
	cacheState?: CacheState;
	openLoopIntervalNs?: number | null;
	perSlotRegressionLimitPct?: number;
	arms: Record<string, ArmResult>;
	seed?: number;
	bootstrapIterations?: number;
}): BenchReportV1;

export function formatBenchReportMarkdown(report: BenchReportV1): string;

export function writeNonClobberingFile(
	filePath: string,
	content: string,
	options?: { force?: boolean },
): string;

export function validateBenchReportV1(
	report: unknown,
	options?: { requireLive?: boolean },
): string[];

export function hasGateFailure(report: BenchReportV1 | unknown): boolean;
