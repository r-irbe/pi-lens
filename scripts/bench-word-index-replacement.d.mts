// Type declarations for scripts/bench-word-index-replacement.mjs (1:1 value exports).
import type { BenchReportV1 } from "./lib/aa-bench.mjs";

export interface WordIndexBenchOptions {
	corpus: string;
	edits: number;
	targetBytes: number;
	reps: number;
	warmupReps: number;
	metric: "sync_block_ms" | "latency_ms";
	profile: boolean;
	emitBenchRecords: boolean;
	out: string | null;
	mdOut: string | null;
	force: boolean;
	gate: boolean;
	help: boolean;
}

export interface WordIndexBenchIo {
	log?: (line: string) => void;
	errLog?: (line: string) => void;
	repoRoot?: string;
	allowSmallCorpus?: boolean;
	deps?: {
		wordIndexMod: Record<string, unknown>;
		ledgerMod: Record<string, unknown>;
	};
	executeArmPass?: (
		arm: string,
		slot: { slot_id: string; edits: number; targetBytes: number },
		rep: number,
		warmup: boolean,
	) => Promise<Record<string, unknown>>;
}

export function parseArgs(argv: readonly string[]): WordIndexBenchOptions;

export function runWordIndexBench(
	opts: WordIndexBenchOptions,
	io?: WordIndexBenchIo,
): Promise<{ report: BenchReportV1; parityPassed: boolean }>;

export function main(
	argv?: readonly string[],
	io?: WordIndexBenchIo,
): Promise<number>;
