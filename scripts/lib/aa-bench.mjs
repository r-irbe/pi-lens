/**
 * Shared A/A-calibrated benchmark rigor engine for `pi-lens` scripts.
 *
 * Implements rotated Latin-square interleaving, identical-artifact `baseline_aa`
 * negative control, nearest-rank quantiles, exact two-sided Mann-Whitney U
 * (N < 8) with tie-corrected normal fallback (N >= 8), polarity-normalized
 * Cliff's delta & Vargha-Delaney A12, Kalibera-Jones run-level ratio
 * bootstrap CIs, Regime B four-criterion promotion gating, `BENCH_RECORD=`
 * JSONL emission, and `bench-report-v1` report construction.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gitExecFileSync } from "./git-fixture-env.mjs";
import { mulberry32 } from "./latency-stats.mjs";

export const BENCH_REPORT_SCHEMA = "bench-report-v1";
export const BENCH_RECORD_SCHEMA = "bench-record-v1";
export const BENCH_RECORD_PREFIX = "BENCH_RECORD=";
export const DEFAULT_REPS = 5;
export const DEFAULT_SEED = 0x4141;
export const DEFAULT_BOOTSTRAP_ITERATIONS = 2000;
export const DEFAULT_PER_SLOT_REGRESSION_LIMIT_PCT = -1.0;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/;
const RFC3339_RE =
	/^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const VALID_PROVENANCE_MODES = new Set([
	"live",
	"advisory",
	"simulated",
	"failed",
]);
const VALID_REGIMES = new Set(["deterministic_pmu_r3", "stochastic_wall_r5"]);
const VALID_CACHE_STATES = new Set(["warm", "cold", "unmanaged"]);
const VALID_BOUNDARY_LABELS = new Set([
	"boundary",
	"twinlit-subtracted",
	"isolated-reduction",
	"unpaired",
]);
const VALID_CONTROL_KINDS = new Set(["identical-artifact", "cloned-symbol"]);
const VALID_AA_VERDICTS = new Set([
	"PASS_AA_ANCHOR",
	"FAIL_AA_DRIFT",
	"INVALID_BASELINE",
]);
const VALID_VARIANT_VERDICTS = new Set([
	"PASS_SIGNIFICANT_IMPROVEMENT",
	"PASS_DETERMINISTIC_DOMINANCE",
	"INCONCLUSIVE_WITHIN_AA_FLOOR",
	"FAIL_SLOT_REGRESSION",
	"FAIL_REGRESSION",
	"FAIL_PARITY",
	"FAIL_MULTIPLEXED_PMU",
	"INVALID_BASELINE",
]);
const PASS_VARIANT_VERDICTS = new Set([
	"PASS_SIGNIFICANT_IMPROVEMENT",
	"PASS_DETERMINISTIC_DOMINANCE",
]);
const PASS_ALL_VERDICTS = new Set([
	"PASS_AA_ANCHOR",
	"PASS_SIGNIFICANT_IMPROVEMENT",
	"PASS_DETERMINISTIC_DOMINANCE",
]);
const VALID_MW_METHODS = new Set([
	"exact_two_sided",
	"exact_permutation",
	"normal_tie_corrected",
	"exempt_regime_a",
]);

const STRIPPED_ENV_KEYS = new Set([
	"SAIR_API_KEY",
	"OPENAI_API_KEY",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"NPM_TOKEN",
	"AWS_SECRET_ACCESS_KEY",
]);

/** Return a sanitized environment copy with credential tokens removed. */
export function cleanEnv(baseEnv = process.env) {
	const out = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (STRIPPED_ENV_KEYS.has(key)) continue;
		if (key.startsWith("SAIR_") && key.includes("KEY")) continue;
		out[key] = value;
	}
	return out;
}

/** Lowercase 64-hex SHA-256 of a string or Buffer. */
export function sha256Hex(input) {
	return createHash("sha256").update(input).digest("hex");
}

/** Deterministic lowercase 64-hex SHA-256 across sorted file paths. */
export function sha256Files(filePaths, baseDir = process.cwd()) {
	const hash = createHash("sha256");
	const sorted = [...filePaths].sort();
	for (const filePath of sorted) {
		const abs = path.resolve(baseDir, filePath);
		const rel = path.relative(baseDir, abs).replace(/\\/g, "/");
		const data = fs.readFileSync(abs);
		hash.update(`${rel}\0${data.length}\0`);
		hash.update(data);
	}
	return hash.digest("hex");
}

function tryReadTrimmed(filePath) {
	try {
		return fs.readFileSync(filePath, "utf8").trim();
	} catch {
		return null;
	}
}

/** Build `undefined` env tombstones so `envFor` omits stripped credential keys. */
export function strippedEnvOverrides(baseEnv = process.env) {
	const overrides = {};
	for (const key of Object.keys(baseEnv)) {
		if (
			STRIPPED_ENV_KEYS.has(key) ||
			(key.startsWith("SAIR_") && key.includes("KEY"))
		) {
			overrides[key] = undefined;
		}
	}
	return overrides;
}

function runGit(repoRoot, args) {
	return gitExecFileSync(args, {
		cwd: repoRoot,
		encoding: "utf8",
		env: strippedEnvOverrides(),
		stdio: ["ignore", "pipe", "ignore"],
	});
}

/** Collect `bench-report-v1` provenance metadata for a pure-Node adapter. */
export function collectProvenance({ repoRoot, adapter, mode = "live" } = {}) {
	if (!["live", "advisory", "failed"].includes(mode)) {
		throw new Error(`invalid provenance mode: ${mode}`);
	}
	const root = path.resolve(repoRoot ?? process.cwd());
	let gitSha = "0000000";
	let gitDirty = false;
	let gitDiffSha256 = null;
	try {
		const rev = runGit(root, ["rev-parse", "HEAD"]).trim().toLowerCase();
		if (GIT_SHA_RE.test(rev)) gitSha = rev;
		const status = runGit(root, ["status", "--porcelain"]);
		gitDirty = status.trim().length > 0;
		if (gitDirty) {
			const diffText = runGit(root, ["diff", "HEAD"]);
			gitDiffSha256 = sha256Hex(`${status}\n${diffText}`);
		}
	} catch {
		// Non-git or sandboxed directory: keep 7-hex fallback and clean dirty flag.
	}
	const cpus = os.cpus();
	const model = cpus[0]?.model?.trim() || "unknown";
	const ramGb = Math.max(1, Math.round(os.totalmem() / (1024 * 1024 * 1024)));
	const provenance = {
		timestamp_utc: new Date().toISOString(),
		mode,
		git_sha: gitSha,
		git_dirty: gitDirty,
		adapter: adapter || "node-pi-lens-bench",
		toolchain: `node-${process.version}`,
		hardware_fingerprint: `${os.arch()}|${model}|${cpus.length}c|ram=${ramGb}G`,
		kernel_release: os.release(),
	};
	if (gitDiffSha256 !== null) {
		provenance.git_diff_sha256 = gitDiffSha256;
	}
	return provenance;
}

/** Collect best-effort host preflight telemetry without failing on non-Linux hosts. */
export function collectPreflight() {
	const warnings = [];
	const governor = tryReadTrimmed(
		"/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor",
	);
	if (governor && governor !== "performance") {
		warnings.push(`cpu governor is ${governor}, not performance`);
	}
	let freqPinnedKhz = null;
	const minFreqRaw = tryReadTrimmed(
		"/sys/devices/system/cpu/cpu0/cpufreq/scaling_min_freq",
	);
	const maxFreqRaw = tryReadTrimmed(
		"/sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq",
	);
	if (minFreqRaw && maxFreqRaw) {
		const minKhz = Number.parseInt(minFreqRaw, 10);
		const maxKhz = Number.parseInt(maxFreqRaw, 10);
		if (
			Number.isInteger(minKhz) &&
			minKhz >= 0 &&
			Number.isInteger(maxKhz) &&
			maxKhz >= minKhz
		) {
			freqPinnedKhz = [minKhz, maxKhz];
		}
	}
	let thpMode = null;
	const thpRaw = tryReadTrimmed("/sys/kernel/mm/transparent_hugepage/enabled");
	if (thpRaw) {
		const active = thpRaw.match(/\[([^\]]+)\]/);
		if (active) thpMode = active[1];
	}
	let perfEventParanoid = null;
	const paranoidRaw = tryReadTrimmed("/proc/sys/kernel/perf_event_paranoid");
	if (paranoidRaw !== null) {
		const parsed = Number.parseInt(paranoidRaw, 10);
		if (Number.isInteger(parsed)) perfEventParanoid = parsed;
	}
	return {
		cpu_pinned_to: [],
		governor,
		freq_pinned_khz: freqPinnedKhz,
		turbo_disabled: null,
		thp_mode: thpMode,
		smt_sibling_busy_pct: null,
		cpu_temp_start_c: null,
		gpu_temp_start_c: null,
		perf_event_paranoid: perfEventParanoid,
		warnings,
	};
}

/** Nearest-rank quantile `sorted[round((n - 1) * q)]` on a sorted array. */
export function nearestRankQuantile(sorted, q) {
	if (!Array.isArray(sorted) || sorted.length === 0) {
		throw new Error("nearestRankQuantile requires a non-empty array");
	}
	if (!Number.isFinite(q) || q < 0 || q > 1) {
		throw new Error(`quantile q must be in [0, 1], got ${q}`);
	}
	const idx = Math.min(
		sorted.length - 1,
		Math.max(0, Math.round((sorted.length - 1) * q)),
	);
	return sorted[idx];
}

/** 20% trimmed mean: drops `floor(0.2 * n)` elements from each sorted tail. */
export function trimmedMean20(values) {
	if (!Array.isArray(values) || values.length === 0) {
		throw new Error("trimmedMean20 requires a non-empty array");
	}
	const sorted = [...values].sort((a, b) => a - b);
	const trim = Math.floor(0.2 * sorted.length);
	const middle =
		trim * 2 < sorted.length
			? sorted.slice(trim, sorted.length - trim)
			: sorted;
	return middle.reduce((sum, v) => sum + v, 0) / middle.length;
}

/** Seeded single-arm 95% median bootstrap CI (informational only). */
export function ci95Median(
	values,
	{ iterations = DEFAULT_BOOTSTRAP_ITERATIONS, seed = DEFAULT_SEED } = {},
) {
	if (!Array.isArray(values) || values.length === 0) {
		throw new Error("ci95Median requires a non-empty array");
	}
	if (values.length === 1) return [values[0], values[0]];
	const rand = mulberry32(seed);
	const medians = Array.from({ length: iterations }, () => 0);
	for (let i = 0; i < iterations; i++) {
		const boot = Array.from(
			{ length: values.length },
			() => values[Math.floor(rand() * values.length)],
		);
		boot.sort((a, b) => a - b);
		medians[i] = nearestRankQuantile(boot, 0.5);
	}
	medians.sort((a, b) => a - b);
	return [
		nearestRankQuantile(medians, 0.025),
		nearestRankQuantile(medians, 0.975),
	];
}

/** Compute `samples` and `stats` blocks for one slot using nearest-rank stats. */
export function summarizeSamples({
	primaryMetric,
	higherIsBetter,
	rawValues,
	twinValues = [],
	pairedDifferential = false,
	hdrSamples = null,
	seed = DEFAULT_SEED,
	bootstrapIterations = DEFAULT_BOOTSTRAP_ITERATIONS,
}) {
	if (!Array.isArray(rawValues) || rawValues.length === 0) {
		throw new Error("rawValues must be a non-empty array");
	}
	for (const v of rawValues) {
		if (typeof v !== "number" || !Number.isFinite(v)) {
			throw new Error(`rawValues contains non-finite value: ${v}`);
		}
	}
	let normalizedTwin = [];
	let netValues;
	if (pairedDifferential) {
		if (!Array.isArray(twinValues) || twinValues.length !== rawValues.length) {
			throw new Error(
				"twinValues length must equal rawValues length when pairedDifferential is true",
			);
		}
		for (const v of twinValues) {
			if (typeof v !== "number" || !Number.isFinite(v)) {
				throw new Error(`twinValues contains non-finite value: ${v}`);
			}
		}
		normalizedTwin = [...twinValues];
		netValues = rawValues.map((r, idx) => r - normalizedTwin[idx]);
	} else {
		netValues = [...rawValues];
	}

	const sorted = [...netValues].sort((a, b) => a - b);
	const min = sorted[0];
	const p25 = nearestRankQuantile(sorted, 0.25);
	const median = nearestRankQuantile(sorted, 0.5);
	const p75 = nearestRankQuantile(sorted, 0.75);
	const p99 = nearestRankQuantile(sorted, 0.99);
	const iqr = Math.max(0, p75 - p25);
	let hdrP99 = null;
	if (Array.isArray(hdrSamples) && hdrSamples.length > 0) {
		const sortedHdr = [...hdrSamples].sort((a, b) => a - b);
		hdrP99 = nearestRankQuantile(sortedHdr, 0.99);
	}
	const minReal = pairedDifferential ? Math.min(...rawValues) : null;
	const minTwin = pairedDifferential ? Math.min(...normalizedTwin) : null;
	const pairedMinNet = pairedDifferential ? Math.min(...netValues) : null;

	return {
		samples: {
			primary_metric: primaryMetric,
			higher_is_better: Boolean(higherIsBetter),
			raw_values: [...rawValues],
			twin_values: normalizedTwin,
			net_values: netValues,
		},
		stats: {
			min,
			median,
			iqr,
			trimmed_mean_20: trimmedMean20(netValues),
			p50: median,
			p99,
			hdr_p99: hdrP99,
			min_real: minReal,
			min_twin: minTwin,
			paired_min_net: pairedMinNet,
			ci95_median: ci95Median(netValues, {
				iterations: bootstrapIterations,
				seed,
			}),
		},
	};
}

/**
 * Build rotated Latin-square arm order per `(rep, slotIndex)`:
 * `shift = (rep + slotIndex) % arms.length`.
 */
export function buildRotatedSchedule(armOrder, reps, slots) {
	if (!Array.isArray(armOrder) || armOrder.length < 2) {
		throw new Error("buildRotatedSchedule requires at least 2 arms");
	}
	if (!Number.isInteger(reps) || reps < 1) {
		throw new Error(`reps must be a positive integer, got ${reps}`);
	}
	if (!Array.isArray(slots) || slots.length < 1) {
		throw new Error("buildRotatedSchedule requires at least 1 slot");
	}
	const schedule = [];
	const k = armOrder.length;
	for (let rep = 0; rep < reps; rep++) {
		for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
			const shift = (rep + slotIndex) % k;
			const order = [...armOrder.slice(shift), ...armOrder.slice(0, shift)];
			schedule.push({
				rep,
				slotIndex,
				slot: slots[slotIndex],
				armOrder: order,
			});
		}
	}
	return schedule;
}

/**
 * Execute `runMeasurement` across optional dropped warm-up reps (`rep < 0`)
 * and `reps` rotated Latin-square repetitions (`rep = 0..reps-1`).
 */
export async function runRotatedInterleaved({
	arms,
	slots,
	reps = DEFAULT_REPS,
	warmupReps = 1,
	runMeasurement,
}) {
	if (!Number.isInteger(warmupReps) || warmupReps < 0) {
		throw new Error(`warmupReps must be >= 0, got ${warmupReps}`);
	}
	const k = arms.length;
	for (let w = -warmupReps; w < 0; w++) {
		for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
			const shift = (((w + slotIndex) % k) + k) % k;
			const order = [...arms.slice(shift), ...arms.slice(0, shift)];
			for (let orderIndex = 0; orderIndex < order.length; orderIndex++) {
				await runMeasurement({
					arm: order[orderIndex],
					slot: slots[slotIndex],
					slotIndex,
					rep: w,
					orderIndex,
					warmup: true,
				});
			}
		}
	}

	const results = new Map();
	for (const arm of arms) {
		const slotMap = new Map();
		for (const slot of slots) {
			slotMap.set(slot.slot_id, []);
		}
		results.set(arm, slotMap);
	}

	const schedule = buildRotatedSchedule(arms, reps, slots);
	for (const block of schedule) {
		for (let orderIndex = 0; orderIndex < block.armOrder.length; orderIndex++) {
			const arm = block.armOrder[orderIndex];
			const measurement = await runMeasurement({
				arm,
				slot: block.slot,
				slotIndex: block.slotIndex,
				rep: block.rep,
				orderIndex,
				warmup: false,
			});
			results.get(arm).get(block.slot.slot_id).push(measurement);
		}
	}
	return results;
}

/**
 * Verify that `baseline_aa` in `identical-artifact` mode uses the exact same
 * `source_sha256` and `binary_sha256` as `baseline`.
 */
export function assertIdenticalArtifactControl(baselineArm, aaArm) {
	const baseBuild = baselineArm?.build;
	const aaBuild = aaArm?.build;
	if (!baseBuild || !aaBuild) {
		throw new Error(
			"baseline and baseline_aa arms must include build metadata",
		);
	}
	if (!SHA256_HEX_RE.test(baseBuild.source_sha256 ?? "")) {
		throw new Error(
			`baseline.build.source_sha256 must be 64-hex, got ${baseBuild.source_sha256}`,
		);
	}
	if (!SHA256_HEX_RE.test(baseBuild.binary_sha256 ?? "")) {
		throw new Error(
			`baseline.build.binary_sha256 must be 64-hex, got ${baseBuild.binary_sha256}`,
		);
	}
	if (aaBuild.source_sha256 !== baseBuild.source_sha256) {
		throw new Error(
			`baseline_aa source_sha256 (${aaBuild.source_sha256}) !== baseline (${baseBuild.source_sha256})`,
		);
	}
	if (aaBuild.binary_sha256 !== baseBuild.binary_sha256) {
		throw new Error(
			`baseline_aa binary_sha256 (${aaBuild.binary_sha256}) !== baseline (${baseBuild.binary_sha256})`,
		);
	}
}

/**
 * Compute A/A noise floor for one slot:
 * `max(100 * |med(aa) - med(base)| / med(base), 100 * 1.5 * IQR(aa - base) / med(base))`.
 */
export function computeAaNoiseFloor(baselineValues, aaValues) {
	if (
		!Array.isArray(baselineValues) ||
		!Array.isArray(aaValues) ||
		baselineValues.length === 0 ||
		baselineValues.length !== aaValues.length
	) {
		throw new Error(
			"computeAaNoiseFloor requires non-empty arrays of equal length",
		);
	}
	const sortedBase = [...baselineValues].sort((a, b) => a - b);
	const sortedAa = [...aaValues].sort((a, b) => a - b);
	const baseMed = nearestRankQuantile(sortedBase, 0.5);
	const aaMed = nearestRankQuantile(sortedAa, 0.5);
	if (!Number.isFinite(baseMed) || baseMed <= 0) {
		return {
			valid: false,
			aa_rel_delta_pct: 0,
			aa_iqr_ratio_pct: 0,
			aa_noise_floor_pct: 0,
		};
	}
	const aaRelDeltaPct = (100 * Math.abs(aaMed - baseMed)) / baseMed;
	const pairedDiffs = aaValues
		.map((v, idx) => v - baselineValues[idx])
		.sort((a, b) => a - b);
	const diffIqr = Math.max(
		0,
		nearestRankQuantile(pairedDiffs, 0.75) -
			nearestRankQuantile(pairedDiffs, 0.25),
	);
	const aaIqrRatioPct = (100 * 1.5 * diffIqr) / baseMed;
	return {
		valid: true,
		aa_rel_delta_pct: aaRelDeltaPct,
		aa_iqr_ratio_pct: aaIqrRatioPct,
		aa_noise_floor_pct: Math.max(aaRelDeltaPct, aaIqrRatioPct),
	};
}

/** Complementary error function `erfc(x)` for x >= 0 (Abramowitz & Stegun 7.1.26). */
function erfcNonNegative(x) {
	const t = 1 / (1 + 0.3275911 * x);
	const poly =
		t *
		(0.254829592 +
			t *
				(-0.284496736 +
					t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
	return poly * Math.exp(-x * x);
}

function pooledMidRanks(baseValues, varValues) {
	const tagged = [
		...baseValues.map((value, idx) => ({ value, group: 0, idx })),
		...varValues.map((value, idx) => ({ value, group: 1, idx })),
	].sort((a, b) => a.value - b.value);
	const ranks = Array.from({ length: tagged.length }, () => 0);
	const tieSizes = [];
	let i = 0;
	while (i < tagged.length) {
		let j = i + 1;
		while (j < tagged.length && tagged[j].value === tagged[i].value) j++;
		const avgRank = (i + 1 + j) / 2;
		for (let k = i; k < j; k++) ranks[k] = avgRank;
		if (j - i > 1) tieSizes.push(j - i);
		i = j;
	}
	return { ranks, tieSizes };
}

function exactTwoSidedPermPValue(ranks, n2, uObserved) {
	const totalN = ranks.length;
	const expectedU = ((totalN - n2) * n2) / 2;
	const observedDiff = Math.abs(uObserved - expectedU);
	const offset = (n2 * (n2 + 1)) / 2;
	let total = 0;
	let extreme = 0;

	function walk(startIdx, chosenCount, rankSum) {
		if (chosenCount === n2) {
			total++;
			const u = rankSum - offset;
			if (Math.abs(u - expectedU) >= observedDiff - 1e-12) {
				extreme++;
			}
			return;
		}
		const remainingNeeded = n2 - chosenCount;
		for (let idx = startIdx; idx <= totalN - remainingNeeded; idx++) {
			walk(idx + 1, chosenCount + 1, rankSum + ranks[idx]);
		}
	}

	walk(0, 0, 0);
	return total > 0 ? Math.min(1, extreme / total) : 1;
}

/**
 * Two-sided Mann-Whitney U test (exact permutation for N < 8, tie-corrected
 * normal approximation for N >= 8) plus polarity-normalized Cliff's delta and
 * Vargha-Delaney A12.
 */
export function exactMannWhitneyU(
	baseValues,
	varValues,
	higherIsBetter = true,
) {
	if (
		!Array.isArray(baseValues) ||
		!Array.isArray(varValues) ||
		baseValues.length === 0 ||
		varValues.length === 0
	) {
		throw new Error("exactMannWhitneyU requires non-empty sample arrays");
	}
	for (const v of baseValues) {
		if (typeof v !== "number" || !Number.isFinite(v)) {
			throw new Error(`exactMannWhitneyU received non-finite base value: ${v}`);
		}
	}
	for (const v of varValues) {
		if (typeof v !== "number" || !Number.isFinite(v)) {
			throw new Error(`exactMannWhitneyU received non-finite var value: ${v}`);
		}
	}
	const n1 = baseValues.length;
	const n2 = varValues.length;
	let uRaw = 0;
	for (const v of varValues) {
		for (const b of baseValues) {
			if (v > b) uRaw += 1;
			else if (v === b) uRaw += 0.5;
		}
	}
	const uDir = higherIsBetter ? uRaw : n1 * n2 - uRaw;
	const probSuperiorityA12 = uDir / (n1 * n2);
	const cliffsDelta = 2 * probSuperiorityA12 - 1;

	const { ranks, tieSizes } = pooledMidRanks(baseValues, varValues);
	let pValue;
	let method;
	if (n1 < 8 && n2 < 8) {
		pValue = exactTwoSidedPermPValue(ranks, n2, uRaw);
		method = "exact_two_sided";
	} else {
		const totalN = n1 + n2;
		const mu = (n1 * n2) / 2;
		let tieSum = 0;
		for (const t of tieSizes) tieSum += t * t * t - t;
		const variance =
			((n1 * n2) / 12) * (totalN + 1 - tieSum / (totalN * (totalN - 1)));
		if (variance <= 0) {
			pValue = 1;
		} else {
			const z = Math.max(0, Math.abs(uRaw - mu) - 0.5) / Math.sqrt(variance);
			pValue = Math.min(1, Math.max(0, erfcNonNegative(z / Math.SQRT2)));
		}
		method = "normal_tie_corrected";
	}
	return {
		pValue,
		method,
		cliffsDelta,
		probSuperiorityA12,
	};
}

/**
 * Stratified Kalibera-Jones run-level ratio bootstrap CI (`100 * (geomMean(mean(var_boot)/mean(base_boot)) - 1)`).
 * Returns `[lo, hi]` percentage delta or `null` if any baseline slot has non-positive mean.
 */
export function kaliberaJonesRatioCI(
	slotPairs,
	{ iterations = DEFAULT_BOOTSTRAP_ITERATIONS, seed = DEFAULT_SEED } = {},
) {
	if (!Array.isArray(slotPairs) || slotPairs.length === 0) {
		throw new Error("kaliberaJonesRatioCI requires at least 1 slot pair");
	}
	for (const pair of slotPairs) {
		if (!pair.baseValues?.length || !pair.varValues?.length) {
			throw new Error(
				"each slot pair needs non-empty baseValues and varValues",
			);
		}
	}
	const rand = mulberry32(seed);
	const pctDiffs = [];
	const numSlots = slotPairs.length;

	for (let iter = 0; iter < iterations; iter++) {
		let ratioProd = 1;
		let logSum = 0;
		let valid = true;
		for (let s = 0; s < numSlots; s++) {
			const { baseValues, varValues } = slotPairs[s];
			let baseSum = 0;
			for (let i = 0; i < baseValues.length; i++) {
				baseSum += baseValues[Math.floor(rand() * baseValues.length)];
			}
			let varSum = 0;
			for (let i = 0; i < varValues.length; i++) {
				varSum += varValues[Math.floor(rand() * varValues.length)];
			}
			const baseMean = baseSum / baseValues.length;
			const varMean = varSum / varValues.length;
			if (!Number.isFinite(baseMean) || baseMean <= 0 || varMean <= 0) {
				valid = false;
				break;
			}
			const ratio = varMean / baseMean;
			if (numSlots === 1) {
				ratioProd = ratio;
			} else {
				logSum += Math.log(ratio);
			}
		}
		if (!valid) return null;
		const aggRatio = numSlots === 1 ? ratioProd : Math.exp(logSum / numSlots);
		pctDiffs.push(100 * (aggRatio - 1));
	}

	pctDiffs.sort((a, b) => a - b);
	return [
		nearestRankQuantile(pctDiffs, 0.025),
		nearestRankQuantile(pctDiffs, 0.975),
	];
}

function isSlotMultiplexed(pmu) {
	if (!pmu || typeof pmu !== "object") return false;
	if (pmu.multiplexed === true) return true;
	if (pmu.perf_available === true) {
		const te = pmu.time_enabled_ns;
		const tr = pmu.time_running_ns;
		if (
			Number.isInteger(te) &&
			te >= 0 &&
			(te === 0 || (Number.isInteger(tr) && tr >= 0 && tr < te))
		) {
			return true;
		}
	}
	return false;
}

function isBaselineSlotValid(slot, pairedDifferential) {
	const med = slot?.stats?.median;
	if (typeof med !== "number" || !Number.isFinite(med) || med <= 0) {
		return false;
	}
	if (pairedDifferential) {
		const minReal = slot?.stats?.min_real;
		const minTwin = slot?.stats?.min_twin;
		if (
			typeof minReal !== "number" ||
			typeof minTwin !== "number" ||
			minReal - minTwin <= 0
		) {
			return false;
		}
	}
	return true;
}

function slotMapById(arm) {
	const map = new Map();
	for (const slot of arm.slots) map.set(slot.slot_id, slot);
	return map;
}

function ciExcludesZeroFavorably(ci, higherIsBetter) {
	if (!Array.isArray(ci) || ci.length !== 2) return false;
	return higherIsBetter ? ci[0] > 0 : ci[1] < 0;
}

function favorablePct(pctDelta, higherIsBetter) {
	return higherIsBetter ? pctDelta : -pctDelta;
}

/**
 * Evaluate `baseline_aa` noise floor and compare all variant arms against
 * `baseline` under the Regime B four-criterion promotion gate.
 */
export function judgeRegimeB({
	arms,
	pairedDifferential = false,
	perSlotRegressionLimitPct = DEFAULT_PER_SLOT_REGRESSION_LIMIT_PCT,
	mode = "live",
	seed = DEFAULT_SEED,
	bootstrapIterations = DEFAULT_BOOTSTRAP_ITERATIONS,
}) {
	const baselineArm = arms.baseline;
	const aaArm = arms.baseline_aa;
	if (!baselineArm || !aaArm) {
		throw new Error("arms must contain both 'baseline' and 'baseline_aa'");
	}
	assertIdenticalArtifactControl(baselineArm, aaArm);

	const baseSlots = slotMapById(baselineArm);
	const aaSlots = slotMapById(aaArm);
	const higherIsBetter = Boolean(
		baselineArm.slots[0]?.samples?.higher_is_better,
	);

	const aaPerSlot = [];
	const aaFloorBySlot = new Map();
	let allBaselineValid = true;
	let anyMux = false;

	for (const baseSlot of baselineArm.slots) {
		const aaSlot = aaSlots.get(baseSlot.slot_id);
		if (!aaSlot) {
			throw new Error(`baseline_aa missing slot ${baseSlot.slot_id}`);
		}
		if (isSlotMultiplexed(baseSlot.pmu) || isSlotMultiplexed(aaSlot.pmu)) {
			anyMux = true;
		}
		const baseVals = baseSlot.samples?.net_values;
		const aaVals = aaSlot.samples?.net_values;
		const slotLengthsValid =
			Array.isArray(baseVals) &&
			Array.isArray(aaVals) &&
			baseVals.length > 0 &&
			baseVals.length === aaVals.length;
		const slotValid =
			slotLengthsValid && isBaselineSlotValid(baseSlot, pairedDifferential);
		if (!slotValid) allBaselineValid = false;
		const floor = slotValid
			? computeAaNoiseFloor(baseVals, aaVals)
			: {
					valid: false,
					aa_rel_delta_pct: 0,
					aa_iqr_ratio_pct: 0,
					aa_noise_floor_pct: 0,
				};
		aaFloorBySlot.set(baseSlot.slot_id, floor.aa_noise_floor_pct);
		aaPerSlot.push({
			slot_id: baseSlot.slot_id,
			aa_rel_delta_pct: floor.aa_rel_delta_pct,
			aa_iqr_ratio_pct: floor.aa_iqr_ratio_pct,
			aa_noise_floor_pct: floor.aa_noise_floor_pct,
		});
	}

	const maxAaNoiseFloorPct = aaPerSlot.reduce(
		(acc, row) => Math.max(acc, row.aa_noise_floor_pct),
		0,
	);
	const aaAnchorValid =
		allBaselineValid &&
		mode === "live" &&
		baselineArm.parity.passed &&
		aaArm.parity.passed &&
		!anyMux;
	const aaVerdict = !allBaselineValid
		? "INVALID_BASELINE"
		: aaAnchorValid
			? "PASS_AA_ANCHOR"
			: "FAIL_AA_DRIFT";
	const comparisons = {
		baseline_aa: {
			higher_is_better: higherIsBetter,
			aa_noise_floor_pct: maxAaNoiseFloorPct,
			verdict: aaVerdict,
			per_slot: aaPerSlot,
		},
	};

	const numSlots = baselineArm.slots.length;
	const repCount = baselineArm.slots[0]?.samples?.net_values?.length ?? 0;

	for (const [armName, variantArm] of Object.entries(arms)) {
		if (armName === "baseline" || armName === "baseline_aa") continue;
		const varSlots = slotMapById(variantArm);
		const slotPairs = [];
		const perSlotComparisons = [];
		let variantValid = allBaselineValid;
		let variantMux = anyMux;
		let sumLogMedianRatios = 0;
		let compositePositive = repCount > 0;
		const baseCompositeLogs = Array.from({ length: repCount }, () => 0);
		const varCompositeLogs = Array.from({ length: repCount }, () => 0);

		for (let sIdx = 0; sIdx < numSlots; sIdx++) {
			const baseSlot = baselineArm.slots[sIdx];
			const varSlot = varSlots.get(baseSlot.slot_id);
			if (!varSlot) {
				throw new Error(`${armName} missing slot ${baseSlot.slot_id}`);
			}
			const slotMux =
				isSlotMultiplexed(baseSlot.pmu) || isSlotMultiplexed(varSlot.pmu);
			if (slotMux) variantMux = true;

			const baseVals = baseSlot.samples?.net_values;
			const varVals = varSlot.samples?.net_values;
			const slotLengthsValid =
				Array.isArray(baseVals) &&
				Array.isArray(varVals) &&
				baseVals.length > 0 &&
				baseVals.length === varVals.length;
			const baseSlotOk =
				slotLengthsValid && isBaselineSlotValid(baseSlot, pairedDifferential);
			const varMedian = varSlot?.stats?.median;
			const varSlotOk =
				typeof varMedian === "number" &&
				Number.isFinite(varMedian) &&
				varMedian > 0;
			const slotFloor = aaFloorBySlot.get(baseSlot.slot_id) ?? 0;

			if (!baseSlotOk || !varSlotOk) {
				perSlotComparisons.push({
					slot_id: baseSlot.slot_id,
					pct_delta: 0,
					ci95_diff_pct: null,
					mann_whitney_p: null,
					cliffs_delta: 0,
					prob_superiority_a12: 0.5,
					exceeds_aa_floor: false,
					verdict: "INVALID_BASELINE",
				});
				variantValid = false;
				continue;
			}

			slotPairs.push({ baseValues: baseVals, varValues: varVals });
			const ratio = varMedian / baseSlot.stats.median;
			sumLogMedianRatios += Math.log(ratio);
			const pctDelta = 100 * (ratio - 1);
			const favPct = favorablePct(pctDelta, higherIsBetter);

			if (numSlots > 1 && compositePositive) {
				if (baseVals.length !== repCount || varVals.length !== repCount) {
					compositePositive = false;
				} else {
					for (let r = 0; r < repCount; r++) {
						const bVal = baseVals[r];
						const vVal = varVals[r];
						if (
							typeof bVal !== "number" ||
							!Number.isFinite(bVal) ||
							bVal <= 0 ||
							typeof vVal !== "number" ||
							!Number.isFinite(vVal) ||
							vVal <= 0
						) {
							compositePositive = false;
							break;
						}
						baseCompositeLogs[r] += Math.log(bVal / baseSlot.stats.median);
						varCompositeLogs[r] += Math.log(vVal / baseSlot.stats.median);
					}
				}
			}

			const mwu = exactMannWhitneyU(baseVals, varVals, higherIsBetter);
			const ci = kaliberaJonesRatioCI(
				[{ baseValues: baseVals, varValues: varVals }],
				{
					iterations: bootstrapIterations,
					seed: seed + sIdx + 1,
				},
			);
			const exceedsFloor = Math.abs(pctDelta) > slotFloor;
			const parityPassed =
				baselineArm.parity.passed && variantArm.parity.passed;

			let slotVerdict;
			if (!parityPassed) {
				slotVerdict = "FAIL_PARITY";
			} else if (slotMux) {
				slotVerdict = "FAIL_MULTIPLEXED_PMU";
			} else if (favPct < perSlotRegressionLimitPct) {
				slotVerdict = "FAIL_SLOT_REGRESSION";
			} else if (
				mode === "live" &&
				aaAnchorValid &&
				exceedsFloor &&
				favPct > 0 &&
				mwu.pValue < 0.05 &&
				ciExcludesZeroFavorably(ci, higherIsBetter)
			) {
				slotVerdict = "PASS_SIGNIFICANT_IMPROVEMENT";
			} else {
				slotVerdict = "INCONCLUSIVE_WITHIN_AA_FLOOR";
			}

			perSlotComparisons.push({
				slot_id: baseSlot.slot_id,
				pct_delta: pctDelta,
				ci95_diff_pct: ci,
				mann_whitney_p: mwu.pValue,
				cliffs_delta: mwu.cliffsDelta,
				prob_superiority_a12: mwu.probSuperiorityA12,
				exceeds_aa_floor: exceedsFloor,
				verdict: slotVerdict,
			});
		}

		if (
			!variantValid ||
			!allBaselineValid ||
			slotPairs.length !== baseSlots.size
		) {
			comparisons[armName] = {
				higher_is_better: higherIsBetter,
				aggregate_pct_delta: 0,
				ci95_diff_pct: null,
				worst_slot_regression_pct: 0,
				mann_whitney_p: null,
				mann_whitney_method: null,
				cliffs_delta: 0,
				prob_superiority_a12: 0.5,
				exceeds_aa_floor: false,
				verdict: "INVALID_BASELINE",
				per_slot: perSlotComparisons,
			};
			continue;
		}

		const aggPctDelta = 100 * (Math.exp(sumLogMedianRatios / numSlots) - 1);
		const favAggPct = favorablePct(aggPctDelta, higherIsBetter);
		const worstSlotRegressionPct = Math.min(
			...perSlotComparisons.map((s) =>
				favorablePct(s.pct_delta, higherIsBetter),
			),
		);

		let aggMwu;
		if (numSlots === 1) {
			aggMwu = exactMannWhitneyU(
				slotPairs[0].baseValues,
				slotPairs[0].varValues,
				higherIsBetter,
			);
		} else if (compositePositive) {
			const baseComposite = baseCompositeLogs.map((v) =>
				Math.exp(v / numSlots),
			);
			const varComposite = varCompositeLogs.map((v) => Math.exp(v / numSlots));
			aggMwu = exactMannWhitneyU(baseComposite, varComposite, higherIsBetter);
		} else {
			aggMwu = {
				pValue: 1,
				method: "exact_two_sided",
				cliffsDelta: 0,
				probSuperiorityA12: 0.5,
			};
		}

		const aggCi = kaliberaJonesRatioCI(slotPairs, {
			iterations: bootstrapIterations,
			seed,
		});
		const aggExceedsFloor = Math.abs(aggPctDelta) > maxAaNoiseFloorPct;
		const parityPassed = baselineArm.parity.passed && variantArm.parity.passed;

		let verdict;
		if (!parityPassed) {
			verdict = "FAIL_PARITY";
		} else if (variantMux) {
			verdict = "FAIL_MULTIPLEXED_PMU";
		} else if (worstSlotRegressionPct < perSlotRegressionLimitPct) {
			verdict = "FAIL_SLOT_REGRESSION";
		} else if (
			mode === "live" &&
			aaAnchorValid &&
			aggExceedsFloor &&
			favAggPct > 0 &&
			aggMwu.pValue < 0.05 &&
			ciExcludesZeroFavorably(aggCi, higherIsBetter)
		) {
			verdict = "PASS_SIGNIFICANT_IMPROVEMENT";
		} else {
			verdict = "INCONCLUSIVE_WITHIN_AA_FLOOR";
		}

		comparisons[armName] = {
			higher_is_better: higherIsBetter,
			aggregate_pct_delta: aggPctDelta,
			ci95_diff_pct: aggCi,
			worst_slot_regression_pct: worstSlotRegressionPct,
			mann_whitney_p: aggMwu.pValue,
			mann_whitney_method: aggMwu.method,
			cliffs_delta: aggMwu.cliffsDelta,
			prob_superiority_a12: aggMwu.probSuperiorityA12,
			exceeds_aa_floor: aggExceedsFloor,
			verdict,
			per_slot: perSlotComparisons,
		};
	}

	return comparisons;
}

/** Default pure-Node PMU block when hardware `perf_event_open` is unavailable. */
export function defaultSlotPmu() {
	return {
		perf_available: false,
		multiplexed: false,
		instructions_min: null,
		cycles_min: null,
		ipc: null,
		branch_misses_min: null,
		llc_misses_min: null,
		dtlb_misses_min: null,
		page_faults_min: null,
	};
}

/** Default `BENCH_RECORD=` PMU object when hardware PMU is unavailable. */
export function defaultRecordPmu() {
	return {
		perf_available: false,
		multiplexed: false,
		instructions: null,
		cycles: null,
		time_enabled_ns: null,
		time_running_ns: null,
		page_faults: null,
		branch_misses: null,
		llc_load_misses: null,
		dtlb_load_misses: null,
		errno: 0,
	};
}

/** Capture `process.resourceUsage()` snapshot for disturbance deltas. */
export function captureDisturbanceSnapshot() {
	const ru = process.resourceUsage();
	return {
		minorFaults: ru.minorPageFault,
		majorFaults: ru.majorPageFault,
		voluntaryCtx: ru.voluntaryContextSwitches,
		involuntaryCtx: ru.involuntaryContextSwitches,
		maxRssKb: Math.max(0, Math.round(ru.maxRSS)),
	};
}

/** Compute non-negative disturbance delta between two `process.resourceUsage()` snapshots. */
export function diffDisturbance(before, after) {
	return {
		minor_faults: Math.max(0, after.minorFaults - before.minorFaults),
		major_faults: Math.max(0, after.majorFaults - before.majorFaults),
		voluntary_ctx: Math.max(0, after.voluntaryCtx - before.voluntaryCtx),
		involuntary_ctx: Math.max(0, after.involuntaryCtx - before.involuntaryCtx),
		migrated: null,
		vm_hwm_kb: Math.max(0, Math.round(after.maxRssKb)),
	};
}

/** Aggregate per-rep disturbance records into a slot's `disturbance` block. */
export function aggregateSlotDisturbance(records) {
	if (!Array.isArray(records) || records.length === 0) {
		return {
			minor_faults_max: null,
			major_faults_max: null,
			involuntary_ctx_max: null,
			migrated_any: null,
			vm_hwm_kb: null,
			numa_local_hit_pct: null,
		};
	}
	const maxOrNull = (vals) => {
		const nums = vals.filter(
			(v) => typeof v === "number" && Number.isFinite(v),
		);
		return nums.length > 0 ? Math.max(...nums) : null;
	};
	const vmHwm = maxOrNull(records.map((r) => r.vm_hwm_kb));
	return {
		minor_faults_max: maxOrNull(records.map((r) => r.minor_faults)),
		major_faults_max: maxOrNull(records.map((r) => r.major_faults)),
		involuntary_ctx_max: maxOrNull(records.map((r) => r.involuntary_ctx)),
		migrated_any: null,
		vm_hwm_kb: vmHwm !== null ? Math.round(vmHwm) : null,
		numa_local_hit_pct: null,
	};
}

/** Format a single `BENCH_RECORD={...}` JSONL line aligned with `bench-record-v1`. */
export function formatBenchRecord({
	arm,
	slotId,
	rep,
	mode = "real",
	primaryMetric,
	higherIsBetter,
	rawValue,
	wallNs = null,
	binarySha256 = null,
	pmu = null,
	disturbance = null,
}) {
	if (mode !== "real" && mode !== "twin_null") {
		throw new Error(
			`BENCH_RECORD mode must be 'real' or 'twin_null', got ${mode}`,
		);
	}
	if (!Number.isInteger(rep) || rep < 0) {
		throw new Error(`BENCH_RECORD rep must be integer >= 0, got ${rep}`);
	}
	if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
		throw new Error(
			`BENCH_RECORD rawValue must be finite number, got ${rawValue}`,
		);
	}
	const payload = {
		schema: BENCH_RECORD_SCHEMA,
		arm,
		slot_id: slotId,
		rep,
		mode,
		primary_metric: primaryMetric,
		higher_is_better: Boolean(higherIsBetter),
		raw_value: rawValue,
		pmu: pmu ?? defaultRecordPmu(),
		disturbance: disturbance ?? {
			minor_faults: null,
			major_faults: null,
			voluntary_ctx: null,
			involuntary_ctx: null,
			migrated: null,
		},
	};
	if (wallNs !== null && Number.isFinite(wallNs) && wallNs >= 0) {
		payload.wall_ns = wallNs;
	}
	if (typeof binarySha256 === "string" && binarySha256.length > 0) {
		payload.binary_sha256 = binarySha256;
	}
	return `${BENCH_RECORD_PREFIX}${JSON.stringify(payload)}`;
}

/** Build a complete `bench-report-v1` report object and evaluate Regime B gates. */
export function buildBenchReportV1({
	runId,
	provenance,
	preflight,
	reps = DEFAULT_REPS,
	regime = "stochastic_wall_r5",
	pairedDifferential = false,
	cacheState = "warm",
	openLoopIntervalNs = null,
	perSlotRegressionLimitPct = DEFAULT_PER_SLOT_REGRESSION_LIMIT_PCT,
	arms,
	seed = DEFAULT_SEED,
	bootstrapIterations = DEFAULT_BOOTSTRAP_ITERATIONS,
}) {
	if (regime === "stochastic_wall_r5" && reps < 5) {
		throw new Error(`stochastic_wall_r5 requires reps >= 5, got ${reps}`);
	}
	if (regime === "deterministic_pmu_r3" && reps < 3) {
		throw new Error(`deterministic_pmu_r3 requires reps >= 3, got ${reps}`);
	}
	const executionPolicy = {
		reps,
		regime,
		schedule: "interleaved-latin-rotated",
		paired_differential: Boolean(pairedDifferential),
		aa_control_arm: "baseline_aa",
		cache_state: cacheState,
		open_loop_interval_ns: openLoopIntervalNs,
		per_slot_regression_limit_pct: perSlotRegressionLimitPct,
	};
	const comparisons = judgeRegimeB({
		arms,
		pairedDifferential,
		perSlotRegressionLimitPct,
		mode: provenance.mode,
		seed,
		bootstrapIterations,
	});
	return {
		schema: BENCH_REPORT_SCHEMA,
		run_id: runId,
		provenance,
		preflight,
		execution_policy: executionPolicy,
		arms,
		comparisons_vs_baseline: comparisons,
	};
}

/** Format a 4-section Markdown summary for a `bench-report-v1` report. */
export function formatBenchReportMarkdown(report) {
	const prov = report.provenance;
	const pre = report.preflight;
	const pol = report.execution_policy;
	const lines = [
		`# Benchmark Report: ${report.run_id}`,
		"",
		"## 1. Provenance & Preflight",
		`- mode: \`${prov.mode}\`, git_sha: \`${prov.git_sha}\` (dirty=${prov.git_dirty})`,
		`- adapter: \`${prov.adapter}\`, toolchain: \`${prov.toolchain}\``,
		`- host: \`${prov.hardware_fingerprint}\`, kernel: \`${prov.kernel_release}\``,
		`- schedule: \`${pol.schedule}\`, regime: \`${pol.regime}\`, reps: ${pol.reps}, paired_differential: ${pol.paired_differential}`,
		`- preflight warnings: ${pre.warnings.length === 0 ? "none" : pre.warnings.join("; ")}`,
		"",
		"## 2. Aggregate & A/A Noise-Floor Verdicts",
	];
	const aa = report.comparisons_vs_baseline.baseline_aa;
	if (aa) {
		lines.push(
			`- \`baseline_aa\`: verdict=\`${aa.verdict}\`, aa_noise_floor_pct=${aa.aa_noise_floor_pct.toFixed(3)}%`,
		);
	}
	for (const [armName, comp] of Object.entries(
		report.comparisons_vs_baseline,
	)) {
		if (armName === "baseline_aa") continue;
		const ciText = comp.ci95_diff_pct
			? `[${comp.ci95_diff_pct[0].toFixed(2)}%, ${comp.ci95_diff_pct[1].toFixed(2)}%]`
			: "n/a";
		const pText =
			comp.mann_whitney_p !== null ? comp.mann_whitney_p.toFixed(4) : "n/a";
		lines.push(
			`- \`${armName}\`: verdict=\`${comp.verdict}\`, delta=${comp.aggregate_pct_delta.toFixed(2)}%, ci95=${ciText}, p=${pText}, cliff=${comp.cliffs_delta.toFixed(3)}, a12=${comp.prob_superiority_a12.toFixed(3)}, worst_slot=${comp.worst_slot_regression_pct.toFixed(2)}%`,
		);
	}
	lines.push("", "## 3. Per-Slot Breakdown");
	for (const [armName, comp] of Object.entries(
		report.comparisons_vs_baseline,
	)) {
		if (armName === "baseline_aa") continue;
		for (const slot of comp.per_slot) {
			const ciText = slot.ci95_diff_pct
				? `[${slot.ci95_diff_pct[0].toFixed(2)}%, ${slot.ci95_diff_pct[1].toFixed(2)}%]`
				: "n/a";
			lines.push(
				`- \`${armName}/${slot.slot_id}\`: verdict=\`${slot.verdict}\`, pct_delta=${slot.pct_delta.toFixed(2)}%, ci95=${ciText}, exceeds_aa_floor=${slot.exceeds_aa_floor}`,
			);
		}
	}
	lines.push("", "## 4. Parity & Disturbance");
	for (const [armName, arm] of Object.entries(report.arms)) {
		const maxRss = arm.slots.reduce(
			(acc, s) =>
				s.disturbance.vm_hwm_kb !== null
					? Math.max(acc, s.disturbance.vm_hwm_kb)
					: acc,
			0,
		);
		lines.push(
			`- \`${armName}\`: parity.passed=${arm.parity.passed} (${arm.parity.oracle}), vm_hwm_kb=${maxRss}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

/** Write `content` to `filePath` without clobbering existing files unless `force` is true. */
export function writeNonClobberingFile(
	filePath,
	content,
	{ force = false } = {},
) {
	const resolved = path.resolve(filePath);
	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	fs.writeFileSync(resolved, content, {
		encoding: "utf8",
		flag: force ? "w" : "wx",
	});
	return resolved;
}

function isPlainObject(val) {
	return val !== null && typeof val === "object" && !Array.isArray(val);
}

function isNonEmptyString(val) {
	return typeof val === "string" && val.length >= 1;
}

function isFiniteNumber(val) {
	return typeof val === "number" && Number.isFinite(val);
}

function isNonNegInt(val) {
	return Number.isInteger(val) && val >= 0;
}

function checkKeys(obj, pathLabel, required, allowed, errors) {
	const keys = Object.keys(obj);
	for (const reqKey of required) {
		if (!(reqKey in obj)) {
			errors.push(`${pathLabel}: missing required key '${reqKey}'`);
		}
	}
	for (const key of keys) {
		if (!allowed.has(key)) {
			errors.push(`${pathLabel}: unexpected key '${key}'`);
		}
	}
}

function checkSha256Nullable(val, pathLabel, errors) {
	if (val === null) return;
	if (typeof val !== "string" || !SHA256_HEX_RE.test(val)) {
		errors.push(`${pathLabel}: expected 64-hex sha256 or null`);
	}
}

function checkCiPair(val, pathLabel, errors) {
	if (val === null) return;
	if (
		!Array.isArray(val) ||
		val.length !== 2 ||
		!isFiniteNumber(val[0]) ||
		!isFiniteNumber(val[1])
	) {
		errors.push(`${pathLabel}: expected [lo, hi] finite number pair or null`);
		return;
	}
	if (val[0] > val[1]) {
		errors.push(`${pathLabel}: lower bound ${val[0]} > upper bound ${val[1]}`);
	}
}

const TOP_REQUIRED = new Set([
	"schema",
	"run_id",
	"provenance",
	"preflight",
	"execution_policy",
	"arms",
	"comparisons_vs_baseline",
]);
const PROV_REQUIRED = new Set([
	"timestamp_utc",
	"mode",
	"git_sha",
	"git_dirty",
	"adapter",
	"toolchain",
	"hardware_fingerprint",
	"kernel_release",
]);
const PROV_ALLOWED = new Set([
	...PROV_REQUIRED,
	"git_diff_sha256",
	"timer_binary",
	"timer_sha256",
]);
const PREFLIGHT_REQUIRED = new Set([
	"cpu_pinned_to",
	"governor",
	"freq_pinned_khz",
	"turbo_disabled",
	"thp_mode",
	"smt_sibling_busy_pct",
	"cpu_temp_start_c",
	"gpu_temp_start_c",
	"perf_event_paranoid",
	"warnings",
]);
const POLICY_REQUIRED = new Set([
	"reps",
	"regime",
	"schedule",
	"paired_differential",
	"aa_control_arm",
	"cache_state",
	"open_loop_interval_ns",
	"per_slot_regression_limit_pct",
]);
const ARM_REQUIRED = new Set(["build", "parity", "slots"]);
const BUILD_REQUIRED = new Set(["source_sha256", "binary_sha256", "flags"]);
const BUILD_ALLOWED = new Set([
	...BUILD_REQUIRED,
	"compiler_version",
	"artifact_hashes",
	"control_kind",
]);
const PARITY_REQUIRED = new Set(["passed", "oracle", "alloc_bytes"]);
const SLOT_REQUIRED = new Set([
	"slot_id",
	"params",
	"samples",
	"stats",
	"pmu",
	"disturbance",
]);
const SAMPLES_REQUIRED = new Set([
	"primary_metric",
	"higher_is_better",
	"raw_values",
	"twin_values",
	"net_values",
]);
const SAMPLES_ALLOWED = new Set([
	...SAMPLES_REQUIRED,
	"boundary_label",
	"intended_start_latencies",
	"real_sha256",
	"twin_sha256",
]);
const STATS_REQUIRED = new Set([
	"min",
	"median",
	"iqr",
	"trimmed_mean_20",
	"p50",
	"p99",
	"hdr_p99",
	"min_real",
	"min_twin",
	"paired_min_net",
	"ci95_median",
]);
const STATS_ALLOWED = new Set([
	...STATS_REQUIRED,
	"hdr_p50",
	"hdr_p90",
	"hdr_p999",
]);
const PMU_REQUIRED = new Set([
	"perf_available",
	"multiplexed",
	"instructions_min",
	"cycles_min",
	"ipc",
	"branch_misses_min",
	"llc_misses_min",
	"dtlb_misses_min",
	"page_faults_min",
]);
const PMU_ALLOWED = new Set([
	...PMU_REQUIRED,
	"time_enabled_ns",
	"time_running_ns",
]);
const DIST_REQUIRED = new Set([
	"minor_faults_max",
	"major_faults_max",
	"involuntary_ctx_max",
	"migrated_any",
	"vm_hwm_kb",
	"numa_local_hit_pct",
]);
const DIST_ALLOWED = new Set([
	...DIST_REQUIRED,
	"cpu_temp_c",
	"gpu_temp_c",
	"gpu_clock_mhz",
	"power_throttle",
]);
const AA_COMP_REQUIRED = new Set([
	"higher_is_better",
	"aa_noise_floor_pct",
	"verdict",
	"per_slot",
]);
const AA_PER_SLOT_REQUIRED = new Set([
	"slot_id",
	"aa_rel_delta_pct",
	"aa_iqr_ratio_pct",
	"aa_noise_floor_pct",
]);
const VAR_COMP_REQUIRED = new Set([
	"higher_is_better",
	"aggregate_pct_delta",
	"ci95_diff_pct",
	"worst_slot_regression_pct",
	"mann_whitney_p",
	"mann_whitney_method",
	"cliffs_delta",
	"prob_superiority_a12",
	"exceeds_aa_floor",
	"verdict",
	"per_slot",
]);
const VAR_PER_SLOT_REQUIRED = new Set([
	"slot_id",
	"pct_delta",
	"ci95_diff_pct",
	"mann_whitney_p",
	"cliffs_delta",
	"prob_superiority_a12",
	"exceeds_aa_floor",
	"verdict",
]);
const VAR_PER_SLOT_ALLOWED = new Set([
	...VAR_PER_SLOT_REQUIRED,
	"mann_whitney_method",
]);

/** Validate a `bench-report-v1` object structurally and semantically. Returns an array of error messages. */
export function validateBenchReportV1(report, { requireLive = true } = {}) {
	const errors = [];
	if (!isPlainObject(report)) {
		return ["root: expected object"];
	}
	checkKeys(report, "root", TOP_REQUIRED, TOP_REQUIRED, errors);
	if (report.schema !== BENCH_REPORT_SCHEMA) {
		errors.push(`root.schema: expected '${BENCH_REPORT_SCHEMA}'`);
	}
	if (!isNonEmptyString(report.run_id)) {
		errors.push("root.run_id: expected non-empty string");
	}

	const prov = report.provenance;
	let mode = null;
	if (!isPlainObject(prov)) {
		errors.push("provenance: expected object");
	} else {
		checkKeys(prov, "provenance", PROV_REQUIRED, PROV_ALLOWED, errors);
		if (
			typeof prov.timestamp_utc !== "string" ||
			!RFC3339_RE.test(prov.timestamp_utc) ||
			Number.isNaN(Date.parse(prov.timestamp_utc))
		) {
			errors.push("provenance.timestamp_utc: invalid RFC3339 date-time");
		}
		if (!VALID_PROVENANCE_MODES.has(prov.mode)) {
			errors.push(`provenance.mode: invalid mode '${prov.mode}'`);
		} else {
			mode = prov.mode;
		}
		for (const key of [
			"git_sha",
			"adapter",
			"toolchain",
			"hardware_fingerprint",
			"kernel_release",
		]) {
			if (!isNonEmptyString(prov[key])) {
				errors.push(`provenance.${key}: expected non-empty string`);
			}
		}
		if (typeof prov.git_dirty !== "boolean") {
			errors.push("provenance.git_dirty: expected boolean");
		}
		if ("git_diff_sha256" in prov) {
			checkSha256Nullable(
				prov.git_diff_sha256,
				"provenance.git_diff_sha256",
				errors,
			);
		}
		if (
			"timer_binary" in prov &&
			prov.timer_binary !== null &&
			typeof prov.timer_binary !== "string"
		) {
			errors.push("provenance.timer_binary: expected string or null");
		}
		if ("timer_sha256" in prov) {
			checkSha256Nullable(prov.timer_sha256, "provenance.timer_sha256", errors);
		}
	}
	if (requireLive && mode !== "live") {
		errors.push(`provenance.mode: expected 'live', got '${mode}'`);
	}

	const pre = report.preflight;
	if (!isPlainObject(pre)) {
		errors.push("preflight: expected object");
	} else {
		checkKeys(pre, "preflight", PREFLIGHT_REQUIRED, PREFLIGHT_REQUIRED, errors);
		if (
			!Array.isArray(pre.cpu_pinned_to) ||
			!pre.cpu_pinned_to.every(isNonNegInt)
		) {
			errors.push(
				"preflight.cpu_pinned_to: expected array of non-negative integers",
			);
		}
		for (const key of ["governor", "thp_mode"]) {
			if (key in pre && pre[key] !== null && typeof pre[key] !== "string") {
				errors.push(`preflight.${key}: expected string or null`);
			}
		}
		if (
			pre.freq_pinned_khz !== null &&
			(!Array.isArray(pre.freq_pinned_khz) ||
				!pre.freq_pinned_khz.every(isNonNegInt))
		) {
			errors.push(
				"preflight.freq_pinned_khz: expected array of non-negative integers or null",
			);
		}
		if (
			"turbo_disabled" in pre &&
			pre.turbo_disabled !== null &&
			typeof pre.turbo_disabled !== "boolean"
		) {
			errors.push("preflight.turbo_disabled: expected boolean or null");
		}
		if (
			pre.smt_sibling_busy_pct !== null &&
			(!isFiniteNumber(pre.smt_sibling_busy_pct) ||
				pre.smt_sibling_busy_pct < 0 ||
				pre.smt_sibling_busy_pct > 100)
		) {
			errors.push(
				"preflight.smt_sibling_busy_pct: expected number in [0, 100] or null",
			);
		}
		for (const key of ["cpu_temp_start_c", "gpu_temp_start_c"]) {
			if (key in pre && pre[key] !== null && !isFiniteNumber(pre[key])) {
				errors.push(`preflight.${key}: expected finite number or null`);
			}
		}
		if (
			"perf_event_paranoid" in pre &&
			pre.perf_event_paranoid !== null &&
			!Number.isInteger(pre.perf_event_paranoid)
		) {
			errors.push("preflight.perf_event_paranoid: expected integer or null");
		}
		if (
			!Array.isArray(pre.warnings) ||
			!pre.warnings.every((w) => typeof w === "string")
		) {
			errors.push("preflight.warnings: expected array of strings");
		}
	}

	const pol = report.execution_policy;
	let reps = null;
	let pairedDiff = null;
	let aaControlArm = null;
	if (!isPlainObject(pol)) {
		errors.push("execution_policy: expected object");
	} else {
		checkKeys(
			pol,
			"execution_policy",
			POLICY_REQUIRED,
			POLICY_REQUIRED,
			errors,
		);
		if (!Number.isInteger(pol.reps) || pol.reps < 1) {
			errors.push("execution_policy.reps: expected integer >= 1");
		} else {
			reps = pol.reps;
		}
		if (!VALID_REGIMES.has(pol.regime)) {
			errors.push(`execution_policy.regime: invalid regime '${pol.regime}'`);
		} else if (reps !== null) {
			if (pol.regime === "deterministic_pmu_r3" && reps < 3) {
				errors.push(
					"execution_policy.reps: deterministic_pmu_r3 requires >= 3",
				);
			}
			if (pol.regime === "stochastic_wall_r5" && reps < 5) {
				errors.push("execution_policy.reps: stochastic_wall_r5 requires >= 5");
			}
		}
		if (!isNonEmptyString(pol.schedule)) {
			errors.push("execution_policy.schedule: expected non-empty string");
		}
		if (typeof pol.paired_differential !== "boolean") {
			errors.push("execution_policy.paired_differential: expected boolean");
		} else {
			pairedDiff = pol.paired_differential;
		}
		if (pol.aa_control_arm !== null && !isNonEmptyString(pol.aa_control_arm)) {
			errors.push(
				"execution_policy.aa_control_arm: expected non-empty string or null",
			);
		} else {
			aaControlArm = pol.aa_control_arm;
		}
		if (!VALID_CACHE_STATES.has(pol.cache_state)) {
			errors.push(
				`execution_policy.cache_state: invalid cache_state '${pol.cache_state}'`,
			);
		}
		if (
			pol.open_loop_interval_ns !== null &&
			(!isFiniteNumber(pol.open_loop_interval_ns) ||
				pol.open_loop_interval_ns <= 0)
		) {
			errors.push(
				"execution_policy.open_loop_interval_ns: expected finite number > 0 or null",
			);
		}
		if (
			!isFiniteNumber(pol.per_slot_regression_limit_pct) ||
			pol.per_slot_regression_limit_pct > 0
		) {
			errors.push(
				"execution_policy.per_slot_regression_limit_pct: expected finite number <= 0",
			);
		}
	}

	const arms = report.arms;
	const comps = report.comparisons_vs_baseline;
	const hasComparisons = isPlainObject(comps) && Object.keys(comps).length > 0;
	const armSlotSets = new Map();
	const armMuxSlots = new Map();
	const armParityFailed = new Map();
	let expectedMetric = null;
	let expectedHib = null;

	if (!isPlainObject(arms) || Object.keys(arms).length === 0) {
		errors.push("arms: expected non-empty object");
	} else {
		if (
			(aaControlArm !== null && !(aaControlArm in arms)) ||
			((mode === "live" || hasComparisons) &&
				(!isNonEmptyString(aaControlArm) || !(aaControlArm in arms)))
		) {
			errors.push(
				`execution_policy.aa_control_arm '${aaControlArm}' missing from arms`,
			);
		}
		if ((mode === "live" || hasComparisons) && !("baseline" in arms)) {
			errors.push("arms: 'baseline' arm is required");
		}

		for (const [armName, arm] of Object.entries(arms)) {
			const armPath = `arms.${armName}`;
			if (!isPlainObject(arm)) {
				errors.push(`${armPath}: expected object`);
				continue;
			}
			checkKeys(arm, armPath, ARM_REQUIRED, ARM_REQUIRED, errors);

			if (!isPlainObject(arm.build)) {
				errors.push(`${armPath}.build: expected object`);
			} else {
				checkKeys(
					arm.build,
					`${armPath}.build`,
					BUILD_REQUIRED,
					BUILD_ALLOWED,
					errors,
				);
				for (const key of ["source_sha256", "binary_sha256"]) {
					if (
						typeof arm.build[key] !== "string" ||
						!SHA256_HEX_RE.test(arm.build[key])
					) {
						errors.push(`${armPath}.build.${key}: expected 64-hex sha256`);
					}
				}
				if (typeof arm.build.flags !== "string") {
					errors.push(`${armPath}.build.flags: expected string`);
				}
				if (
					"compiler_version" in arm.build &&
					arm.build.compiler_version !== null &&
					typeof arm.build.compiler_version !== "string"
				) {
					errors.push(
						`${armPath}.build.compiler_version: expected string or null`,
					);
				}
				if (
					"control_kind" in arm.build &&
					arm.build.control_kind !== null &&
					!VALID_CONTROL_KINDS.has(arm.build.control_kind)
				) {
					errors.push(`${armPath}.build.control_kind: invalid control_kind`);
				}
			}

			if (!isPlainObject(arm.parity)) {
				errors.push(`${armPath}.parity: expected object`);
			} else {
				checkKeys(
					arm.parity,
					`${armPath}.parity`,
					PARITY_REQUIRED,
					PARITY_REQUIRED,
					errors,
				);
				if (typeof arm.parity.passed !== "boolean") {
					errors.push(`${armPath}.parity.passed: expected boolean`);
				} else {
					armParityFailed.set(armName, arm.parity.passed === false);
				}
				if (!isNonEmptyString(arm.parity.oracle)) {
					errors.push(`${armPath}.parity.oracle: expected non-empty string`);
				}
				if (
					arm.parity.alloc_bytes !== null &&
					!isNonNegInt(arm.parity.alloc_bytes)
				) {
					errors.push(
						`${armPath}.parity.alloc_bytes: expected non-negative integer or null`,
					);
				}
			}

			const seenSlots = new Set();
			const muxSlots = new Set();
			if (!Array.isArray(arm.slots) || arm.slots.length === 0) {
				errors.push(`${armPath}.slots: expected non-empty array`);
			} else {
				for (let idx = 0; idx < arm.slots.length; idx++) {
					const slot = arm.slots[idx];
					const sPath = `${armPath}.slots[${idx}]`;
					if (!isPlainObject(slot)) {
						errors.push(`${sPath}: expected object`);
						continue;
					}
					checkKeys(slot, sPath, SLOT_REQUIRED, SLOT_REQUIRED, errors);
					if (!isNonEmptyString(slot.slot_id)) {
						errors.push(`${sPath}.slot_id: expected non-empty string`);
					} else if (seenSlots.has(slot.slot_id)) {
						errors.push(`${sPath}.slot_id: duplicate '${slot.slot_id}'`);
					} else {
						seenSlots.add(slot.slot_id);
					}
					if (!isPlainObject(slot.params)) {
						errors.push(`${sPath}.params: expected object`);
					}

					const samples = slot.samples;
					if (!isPlainObject(samples)) {
						errors.push(`${sPath}.samples: expected object`);
					} else {
						checkKeys(
							samples,
							`${sPath}.samples`,
							SAMPLES_REQUIRED,
							SAMPLES_ALLOWED,
							errors,
						);
						if (!isNonEmptyString(samples.primary_metric)) {
							errors.push(
								`${sPath}.samples.primary_metric: expected non-empty string`,
							);
						} else if (expectedMetric === null) {
							expectedMetric = samples.primary_metric;
						} else if (samples.primary_metric !== expectedMetric) {
							errors.push(
								`${sPath}.samples.primary_metric: '${samples.primary_metric}' !== '${expectedMetric}'`,
							);
						}
						if (typeof samples.higher_is_better !== "boolean") {
							errors.push(
								`${sPath}.samples.higher_is_better: expected boolean`,
							);
						} else if (expectedHib === null) {
							expectedHib = samples.higher_is_better;
						} else if (samples.higher_is_better !== expectedHib) {
							errors.push(
								`${sPath}.samples.higher_is_better: inconsistent polarity`,
							);
						}
						const raw = samples.raw_values;
						const twin = samples.twin_values;
						const net = samples.net_values;
						const rawOk =
							Array.isArray(raw) &&
							raw.length >= 1 &&
							raw.every(isFiniteNumber);
						const twinOk = Array.isArray(twin) && twin.every(isFiniteNumber);
						const netOk =
							Array.isArray(net) &&
							net.length >= 1 &&
							net.every(isFiniteNumber);
						if (!rawOk) {
							errors.push(
								`${sPath}.samples.raw_values: expected non-empty finite number array`,
							);
						}
						if (!twinOk) {
							errors.push(
								`${sPath}.samples.twin_values: expected finite number array`,
							);
						}
						if (!netOk) {
							errors.push(
								`${sPath}.samples.net_values: expected non-empty finite number array`,
							);
						}
						if (rawOk && reps !== null && raw.length !== reps) {
							errors.push(
								`${sPath}.samples.raw_values: length ${raw.length} !== reps ${reps}`,
							);
						}
						if (netOk && reps !== null && net.length !== reps) {
							errors.push(
								`${sPath}.samples.net_values: length ${net.length} !== reps ${reps}`,
							);
						}
						if (rawOk && twinOk && netOk && pairedDiff !== null) {
							if (pairedDiff) {
								if (twin.length !== raw.length) {
									errors.push(
										`${sPath}.samples.twin_values: length ${twin.length} !== raw_values length ${raw.length}`,
									);
								} else if (net.length === raw.length) {
									for (let r = 0; r < raw.length; r++) {
										const expected = raw[r] - twin[r];
										const tol =
											1e-9 * Math.max(1, Math.abs(raw[r]), Math.abs(twin[r]));
										if (Math.abs(net[r] - expected) > tol) {
											errors.push(
												`${sPath}.samples.net_values[${r}]: mismatch vs raw - twin`,
											);
											break;
										}
									}
								}
							} else {
								if (twin.length !== 0) {
									errors.push(
										`${sPath}.samples.twin_values: must be empty when paired_differential is false`,
									);
								}
								if (net.length === raw.length) {
									for (let r = 0; r < raw.length; r++) {
										const tol = 1e-9 * Math.max(1, Math.abs(raw[r]));
										if (Math.abs(net[r] - raw[r]) > tol) {
											errors.push(
												`${sPath}.samples.net_values[${r}]: mismatch vs raw_values`,
											);
											break;
										}
									}
								}
							}
						}
						if (
							"boundary_label" in samples &&
							samples.boundary_label !== null &&
							!VALID_BOUNDARY_LABELS.has(samples.boundary_label)
						) {
							errors.push(
								`${sPath}.samples.boundary_label: invalid boundary_label`,
							);
						}
						if ("real_sha256" in samples) {
							checkSha256Nullable(
								samples.real_sha256,
								`${sPath}.samples.real_sha256`,
								errors,
							);
						}
						if ("twin_sha256" in samples) {
							checkSha256Nullable(
								samples.twin_sha256,
								`${sPath}.samples.twin_sha256`,
								errors,
							);
						}
					}

					const stats = slot.stats;
					if (!isPlainObject(stats)) {
						errors.push(`${sPath}.stats: expected object`);
					} else {
						checkKeys(
							stats,
							`${sPath}.stats`,
							STATS_REQUIRED,
							STATS_ALLOWED,
							errors,
						);
						for (const key of [
							"min",
							"median",
							"iqr",
							"trimmed_mean_20",
							"p50",
							"p99",
						]) {
							if (!isFiniteNumber(stats[key])) {
								errors.push(`${sPath}.stats.${key}: expected finite number`);
							}
						}
						for (const key of [
							"hdr_p99",
							"min_real",
							"min_twin",
							"paired_min_net",
							"hdr_p50",
							"hdr_p90",
							"hdr_p999",
						]) {
							if (
								key in stats &&
								stats[key] !== null &&
								!isFiniteNumber(stats[key])
							) {
								errors.push(
									`${sPath}.stats.${key}: expected finite number or null`,
								);
							}
						}
						if ("ci95_median" in stats) {
							checkCiPair(
								stats.ci95_median,
								`${sPath}.stats.ci95_median`,
								errors,
							);
						}
						if (pairedDiff === true) {
							for (const key of ["min_real", "min_twin", "paired_min_net"]) {
								if (stats[key] === null) {
									errors.push(
										`${sPath}.stats.${key}: required non-null when paired_differential is true`,
									);
								}
							}
						} else if (pairedDiff === false) {
							for (const key of ["min_real", "min_twin", "paired_min_net"]) {
								if (stats[key] !== null) {
									errors.push(
										`${sPath}.stats.${key}: required null when paired_differential is false`,
									);
								}
							}
						}
					}

					const pmu = slot.pmu;
					if (!isPlainObject(pmu)) {
						errors.push(`${sPath}.pmu: expected object`);
					} else {
						checkKeys(pmu, `${sPath}.pmu`, PMU_REQUIRED, PMU_ALLOWED, errors);
						if (typeof pmu.perf_available !== "boolean") {
							errors.push(`${sPath}.pmu.perf_available: expected boolean`);
						}
						if (typeof pmu.multiplexed !== "boolean") {
							errors.push(`${sPath}.pmu.multiplexed: expected boolean`);
						}
						const mux = isSlotMultiplexed(pmu);
						if (mux && pmu.multiplexed === false) {
							errors.push(
								`${sPath}.pmu.multiplexed: must be true when perf time_running_ns < time_enabled_ns or time_enabled_ns === 0`,
							);
						}
						if (mux && typeof slot.slot_id === "string") {
							muxSlots.add(slot.slot_id);
						}
					}

					const dist = slot.disturbance;
					if (!isPlainObject(dist)) {
						errors.push(`${sPath}.disturbance: expected object`);
					} else {
						checkKeys(
							dist,
							`${sPath}.disturbance`,
							DIST_REQUIRED,
							DIST_ALLOWED,
							errors,
						);
						for (const key of [
							"minor_faults_max",
							"major_faults_max",
							"involuntary_ctx_max",
							"vm_hwm_kb",
						]) {
							if (dist[key] !== null && !isNonNegInt(dist[key])) {
								errors.push(
									`${sPath}.disturbance.${key}: expected non-negative integer or null`,
								);
							}
						}
						if (
							dist.numa_local_hit_pct !== null &&
							(!isFiniteNumber(dist.numa_local_hit_pct) ||
								dist.numa_local_hit_pct < 0 ||
								dist.numa_local_hit_pct > 100)
						) {
							errors.push(
								`${sPath}.disturbance.numa_local_hit_pct: expected [0, 100] or null`,
							);
						}
					}
				}
			}
			armSlotSets.set(armName, seenSlots);
			armMuxSlots.set(armName, muxSlots);
		}
	}

	if (!isPlainObject(comps)) {
		errors.push("comparisons_vs_baseline: expected object");
		return errors;
	}

	const baselineSlots = armSlotSets.get("baseline") ?? new Set();
	const baselineMux = armMuxSlots.get("baseline") ?? new Set();
	const baselineParityFailed = armParityFailed.get("baseline") ?? false;

	const sameSet = (a, b) =>
		a.size === b.size && [...a].every((item) => b.has(item));

	for (const [cmpName, cmp] of Object.entries(comps)) {
		const cPath = `comparisons_vs_baseline.${cmpName}`;
		if (!isPlainObject(arms) || !(cmpName in arms)) {
			errors.push(`${cPath}: arm '${cmpName}' missing from arms`);
		} else if (
			baselineSlots.size > 0 &&
			!sameSet(armSlotSets.get(cmpName) ?? new Set(), baselineSlots)
		) {
			errors.push(`${cPath}: arm slot_ids differ from baseline`);
		}
		if (!isPlainObject(cmp)) {
			errors.push(`${cPath}: expected object`);
			continue;
		}
		const combinedMux = new Set([
			...baselineMux,
			...(armMuxSlots.get(cmpName) ?? new Set()),
		]);
		const parityFailed =
			baselineParityFailed || (armParityFailed.get(cmpName) ?? false);

		if (aaControlArm !== null && cmpName === aaControlArm) {
			checkKeys(cmp, cPath, AA_COMP_REQUIRED, AA_COMP_REQUIRED, errors);
			if (typeof cmp.higher_is_better !== "boolean") {
				errors.push(`${cPath}.higher_is_better: expected boolean`);
			}
			if (
				!isFiniteNumber(cmp.aa_noise_floor_pct) ||
				cmp.aa_noise_floor_pct < 0
			) {
				errors.push(
					`${cPath}.aa_noise_floor_pct: expected non-negative finite number`,
				);
			}
			if (!VALID_AA_VERDICTS.has(cmp.verdict)) {
				errors.push(`${cPath}.verdict: invalid AA verdict '${cmp.verdict}'`);
			}
			if (PASS_ALL_VERDICTS.has(cmp.verdict)) {
				if (mode !== "live") {
					errors.push(`${cPath}.verdict: non-live mode cannot emit PASS`);
				}
				if (combinedMux.size > 0) {
					errors.push(`${cPath}.verdict: multiplexed PMU blocks PASS`);
				}
				if (parityFailed) {
					errors.push(`${cPath}.verdict: failed parity blocks PASS`);
				}
			}
			if (!Array.isArray(cmp.per_slot) || cmp.per_slot.length === 0) {
				errors.push(`${cPath}.per_slot: expected non-empty array`);
			} else {
				const psSet = new Set();
				for (let idx = 0; idx < cmp.per_slot.length; idx++) {
					const ps = cmp.per_slot[idx];
					const psPath = `${cPath}.per_slot[${idx}]`;
					if (!isPlainObject(ps)) {
						errors.push(`${psPath}: expected object`);
						continue;
					}
					checkKeys(
						ps,
						psPath,
						AA_PER_SLOT_REQUIRED,
						AA_PER_SLOT_REQUIRED,
						errors,
					);
					if (!isNonEmptyString(ps.slot_id)) {
						errors.push(`${psPath}.slot_id: expected non-empty string`);
					} else {
						psSet.add(ps.slot_id);
					}
					for (const key of [
						"aa_rel_delta_pct",
						"aa_iqr_ratio_pct",
						"aa_noise_floor_pct",
					]) {
						if (!isFiniteNumber(ps[key]) || ps[key] < 0) {
							errors.push(
								`${psPath}.${key}: expected non-negative finite number`,
							);
						}
					}
				}
				if (baselineSlots.size > 0 && !sameSet(psSet, baselineSlots)) {
					errors.push(`${cPath}.per_slot: slot_ids differ from baseline`);
				}
			}
		} else {
			checkKeys(cmp, cPath, VAR_COMP_REQUIRED, VAR_COMP_REQUIRED, errors);
			if (typeof cmp.higher_is_better !== "boolean") {
				errors.push(`${cPath}.higher_is_better: expected boolean`);
			}
			for (const key of ["aggregate_pct_delta", "worst_slot_regression_pct"]) {
				if (!isFiniteNumber(cmp[key])) {
					errors.push(`${cPath}.${key}: expected finite number`);
				}
			}
			if ("ci95_diff_pct" in cmp) {
				checkCiPair(cmp.ci95_diff_pct, `${cPath}.ci95_diff_pct`, errors);
			}
			if (
				cmp.mann_whitney_p !== null &&
				(!isFiniteNumber(cmp.mann_whitney_p) ||
					cmp.mann_whitney_p < 0 ||
					cmp.mann_whitney_p > 1)
			) {
				errors.push(`${cPath}.mann_whitney_p: expected [0, 1] or null`);
			}
			if (
				cmp.mann_whitney_method !== null &&
				!VALID_MW_METHODS.has(cmp.mann_whitney_method)
			) {
				errors.push(`${cPath}.mann_whitney_method: invalid method`);
			}
			if (
				!isFiniteNumber(cmp.cliffs_delta) ||
				cmp.cliffs_delta < -1 ||
				cmp.cliffs_delta > 1
			) {
				errors.push(`${cPath}.cliffs_delta: expected [-1, 1]`);
			}
			if (
				!isFiniteNumber(cmp.prob_superiority_a12) ||
				cmp.prob_superiority_a12 < 0 ||
				cmp.prob_superiority_a12 > 1
			) {
				errors.push(`${cPath}.prob_superiority_a12: expected [0, 1]`);
			}
			if (typeof cmp.exceeds_aa_floor !== "boolean") {
				errors.push(`${cPath}.exceeds_aa_floor: expected boolean`);
			}
			if (!VALID_VARIANT_VERDICTS.has(cmp.verdict)) {
				errors.push(
					`${cPath}.verdict: invalid variant verdict '${cmp.verdict}'`,
				);
			}
			if (PASS_ALL_VERDICTS.has(cmp.verdict)) {
				if (mode !== "live") {
					errors.push(`${cPath}.verdict: non-live mode cannot emit PASS`);
				}
				if (combinedMux.size > 0) {
					errors.push(`${cPath}.verdict: multiplexed PMU blocks PASS`);
				}
				if (parityFailed) {
					errors.push(`${cPath}.verdict: failed parity blocks PASS`);
				}
			}
			if (!Array.isArray(cmp.per_slot) || cmp.per_slot.length === 0) {
				errors.push(`${cPath}.per_slot: expected non-empty array`);
			} else {
				const psSet = new Set();
				for (let idx = 0; idx < cmp.per_slot.length; idx++) {
					const ps = cmp.per_slot[idx];
					const psPath = `${cPath}.per_slot[${idx}]`;
					if (!isPlainObject(ps)) {
						errors.push(`${psPath}: expected object`);
						continue;
					}
					checkKeys(
						ps,
						psPath,
						VAR_PER_SLOT_REQUIRED,
						VAR_PER_SLOT_ALLOWED,
						errors,
					);
					if (!isNonEmptyString(ps.slot_id)) {
						errors.push(`${psPath}.slot_id: expected non-empty string`);
					} else {
						psSet.add(ps.slot_id);
					}
					if (!isFiniteNumber(ps.pct_delta)) {
						errors.push(`${psPath}.pct_delta: expected finite number`);
					}
					if ("ci95_diff_pct" in ps) {
						checkCiPair(ps.ci95_diff_pct, `${psPath}.ci95_diff_pct`, errors);
					}
					if (
						ps.mann_whitney_p !== null &&
						(!isFiniteNumber(ps.mann_whitney_p) ||
							ps.mann_whitney_p < 0 ||
							ps.mann_whitney_p > 1)
					) {
						errors.push(`${psPath}.mann_whitney_p: expected [0, 1] or null`);
					}
					if (
						"mann_whitney_method" in ps &&
						ps.mann_whitney_method !== null &&
						!VALID_MW_METHODS.has(ps.mann_whitney_method)
					) {
						errors.push(`${psPath}.mann_whitney_method: invalid method`);
					}
					if (
						!isFiniteNumber(ps.cliffs_delta) ||
						ps.cliffs_delta < -1 ||
						ps.cliffs_delta > 1
					) {
						errors.push(`${psPath}.cliffs_delta: expected [-1, 1]`);
					}
					if (
						!isFiniteNumber(ps.prob_superiority_a12) ||
						ps.prob_superiority_a12 < 0 ||
						ps.prob_superiority_a12 > 1
					) {
						errors.push(`${psPath}.prob_superiority_a12: expected [0, 1]`);
					}
					if (typeof ps.exceeds_aa_floor !== "boolean") {
						errors.push(`${psPath}.exceeds_aa_floor: expected boolean`);
					}
					if (!VALID_VARIANT_VERDICTS.has(ps.verdict)) {
						errors.push(
							`${psPath}.verdict: invalid variant verdict '${ps.verdict}'`,
						);
					}
					if (PASS_ALL_VERDICTS.has(ps.verdict)) {
						if (mode !== "live") {
							errors.push(`${psPath}.verdict: non-live mode cannot emit PASS`);
						}
						if (typeof ps.slot_id === "string" && combinedMux.has(ps.slot_id)) {
							errors.push(`${psPath}.verdict: multiplexed PMU blocks PASS`);
						}
						if (parityFailed) {
							errors.push(`${psPath}.verdict: failed parity blocks PASS`);
						}
					}
				}
				if (baselineSlots.size > 0 && !sameSet(psSet, baselineSlots)) {
					errors.push(`${cPath}.per_slot: slot_ids differ from baseline`);
				}
			}
		}
	}

	return errors;
}

/** Check whether a `bench-report-v1` fails structural/semantic validation or promotion gate verdicts. */
export function hasGateFailure(report) {
	if (validateBenchReportV1(report, { requireLive: true }).length > 0) {
		return true;
	}
	const aaArm = report.execution_policy.aa_control_arm;
	const comps = report.comparisons_vs_baseline;
	if (!aaArm || !(aaArm in comps)) return true;
	if (comps[aaArm]?.verdict !== "PASS_AA_ANCHOR") return true;

	for (const armName of Object.keys(report.arms)) {
		if (armName === "baseline" || armName === aaArm) continue;
		const comp = comps[armName];
		if (!comp || !PASS_VARIANT_VERDICTS.has(comp.verdict)) {
			return true;
		}
	}
	for (const [armName, comp] of Object.entries(comps)) {
		if (armName === aaArm) continue;
		if (!comp || !PASS_VARIANT_VERDICTS.has(comp.verdict)) {
			return true;
		}
	}
	return false;
}
