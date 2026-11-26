#!/usr/bin/env node
/**
 * Per-edit word-index replacement bench (#2067, G-01/T14 A/A-calibrated).
 *
 * Measures synchronous (`updateWordIndexDocument`) vs `baseline_aa` (identical
 * artifact negative control) vs cooperative (`updateWordIndexDocumentForEdit`)
 * across `R >= 5` rotated Latin-square repetitions, with `node:inspector` CPU
 * profiling isolated to an explicit post-timing `--profile` pass so profiling
 * never biases timed comparisons.
 *
 * Usage:
 *   node scripts/bench-word-index-replacement.mjs \
 *     [--corpus <dir>] [--edits N] [--target-bytes N] [--reps 5]
 *     [--metric sync_block_ms|latency_ms] [--profile]
 *     [--emit-bench-records|--jsonl] [--out <file.json>] [--md-out <file.md>]
 *     [--force] [--gate]
 */

import * as fs from "node:fs";
import * as inspector from "node:inspector";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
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
	nearestRankQuantile,
	runRotatedInterleaved,
	sha256Files,
	sha256Hex,
	summarizeSamples,
	writeNonClobberingFile,
} from "./lib/aa-bench.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

const QUERIES = [
	"word index posting",
	"cascade neighbour budget",
	"availability policy latch",
	"normalize map key",
	"degradation ledger",
	"tree sitter grammar",
	"lsp diagnostics",
	"persist debounce",
];

const USAGE = [
	"usage: bench-word-index-replacement.mjs [--corpus <dir>] [--edits N>=1]",
	"  [--target-bytes N>=1] [--reps N>=5] [--warmup-reps N>=0]",
	"  [--metric sync_block_ms|latency_ms] [--profile]",
	"  [--emit-bench-records|--jsonl] [--out <path>|--report-out <path>]",
	"  [--md-out <path>] [--force] [--gate]",
].join("\n");

/** Parse CLI arguments for `bench-word-index-replacement.mjs`. */
export function parseArgs(argv) {
	const opts = {
		corpus: REPO_ROOT,
		edits: 60,
		targetBytes: 20480,
		reps: DEFAULT_REPS,
		warmupReps: 1,
		metric: "sync_block_ms",
		profile: false,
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
		const takeInt = () => {
			const val = Number(takeStr());
			if (!Number.isInteger(val)) {
				throw new Error(`${flag} expects an integer`);
			}
			return val;
		};

		switch (flag) {
			case "--help":
			case "-h":
				opts.help = true;
				break;
			case "--corpus":
				opts.corpus = path.resolve(takeStr());
				break;
			case "--edits":
				opts.edits = takeInt();
				break;
			case "--target-bytes":
				opts.targetBytes = takeInt();
				break;
			case "--reps":
				opts.reps = takeInt();
				break;
			case "--warmup-reps":
				opts.warmupReps = takeInt();
				break;
			case "--metric":
				opts.metric = takeStr();
				break;
			case "--profile":
				opts.profile = true;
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

	if (opts.edits < 1) throw new Error("--edits must be >= 1");
	if (opts.targetBytes < 1) throw new Error("--target-bytes must be >= 1");
	if (opts.reps < DEFAULT_REPS) {
		throw new Error(`--reps must be >= ${DEFAULT_REPS}`);
	}
	if (opts.warmupReps < 0) throw new Error("--warmup-reps must be >= 0");
	if (opts.metric !== "sync_block_ms" && opts.metric !== "latency_ms") {
		throw new Error("--metric must be 'sync_block_ms' or 'latency_ms'");
	}
	return opts;
}

async function loadWordIndexDeps(repoRoot) {
	const wordIndexMod = await import(
		pathToFileURL(path.join(repoRoot, "clients", "word-index.js")).href
	);
	const ledgerMod = await import(
		pathToFileURL(path.join(repoRoot, "clients", "degradation-ledger.js")).href
	);
	return { wordIndexMod, ledgerMod };
}

function ranked(index, searchWordIndex) {
	return QUERIES.map((query) => [
		query,
		searchWordIndex(index, query, { limit: 5 }).map((result) => [
			result.file,
			Number(result.score.toFixed(6)),
			result.hits,
			result.lines,
		]),
	]);
}

async function runSingleEditPass(label, replace, docs, targets, deps) {
	const {
		buildWordIndex,
		estimateWordIndexResidentBytes,
		resetDegradationLedger,
		recompactionCount,
	} = deps;
	const index = buildWordIndex(docs);
	resetDegradationLedger();
	let peakResidentBytes = estimateWordIndexResidentBytes?.(index) ?? 0;
	const durations = [];
	const blocks = [];
	let maxBlockMs = 0;
	let running = true;
	let last = process.hrtime.bigint();
	const tick = () => {
		const now = process.hrtime.bigint();
		const lagMs = Number(now - last) / 1e6;
		if (lagMs > maxBlockMs) maxBlockMs = lagMs;
		last = now;
		if (running) setImmediate(tick);
	};
	setImmediate(tick);
	const before = captureDisturbanceSnapshot();
	const wallStart = process.hrtime.bigint();

	for (const target of targets) {
		const content = `${target.content}\nexport const benchMarker = 1;`;
		await new Promise((resolve) => setImmediate(resolve));
		maxBlockMs = 0;
		const started = performance.now();
		if (!(await replace(index, { path: target.path, content }))) {
			throw new Error(`${label}: replacement was not available`);
		}
		durations.push(performance.now() - started);
		await new Promise((resolve) => setImmediate(resolve));
		blocks.push(maxBlockMs);
		const resident = estimateWordIndexResidentBytes?.(index) ?? 0;
		if (resident > peakResidentBytes) peakResidentBytes = resident;
	}

	const wallNs = Number(process.hrtime.bigint() - wallStart);
	const after = captureDisturbanceSnapshot();
	running = false;
	await new Promise((resolve) => setImmediate(resolve));

	const mean = (vals) =>
		vals.reduce((sum, v) => sum + v, 0) / Math.max(1, vals.length);
	const summarize = (vals) => {
		const sorted = [...vals].sort((a, b) => a - b);
		return {
			mean: mean(vals),
			p50: nearestRankQuantile(sorted, 0.5),
			p95: nearestRankQuantile(sorted, 0.95),
			max: sorted[sorted.length - 1],
		};
	};

	return {
		label,
		index,
		durations,
		blocks,
		latencyMeanMs: mean(durations),
		blockMeanMs: mean(blocks),
		latency: summarize(durations),
		block: summarize(blocks),
		wallNs,
		recompactions: recompactionCount(),
		peakResidentBytes,
		disturbance: diffDisturbance(before, after),
	};
}

async function runPostTimingCpuProfile(docs, targets, deps, replace, log) {
	const session = new inspector.Session();
	session.connect();
	const post = (method, params = {}) =>
		new Promise((resolve, reject) => {
			session.post(method, params, (error, result) =>
				error ? reject(error) : resolve(result),
			);
		});
	let profile;
	try {
		await post("Profiler.enable");
		await post("Profiler.start");
		await runSingleEditPass(
			"cooperative-profile",
			replace,
			docs,
			targets,
			deps,
		);
		({ profile } = await post("Profiler.stop"));
	} finally {
		session.disconnect();
	}

	const samples = profile.samples ?? [];
	const nodes = new Map((profile.nodes ?? []).map((node) => [node.id, node]));
	const parents = new Map();
	for (const node of nodes.values()) {
		for (const childId of node.children ?? []) parents.set(childId, node.id);
	}
	const normalizerSamples = samples.filter((sample) => {
		let nodeId = sample;
		while (nodeId !== undefined) {
			const node = nodes.get(nodeId);
			if (!node) break;
			if (node.callFrame?.functionName === "normalizeEphemeralMapKey")
				return true;
			nodeId = parents.get(nodeId);
		}
		return false;
	}).length;
	log(
		`\n[profile] normalizeEphemeralMapKey: ${((100 * normalizerSamples) / Math.max(1, samples.length)).toFixed(3)}% of ${samples.length} samples`,
	);
	const selfByFrame = new Map();
	for (const sample of samples) {
		const node = nodes.get(sample);
		if (!node) continue;
		const frame = node.callFrame ?? {};
		const where = `${frame.functionName || "(anonymous)"} ${path.basename(frame.url || "")}:${(frame.lineNumber ?? -1) + 1}`;
		selfByFrame.set(where, (selfByFrame.get(where) ?? 0) + 1);
	}
	log(
		"[profile] top self-time frames (separate post-timing cooperative pass):",
	);
	for (const [where, count] of [...selfByFrame]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 12)) {
		log(
			`  ${((100 * count) / Math.max(1, samples.length)).toFixed(1).padStart(5)}%  ${where}`,
		);
	}
}

function buildWordIndexHashes(repoRoot) {
	const tsSource = path.join(repoRoot, "clients/word-index.ts");
	const jsBinary = path.join(repoRoot, "clients/word-index.js");
	const sourceFiles = [
		"scripts/bench-word-index-replacement.mjs",
		"scripts/lib/aa-bench.mjs",
		...(fs.existsSync(tsSource)
			? ["clients/word-index.ts"]
			: ["clients/word-index.js"]),
	];
	const binaryFiles = [
		"scripts/bench-word-index-replacement.mjs",
		"scripts/lib/aa-bench.mjs",
		...(fs.existsSync(jsBinary)
			? ["clients/word-index.js"]
			: ["clients/word-index.ts"]),
	];
	return {
		source_sha256: sha256Files(sourceFiles, repoRoot),
		binary_sha256: sha256Files(binaryFiles, repoRoot),
		flags: "node-esm-v8",
	};
}

/** Run rotated A/B/AA word-index replacement bench and return `bench-report-v1`. */
export async function runWordIndexBench(opts, io = {}) {
	const log = io.log ?? ((line) => process.stdout.write(`${line}\n`));
	const repoRoot = io.repoRoot ?? REPO_ROOT;
	const loaded = io.deps ?? (await loadWordIndexDeps(repoRoot));
	const {
		buildWordIndex,
		collectWordIndexDocs,
		countWordIndexPostingEntries,
		searchWordIndex,
		serializeWordIndex,
		updateWordIndexDocument,
		updateWordIndexDocumentForEdit,
		estimateWordIndexResidentBytes,
	} = loaded.wordIndexMod;
	const { getDegradationSummary, resetDegradationLedger } = loaded.ledgerMod;

	const recompactionCount = () =>
		getDegradationSummary().find(
			(group) => group.kind === "word-index-arena-recompact",
		)?.count ?? 0;

	const docs = await collectWordIndexDocs(opts.corpus);
	if (!io.allowSmallCorpus && docs.length < 500) {
		throw new Error(
			`corpus ${opts.corpus} yielded only ${docs.length} documents; pass --corpus <larger tree>`,
		);
	}
	const sizeOf = (doc) => Buffer.byteLength(doc.content, "utf8");
	const targets = [...docs]
		.sort(
			(a, b) =>
				Math.abs(sizeOf(a) - opts.targetBytes) -
				Math.abs(sizeOf(b) - opts.targetBytes),
		)
		.slice(0, opts.edits);
	if (targets.length === 0) {
		throw new Error("no target documents available for word-index benchmark");
	}

	const probe = buildWordIndex(docs);
	log(`corpus root: ${opts.corpus}`);
	log(`corpus documents: ${docs.length}`);
	log(`posting entries: ${countWordIndexPostingEntries(probe)}`);
	log(`distinct tokens: ${probe.postings.size}`);
	log(
		`fresh-build resident: ${((estimateWordIndexResidentBytes?.(probe) ?? 0) / (1024 * 1024)).toFixed(1)} MB`,
	);
	log(`edits: ${targets.length}`);
	log(
		`target bytes: mean ${Math.round(targets.reduce((sum, doc) => sum + sizeOf(doc), 0) / targets.length)}, min ${Math.min(...targets.map(sizeOf))}, max ${Math.max(...targets.map(sizeOf))}`,
	);

	const buildInfo = buildWordIndexHashes(repoRoot);
	const slotId = `target_${opts.targetBytes}b`;
	const slots = [
		{
			slot_id: slotId,
			edits: targets.length,
			targetBytes: opts.targetBytes,
		},
	];
	const armsOrder = ["baseline", "baseline_aa", "cooperative"];
	const runDeps = {
		buildWordIndex,
		estimateWordIndexResidentBytes,
		resetDegradationLedger,
		recompactionCount,
	};
	const armRunners = {
		baseline: (index, doc) => updateWordIndexDocument(index, doc),
		baseline_aa: (index, doc) => updateWordIndexDocument(index, doc),
		cooperative: (index, doc) => updateWordIndexDocumentForEdit(index, doc),
	};

	const executePass =
		io.executeArmPass ??
		((arm) => runSingleEditPass(arm, armRunners[arm], docs, targets, runDeps));

	const measured = await runRotatedInterleaved({
		arms: armsOrder,
		slots,
		reps: opts.reps,
		warmupReps: opts.warmupReps,
		runMeasurement: async ({ arm, slot, rep, warmup }) => {
			const res = await executePass(arm, slot, rep, warmup);
			const { index, ...metrics } = res;
			if (!warmup) {
				metrics.serHash = sha256Hex(JSON.stringify(serializeWordIndex(index)));
				metrics.rankHash = sha256Hex(
					JSON.stringify(ranked(index, searchWordIndex)),
				);
				const scalar =
					opts.metric === "latency_ms"
						? metrics.latencyMeanMs
						: metrics.blockMeanMs;
				if (opts.emitBenchRecords) {
					log(
						formatBenchRecord({
							arm,
							slotId: slot.slot_id,
							rep,
							mode: "real",
							primaryMetric: opts.metric,
							higherIsBetter: false,
							rawValue: scalar,
							wallNs: metrics.wallNs,
							binarySha256: buildInfo.binary_sha256,
							disturbance: metrics.disturbance,
						}),
					);
				}
			}
			return metrics;
		},
	});

	const baseReps = measured.get("baseline").get(slotId) ?? [];
	const refSerHash = baseReps[0]?.serHash;
	const refRankHash = baseReps[0]?.rankHash;
	let identicalIndex = Boolean(refSerHash);
	let identicalRanking = Boolean(refRankHash);
	const armParityByName = {};
	for (const armName of armsOrder) {
		const reps = measured.get(armName).get(slotId) ?? [];
		let armMatched = Boolean(refSerHash && refRankHash) && reps.length > 0;
		for (const r of reps) {
			if (r.serHash !== refSerHash) {
				identicalIndex = false;
				armMatched = false;
			}
			if (r.rankHash !== refRankHash) {
				identicalRanking = false;
				armMatched = false;
			}
		}
		armParityByName[armName] = armMatched;
	}
	const parityPassed = identicalIndex && identicalRanking;

	const armResults = {};
	for (const armName of armsOrder) {
		const reps = measured.get(armName).get(slotId) ?? [];
		const rawValues = reps.map((r) =>
			opts.metric === "latency_ms" ? r.latencyMeanMs : r.blockMeanMs,
		);
		const hdrSamples = reps.flatMap((r) =>
			opts.metric === "latency_ms" ? r.durations : r.blocks,
		);
		const summary = summarizeSamples({
			primaryMetric: opts.metric,
			higherIsBetter: false,
			rawValues,
			pairedDifferential: false,
			hdrSamples,
		});
		armResults[armName] = {
			build: { ...buildInfo },
			parity: {
				passed: armParityByName[armName],
				oracle: "serialized-index-and-bm25-exact",
				alloc_bytes: null,
			},
			slots: [
				{
					slot_id: slotId,
					params: {
						edits: targets.length,
						target_bytes: opts.targetBytes,
					},
					samples: summary.samples,
					stats: summary.stats,
					pmu: defaultSlotPmu(),
					disturbance: aggregateSlotDisturbance(reps.map((r) => r.disturbance)),
				},
			],
		};

		const lastRun = reps[reps.length - 1];
		const row = (name, s) =>
			`${name}: mean ${s.mean.toFixed(1)} ms, p50 ${s.p50.toFixed(1)} ms, p95 ${s.p95.toFixed(1)} ms, max ${s.max.toFixed(1)} ms`;
		log(row(`${armName} latency per edit (last rep)`, lastRun.latency));
		log(row(`${armName} sync block per edit (last rep)`, lastRun.block));
		log(
			`${armName} (${opts.metric}, R=${opts.reps}): median ${summary.stats.median.toFixed(3)} ms, iqr ${summary.stats.iqr.toFixed(3)} ms, recompactions ${lastRun.recompactions}, peak resident ${(lastRun.peakResidentBytes / (1024 * 1024)).toFixed(1)} MB`,
		);
	}

	log(`serialized index identical: ${identicalIndex}`);
	log(
		`BM25 output identical over ${QUERIES.length} queries: ${identicalRanking}`,
	);

	if (opts.profile) {
		await runPostTimingCpuProfile(
			docs,
			targets,
			runDeps,
			armRunners.cooperative,
			log,
		);
	}

	const provenance = collectProvenance({
		repoRoot,
		adapter: "node-word-index-replacement",
		mode: parityPassed ? "live" : "failed",
	});
	const preflight = collectPreflight();
	const compactUtc = provenance.timestamp_utc
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "Z");
	const report = buildBenchReportV1({
		runId: `${compactUtc}-word-index-replacement`,
		provenance,
		preflight,
		reps: opts.reps,
		regime: "stochastic_wall_r5",
		pairedDifferential: false,
		cacheState: "warm",
		arms: armResults,
	});

	const aaComp = report.comparisons_vs_baseline.baseline_aa;
	const coopComp = report.comparisons_vs_baseline.cooperative;
	log(
		`A/A floor: ${aaComp.aa_noise_floor_pct.toFixed(2)}% (${aaComp.verdict}) | cooperative delta: ${coopComp.aggregate_pct_delta.toFixed(2)}%, p=${coopComp.mann_whitney_p?.toFixed(4) ?? "n/a"}, cliff=${coopComp.cliffs_delta.toFixed(3)}, verdict=${coopComp.verdict}`,
	);

	return { report, parityPassed };
}

/** CLI entry point for `bench-word-index-replacement.mjs`. */
export async function main(argv = process.argv.slice(2), io = {}) {
	const log = io.log ?? ((line) => process.stdout.write(`${line}\n`));
	const errLog = io.errLog ?? ((line) => process.stderr.write(`${line}\n`));
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (error) {
		errLog(
			`bench-word-index-replacement: ${error instanceof Error ? error.message : String(error)}`,
		);
		errLog(USAGE);
		return 2;
	}
	if (opts.help) {
		log(USAGE);
		return 0;
	}

	const { report, parityPassed } = await runWordIndexBench(opts, io);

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

	if (!parityPassed) return 1;
	if (opts.gate && hasGateFailure(report)) return 1;
	return 0;
}

if (isMainModule(import.meta.url)) {
	try {
		process.exitCode = await main();
	} catch (error) {
		process.stderr.write(
			`bench-word-index-replacement: failed: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	}
}
