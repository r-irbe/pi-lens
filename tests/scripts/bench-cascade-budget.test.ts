import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main, parseArgs } from "../../scripts/bench-cascade-budget.mjs";
import {
	BENCH_RECORD_PREFIX,
	BENCH_RECORD_SCHEMA,
	BENCH_REPORT_SCHEMA,
} from "../../scripts/lib/aa-bench.mjs";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("bench-cascade-budget (G-01/T14 rotated A/A + paired twin_null)", () => {
	it("validates CLI flags and rejects reps < 5 or unknown options", () => {
		expect(() => parseArgs(["--reps=4"])).toThrow(/reps/);
		expect(() => parseArgs(["--unknown-flag"])).toThrow(/unknown argument/);
		const parsed = parseArgs([
			"--reps=5",
			"--iters=3000",
			"--emit-bench-records",
			"--gate",
			"--out",
			"report.json",
		]);
		expect(parsed.reps).toBe(5);
		expect(parsed.iters).toBe(3000);
		expect(parsed.emitBenchRecords).toBe(true);
		expect(parsed.gate).toBe(true);
		expect(parsed.out).toBe("report.json");
	});

	it("preserves scenario table, emits real+twin_null BENCH_RECORD= lines, and writes valid bench-report-v1", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-cascade-bench-"));
		tempDirs.push(dir);
		const outFile = join(dir, "cascade-report.json");
		const mdFile = join(dir, "cascade-report.md");

		const lines: string[] = [];
		const errLines: string[] = [];
		const exitCode = await main(
			[
				"--reps=5",
				"--warmup-reps=0",
				"--iters=3000",
				"--emit-bench-records",
				"--out",
				outFile,
				"--md-out",
				mdFile,
				"--gate",
			],
			{
				log: (l) => lines.push(l),
				errLog: (l) => errLines.push(l),
			},
		);

		expect(errLines).toEqual([]);
		expect(exitCode).toBe(0);

		const stdout = lines.join("\n");
		expect(stdout).toContain("median cascade (30 ms, nbr=1)");
		expect(stdout).toContain("PASS_AA_ANCHOR");

		const recordLines = lines.filter((l) => l.startsWith(BENCH_RECORD_PREFIX));
		// 2 arms * 3 slots * 5 reps * 2 modes (real + twin_null) = 60 records
		expect(recordLines).toHaveLength(60);
		const parsedRecords = recordLines.map((l) =>
			JSON.parse(l.slice(BENCH_RECORD_PREFIX.length)),
		);
		expect(parsedRecords.every((r) => r.schema === BENCH_RECORD_SCHEMA)).toBe(
			true,
		);
		expect(parsedRecords.some((r) => r.mode === "real")).toBe(true);
		expect(parsedRecords.some((r) => r.mode === "twin_null")).toBe(true);

		const report = JSON.parse(readFileSync(outFile, "utf8"));
		expect(report.schema).toBe(BENCH_REPORT_SCHEMA);
		expect(report.provenance.mode).toBe("live");
		expect(report.execution_policy.schedule).toBe("interleaved-latin-rotated");
		expect(report.execution_policy.paired_differential).toBe(true);
		expect(report.execution_policy.reps).toBe(5);
		expect(report.arms.baseline_aa.build.source_sha256).toBe(
			report.arms.baseline.build.source_sha256,
		);
		expect(report.arms.baseline_aa.build.binary_sha256).toBe(
			report.arms.baseline.build.binary_sha256,
		);
		expect(report.arms.baseline.slots).toHaveLength(3);
		expect(report.arms.baseline.slots[0].stats.min_real).not.toBeNull();
		expect(report.arms.baseline.slots[0].stats.min_twin).not.toBeNull();
		expect(report.comparisons_vs_baseline.baseline_aa?.verdict).toBe(
			"PASS_AA_ANCHOR",
		);
		expect(readFileSync(mdFile, "utf8")).toContain(
			"## 2. Aggregate & A/A Noise-Floor Verdicts",
		);
	});

	it("exits 1 with provenance.mode=failed on checksum parity failure even without --gate", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lens-cascade-parity-"));
		tempDirs.push(dir);
		const outFile = join(dir, "cascade-parity-fail.json");

		let callIdx = 0;
		const exitCode = await main(
			["--reps=5", "--warmup-reps=0", "--iters=300", "--out", outFile],
			{
				log: () => {},
				errLog: () => {},
				measureSlot: () => {
					callIdx++;
					return {
						realNsPerCall: 1000,
						twinNsPerCall: 5,
						realWallNs: 100000,
						twinWallNs: 500,
						checksum: callIdx,
						twinChecksum: 0,
						disturbance: {
							minor_faults: 0,
							major_faults: 0,
							voluntary_ctx: 0,
							involuntary_ctx: 0,
							migrated: null,
							vm_hwm_kb: 1024,
						},
					};
				},
			},
		);
		expect(exitCode).toBe(1);
		const report = JSON.parse(readFileSync(outFile, "utf8"));
		expect(report.provenance.mode).toBe("failed");
		expect(report.arms.baseline.parity.passed).toBe(false);
		expect(report.comparisons_vs_baseline.baseline_aa?.verdict).toBe(
			"FAIL_AA_DRIFT",
		);
	});

	it("returns exit 2 on unknown probe flags for entry-gate cell compliance", async () => {
		const errs: string[] = [];
		const code = await main(["--entry-gate-cell-probe"], {
			log: () => {},
			errLog: (l) => errs.push(l),
		});
		expect(code).toBe(2);
		expect(errs.join("\n")).toContain("usage:");
	});
});
