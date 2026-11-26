import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	assertIdenticalArtifactControl,
	BENCH_RECORD_PREFIX,
	BENCH_RECORD_SCHEMA,
	BENCH_REPORT_SCHEMA,
	buildBenchReportV1,
	buildRotatedSchedule,
	ci95Median,
	cleanEnv,
	collectPreflight,
	collectProvenance,
	computeAaNoiseFloor,
	defaultSlotPmu,
	exactMannWhitneyU,
	formatBenchRecord,
	formatBenchReportMarkdown,
	hasGateFailure,
	judgeRegimeB,
	kaliberaJonesRatioCI,
	nearestRankQuantile,
	runRotatedInterleaved,
	sha256Hex,
	strippedEnvOverrides,
	summarizeSamples,
	trimmedMean20,
	validateBenchReportV1,
	writeNonClobberingFile,
	type ArmResult,
	type BenchReportV1,
	type Preflight,
	type Provenance,
} from "../../scripts/lib/aa-bench.mjs";
import { envFor } from "../../scripts/lib/git-fixture-env.mjs";
import { mulberry32 } from "../../scripts/lib/latency-stats.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SHA_A = sha256Hex("artifact-a");
const SHA_B = sha256Hex("artifact-b");
const SHA_V = sha256Hex("artifact-variant");

function makePreflight(): Preflight {
	return {
		cpu_pinned_to: [0],
		governor: "performance",
		freq_pinned_khz: [2700000, 2700000],
		turbo_disabled: true,
		thp_mode: "never",
		smt_sibling_busy_pct: 0,
		cpu_temp_start_c: 45,
		gpu_temp_start_c: null,
		perf_event_paranoid: 1,
		warnings: [],
	};
}

function makeProvenance(
	mode: "live" | "advisory" | "failed" = "live",
): Provenance {
	return {
		timestamp_utc: "2026-11-26T14:00:00.000Z",
		mode,
		git_sha: "083724657",
		git_dirty: false,
		adapter: "node-pi-lens-test",
		toolchain: "node-v22.19.0",
		hardware_fingerprint: "x86_64|test|8c|ram=32G",
		kernel_release: "6.8.0",
	};
}

function makeArm(
	buildSha: string,
	slotDefs: Array<{
		slot_id: string;
		raw: number[];
		twin?: number[];
		higherIsBetter: boolean;
		metric?: string;
	}>,
	opts: { passed?: boolean; paired?: boolean } = {},
): ArmResult {
	const paired = opts.paired ?? false;
	return {
		build: {
			source_sha256: buildSha,
			binary_sha256: buildSha,
			flags: "node-esm",
		},
		parity: {
			passed: opts.passed ?? true,
			oracle: "test-oracle",
			alloc_bytes: null,
		},
		slots: slotDefs.map((s) => {
			const summary = summarizeSamples({
				primaryMetric:
					s.metric ?? (s.higherIsBetter ? "tok_per_s" : "ns_per_call"),
				higherIsBetter: s.higherIsBetter,
				rawValues: s.raw,
				twinValues: s.twin ?? [],
				pairedDifferential: paired,
			});
			return {
				slot_id: s.slot_id,
				params: {},
				samples: summary.samples,
				stats: summary.stats,
				pmu: defaultSlotPmu(),
				disturbance: {
					minor_faults_max: 0,
					major_faults_max: 0,
					involuntary_ctx_max: 0,
					migrated_any: null,
					vm_hwm_kb: 1024,
					numa_local_hit_pct: null,
				},
			};
		}),
	};
}

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("aa-bench statistical oracle (BENCHMARK_TOOLKIT_DESIGN.md §5.1)", () => {
	it("reproduces exact §5.1 quantiles, A/A noise floor, MWU, Cliff's delta, A12, Kalibera-Jones CI, and verdicts", () => {
		const pp512Base = [2540.1, 2558.3, 2565.7, 2551.0, 2560.2];
		const tg128Base = [142.0, 143.1, 142.8, 142.5, 143.4];
		const pp512Aa = [2546.0, 2555.2, 2561.8, 2550.4, 2557.0];
		const tg128Aa = [142.2, 142.9, 143.0, 142.4, 143.2];
		const pp512Var = [2720.5, 2735.1, 2742.8, 2728.0, 2739.4];
		const tg128Var = [141.6, 142.4, 142.3, 142.0, 142.8];

		const report = buildBenchReportV1({
			runId: "20261124T233000Z-oracle-pp512-tg128",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			reps: 5,
			regime: "stochastic_wall_r5",
			pairedDifferential: false,
			arms: {
				baseline: makeArm(SHA_A, [
					{ slot_id: "pp512", raw: pp512Base, higherIsBetter: true },
					{ slot_id: "tg128", raw: tg128Base, higherIsBetter: true },
				]),
				baseline_aa: makeArm(SHA_A, [
					{ slot_id: "pp512", raw: pp512Aa, higherIsBetter: true },
					{ slot_id: "tg128", raw: tg128Aa, higherIsBetter: true },
				]),
				variant_1: makeArm(SHA_V, [
					{ slot_id: "pp512", raw: pp512Var, higherIsBetter: true },
					{ slot_id: "tg128", raw: tg128Var, higherIsBetter: true },
				]),
			},
		});

		expect(report.schema).toBe(BENCH_REPORT_SCHEMA);
		const basePp = report.arms.baseline.slots[0].stats;
		expect(basePp.min).toBe(2540.1);
		expect(basePp.median).toBe(2558.3);
		expect(basePp.iqr).toBeCloseTo(9.2, 6);
		expect(basePp.trimmed_mean_20).toBeCloseTo(2556.5, 4);
		expect(basePp.p50).toBe(2558.3);
		expect(basePp.p99).toBe(2565.7);
		expect(basePp.min_real).toBeNull();
		expect(basePp.ci95_median).toEqual([2540.1, 2565.7]);

		const aa = report.comparisons_vs_baseline.baseline_aa;
		expect(aa).toBeDefined();
		expect(aa?.verdict).toBe("PASS_AA_ANCHOR");
		expect(aa?.aa_noise_floor_pct).toBeCloseTo(0.42, 2);
		expect(aa?.per_slot[0].aa_rel_delta_pct).toBeCloseTo(0.12, 2);
		expect(aa?.per_slot[0].aa_iqr_ratio_pct).toBeCloseTo(0.15, 2);
		expect(aa?.per_slot[1].aa_rel_delta_pct).toBeCloseTo(0.07, 2);
		expect(aa?.per_slot[1].aa_iqr_ratio_pct).toBeCloseTo(0.42, 2);

		const v1 = report.comparisons_vs_baseline.variant_1;
		expect(v1 && "aggregate_pct_delta" in v1).toBe(true);
		if (!v1 || !("aggregate_pct_delta" in v1)) return;
		expect(v1.aggregate_pct_delta).toBeCloseTo(3.22, 2);
		expect(v1.worst_slot_regression_pct).toBeCloseTo(-0.35, 2);
		expect(v1.mann_whitney_p).toBeCloseTo(0.0079, 4);
		expect(v1.mann_whitney_method).toBe("exact_two_sided");
		expect(v1.cliffs_delta).toBe(1.0);
		expect(v1.prob_superiority_a12).toBe(1.0);
		expect(v1.exceeds_aa_floor).toBe(true);
		expect(v1.verdict).toBe("PASS_SIGNIFICANT_IMPROVEMENT");
		expect(v1.ci95_diff_pct?.[0]).toBeGreaterThan(2.7);
		expect(v1.ci95_diff_pct?.[1]).toBeLessThan(3.8);

		expect(v1.per_slot[0].pct_delta).toBeCloseTo(6.91, 2);
		expect(v1.per_slot[0].mann_whitney_p).toBeCloseTo(0.0079, 4);
		expect(v1.per_slot[0].cliffs_delta).toBe(1.0);
		expect(v1.per_slot[0].prob_superiority_a12).toBe(1.0);
		expect(v1.per_slot[0].exceeds_aa_floor).toBe(true);
		expect(v1.per_slot[0].verdict).toBe("PASS_SIGNIFICANT_IMPROVEMENT");

		expect(v1.per_slot[1].pct_delta).toBeCloseTo(-0.35, 2);
		expect(v1.per_slot[1].mann_whitney_p).toBeCloseTo(0.1508, 4);
		expect(v1.per_slot[1].cliffs_delta).toBeCloseTo(-0.6, 6);
		expect(v1.per_slot[1].prob_superiority_a12).toBeCloseTo(0.2, 6);
		expect(v1.per_slot[1].exceeds_aa_floor).toBe(false);
		expect(v1.per_slot[1].verdict).toBe("INCONCLUSIVE_WITHIN_AA_FLOOR");
		expect(hasGateFailure(report)).toBe(false);
	});
});

describe("metric polarity (higher_is_better: false) and fail-closed gates", () => {
	it("treats lower latency as favorable improvement and catches slower regressions", () => {
		const base = [100.0, 100.4, 99.8, 100.2, 100.1];
		const aa = [100.1, 100.3, 99.9, 100.0, 100.2];
		const faster = [78.0, 79.1, 78.4, 78.9, 78.5];
		const slower = [108.0, 109.2, 107.8, 108.5, 108.1];

		const passReport = buildBenchReportV1({
			runId: "latency-pass",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			arms: {
				baseline: makeArm(SHA_A, [
					{ slot_id: "s1", raw: base, higherIsBetter: false },
				]),
				baseline_aa: makeArm(SHA_A, [
					{ slot_id: "s1", raw: aa, higherIsBetter: false },
				]),
				variant_fast: makeArm(SHA_V, [
					{ slot_id: "s1", raw: faster, higherIsBetter: false },
				]),
			},
		});
		const fastComp = passReport.comparisons_vs_baseline.variant_fast;
		expect(fastComp && "verdict" in fastComp ? fastComp.verdict : null).toBe(
			"PASS_SIGNIFICANT_IMPROVEMENT",
		);
		if (fastComp && "aggregate_pct_delta" in fastComp) {
			expect(fastComp.aggregate_pct_delta).toBeLessThan(-20);
			expect(fastComp.ci95_diff_pct?.[1]).toBeLessThan(0);
			expect(fastComp.cliffs_delta).toBe(1.0);
			expect(fastComp.prob_superiority_a12).toBe(1.0);
			expect(fastComp.worst_slot_regression_pct).toBeGreaterThan(20);
		}
		expect(hasGateFailure(passReport)).toBe(false);

		const failReport = buildBenchReportV1({
			runId: "latency-regress",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			arms: {
				baseline: makeArm(SHA_A, [
					{ slot_id: "s1", raw: base, higherIsBetter: false },
				]),
				baseline_aa: makeArm(SHA_A, [
					{ slot_id: "s1", raw: aa, higherIsBetter: false },
				]),
				variant_slow: makeArm(SHA_V, [
					{ slot_id: "s1", raw: slower, higherIsBetter: false },
				]),
			},
		});
		const slowComp = failReport.comparisons_vs_baseline.variant_slow;
		expect(slowComp && "verdict" in slowComp ? slowComp.verdict : null).toBe(
			"FAIL_SLOT_REGRESSION",
		);
		if (slowComp && "worst_slot_regression_pct" in slowComp) {
			expect(slowComp.worst_slot_regression_pct).toBeLessThan(-5);
			expect(slowComp.cliffs_delta).toBe(-1.0);
		}
		expect(hasGateFailure(failReport)).toBe(true);
	});

	it("blocks same-distribution A/A noise with INCONCLUSIVE_WITHIN_AA_FLOOR", () => {
		const rand = mulberry32(0xbeef);
		const draw = () => 100 + (rand() - 0.5) * 2.0;
		const base = Array.from({ length: 5 }, draw);
		const aa = Array.from({ length: 5 }, draw);
		const noisySame = Array.from({ length: 5 }, draw);

		const report = buildBenchReportV1({
			runId: "aa-noise-block",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			arms: {
				baseline: makeArm(SHA_A, [
					{ slot_id: "s1", raw: base, higherIsBetter: false },
				]),
				baseline_aa: makeArm(SHA_A, [
					{ slot_id: "s1", raw: aa, higherIsBetter: false },
				]),
				variant_noise: makeArm(SHA_V, [
					{ slot_id: "s1", raw: noisySame, higherIsBetter: false },
				]),
			},
		});
		const comp = report.comparisons_vs_baseline.variant_noise;
		expect(comp && "verdict" in comp ? comp.verdict : null).toBe(
			"INCONCLUSIVE_WITHIN_AA_FLOOR",
		);
		expect(hasGateFailure(report)).toBe(true);
	});

	it("fails closed on non-positive baseline median, mismatched baseline_aa artifact, and non-live mode", () => {
		const zeroArm = makeArm(SHA_A, [
			{ slot_id: "s1", raw: [0, 0, 0, 0, 0], higherIsBetter: false },
		]);
		const aaArm = makeArm(SHA_A, [
			{ slot_id: "s1", raw: [1, 1, 1, 1, 1], higherIsBetter: false },
		]);
		const varArm = makeArm(SHA_V, [
			{ slot_id: "s1", raw: [1, 1, 1, 1, 1], higherIsBetter: false },
		]);

		const invalidComps = judgeRegimeB({
			arms: { baseline: zeroArm, baseline_aa: aaArm, variant: varArm },
		});
		expect(invalidComps.baseline_aa?.verdict).toBe("INVALID_BASELINE");
		expect((invalidComps.variant as { verdict: string }).verdict).toBe(
			"INVALID_BASELINE",
		);

		const mismatchedAa = makeArm(SHA_B, [
			{ slot_id: "s1", raw: [10, 10, 10, 10, 10], higherIsBetter: false },
		]);
		const validBase = makeArm(SHA_A, [
			{ slot_id: "s1", raw: [10, 10, 10, 10, 10], higherIsBetter: false },
		]);
		expect(() =>
			assertIdenticalArtifactControl(validBase, mismatchedAa),
		).toThrow(/source_sha256/);

		const advisoryReport = buildBenchReportV1({
			runId: "non-live",
			provenance: makeProvenance("advisory"),
			preflight: makePreflight(),
			arms: {
				baseline: makeArm(SHA_A, [
					{
						slot_id: "s1",
						raw: [100, 100, 100, 100, 100],
						higherIsBetter: false,
					},
				]),
				baseline_aa: makeArm(SHA_A, [
					{
						slot_id: "s1",
						raw: [100, 100, 100, 100, 100],
						higherIsBetter: false,
					},
				]),
				variant: makeArm(SHA_V, [
					{ slot_id: "s1", raw: [50, 50, 50, 50, 50], higherIsBetter: false },
				]),
			},
		});
		expect(advisoryReport.comparisons_vs_baseline.baseline_aa?.verdict).toBe(
			"FAIL_AA_DRIFT",
		);
		expect(
			(advisoryReport.comparisons_vs_baseline.variant as { verdict: string })
				.verdict,
		).toBe("INCONCLUSIVE_WITHIN_AA_FLOOR");
		expect(
			validateBenchReportV1(advisoryReport, { requireLive: false }),
		).toEqual([]);
		expect(hasGateFailure(advisoryReport)).toBe(true);
	});

	it("emits FAIL_PARITY and FAIL_MULTIPLEXED_PMU for variant arms and isolates invalid variants", () => {
		const baseVals = [100, 101, 99, 100, 102];
		const aaVals = [100, 100, 101, 99, 100];
		const goodVals = [50, 51, 49, 50, 51];

		const parityFailReport = buildBenchReportV1({
			runId: "parity-fail",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			arms: {
				baseline: makeArm(SHA_A, [
					{ slot_id: "s1", raw: baseVals, higherIsBetter: false },
				]),
				baseline_aa: makeArm(SHA_A, [
					{ slot_id: "s1", raw: aaVals, higherIsBetter: false },
				]),
				variant_bad_parity: makeArm(
					SHA_V,
					[{ slot_id: "s1", raw: goodVals, higherIsBetter: false }],
					{ passed: false },
				),
			},
		});
		const parityComp =
			parityFailReport.comparisons_vs_baseline.variant_bad_parity;
		expect(
			parityComp && "verdict" in parityComp ? parityComp.verdict : null,
		).toBe("FAIL_PARITY");
		expect(hasGateFailure(parityFailReport)).toBe(true);

		const muxArm = makeArm(SHA_V, [
			{ slot_id: "s1", raw: goodVals, higherIsBetter: false },
		]);
		muxArm.slots[0].pmu.multiplexed = true;
		const muxReport = buildBenchReportV1({
			runId: "mux-fail",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			arms: {
				baseline: makeArm(SHA_A, [
					{ slot_id: "s1", raw: baseVals, higherIsBetter: false },
				]),
				baseline_aa: makeArm(SHA_A, [
					{ slot_id: "s1", raw: aaVals, higherIsBetter: false },
				]),
				variant_mux: muxArm,
			},
		});
		const muxComp = muxReport.comparisons_vs_baseline.variant_mux;
		expect(muxComp && "verdict" in muxComp ? muxComp.verdict : null).toBe(
			"FAIL_MULTIPLEXED_PMU",
		);
		expect(hasGateFailure(muxReport)).toBe(true);

		// Multi-variant isolation: variant_zero must NOT poison variant_good.
		const multiComps = judgeRegimeB({
			arms: {
				baseline: makeArm(SHA_A, [
					{
						slot_id: "s1",
						raw: [100, 100, 100, 100, 100],
						higherIsBetter: false,
					},
				]),
				baseline_aa: makeArm(SHA_A, [
					{
						slot_id: "s1",
						raw: [100, 100, 100, 100, 100],
						higherIsBetter: false,
					},
				]),
				variant_zero: makeArm(SHA_B, [
					{ slot_id: "s1", raw: [0, 0, 0, 0, 0], higherIsBetter: false },
				]),
				variant_good: makeArm(SHA_V, [
					{ slot_id: "s1", raw: [50, 50, 50, 50, 50], higherIsBetter: false },
				]),
			},
		});
		expect(multiComps.baseline_aa?.verdict).toBe("PASS_AA_ANCHOR");
		expect((multiComps.variant_zero as { verdict: string }).verdict).toBe(
			"INVALID_BASELINE",
		);
		expect((multiComps.variant_good as { verdict: string }).verdict).toBe(
			"PASS_SIGNIFICANT_IMPROVEMENT",
		);
	});

	it("handles negative paired net_values without NaN corruption in aggregate MWU", () => {
		const pairedNegReport = buildBenchReportV1({
			runId: "paired-neg-single-slot",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			pairedDifferential: true,
			arms: {
				baseline: makeArm(
					SHA_A,
					[
						{
							slot_id: "s1",
							raw: [100, 100, 100, 100, 100],
							twin: [10, 10, 10, 10, 120],
							higherIsBetter: false,
						},
					],
					{ paired: true },
				),
				baseline_aa: makeArm(
					SHA_A,
					[
						{
							slot_id: "s1",
							raw: [100, 100, 100, 100, 100],
							twin: [10, 10, 10, 10, 10],
							higherIsBetter: false,
						},
					],
					{ paired: true },
				),
				variant_fast: makeArm(
					SHA_V,
					[
						{
							slot_id: "s1",
							raw: [50, 50, 50, 50, 50],
							twin: [10, 10, 10, 10, 10],
							higherIsBetter: false,
						},
					],
					{ paired: true },
				),
			},
		});
		const fast = pairedNegReport.comparisons_vs_baseline.variant_fast;
		expect(fast && "per_slot" in fast && fast.per_slot.length === 1).toBe(true);
		if (!fast || !("aggregate_pct_delta" in fast)) return;
		expect(Number.isFinite(fast.mann_whitney_p)).toBe(true);
		expect(fast.mann_whitney_p).toBeGreaterThan(0);
		expect(fast.mann_whitney_p).toBeCloseTo(
			fast.per_slot[0].mann_whitney_p ?? -1,
			12,
		);
		expect(fast.cliffs_delta).toBeCloseTo(fast.per_slot[0].cliffs_delta, 12);
		expect(fast.prob_superiority_a12).toBeCloseTo(
			fast.per_slot[0].prob_superiority_a12,
			12,
		);

		// Multi-slot with a negative paired sample fails closed cleanly without NaN.
		const multiSlotNeg = buildBenchReportV1({
			runId: "paired-neg-multi-slot",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			pairedDifferential: true,
			arms: {
				baseline: makeArm(
					SHA_A,
					[
						{
							slot_id: "s1",
							raw: [100, 100, 100, 100, 100],
							twin: [10, 10, 10, 10, 120],
							higherIsBetter: false,
						},
						{
							slot_id: "s2",
							raw: [100, 100, 100, 100, 100],
							twin: [10, 10, 10, 10, 10],
							higherIsBetter: false,
						},
					],
					{ paired: true },
				),
				baseline_aa: makeArm(
					SHA_A,
					[
						{
							slot_id: "s1",
							raw: [100, 100, 100, 100, 100],
							twin: [10, 10, 10, 10, 10],
							higherIsBetter: false,
						},
						{
							slot_id: "s2",
							raw: [100, 100, 100, 100, 100],
							twin: [10, 10, 10, 10, 10],
							higherIsBetter: false,
						},
					],
					{ paired: true },
				),
				variant_fast: makeArm(
					SHA_V,
					[
						{
							slot_id: "s1",
							raw: [50, 50, 50, 50, 50],
							twin: [10, 10, 10, 10, 10],
							higherIsBetter: false,
						},
						{
							slot_id: "s2",
							raw: [50, 50, 50, 50, 50],
							twin: [10, 10, 10, 10, 10],
							higherIsBetter: false,
						},
					],
					{ paired: true },
				),
			},
		});
		const multiFast = multiSlotNeg.comparisons_vs_baseline.variant_fast;
		expect(multiFast && "mann_whitney_p" in multiFast).toBe(true);
		if (!multiFast || !("mann_whitney_p" in multiFast)) return;
		expect(Number.isFinite(multiFast.mann_whitney_p)).toBe(true);
		expect(multiFast.mann_whitney_p).toBe(1);
		expect(multiFast.verdict).toBe("INCONCLUSIVE_WITHIN_AA_FLOOR");
	});

	it("accepts valid Regime A PASS_DETERMINISTIC_DOMINANCE and rejects all structural/semantic violations in hasGateFailure", () => {
		const regimeAReport: BenchReportV1 = {
			schema: BENCH_REPORT_SCHEMA,
			run_id: "regime-a-valid",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			execution_policy: {
				reps: 3,
				regime: "deterministic_pmu_r3",
				schedule: "interleaved-latin-rotated",
				paired_differential: true,
				aa_control_arm: "baseline_aa",
				cache_state: "warm",
				open_loop_interval_ns: null,
				per_slot_regression_limit_pct: 0,
			},
			arms: {
				baseline: makeArm(
					SHA_A,
					[
						{
							slot_id: "n1024",
							raw: [1500, 1502, 1501],
							twin: [500, 500, 500],
							higherIsBetter: false,
							metric: "instructions",
						},
					],
					{ paired: true },
				),
				baseline_aa: makeArm(
					SHA_A,
					[
						{
							slot_id: "n1024",
							raw: [1501, 1502, 1500],
							twin: [500, 500, 500],
							higherIsBetter: false,
							metric: "instructions",
						},
					],
					{ paired: true },
				),
				variant_1: makeArm(
					SHA_V,
					[
						{
							slot_id: "n1024",
							raw: [1100, 1102, 1101],
							twin: [500, 500, 500],
							higherIsBetter: false,
							metric: "instructions",
						},
					],
					{ paired: true },
				),
			},
			comparisons_vs_baseline: {
				baseline_aa: {
					higher_is_better: false,
					aa_noise_floor_pct: 0.1,
					verdict: "PASS_AA_ANCHOR",
					per_slot: [
						{
							slot_id: "n1024",
							aa_rel_delta_pct: 0,
							aa_iqr_ratio_pct: 0.1,
							aa_noise_floor_pct: 0.1,
						},
					],
				},
				variant_1: {
					higher_is_better: false,
					aggregate_pct_delta: -40,
					ci95_diff_pct: null,
					worst_slot_regression_pct: 40,
					mann_whitney_p: null,
					mann_whitney_method: "exempt_regime_a",
					cliffs_delta: 1,
					prob_superiority_a12: 1,
					exceeds_aa_floor: true,
					verdict: "PASS_DETERMINISTIC_DOMINANCE",
					per_slot: [
						{
							slot_id: "n1024",
							pct_delta: -40,
							ci95_diff_pct: null,
							mann_whitney_p: null,
							cliffs_delta: 1,
							prob_superiority_a12: 1,
							exceeds_aa_floor: true,
							verdict: "PASS_DETERMINISTIC_DOMINANCE",
						},
					],
				},
			},
		};
		expect(validateBenchReportV1(regimeAReport)).toEqual([]);
		expect(hasGateFailure(regimeAReport)).toBe(false);

		const clone = (): BenchReportV1 =>
			JSON.parse(JSON.stringify(regimeAReport)) as BenchReportV1;

		const wrongSchema = clone() as unknown as Record<string, unknown>;
		wrongSchema.schema = "bench-report-v0";
		expect(hasGateFailure(wrongSchema)).toBe(true);

		const simMode = clone();
		simMode.provenance.mode = "simulated";
		expect(hasGateFailure(simMode)).toBe(true);

		const badSrcSha = clone();
		badSrcSha.arms.baseline.build.source_sha256 = "not-a-sha";
		expect(hasGateFailure(badSrcSha)).toBe(true);

		const badBinSha = clone();
		badBinSha.arms.baseline.build.binary_sha256 = "";
		expect(hasGateFailure(badBinSha)).toBe(true);

		const badGitDiffSha = clone();
		badGitDiffSha.provenance.git_diff_sha256 = `${SHA_A}\n`;
		expect(hasGateFailure(badGitDiffSha)).toBe(true);

		const missingBase = clone();
		delete missingBase.arms.baseline;
		expect(hasGateFailure(missingBase)).toBe(true);

		const missingAaInArms = clone();
		delete missingAaInArms.arms.baseline_aa;
		expect(hasGateFailure(missingAaInArms)).toBe(true);

		const missingAaInComps = clone();
		delete missingAaInComps.comparisons_vs_baseline.baseline_aa;
		expect(hasGateFailure(missingAaInComps)).toBe(true);

		const badAaVerdict = clone();
		if (badAaVerdict.comparisons_vs_baseline.baseline_aa) {
			badAaVerdict.comparisons_vs_baseline.baseline_aa.verdict =
				"FAIL_AA_DRIFT";
		}
		expect(hasGateFailure(badAaVerdict)).toBe(true);

		const badRegimeAReps = clone();
		badRegimeAReps.execution_policy.reps = 2;
		expect(hasGateFailure(badRegimeAReps)).toBe(true);

		const badRegimeBReps = clone();
		badRegimeBReps.execution_policy.regime = "stochastic_wall_r5";
		badRegimeBReps.execution_policy.reps = 3;
		expect(hasGateFailure(badRegimeBReps)).toBe(true);

		const emptyTwin = clone();
		emptyTwin.arms.baseline.slots[0].samples.twin_values = [];
		expect(hasGateFailure(emptyTwin)).toBe(true);

		const badNet = clone();
		badNet.arms.baseline.slots[0].samples.net_values[0] += 5;
		expect(hasGateFailure(badNet)).toBe(true);

		const badParity = clone();
		badParity.arms.variant_1.parity.passed = false;
		expect(hasGateFailure(badParity)).toBe(true);

		const muxSlot = clone();
		muxSlot.arms.variant_1.slots[0].pmu.multiplexed = true;
		expect(hasGateFailure(muxSlot)).toBe(true);

		const missingVarComp = clone();
		delete missingVarComp.comparisons_vs_baseline.variant_1;
		expect(hasGateFailure(missingVarComp)).toBe(true);
	});
});

describe("primitves, schedule, MWU N>=8, paired twin_null, BENCH_RECORD, and IO", () => {
	it("rotates Latin-square arm order across (rep, slotIndex) and drops warmup reps", async () => {
		const sched = buildRotatedSchedule(["baseline", "baseline_aa", "v1"], 3, [
			{ slot_id: "a" },
			{ slot_id: "b" },
		]);
		expect(
			sched.map((s) => `${s.rep}:${s.slot.slot_id}:${s.armOrder.join(",")}`),
		).toEqual([
			"0:a:baseline,baseline_aa,v1",
			"0:b:baseline_aa,v1,baseline",
			"1:a:baseline_aa,v1,baseline",
			"1:b:v1,baseline,baseline_aa",
			"2:a:v1,baseline,baseline_aa",
			"2:b:baseline,baseline_aa,v1",
		]);

		const calls: string[] = [];
		const out = await runRotatedInterleaved({
			arms: ["baseline", "baseline_aa"],
			slots: [{ slot_id: "s0" }],
			reps: 2,
			warmupReps: 1,
			runMeasurement: ({ arm, rep, warmup }) => {
				calls.push(`${arm}:${rep}:${warmup}`);
				return rep;
			},
		});
		expect(calls).toEqual([
			"baseline_aa:-1:true",
			"baseline:-1:true",
			"baseline:0:false",
			"baseline_aa:0:false",
			"baseline_aa:1:false",
			"baseline:1:false",
		]);
		expect(out.get("baseline")?.get("s0")).toEqual([0, 1]);
		expect(out.get("baseline_aa")?.get("s0")).toEqual([0, 1]);
	});

	it("switches Mann-Whitney U to tie-corrected normal approximation at N >= 8", () => {
		const base = [10, 10, 11, 12, 12, 13, 14, 15];
		const better = [5, 6, 6, 7, 8, 8, 9, 9];
		const res = exactMannWhitneyU(base, better, false);
		expect(res.method).toBe("normal_tie_corrected");
		expect(res.pValue).toBeLessThan(0.01);
		expect(res.cliffsDelta).toBe(1.0);
		expect(res.probSuperiorityA12).toBe(1.0);
	});

	it("computes paired twin_null stats, formats BENCH_RECORD=, markdown, provenance, preflight, and cleanEnv", () => {
		const summary = summarizeSamples({
			primaryMetric: "ns_per_call",
			higherIsBetter: false,
			rawValues: [105, 110, 108, 106, 107],
			twinValues: [5, 6, 5, 5, 5],
			pairedDifferential: true,
			hdrSamples: [99, 100, 101, 102, 120],
		});
		expect(summary.samples.net_values).toEqual([100, 104, 103, 101, 102]);
		expect(summary.stats.min_real).toBe(105);
		expect(summary.stats.min_twin).toBe(5);
		expect(summary.stats.paired_min_net).toBe(100);
		expect(summary.stats.hdr_p99).toBe(120);

		const line = formatBenchRecord({
			arm: "baseline",
			slotId: "fits",
			rep: 0,
			mode: "twin_null",
			primaryMetric: "ns_per_call",
			higherIsBetter: false,
			rawValue: 5.2,
			wallNs: 5200,
			binarySha256: SHA_A,
		});
		expect(line.startsWith(BENCH_RECORD_PREFIX)).toBe(true);
		const parsed = JSON.parse(line.slice(BENCH_RECORD_PREFIX.length));
		expect(parsed.schema).toBe(BENCH_RECORD_SCHEMA);
		expect(parsed.mode).toBe("twin_null");
		expect(parsed.pmu.perf_available).toBe(false);

		const sanitized = cleanEnv({
			PATH: "/usr/bin",
			SAIR_API_KEY: "secret",
			GH_TOKEN: "tok",
		});
		expect(sanitized.PATH).toBe("/usr/bin");
		expect(sanitized.SAIR_API_KEY).toBeUndefined();
		expect(sanitized.GH_TOKEN).toBeUndefined();

		const prov = collectProvenance({ repoRoot: REPO_ROOT, adapter: "test" });
		expect(prov.git_sha).toMatch(/^[0-9a-f]{7,40}$/);
		expect(prov.mode).toBe("live");
		const pre = collectPreflight();
		expect(Array.isArray(pre.warnings)).toBe(true);
		expect(Array.isArray(pre.cpu_pinned_to)).toBe(true);

		expect(nearestRankQuantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
		expect(trimmedMean20([1, 10, 20, 30, 100])).toBe(20);
		expect(ci95Median([10, 20, 30, 40, 50])).toEqual([10, 50]);
		expect(
			computeAaNoiseFloor([100, 100, 100, 100, 100], [100, 100, 100, 100, 100])
				.aa_noise_floor_pct,
		).toBe(0);
		const kjCi = kaliberaJonesRatioCI([
			{ baseValues: [10, 10, 10, 10, 10], varValues: [12, 12, 12, 12, 12] },
		]);
		expect(kjCi?.[0]).toBeCloseTo(20, 10);
		expect(kjCi?.[1]).toBeCloseTo(20, 10);

		const report = buildBenchReportV1({
			runId: "md-test",
			provenance: makeProvenance("live"),
			preflight: makePreflight(),
			arms: {
				baseline: makeArm(SHA_A, [
					{ slot_id: "s1", raw: [10, 10, 10, 10, 10], higherIsBetter: false },
				]),
				baseline_aa: makeArm(SHA_A, [
					{ slot_id: "s1", raw: [10, 10, 10, 10, 10], higherIsBetter: false },
				]),
			},
		});
		const md = formatBenchReportMarkdown(report);
		expect(md).toContain("## 1. Provenance & Preflight");
		expect(md).toContain("## 4. Parity & Disturbance");

		const tmp = mkdtempSync(join(tmpdir(), "pi-lens-aa-bench-"));
		tempDirs.push(tmp);
		const file = join(tmp, "out.json");
		writeNonClobberingFile(file, "first\n");
		expect(() => writeNonClobberingFile(file, "second\n")).toThrow();
		writeNonClobberingFile(file, "second\n", { force: true });
		expect(existsSync(file)).toBe(true);
		expect(readFileSync(file, "utf8")).toBe("second\n");
	});

	it("collectProvenance resolves git_sha under polluted GIT_DIR and omits SAIR_API_KEY/GH_TOKEN via strippedEnvOverrides", () => {
		const bogusGitDir = join(REPO_ROOT, ".git-polluted-nonexistent");
		vi.stubEnv("GIT_DIR", bogusGitDir);
		vi.stubEnv("SAIR_API_KEY", "secret-sair");
		vi.stubEnv("SAIR_CUSTOM_KEY", "secret-custom");
		vi.stubEnv("GH_TOKEN", "secret-gh");
		try {
			const prov = collectProvenance({ repoRoot: REPO_ROOT, adapter: "test" });
			expect(prov.git_sha).toMatch(/^[0-9a-f]{7,40}$/);
			expect(prov.git_sha).not.toBe("0000000");

			const overrides = strippedEnvOverrides();
			expect(Object.hasOwn(overrides, "SAIR_API_KEY")).toBe(true);
			expect(Object.hasOwn(overrides, "SAIR_CUSTOM_KEY")).toBe(true);
			expect(Object.hasOwn(overrides, "GH_TOKEN")).toBe(true);
			expect(overrides.SAIR_API_KEY).toBeUndefined();
			expect(overrides.SAIR_CUSTOM_KEY).toBeUndefined();
			expect(overrides.GH_TOKEN).toBeUndefined();
			expect(Object.hasOwn(overrides, "PATH")).toBe(false);

			const childEnv = envFor(REPO_ROOT, overrides);
			expect(childEnv.SAIR_API_KEY).toBeUndefined();
			expect(childEnv.SAIR_CUSTOM_KEY).toBeUndefined();
			expect(childEnv.GH_TOKEN).toBeUndefined();
			expect(childEnv.GIT_DIR).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
