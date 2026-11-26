#!/usr/bin/env node
/**
 * Cascade neighbour-budget sizing bench (#1462, G-01/T14 A/A-calibrated).
 *
 * Replays the 2026-08-15 dogfood cascade timings through the real derivation in
 * `clients/cascade-budget.js` and reports, per scenario, what the walk costs
 * under the flat 40-neighbour cap versus the derived budget, then runs a
 * rotated Latin-square interleaved `baseline` vs `baseline_aa` microbenchmark
 * with `paired_differential: true` (`twin_null` loop+checksum baseline).
 *
 * Usage:
 *   npm run bench:cascade-budget [-- --sweep --divisor-ms=100 --true-cost-ms=97
 *     --reps=5 --iters=1000000 --emit-bench-records --out=report.json --gate]
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { deriveCascadeNeighbourBudget } from "../clients/cascade-budget.js";
import {
	aggregateSlotDisturbance,
	buildBenchReportV1,
	captureDisturbanceSnapshot,
	collectPreflight,
	collectProvenance,
	DEFAULT_REPS,
	defaultSlotPmu,
	diffDisturbance,
	formatBenchRecord,
	formatBenchReportMarkdown,
	hasGateFailure,
	runRotatedInterleaved,
	sha256Files,
	summarizeSamples,
	writeNonClobberingFile,
} from "./lib/aa-bench.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

const CEILING = 40;
const FLOOR = 5;

// [label, prelude ms including work before turn_end, eligible neighbours]
const SCENARIOS = [
	["median cascade (30 ms, nbr=1)", 30, 1],
	["cline-headers.ts (1.33 s prelude, nbr=3)", 1330, 3],
	["warm hub (500 ms prelude, nbr=40)", 500, 40],
	["constants.ts (nbr=40, no cache refresh)", 30, 40],
	["logger.ts + reverse_deps refresh (2046 ms, nbr=38)", 2046, 38],
	["cold hub + slow graph build (3500 ms, nbr=40)", 3500, 40],
	["cold session, ~19 s graph build (nbr=40)", 19000, 40],
];

const BENCH_SLOTS = [
	{ slot_id: "fits", baseElapsedMs: 30, spanMs: 500 },
	{ slot_id: "narrowed", baseElapsedMs: 1500, spanMs: 2500 },
	{ slot_id: "past_rescue", baseElapsedMs: 4600, spanMs: 1400 },
];

const USAGE = [
	"usage: bench-cascade-budget.mjs [--sweep] [--divisor-ms=N] [--settle-ms=N]",
	"  [--turn-end-gap-ms=N] [--quiet-drain-ms=N] [--true-cost-ms=N]",
	"  [--reps=N>=5] [--warmup-reps=N>=0] [--iters=N>=100]",
	"  [--emit-bench-records|--jsonl] [--out=<path>|--report-out=<path>]",
	"  [--md-out=<path>] [--force] [--gate]",
].join("\n");

/** Parse CLI arguments for `bench-cascade-budget.mjs`. */
export function parseArgs(argv) {
	const opts = {
		divisorMs: 100,
		settleMs: 5000,
		turnEndGapMs: 0,
		quietDrainMs: 15000,
		trueCostMs: 97,
		sweep: false,
		reps: DEFAULT_REPS,
		warmupReps: 1,
		iters: 1_000_000,
		emitBenchRecords: false,
		out: null,
		mdOut: null,
		force: false,
		gate: false,
		help: false,
	};

	const readNext = (i, flag) => {
		const val = argv[i + 1];
		if (val === undefined || val.startsWith("--")) {
			throw new Error(`${flag} requires a value`);
		}
		return val;
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const eq = arg.indexOf("=");
		const flag = eq >= 0 ? arg.slice(0, eq) : arg;
		const inlineVal = eq >= 0 ? arg.slice(eq + 1) : undefined;

		const takeStr = () => {
			if (inlineVal !== undefined) return inlineVal;
			const val = readNext(i, flag);
			i++;
			return val;
		};
		const takeNum = () => {
			const val = Number(takeStr());
			if (!Number.isFinite(val)) throw new Error(`${flag} expects a number`);
			return val;
		};

		switch (flag) {
			case "--help":
			case "-h":
				opts.help = true;
				break;
			case "--sweep":
				opts.sweep = true;
				break;
			case "--divisor-ms":
				opts.divisorMs = takeNum();
				break;
			case "--settle-ms":
				opts.settleMs = takeNum();
				break;
			case "--turn-end-gap-ms": {
				const v = takeNum();
				opts.turnEndGapMs = Math.max(0, v >= 0 ? v : 0);
				break;
			}
			case "--quiet-drain-ms":
				opts.quietDrainMs = takeNum();
				break;
			case "--true-cost-ms":
				opts.trueCostMs = takeNum();
				break;
			case "--reps":
				opts.reps = takeNum();
				break;
			case "--warmup-reps":
				opts.warmupReps = takeNum();
				break;
			case "--iters":
			case "--iterations":
				opts.iters = takeNum();
				break;
			case "--emit-bench-records":
			case "--jsonl":
				opts.emitBenchRecords = true;
				break;
			case "--out":
			case "--report-out":
				opts.out = takeStr();
				break;
			case "--md-out":
				opts.mdOut = takeStr();
				break;
			case "--force":
				opts.force = true;
				break;
			case "--gate":
				opts.gate = true;
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}

	if (!Number.isInteger(opts.reps) || opts.reps < DEFAULT_REPS) {
		throw new Error(`--reps must be an integer >= ${DEFAULT_REPS}`);
	}
	if (!Number.isInteger(opts.warmupReps) || opts.warmupReps < 0) {
		throw new Error("--warmup-reps must be an integer >= 0");
	}
	if (!Number.isInteger(opts.iters) || opts.iters < 100) {
		throw new Error("--iters must be an integer >= 100");
	}
	return opts;
}

function evaluateScenarioTable(trueCostMs, cfg) {
	const rows = [];
	const totals = {
		flatOverruns: 0,
		derivedOverruns: 0,
		dropped: 0,
		rescued: 0,
		narrowedButStillMissed: 0,
		narrowedWhileFlatFitted: 0,
	};

	for (const [label, preludeMs, eligible] of SCENARIOS) {
		const settleElapsedMs = Math.max(0, preludeMs - cfg.turnEndGapMs);
		const { budget, zone } = deriveCascadeNeighbourBudget({
			elapsedMs: settleElapsedMs,
			settleWaitMs: cfg.settleMs,
			quietDrainMs: cfg.quietDrainMs,
			ceiling: CEILING,
			floor: FLOOR,
			perNeighbourMs: cfg.divisorMs,
		});

		const flatWalked = Math.min(eligible, CEILING);
		const derivedWalked = Math.min(eligible, budget);
		const flatTotal = settleElapsedMs + Math.round(flatWalked * trueCostMs);
		const derivedTotal =
			settleElapsedMs + Math.round(derivedWalked * trueCostMs);
		const flatFits = flatTotal <= cfg.settleMs;
		const derivedFits = derivedTotal <= cfg.settleMs;
		const dropped = flatWalked - derivedWalked;

		if (!flatFits) totals.flatOverruns++;
		if (!derivedFits) totals.derivedOverruns++;
		totals.dropped += dropped;
		if (!flatFits && derivedFits) totals.rescued++;
		if (!derivedFits && dropped > 0) totals.narrowedButStillMissed++;
		if (flatFits && dropped > 0) totals.narrowedWhileFlatFitted++;

		rows.push({
			label,
			eligible,
			zone,
			flatWalked,
			flatTotal,
			flatFits,
			derivedWalked,
			derivedTotal,
			derivedFits,
			dropped,
		});
	}
	return { rows, totals };
}

const pad = (s, w) => String(s).padEnd(w);
const padL = (s, w) => String(s).padStart(w);

function printTable(trueCostMs, cfg, log) {
	const { rows, totals } = evaluateScenarioTable(trueCostMs, cfg);
	log(
		`\ntrue marginal cost ${trueCostMs} ms/neighbour | production divisor ${cfg.divisorMs} ms | prelude includes work before turn_end | uncharged turn_end gap ${cfg.turnEndGapMs} ms | settle window ${cfg.settleMs} ms | pipeline drain ${cfg.settleMs + cfg.quietDrainMs} ms\n`,
	);
	log(
		`${pad("scenario", 52)}${padL("nbr", 4)}${padL("zone", 18)}${padL("flat", 6)}${padL("total", 8)}${padL("fits", 6)}${padL("drv", 5)}${padL("total", 8)}${padL("fits", 6)}${padL("dropped", 9)}`,
	);
	log("-".repeat(122));
	for (const r of rows) {
		log(
			pad(r.label, 52) +
				padL(r.eligible, 4) +
				padL(r.zone, 18) +
				padL(r.flatWalked, 6) +
				padL(`${r.flatTotal}ms`, 8) +
				padL(r.flatFits ? "yes" : "NO", 6) +
				padL(r.derivedWalked, 5) +
				padL(`${r.derivedTotal}ms`, 8) +
				padL(r.derivedFits ? "yes" : "NO", 6) +
				padL(r.dropped, 9),
		);
	}
	log(
		`\nmissed the on-time window: flat ${totals.flatOverruns}/${SCENARIOS.length}, derived ${totals.derivedOverruns}/${SCENARIOS.length}` +
			`   rescued: ${totals.rescued}   neighbours dropped for good: ${totals.dropped}`,
	);
	log(
		`narrowed and STILL missed (pure loss): ${totals.narrowedButStillMissed}   narrowed while the flat walk already fitted: ${totals.narrowedWhileFlatFitted}`,
	);
}

function printSweep(cfg, log) {
	log(
		"Sensitivity of the fix to the divisor being wrong. The divisor is held at\n" +
			`the production estimate (${cfg.divisorMs} ms) while the TRUE marginal cost varies, so\n` +
			"each row is a falsifiable claim rather than the same arithmetic twice.\n",
	);
	log(
		`${pad("true cost", 12)}${padL("flat missed", 13)}${padL("derived missed", 16)}${padL("rescued", 9)}${padL("dropped", 9)}${padL("pure loss", 11)}`,
	);
	log("-".repeat(70));
	for (const trueCostMs of [60, 80, 97, 100, 120, 150, 200]) {
		const { totals } = evaluateScenarioTable(trueCostMs, cfg);
		log(
			pad(`${trueCostMs}ms`, 12) +
				padL(`${totals.flatOverruns}/${SCENARIOS.length}`, 13) +
				padL(`${totals.derivedOverruns}/${SCENARIOS.length}`, 16) +
				padL(totals.rescued, 9) +
				padL(totals.dropped, 9) +
				padL(totals.narrowedButStillMissed, 11),
		);
	}
	log(
		"\n`pure loss` = runs the derivation narrowed that missed the window anyway:\n" +
			"neighbours dropped for good in exchange for nothing. It is the number that\n" +
			"decides whether the divisor is good enough.\n\n" +
			"Read the rows honestly. The band test uses the DIVISOR, so a divisor that\n" +
			"underestimates the true cost lets a run narrow and still miss. Above roughly\n" +
			"+20% (true cost 120 ms against a 100 ms divisor) the rescue stops converting\n" +
			"anything and pure loss appears. The rescue band bounds the damage — it never\n" +
			"narrows a run that is already past a floor-sized walk, which is what keeps\n" +
			"the cold-session case identical to pre-#1462 — but it cannot rescue a run\n" +
			"whose cost it mis-measured.\n\n" +
			"So raising PI_LENS_CASCADE_NEIGHBOUR_COST_MS is the lever, WITHIN A RANGE.\n" +
			`With the ${cfg.settleMs} ms window and a ceiling of ${CEILING}, measured by --divisor-ms:\n` +
			"  <=112 ms  healthy — only runs that would have missed are narrowed\n" +
			"  113-129   the fits zone has shrunk below the real preludes, so runs that\n" +
			"            would have landed anyway start getting narrowed (--divisor-ms=113\n" +
			"            narrows 1 such run; =125 narrows every row and drops 48)\n" +
			"  >=130     ceiling * divisor exceeds the window, so no-rescue-window fires\n" +
			"            on everything and the feature disarms\n\n" +
			"The top of that is a SAFE failure mode — disarmed means the flat cap, which\n" +
			"is pre-#1462 behaviour, 0 dropped. The middle is the one to avoid. If a\n" +
			"dogfood window puts the true marginal cost above ~112 ms, raise the settle\n" +
			"wait or lower the ceiling with the divisor rather than the divisor alone.",
	);
}

function nullLoopTwin(options) {
	return (options.elapsedMs | 0) & 63;
}

function measureCascadeSlot(slot, slotIters) {
	const before = captureDisturbanceSnapshot();
	let sink = 0;
	const realStart = process.hrtime.bigint();
	for (let i = 0; i < slotIters; i++) {
		sink += deriveCascadeNeighbourBudget({
			elapsedMs: slot.baseElapsedMs + (i % slot.spanMs),
		}).budget;
	}
	const realElapsedNs = Number(process.hrtime.bigint() - realStart);

	let twinSink = 0;
	const twinStart = process.hrtime.bigint();
	for (let i = 0; i < slotIters; i++) {
		twinSink += nullLoopTwin({
			elapsedMs: slot.baseElapsedMs + (i % slot.spanMs),
		});
	}
	const twinElapsedNs = Number(process.hrtime.bigint() - twinStart);
	const after = captureDisturbanceSnapshot();

	return {
		realNsPerCall: realElapsedNs / slotIters,
		twinNsPerCall: twinElapsedNs / slotIters,
		realWallNs: realElapsedNs,
		twinWallNs: twinElapsedNs,
		checksum: sink,
		twinChecksum: twinSink,
		disturbance: diffDisturbance(before, after),
	};
}

function buildCascadeHashes(repoRoot) {
	const tsSource = path.join(repoRoot, "clients/cascade-budget.ts");
	const jsBinary = path.join(repoRoot, "clients/cascade-budget.js");
	const sourceFiles = [
		"scripts/bench-cascade-budget.mjs",
		"scripts/lib/aa-bench.mjs",
		...(fs.existsSync(tsSource)
			? ["clients/cascade-budget.ts"]
			: ["clients/cascade-budget.js"]),
	];
	const binaryFiles = [
		"scripts/bench-cascade-budget.mjs",
		"scripts/lib/aa-bench.mjs",
		...(fs.existsSync(jsBinary)
			? ["clients/cascade-budget.js"]
			: ["clients/cascade-budget.ts"]),
	];
	return {
		source_sha256: sha256Files(sourceFiles, repoRoot),
		binary_sha256: sha256Files(binaryFiles, repoRoot),
		flags: "node-esm-v8",
	};
}

/** Run the A/A-calibrated cascade-budget benchmark and return `bench-report-v1`. */
export async function runCascadeBench(opts, io = {}) {
	const log = io.log ?? ((line) => process.stdout.write(`${line}\n`));
	const repoRoot = io.repoRoot ?? REPO_ROOT;
	const measure = io.measureSlot ?? measureCascadeSlot;
	const slotIters = Math.max(100, Math.floor(opts.iters / BENCH_SLOTS.length));
	const buildInfo = buildCascadeHashes(repoRoot);
	const armsOrder = ["baseline", "baseline_aa"];
	const benchRecords = [];

	const measured = await runRotatedInterleaved({
		arms: armsOrder,
		slots: BENCH_SLOTS,
		reps: opts.reps,
		warmupReps: opts.warmupReps,
		runMeasurement: ({ arm, slot, rep, warmup }) => {
			const sample = measure(slot, slotIters);
			if (!warmup && opts.emitBenchRecords) {
				const realLine = formatBenchRecord({
					arm,
					slotId: slot.slot_id,
					rep,
					mode: "real",
					primaryMetric: "ns_per_call",
					higherIsBetter: false,
					rawValue: sample.realNsPerCall,
					wallNs: sample.realWallNs,
					binarySha256: buildInfo.binary_sha256,
					disturbance: sample.disturbance,
				});
				const twinLine = formatBenchRecord({
					arm,
					slotId: slot.slot_id,
					rep,
					mode: "twin_null",
					primaryMetric: "ns_per_call",
					higherIsBetter: false,
					rawValue: sample.twinNsPerCall,
					wallNs: sample.twinWallNs,
					binarySha256: buildInfo.binary_sha256,
					disturbance: sample.disturbance,
				});
				benchRecords.push(realLine, twinLine);
				log(realLine);
				log(twinLine);
			}
			return sample;
		},
	});

	const armResults = {};
	const checksumsBySlot = new Map();
	for (const armName of armsOrder) {
		const slotMap = measured.get(armName);
		const slots = [];
		let parityPassed = true;
		for (const slot of BENCH_SLOTS) {
			const reps = slotMap.get(slot.slot_id) ?? [];
			const rawValues = reps.map((r) => r.realNsPerCall);
			const twinValues = reps.map((r) => r.twinNsPerCall);
			const firstChecksum = reps[0]?.checksum;
			for (const r of reps) {
				if (r.checksum !== firstChecksum) parityPassed = false;
			}
			const expectedChecksum = checksumsBySlot.get(slot.slot_id);
			if (expectedChecksum === undefined) {
				checksumsBySlot.set(slot.slot_id, firstChecksum);
			} else if (expectedChecksum !== firstChecksum) {
				parityPassed = false;
			}
			const summary = summarizeSamples({
				primaryMetric: "ns_per_call",
				higherIsBetter: false,
				rawValues,
				twinValues,
				pairedDifferential: true,
			});
			slots.push({
				slot_id: slot.slot_id,
				params: {
					base_elapsed_ms: slot.baseElapsedMs,
					span_ms: slot.spanMs,
					iterations: slotIters,
				},
				samples: summary.samples,
				stats: summary.stats,
				pmu: defaultSlotPmu(),
				disturbance: aggregateSlotDisturbance(reps.map((r) => r.disturbance)),
			});
		}
		armResults[armName] = {
			build: { ...buildInfo },
			parity: {
				passed: parityPassed,
				oracle: "identical-budget-checksum-exact",
				alloc_bytes: null,
			},
			slots,
		};
	}

	const provenance = collectProvenance({
		repoRoot,
		adapter: "node-cascade-budget",
		mode:
			armResults.baseline.parity.passed && armResults.baseline_aa.parity.passed
				? "live"
				: "failed",
	});
	const preflight = collectPreflight();
	const compactUtc = provenance.timestamp_utc
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "Z");
	const report = buildBenchReportV1({
		runId: `${compactUtc}-cascade-budget-aa`,
		provenance,
		preflight,
		reps: opts.reps,
		regime: "stochastic_wall_r5",
		pairedDifferential: true,
		cacheState: "warm",
		arms: armResults,
	});
	return { report, benchRecords, checksumsBySlot, slotIters };
}

/** CLI entry point for `bench-cascade-budget.mjs`. */
export async function main(argv = process.argv.slice(2), io = {}) {
	const log = io.log ?? ((line) => process.stdout.write(`${line}\n`));
	const errLog = io.errLog ?? ((line) => process.stderr.write(`${line}\n`));
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (error) {
		errLog(
			`bench-cascade-budget: ${error instanceof Error ? error.message : String(error)}`,
		);
		errLog(USAGE);
		return 2;
	}
	if (opts.help) {
		log(USAGE);
		return 0;
	}

	if (opts.sweep) {
		printSweep(opts, log);
	} else {
		printTable(opts.trueCostMs, opts, log);
	}

	const { report, checksumsBySlot, slotIters } = await runCascadeBench(
		opts,
		io,
	);
	const baseArm = report.arms.baseline;
	const aaComp = report.comparisons_vs_baseline.baseline_aa;
	const totalChecksum = [...checksumsBySlot.values()].reduce(
		(a, b) => a + b,
		0,
	);
	const summaryParts = baseArm.slots.map(
		(s) =>
			`${s.slot_id}: net_med=${s.stats.median.toFixed(1)}ns (real_min=${s.stats.min_real.toFixed(1)}ns, twin_min=${s.stats.min_twin.toFixed(1)}ns)`,
	);
	log(
		`\nderivation cost (R=${opts.reps} rotated A/A, ${slotIters.toLocaleString("en-US")} calls/slot/rep, checksum ${totalChecksum}): ${summaryParts.join(" | ")} | aa_floor=${aaComp.aa_noise_floor_pct.toFixed(2)}% (${aaComp.verdict})`,
	);

	if (opts.out) {
		writeNonClobberingFile(opts.out, `${JSON.stringify(report, null, 2)}\n`, {
			force: opts.force,
		});
	}
	if (opts.mdOut) {
		writeNonClobberingFile(opts.mdOut, formatBenchReportMarkdown(report), {
			force: opts.force,
		});
	}
	const parityPassed =
		report.arms.baseline.parity.passed && report.arms.baseline_aa.parity.passed;
	if (!parityPassed) {
		return 1;
	}
	if (opts.gate && hasGateFailure(report)) {
		return 1;
	}
	return 0;
}

if (isMainModule(import.meta.url)) {
	try {
		process.exitCode = await main();
	} catch (error) {
		process.stderr.write(
			`bench-cascade-budget: failed: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	}
}
