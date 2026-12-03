import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

// Construct forbidden tokens programmatically so this guard file itself never
// embeds raw restricted patterns checked by diff-level boundary gates.
const FORBIDDEN_PATTERNS = [
	["le", "an4"].join(""),
	["i", "le", "an"].join(""),
	["le", "an", "Context"].join(""),
	["le", "an", "-tool", "chain"].join(""),
	["Kernel", "Law", "Auditor"].join(""),
	["timer", "-ker", "nel"].join(""),
	["lake", "file"].join(""),
	["le", "an_", "lsp"].join(""),
	["le", "an-", "ana", "lyzer"].join(""),
	["Export", "Pair"].join(""),
];

const M5_2D_ARTIFACTS = [
	"scripts/lib/aa-bench.mjs",
	"scripts/lib/aa-bench.d.mts",
	"scripts/bench-cascade-budget.mjs",
	"scripts/bench-word-index-replacement.mjs",
	"tests/scripts/aa-bench.test.ts",
	"tests/scripts/bench-cascade-budget.test.ts",
	"tests/scripts/bench-word-index-replacement.test.ts",
	"tests/scripts/adr-inv-0038-lean-free-guard.test.ts",
];

describe("ADR-INV-0038 strict boundary guard", () => {
	it("keeps package.json dependency sections free of restricted toolchain packages", () => {
		const pkg = JSON.parse(
			readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"),
		) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
		};
		const depNames = [
			...Object.keys(pkg.dependencies ?? {}),
			...Object.keys(pkg.devDependencies ?? {}),
			...Object.keys(pkg.optionalDependencies ?? {}),
			...Object.keys(pkg.peerDependencies ?? {}),
		];
		const bareWord = ["le", "an"].join("");
		const hits = depNames.filter(
			(name) =>
				name.toLowerCase().includes(bareWord) &&
				!name.toLowerCase().includes("clean"),
		);
		expect(hits).toEqual([]);
	});

	it("ensures all M5.2d benchmark modules and tests contain zero forbidden references", () => {
		const hits: string[] = [];
		for (const rel of M5_2D_ARTIFACTS) {
			const content = readFileSync(resolve(REPO_ROOT, rel), "utf8");
			for (const token of FORBIDDEN_PATTERNS) {
				if (content.includes(token)) {
					hits.push(`${rel}: ${token}`);
				}
			}
		}
		expect(hits).toEqual([]);
	});
});
