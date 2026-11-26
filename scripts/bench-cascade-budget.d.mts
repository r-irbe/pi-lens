// Type declarations for scripts/bench-cascade-budget.mjs (1:1 value exports).
import type { BenchReportV1 } from "./lib/aa-bench.mjs";

export interface CascadeBenchOptions {
	divisorMs: number;
	settleMs: number;
	turnEndGapMs: number;
	quietDrainMs: number;
	trueCostMs: number;
	sweep: boolean;
	reps: number;
	warmupReps: number;
	iters: number;
	emitBenchRecords: boolean;
	out: string | null;
	mdOut: string | null;
	force: boolean;
	gate: boolean;
	help: boolean;
}

export interface CascadeSlotSample {
	realNsPerCall: number;
	twinNsPerCall: number;
	realWallNs: number;
	twinWallNs: number;
	checksum: number;
	twinChecksum: number;
	disturbance: {
		minor_faults: number | null;
		major_faults: number | null;
		voluntary_ctx: number | null;
		involuntary_ctx: number | null;
		migrated: boolean | null;
		vm_hwm_kb?: number | null;
	};
}

export interface CascadeBenchIo {
	log?: (line: string) => void;
	errLog?: (line: string) => void;
	repoRoot?: string;
	measureSlot?: (
		slot: { slot_id: string; baseElapsedMs: number; spanMs: number },
		slotIters: number,
	) => CascadeSlotSample;
}

export function parseArgs(argv: readonly string[]): CascadeBenchOptions;

export function runCascadeBench(
	opts: CascadeBenchOptions,
	io?: CascadeBenchIo,
): Promise<{
	report: BenchReportV1;
	benchRecords: string[];
	checksumsBySlot: Map<string, number>;
	slotIters: number;
}>;

export function main(
	argv?: readonly string[],
	io?: CascadeBenchIo,
): Promise<number>;
