import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	main,
	parseArgs,
} from "../../scripts/bench-word-index-replacement.mjs";
import {
	BENCH_RECORD_PREFIX,
	BENCH_REPORT_SCHEMA,
} from "../../scripts/lib/aa-bench.mjs";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function syntheticDeps(options: {
	breakParity?: boolean;
	breakParityOnRep?: number;
	cooperativeBlockSeries: number[];
	baselineBlockSeries: number[];
	aaBlockSeries: number[];
}) {
	const docs = Array.from({ length: 12 }, (_, idx) => ({
		path: `src/file-${idx}.ts`,
		content: `export const token_${idx} = ${idx};\n`.repeat(20),
	}));
	const armCursor = {
		baseline: 0,
		baseline_aa: 0,
		cooperative: 0,
	};
	const wordIndexMod = {
		collectWordIndexDocs: async () => docs,
		buildWordIndex: () => ({ postings: new Map([["token", [1]]]) }),
		countWordIndexPostingEntries: () => 12,
		estimateWordIndexResidentBytes: () => 1024 * 1024,
		searchWordIndex: (_idx: unknown, query: string) => [
			{ file: "src/file-0.ts", score: 1.5, hits: 1, lines: [1], query },
		],
		serializeWordIndex: (idx: { tag?: string; rep?: number }) => {
			const diverged =
				(options.breakParity && idx.tag === "cooperative") ||
				(options.breakParityOnRep !== undefined &&
					idx.tag === "cooperative" &&
					idx.rep === options.breakParityOnRep);
			return diverged
				? { version: 1, entries: ["diverged"] }
				: { version: 1, entries: ["identical"] };
		},
		updateWordIndexDocument: async () => true,
		updateWordIndexDocumentForEdit: async () => true,
	};
	const ledgerMod = {
		getDegradationSummary: () => [],
		resetDegradationLedger: () => {},
	};

	const executeArmPass = async (arm: string, _slot: unknown, rep: number) => {
		const seriesMap: Record<string, number[]> = {
			baseline: options.baselineBlockSeries,
			baseline_aa: options.aaBlockSeries,
			cooperative: options.cooperativeBlockSeries,
		};
		const cursor = armCursor[arm as keyof typeof armCursor]++;
		const blockVal = seriesMap[arm][cursor % seriesMap[arm].length];
		return {
			label: arm,
			index: { tag: arm, rep },
			durations: [blockVal + 1, blockVal + 1.1],
			blocks: [blockVal, blockVal],
			latencyMeanMs: blockVal + 1.05,
			blockMeanMs: blockVal,
			latency: {
				mean: blockVal + 1.05,
				p50: blockVal + 1,
				p95: blockVal + 1.1,
				max: blockVal + 1.1,
			},
			block: { mean: blockVal, p50: blockVal, p95: blockVal, max: blockVal },
			wallNs: Math.round(blockVal * 1e6),
			recompactions: 0,
			peakResidentBytes: 1024 * 1024,
			disturbance: {
				minor_faults: 0,
				major_faults: 0,
				voluntary_ctx: 1,
				involuntary_ctx: 0,
				migrated: null,
				vm_hwm_kb: 2048,
			},
		};
	};

	return { wordIndexMod, ledgerMod, executeArmPass };
}

describe("bench-word-index-replacement (G-01/T14 rotated A/B/AA + parity)", () => {
	it("validates CLI arguments and rejects invalid reps or metric", () => {
		expect(() => parseArgs(["--reps", "4"])).toThrow(/reps/);
		expect(() => parseArgs(["--metric", "unknown"])).toThrow(/metric/);
		expect(() => parseArgs(["--unknown"])).toThrow(/unknown argument/);
		const parsed = parseArgs([
			"--edits",
			"10",
			"--reps",
			"5",
			"--profile",
			"--emit-bench-records",
			"--gate",
		]);
		expect(parsed.edits).toBe(10);
		expect(parsed.reps).toBe(5);
		expect(parsed.profile).toBe(true);
		expect(parsed.emitBenchRecords).toBe(true);
		expect(parsed.gate).toBe(true);
	});

	it("emits BENCH_RECORD= lines and PASS_SIGNIFICANT_IMPROVEMENT when cooperative reduces sync_block_ms", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-word-idx-"));
		tempDirs.push(dir);
		const outFile = join(dir, "word-index-pass.json");
		const { wordIndexMod, ledgerMod, executeArmPass } = syntheticDeps({
			baselineBlockSeries: [40.0, 40.4, 39.8, 40.2, 40.1],
			aaBlockSeries: [40.1, 40.2, 39.9, 40.0, 40.3],
			cooperativeBlockSeries: [4.0, 4.2, 3.9, 4.1, 4.0],
		});

		const lines: string[] = [];
		const code = await main(
			[
				"--edits",
				"5",
				"--reps",
				"5",
				"--warmup-reps",
				"0",
				"--emit-bench-records",
				"--out",
				outFile,
				"--gate",
			],
			{
				log: (l) => lines.push(l),
				errLog: () => {},
				allowSmallCorpus: true,
				deps: { wordIndexMod, ledgerMod },
				executeArmPass,
			},
		);

		expect(code).toBe(0);
		const records = lines.filter((l) => l.startsWith(BENCH_RECORD_PREFIX));
		// 3 arms * 1 slot * 5 reps = 15 BENCH_RECORD lines
		expect(records).toHaveLength(15);
		const report = JSON.parse(readFileSync(outFile, "utf8"));
		expect(report.schema).toBe(BENCH_REPORT_SCHEMA);
		expect(report.provenance.mode).toBe("live");
		expect(report.arms.baseline_aa.build.source_sha256).toBe(
			report.arms.baseline.build.source_sha256,
		);
		expect(report.comparisons_vs_baseline.baseline_aa?.verdict).toBe(
			"PASS_AA_ANCHOR",
		);
		expect(report.comparisons_vs_baseline.cooperative?.verdict).toBe(
			"PASS_SIGNIFICANT_IMPROVEMENT",
		);
	});

	it("fails closed with exit 1 under --gate when cooperative falls within A/A noise floor", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-word-idx-noise-"));
		tempDirs.push(dir);
		const outFile = join(dir, "word-index-noise.json");
		const { wordIndexMod, ledgerMod, executeArmPass } = syntheticDeps({
			baselineBlockSeries: [20.0, 21.0, 19.5, 20.5, 20.2],
			aaBlockSeries: [20.4, 20.6, 19.8, 20.1, 20.7],
			cooperativeBlockSeries: [20.1, 20.5, 19.9, 20.3, 20.4],
		});

		const code = await main(
			[
				"--edits",
				"5",
				"--reps",
				"5",
				"--warmup-reps",
				"0",
				"--out",
				outFile,
				"--gate",
			],
			{
				log: () => {},
				errLog: () => {},
				allowSmallCorpus: true,
				deps: { wordIndexMod, ledgerMod },
				executeArmPass,
			},
		);
		expect(code).toBe(1);
		const report = JSON.parse(readFileSync(outFile, "utf8"));
		expect(report.comparisons_vs_baseline.cooperative?.verdict).toBe(
			"INCONCLUSIVE_WITHIN_AA_FLOOR",
		);
	});

	it("fails closed with provenance.mode=failed and exit 1 when index parity breaks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-word-idx-parity-"));
		tempDirs.push(dir);
		const outFile = join(dir, "word-index-parity.json");
		const { wordIndexMod, ledgerMod, executeArmPass } = syntheticDeps({
			breakParity: true,
			baselineBlockSeries: [40.0, 40.4, 39.8, 40.2, 40.1],
			aaBlockSeries: [40.1, 40.2, 39.9, 40.0, 40.3],
			cooperativeBlockSeries: [4.0, 4.2, 3.9, 4.1, 4.0],
		});

		const code = await main(
			["--edits", "5", "--reps", "5", "--warmup-reps", "0", "--out", outFile],
			{
				log: () => {},
				errLog: () => {},
				allowSmallCorpus: true,
				deps: { wordIndexMod, ledgerMod },
				executeArmPass,
			},
		);
		expect(code).toBe(1);
		const report = JSON.parse(readFileSync(outFile, "utf8"));
		expect(report.provenance.mode).toBe("failed");
		expect(report.arms.baseline.parity.passed).toBe(true);
		expect(report.arms.cooperative.parity.passed).toBe(false);
		expect(report.comparisons_vs_baseline.baseline_aa?.verdict).toBe(
			"FAIL_AA_DRIFT",
		);
		expect(report.comparisons_vs_baseline.cooperative?.verdict).toBe(
			"FAIL_PARITY",
		);
	});

	it("catches parity divergence on an intermediate rep (not just the final rep)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-word-idx-rep0-parity-"));
		tempDirs.push(dir);
		const outFile = join(dir, "word-index-rep0-parity.json");
		const { wordIndexMod, ledgerMod, executeArmPass } = syntheticDeps({
			breakParityOnRep: 0,
			baselineBlockSeries: [40.0, 40.4, 39.8, 40.2, 40.1],
			aaBlockSeries: [40.1, 40.2, 39.9, 40.0, 40.3],
			cooperativeBlockSeries: [4.0, 4.2, 3.9, 4.1, 4.0],
		});

		const code = await main(
			["--edits", "5", "--reps", "5", "--warmup-reps", "0", "--out", outFile],
			{
				log: () => {},
				errLog: () => {},
				allowSmallCorpus: true,
				deps: { wordIndexMod, ledgerMod },
				executeArmPass,
			},
		);
		expect(code).toBe(1);
		const report = JSON.parse(readFileSync(outFile, "utf8"));
		expect(report.provenance.mode).toBe("failed");
		expect(report.arms.cooperative.parity.passed).toBe(false);
		expect(report.comparisons_vs_baseline.cooperative?.verdict).toBe(
			"FAIL_PARITY",
		);
	});
});
