import { execFile, execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import archivedRuns from "../src/data/archived-ci-runs.json" with {
	type: "json",
};
import type { MetricSeries } from "../src/utils/activity.ts";

// [Intended] リポジトリを作り直した場合、移行前日までの実績だけを別途保存する。
const archives = new Map<string, MetricSeries>(Object.entries(archivedRuns));
export function archivedCiRuns(repo: string): MetricSeries | undefined {
	return archives.get(repo);
}

const isMain = Boolean(
	process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href,
);

const execFileAsync = promisify(execFile);

import { parse as parseYaml } from "yaml";

// [Workaround] pnpm は `pnpm run <script> -- --flag` の `--` を除去せずそのまま渡すため、
// parseArgs が `--` 以降をすべて positional と解釈してしまう。呼び出し側の書式に依存しないよう除去する
const { values: args } = parseArgs({
	args: isMain ? process.argv.slice(2).filter((arg) => arg !== "--") : [],
	options: {
		"dry-run": { type: "boolean", default: false },
		local: { type: "string" },
		output: { type: "string" },
		"author-email": { type: "string", multiple: true },
		"author-name": { type: "string", multiple: true },
		"author-github": { type: "string", multiple: true },
		"no-cache": { type: "boolean", default: false },
	},
});
const isDryRun = args["dry-run"] ?? false;
const noCache = args["no-cache"] ?? false;

export interface RepoConfig {
	repo: string; // "owner/name" or "self"
	alias?: string;
	activityExcludeCommits?: string[];
	/** 件名がいずれかの正規表現に一致するコミットを日次活動から除外する（bot の定期コミットなど） */
	activityExcludeSubjects?: string[];
}
export interface AuthorConfig {
	emails?: string[];
	names?: string[];
	github?: string[];
}
export interface PortalConfig {
	repositories: RepoConfig[];
	author?: AuthorConfig;
	salt?: string;
}

interface LanguageGroup {
	id: string;
	label: string;
	exts: string[];
	color: string;
}

interface LanguageResult {
	id: string;
	label: string;
	value: number;
	color: string;
}

interface MetricsResult {
	addedLines: number;
	deletedLines: number;
	commits: number;
	mergedPRs: number;
	ciRuns: number;
	lastUpdated: string;
	languages: LanguageResult[];
	aiUsage: LanguageResult[];
	aiTokens: number;
	ossPRs?: number;
}

interface SingleRepoMetrics {
	addedLines: number;
	deletedLines: number;
	commits: number;
	mergedPRs: number;
	ciRuns: number;
	/** ciRuns の取得に失敗したか。true のとき ciRuns の 0 は「実際に 0 件」を意味しない */
	ciRunsFailed: boolean;
	extLines: Map<string, number>;
}

interface PerRepoFileData {
	cacheKey: string;
	addedLines: number;
	deletedLines: number;
	commits: number;
	mergedPRs: number;
	ciRuns: number;
	extLines: Record<string, number>;
	collectedAt: string;
}

const LANGUAGE_GROUPS: LanguageGroup[] = [
	{
		id: "TypeScript",
		label: "TypeScript",
		exts: [".ts", ".tsx"],
		color: "#3178c6",
	},
	{
		id: "JavaScript",
		label: "JavaScript",
		exts: [".js", ".jsx", ".mjs", ".cjs"],
		color: "#f1e05a",
	},
	{ id: "Python", label: "Python", exts: [".py"], color: "#3572A5" },
	{ id: "Java", label: "Java", exts: [".java"], color: "#b07219" },
	{ id: "Kotlin", label: "Kotlin", exts: [".kt", ".kts"], color: "#A97BFF" },
	{ id: "Swift", label: "Swift", exts: [".swift"], color: "#F05138" },
	{ id: "Go", label: "Go", exts: [".go"], color: "#00ADD8" },
	{ id: "Rust", label: "Rust", exts: [".rs"], color: "#dea584" },
	{ id: "C", label: "C", exts: [".c", ".h"], color: "#555555" },
	{
		id: "C++",
		label: "C++",
		exts: [".cpp", ".cc", ".cxx", ".hpp", ".hh"],
		color: "#f34b7d",
	},
	{ id: "C#", label: "C#", exts: [".cs"], color: "#178600" },
	{ id: "Ruby", label: "Ruby", exts: [".rb"], color: "#701516" },
	{ id: "PHP", label: "PHP", exts: [".php"], color: "#4F5D95" },
	{ id: "Dart", label: "Dart", exts: [".dart"], color: "#00B4AB" },
	{ id: "Scala", label: "Scala", exts: [".scala"], color: "#c22d40" },
	{
		id: "Shell",
		label: "Shell",
		exts: [".sh", ".bash", ".zsh"],
		color: "#89e051",
	},
	{ id: "Lua", label: "Lua", exts: [".lua"], color: "#000080" },
	{ id: "R", label: "R", exts: [".r", ".R"], color: "#198CE7" },
	{ id: "Haskell", label: "Haskell", exts: [".hs"], color: "#5e5086" },
	{ id: "Elixir", label: "Elixir", exts: [".ex", ".exs"], color: "#6e4a7e" },
	{
		id: "Clojure",
		label: "Clojure",
		exts: [".clj", ".cljs", ".cljc"],
		color: "#db5855",
	},
	{ id: "Zig", label: "Zig", exts: [".zig"], color: "#ec915c" },
	{ id: "Nim", label: "Nim", exts: [".nim"], color: "#ffc200" },
	{ id: "OCaml", label: "OCaml", exts: [".ml", ".mli"], color: "#3be133" },
	{ id: "F#", label: "F#", exts: [".fs", ".fsi", ".fsx"], color: "#b845fc" },
	{ id: "Julia", label: "Julia", exts: [".jl"], color: "#a270ba" },
	{ id: "Perl", label: "Perl", exts: [".pl", ".pm"], color: "#0298c3" },
	{ id: "Erlang", label: "Erlang", exts: [".erl"], color: "#B83998" },
	{ id: "Astro", label: "Astro", exts: [".astro"], color: "#ff5a03" },
	{ id: "Vue", label: "Vue", exts: [".vue"], color: "#41b883" },
	{ id: "Svelte", label: "Svelte", exts: [".svelte"], color: "#ff3e00" },
];

/** ソースコードとしてカウントする拡張子（画像・lock・バイナリを除外） */
export const SOURCE_EXTS = new Set(LANGUAGE_GROUPS.flatMap((g) => g.exts));

/** git log / git blame の stdout 上限（大規模リポジトリでのバッファ超過を防ぐ） */
const GIT_OUTPUT_MAX_BUFFER = 64 * 1024 * 1024;

const REPO_DATA_DIR = resolve(process.cwd(), "src/data/repositories");

export function loadConfig(): PortalConfig {
	const defaultConfig: PortalConfig = { repositories: [{ repo: "self" }] };

	let rawYaml: string | undefined;

	if (process.env.PORTAL_CONFIG !== undefined) {
		if (process.env.PORTAL_CONFIG.trim() === "") {
			console.error(
				"Error: PORTAL_CONFIG が空文字です。有効な YAML を設定してください",
			);
			process.exit(1);
		}
		rawYaml = process.env.PORTAL_CONFIG;
		console.error("Config: PORTAL_CONFIG 環境変数から読み込み");
	} else {
		const localPath = resolve(process.cwd(), ".portal.yaml");
		if (existsSync(localPath)) {
			const content = readFileSync(localPath, "utf-8");
			if (content.trim() === "") {
				console.error(
					"Error: .portal.yaml が空ファイルです。有効な YAML を記述してください",
				);
				process.exit(1);
			}
			rawYaml = content;
			console.error("Config: .portal.yaml から読み込み");
		}
	}

	if (rawYaml === undefined) {
		console.error("Config: 設定なし → self のみ（フォールバック）");
		return defaultConfig;
	}

	let parsed: unknown;
	try {
		parsed = parseYaml(rawYaml);
	} catch {
		console.error("Error: YAML パース失敗");
		process.exit(1);
	}

	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!("repositories" in parsed) ||
		!Array.isArray((parsed as { repositories: unknown }).repositories)
	) {
		console.error('Error: 設定に "repositories" 配列が必要です');
		process.exit(1);
	}

	const repos = (parsed as { repositories: unknown[] }).repositories;
	if (repos.length === 0) {
		console.error("Error: repositories には最低1件のエントリが必要です");
		process.exit(1);
	}
	for (let index = 0; index < repos.length; index++) {
		const item = repos[index];
		if (typeof item !== "object" || item === null || !("repo" in item)) {
			console.error(`Error: repositories[${index}] に "repo" が必要です`);
			process.exit(1);
		}
		const repoVal = (item as { repo: unknown }).repo;
		if (typeof repoVal !== "string") {
			console.error(
				`Error: repositories[${index}] の "repo" は文字列である必要があります`,
			);
			process.exit(1);
		}
		if (
			repoVal !== "self" &&
			!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(repoVal)
		) {
			console.error(
				`Error: repositories[${index}] の "repo" は "self" または "owner/name" の形式にしてください`,
			);
			process.exit(1);
		}
		if (
			"activityExcludeCommits" in item &&
			(!Array.isArray(item.activityExcludeCommits) ||
				item.activityExcludeCommits.some(
					(hash: unknown) =>
						typeof hash !== "string" || !/^[0-9a-f]{40}$/.test(hash),
				))
		) {
			throw new Error(
				"activityExcludeCommits には完全なコミットSHAの配列が必要です",
			);
		}
		if (
			"activityExcludeSubjects" in item &&
			(!Array.isArray(item.activityExcludeSubjects) ||
				item.activityExcludeSubjects.some((pattern: unknown) => {
					if (typeof pattern !== "string" || pattern === "") return true;
					try {
						new RegExp(pattern);
						return false;
					} catch {
						return true;
					}
				}))
		) {
			throw new Error(
				"activityExcludeSubjects には正規表現文字列の配列が必要です",
			);
		}
		if ("alias" in item) {
			const aliasVal = (item as { alias: unknown }).alias;
			if (typeof aliasVal !== "string") {
				console.error(
					`Error: repositories[${index}] の "alias" は文字列である必要があります`,
				);
				process.exit(1);
			}
		}
	}

	const parsedConfig = parsed as PortalConfig;

	if ("author" in parsedConfig && parsedConfig.author !== undefined) {
		const author = parsedConfig.author;
		if (typeof author !== "object" || author === null) {
			console.error('Error: "author" はオブジェクトである必要があります');
			process.exit(1);
		}
		if ("emails" in author && author.emails !== undefined) {
			if (
				!Array.isArray(author.emails) ||
				author.emails.some((e) => typeof e !== "string")
			) {
				console.error(
					'Error: "author.emails" は文字列の配列である必要があります',
				);
				process.exit(1);
			}
		}
		if ("names" in author && author.names !== undefined) {
			if (
				!Array.isArray(author.names) ||
				author.names.some((n) => typeof n !== "string")
			) {
				console.error(
					'Error: "author.names" は文字列の配列である必要があります',
				);
				process.exit(1);
			}
		}
		if ("github" in author && author.github !== undefined) {
			const gh = (author as { github: unknown }).github;
			if (typeof gh === "string") {
				(author as { github: unknown }).github = [gh];
			} else if (
				!Array.isArray(gh) ||
				(gh as unknown[]).some((g) => typeof g !== "string")
			) {
				console.error(
					'Error: "author.github" は文字列または文字列の配列である必要があります',
				);
				process.exit(1);
			}
		}
	}

	if ("salt" in parsedConfig && parsedConfig.salt !== undefined) {
		if (typeof parsedConfig.salt !== "string") {
			console.error('Error: "salt" は文字列である必要があります');
			process.exit(1);
		}
	}

	return parsedConfig;
}

export function repoToFilePath(config: RepoConfig): string {
	const name = config.alias ?? config.repo;
	const segments = name.split("/");
	const sanitized = segments.map((s) => {
		const cleaned = s.replace(/[^a-zA-Z0-9._-]/g, "_");
		if (cleaned === "" || cleaned === "." || cleaned === "..") {
			throw new Error(`Invalid repository path segment: ${s}`);
		}
		return cleaned;
	});
	const last = sanitized[sanitized.length - 1];
	const dirs = sanitized.slice(0, -1);
	const output = resolve(REPO_DATA_DIR, ...dirs, `${last}.json`);
	const rel = relative(REPO_DATA_DIR, output);
	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Resolved path escapes REPO_DATA_DIR: ${output}`);
	}
	return output;
}

async function getMainCommitHash(config: RepoConfig): Promise<string> {
	try {
		if (config.repo === "self") {
			const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
				encoding: "utf-8",
				cwd: process.cwd(),
			});
			return stdout.trim();
		} else {
			const { stdout: branch } = await execFileAsync(
				"gh",
				["api", `repos/${config.repo}`, "--jq", ".default_branch"],
				{ encoding: "utf-8" },
			);
			const { stdout } = await execFileAsync(
				"gh",
				[
					"api",
					`repos/${config.repo}/commits/${branch.trim()}`,
					"--jq",
					".sha",
				],
				{ encoding: "utf-8" },
			);
			return stdout.trim();
		}
	} catch (err) {
		console.warn(
			`[${config.alias ?? config.repo}] Warning: main commit hash の取得に失敗しました。cacheKey を空として扱います: ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
		return "";
	}
}

function hmacHash(value: string, salt: string): string {
	return createHmac("sha256", salt).update(value).digest("hex");
}

/** 既存の per-repo ファイルから ciRuns を読む。ファイルが無い・壊れている場合は null */
function readExistingCiRuns(filePath: string): number | null {
	if (!existsSync(filePath)) return null;
	try {
		const raw = JSON.parse(readFileSync(filePath, "utf-8")) as Record<
			string,
			unknown
		>;
		return typeof raw.ciRuns === "number" ? raw.ciRuns : null;
	} catch {
		return null;
	}
}

function readAllPerRepoFiles(): SingleRepoMetrics[] {
	if (!existsSync(REPO_DATA_DIR)) return [];

	const results: SingleRepoMetrics[] = [];

	function walk(dir: string): void {
		const entries = readdirSync(dir, { withFileTypes: true });
		for (const entry of entries) {
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(fullPath);
			} else if (entry.isFile() && entry.name.endsWith(".json")) {
				try {
					const raw = JSON.parse(readFileSync(fullPath, "utf-8")) as Record<
						string,
						unknown
					>;
					if (
						typeof raw.addedLines !== "number" ||
						typeof raw.deletedLines !== "number" ||
						typeof raw.commits !== "number" ||
						typeof raw.mergedPRs !== "number" ||
						typeof raw.ciRuns !== "number"
					) {
						console.error(
							`Warning: ${fullPath} は必須フィールドが不足しています。スキップします`,
						);
						continue;
					}
					const extLines = new Map<string, number>();
					if (raw.extLines !== null && typeof raw.extLines === "object") {
						for (const [k, v] of Object.entries(
							raw.extLines as Record<string, unknown>,
						)) {
							if (typeof v === "number") extLines.set(k, v);
						}
					}
					results.push({
						addedLines: raw.addedLines,
						deletedLines: raw.deletedLines,
						commits: raw.commits,
						mergedPRs: raw.mergedPRs,
						ciRuns: raw.ciRuns,
						ciRunsFailed: false,
						extLines,
					});
				} catch {
					console.error(
						`Warning: ${fullPath} のパースに失敗しました。スキップします`,
					);
				}
			}
		}
	}

	walk(REPO_DATA_DIR);
	return results;
}

export function getExcludedPatterns(repoDir: string): string[] {
	const gitattributesPath = resolve(repoDir, ".gitattributes");
	if (!existsSync(gitattributesPath)) return [];
	const content = readFileSync(gitattributesPath, "utf-8");
	const patterns: string[] = [];
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const attrs = trimmed.split(/\s+/).slice(1);
		if (
			attrs.some(
				(a) =>
					a === "linguist-generated" ||
					a === "linguist-generated=true" ||
					a === "linguist-vendored" ||
					a === "linguist-vendored=true",
			)
		) {
			const pattern = trimmed.split(/\s+/)[0];
			if (pattern) patterns.push(pattern);
		}
	}
	return patterns;
}

function patternToRegex(pattern: string): RegExp {
	pattern = pattern.replace(/^\//, "");
	const regexStr = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*/g, "DOUBLESTAR")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]")
		.replace(/\/DOUBLESTAR\//g, "/(?:[^/]+/)*")
		.replace(/DOUBLESTAR/g, ".*");
	return new RegExp(`(^|/)${regexStr}($|/)`);
}

export function isExcluded(filePath: string, patterns: string[]): boolean {
	return patterns.some((p) => patternToRegex(p).test(filePath));
}

async function countNumstatLines(
	repoDir: string,
	excludedPatterns: string[],
	author?: AuthorConfig,
): Promise<{
	addedLines: number;
	deletedLines: number;
	extLines: Map<string, number>;
}> {
	const authorFlags = [
		...(author?.emails ?? []).flatMap((e) => ["--author", e]),
		...(author?.names ?? []).flatMap((n) => ["--author", n]),
	];

	try {
		const { stdout } = await execFileAsync(
			"git",
			[
				"log",
				"--numstat",
				"--format=",
				"--no-renames",
				"--fixed-strings",
				...authorFlags,
			],
			{ encoding: "utf-8", cwd: repoDir, maxBuffer: GIT_OUTPUT_MAX_BUFFER },
		);

		let addedLines = 0;
		let deletedLines = 0;
		const extLines = new Map<string, number>();

		for (const line of stdout.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const parts = trimmed.split("\t");
			if (parts.length < 3) continue;
			const [addedStr, deletedStr, filePath] = parts;
			// バイナリファイルはスキップ
			if (addedStr === "-" || deletedStr === "-") continue;
			if (isExcluded(filePath, excludedPatterns)) continue;
			const ext = extname(filePath).toLowerCase();
			if (!SOURCE_EXTS.has(ext)) continue;
			const added = parseInt(addedStr, 10);
			const deleted = parseInt(deletedStr, 10);
			if (Number.isNaN(added) || Number.isNaN(deleted)) continue;
			addedLines += added;
			deletedLines += deleted;
			extLines.set(ext, (extLines.get(ext) ?? 0) + added);
		}

		return { addedLines, deletedLines, extLines };
	} catch (err) {
		console.error(
			`Warning: git log --numstat failed in ${repoDir}: ${err instanceof Error ? err.message : err}`,
		);
		return { addedLines: 0, deletedLines: 0, extLines: new Map() };
	}
}

function hslToHex(h: number, s: number, l: number): string {
	const sn = s / 100;
	const ln = l / 100;
	const a = sn * Math.min(ln, 1 - ln);
	const f = (n: number) => {
		const k = (n + h / 30) % 12;
		const color = ln - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
		return Math.round(255 * color)
			.toString(16)
			.padStart(2, "0");
	};
	return `#${f(0)}${f(8)}${f(4)}`;
}

function distributeColors(count: number): string[] {
	const startHue = 10;
	return Array.from({ length: count }, (_, i) => {
		const hue = (startHue + i * (360 / count)) % 360;
		return hslToHex(hue, 70, 60);
	});
}

function calcLanguages(extLines: Map<string, number>): LanguageResult[] {
	const rawValues = LANGUAGE_GROUPS.map((group) => {
		let lines = 0;
		for (const ext of group.exts) {
			lines += extLines.get(ext) ?? 0;
		}
		return { ...group, lines };
	}).filter((g) => g.lines > 0);

	const matchedTotal = rawValues.reduce((sum, g) => sum + g.lines, 0);
	if (matchedTotal === 0) return [];

	const rawPcts = rawValues.map((g) => (g.lines / matchedTotal) * 100);
	const floors = rawPcts.map(Math.floor);
	const remainder = 100 - floors.reduce((a, b) => a + b, 0);

	rawPcts
		.map((r, i) => ({ index: i, frac: r - Math.floor(r) }))
		.sort((a, b) => b.frac - a.frac)
		.slice(0, remainder)
		.forEach(({ index }) => {
			floors[index]++;
		});

	const sorted = rawValues
		.map((g, i) => ({
			id: g.id,
			label: g.label,
			value: floors[i],
			rawPct: rawPcts[i],
		}))
		.filter((g) => g.value > 0)
		.sort((a, b) => b.rawPct - a.rawPct)
		.slice(0, 10)
		.map(({ id, label, value }) => ({ id, label, value }));

	const colors = distributeColors(sorted.length);
	return sorted.map((g, i) => ({ ...g, color: colors[i] }));
}

export function detectGitHubRepoId(repoDir: string): string | null {
	try {
		const url = execFileSync("git", ["remote", "get-url", "origin"], {
			encoding: "utf-8",
			cwd: repoDir,
		}).trim();
		const match = url.match(
			/github\.com[:/]([a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+?)(?:\.git)?$/,
		);
		return match ? match[1] : null;
	} catch {
		return null;
	}
}

function parseGitHubRepoId(repoId: string): { owner: string; name: string } {
	const [owner, name] = repoId.split("/");
	return { owner, name };
}

function parseGhCount(stdout: string, fieldName: string): number {
	const value = Number.parseInt(stdout.trim(), 10);
	if (!Number.isFinite(value)) {
		throw new Error(`Invalid count for ${fieldName}: "${stdout.trim()}"`);
	}
	return value;
}

async function getMergedPrTotalCount(repoId: string): Promise<number> {
	const { owner, name } = parseGitHubRepoId(repoId);
	const query = `query { repository(owner:"${owner}", name:"${name}") { pullRequests(states:MERGED) { totalCount } } }`;
	const { stdout } = await execFileAsync(
		"gh",
		[
			"api",
			"graphql",
			"-f",
			`query=${query}`,
			"--jq",
			".data.repository.pullRequests.totalCount",
		],
		{ encoding: "utf-8" },
	);
	return parseGhCount(stdout, "pullRequests.totalCount");
}

async function getMergedPrSearchCount(
	repoId: string,
	authorGithub: string,
): Promise<number> {
	const query = `query { search(query:"repo:${repoId} is:pr is:merged author:${authorGithub}", type:ISSUE) { issueCount } }`;
	const { stdout } = await execFileAsync(
		"gh",
		[
			"api",
			"graphql",
			"-f",
			`query=${query}`,
			"--jq",
			".data.search.issueCount",
		],
		{ encoding: "utf-8" },
	);
	return parseGhCount(stdout, "search.issueCount");
}

async function getMergedPrCountByAuthorFallback(
	repoId: string,
	authorGithubs: string[],
): Promise<number> {
	const { owner, name } = parseGitHubRepoId(repoId);
	const authorLowers = new Set(authorGithubs.map((g) => g.toLowerCase()));
	let count = 0;
	let cursor: string | null = null;

	for (;;) {
		const afterClause = cursor ? `, after:"${cursor}"` : "";
		const query = `query { repository(owner:"${owner}", name:"${name}") { pullRequests(states:MERGED, first:100${afterClause}) { nodes { author { login } } pageInfo { hasNextPage endCursor } } } }`;
		const { stdout } = await execFileAsync(
			"gh",
			[
				"api",
				"graphql",
				"-f",
				`query=${query}`,
				"--jq",
				".data.repository.pullRequests",
			],
			{ encoding: "utf-8" },
		);
		const data = JSON.parse(stdout) as {
			nodes: Array<{ author: { login: string } | null }>;
			pageInfo: { hasNextPage: boolean; endCursor: string | null };
		};
		for (const node of data.nodes) {
			if (node.author && authorLowers.has(node.author.login.toLowerCase())) {
				count++;
			}
		}
		if (!data.pageInfo.hasNextPage) break;
		const nextCursor = data.pageInfo.endCursor;
		if (!nextCursor || nextCursor === cursor) {
			throw new Error("Invalid pagination state: cursor did not advance");
		}
		cursor = nextCursor;
	}

	return count;
}

async function countMergedPrs(
	repoId: string,
	authorGithubs?: string[],
): Promise<number> {
	const uniqueGithubs = [...new Set(authorGithubs ?? [])];
	if (uniqueGithubs.length === 0) {
		return getMergedPrTotalCount(repoId);
	}
	let total = 0;
	for (const authorGithub of uniqueGithubs) {
		const searchCount = await getMergedPrSearchCount(repoId, authorGithub);
		if (searchCount > 0) {
			total += searchCount;
		} else {
			total += await getMergedPrCountByAuthorFallback(repoId, [authorGithub]);
		}
	}
	return total;
}

function loadOssPrCount(): number | undefined {
	const ossPrsPath = resolve(process.cwd(), "src/data/oss_prs/oss_prs.json");
	try {
		const parsed: unknown = JSON.parse(readFileSync(ossPrsPath, "utf-8"));
		if (
			!Array.isArray(parsed) ||
			!parsed.every((item) => typeof item === "string")
		) {
			console.error(
				`Warning: src/data/oss_prs/oss_prs.json の形式が不正です。ossPRs をスキップします`,
			);
			return undefined;
		}
		return parsed.filter((url) => url.trim() !== "").length;
	} catch {
		console.error(
			`Warning: src/data/oss_prs/oss_prs.json の読み込みに失敗しました。ossPRs をスキップします`,
		);
		return undefined;
	}
}

async function collectSingleRepo(
	config: RepoConfig,
	author?: AuthorConfig,
	overrideDir?: string,
): Promise<SingleRepoMetrics> {
	const displayName = config.alias ?? config.repo;
	const isSelf = config.repo === "self";
	let repoDir = process.cwd();
	let tmpDir: string | undefined;
	const cloneArgs = ["--single-branch"];

	if (overrideDir !== undefined) {
		repoDir = overrideDir;
		console.error(`[${displayName}] ローカルディレクトリを使用: ${repoDir}`);
	} else if (!isSelf) {
		tmpDir = mkdtempSync(join(tmpdir(), "collect-metrics-"));
		console.error(`[${displayName}] Cloning into ${tmpDir}...`);
		try {
			execFileSync(
				"gh",
				["repo", "clone", config.repo, tmpDir, "--", ...cloneArgs],
				{
					stdio: config.alias ? "ignore" : "inherit",
				},
			);
		} catch {
			rmSync(tmpDir, { recursive: true, force: true });
			console.error(
				`Error: リポジトリ "${displayName}" が見つかりません。\n` +
					`  - owner/name の形式で指定してください\n` +
					`  - リポジトリへのアクセス権があるか確認してください`,
			);
			process.exit(1);
		}
		repoDir = tmpDir;
	} else {
		console.error(`[${displayName}] カレントディレクトリを使用`);
	}

	let shouldQueryGitHub: boolean;
	let githubRepoId: string | null;
	if (overrideDir !== undefined) {
		githubRepoId = detectGitHubRepoId(repoDir);
		shouldQueryGitHub = githubRepoId !== null;
	} else if (isSelf) {
		githubRepoId = detectGitHubRepoId(repoDir);
		shouldQueryGitHub = githubRepoId !== null;
	} else {
		githubRepoId = config.repo;
		shouldQueryGitHub = true;
	}

	try {
		const excludedPatterns = getExcludedPatterns(repoDir);

		const { addedLines, deletedLines, extLines } = await countNumstatLines(
			repoDir,
			excludedPatterns,
			author,
		);

		const authorFlags = [
			...(author?.emails ?? []).flatMap((e) => ["--author", e]),
			...(author?.names ?? []).flatMap((n) => ["--author", n]),
		];
		const commits = Number(
			execFileSync(
				"git",
				["rev-list", "--count", "--fixed-strings", "HEAD", ...authorFlags],
				{
					encoding: "utf-8",
					cwd: repoDir,
				},
			).trim(),
		);

		let mergedPRs = 0;
		if (shouldQueryGitHub && githubRepoId) {
			try {
				mergedPRs = await countMergedPrs(githubRepoId, author?.github);
			} catch {
				console.error(
					`[${displayName}] Warning: Failed to get merged PRs count`,
				);
			}
		}

		const runAuthors = [...new Set(author?.github ?? [])];
		let ciRuns = 0;
		let ciRunsFailed = false;
		if (shouldQueryGitHub && githubRepoId) {
			// [Intended] `gh run list` は actor でフィルタするとページングが 1000 件で打ち切られ、
			// 1000 件以上あるリポジトリで件数が頭打ちになる。件数は runs API の total_count から取得する。
			// 1 つの run の actor は 1 人なので、actor ごとの total_count は単純合算でよい（重複しない）
			const actors: Array<string | null> =
				runAuthors.length > 0 ? runAuthors : [null];
			try {
				let total = 0;
				for (const actor of actors) {
					const query =
						actor === null
							? "?per_page=1"
							: `?per_page=1&actor=${encodeURIComponent(actor)}`;
					const output = execFileSync(
						"gh",
						[
							"api",
							`repos/${githubRepoId}/actions/runs${query}`,
							"--jq",
							".total_count",
						],
						{ encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
					).trim();
					const parsed = Number.parseInt(output, 10);
					if (!Number.isFinite(parsed)) {
						throw new Error(`Unexpected total_count output: ${output}`);
					}
					total += parsed;
				}
				ciRuns = total;
			} catch (err) {
				const stderr =
					err instanceof Error && "stderr" in err
						? String(
								(err as NodeJS.ErrnoException & { stderr: unknown }).stderr,
							)
						: "";
				if (stderr.includes("HTTP 403") || stderr.includes("HTTP 404")) {
					// [Policy] Actions が無効・権限なしのリポジトリは恒久的に取得できないため 0 件として扱う
					console.error(
						`[${displayName}] Actions の実行数を取得できません（権限なし/Actions 無効）。0 として扱います`,
					);
				} else {
					// [Intended] 一過性の失敗を 0 件として永続化しないよう、呼び出し元に失敗を伝える
					ciRunsFailed = true;
					const detail =
						stderr.trim() || (err instanceof Error ? err.message : String(err));
					console.error(
						`[${displayName}] Warning: Failed to get CI runs count: ${detail}`,
					);
				}
			}
		}

		console.error(
			`[${displayName}] added=${addedLines}, deleted=${deletedLines}, commits=${commits}, PRs=${mergedPRs}, CI=${ciRunsFailed ? "取得失敗" : ciRuns}`,
		);

		return {
			addedLines,
			deletedLines,
			commits,
			mergedPRs,
			ciRuns,
			ciRunsFailed,
			extLines,
		};
	} finally {
		if (tmpDir) {
			rmSync(tmpDir, { recursive: true, force: true });
			console.error(`[${displayName}] Cleaned up ${tmpDir}`);
		}
	}
}

function aggregateMetrics(results: SingleRepoMetrics[]): {
	addedLines: number;
	deletedLines: number;
	commits: number;
	mergedPRs: number;
	ciRuns: number;
	extLines: Map<string, number>;
} {
	const merged = {
		addedLines: 0,
		deletedLines: 0,
		commits: 0,
		mergedPRs: 0,
		ciRuns: 0,
		extLines: new Map<string, number>(),
	};

	for (const r of results) {
		merged.addedLines += r.addedLines;
		merged.deletedLines += r.deletedLines;
		merged.commits += r.commits;
		merged.mergedPRs += r.mergedPRs;
		merged.ciRuns += r.ciRuns;
		for (const [ext, lines] of r.extLines) {
			merged.extLines.set(ext, (merged.extLines.get(ext) ?? 0) + lines);
		}
	}

	return merged;
}

async function main(): Promise<void> {
	const config = loadConfig();

	// SALT の解決
	let salt: string;
	if (config.salt) {
		salt = config.salt;
	} else if (process.env.PORTAL_SALT) {
		salt = process.env.PORTAL_SALT;
	} else {
		salt = randomBytes(32).toString("hex");
		console.error(
			"Warning: SALT が未設定です。ランダム SALT を使用するためキャッシュが効きません。.portal.yaml に salt を設定してください",
		);
	}

	if (!isDryRun) {
		mkdirSync(REPO_DATA_DIR, { recursive: true });
	}

	const collectedInThisRun: SingleRepoMetrics[] = [];

	for (const repoConfig of config.repositories) {
		const displayName = repoConfig.alias ?? repoConfig.repo;
		const filePath = repoToFilePath(repoConfig);

		// コミットハッシュ取得とキャッシュ判定
		const hash = await getMainCommitHash(repoConfig);
		const history = archivedCiRuns(repoConfig.repo);
		const authorScope = JSON.stringify({
			archivedCiRuns: history,
			emails: [...new Set(config.author?.emails ?? [])].sort(),
			names: [...new Set(config.author?.names ?? [])].sort(),
			github: [...new Set(config.author?.github ?? [])].sort(),
		});
		const hmac = hash ? hmacHash(`${hash}:${authorScope}`, salt) : "";

		if (hmac && !isDryRun && !noCache && existsSync(filePath)) {
			try {
				const existing = JSON.parse(
					readFileSync(filePath, "utf-8"),
				) as PerRepoFileData;
				if (existing.cacheKey === hmac) {
					console.error(`[${displayName}] cache hit → スキップ`);
					continue;
				}
			} catch {
				// パース失敗時はキャッシュミス扱い
			}
		}

		const metrics = await collectSingleRepo(repoConfig, config.author);

		// [Intended] ciRuns の取得に失敗したときは 0 を書かず既存値を維持し、
		// cacheKey も更新しない（更新すると次回以降キャッシュヒットで再取得されず誤値が固定化する）
		// [Intended] 取得失敗時の保存済み累計には移行前のCI実績が含まれるため、再加算しない。
		const archivedCount = Object.values(history?.days ?? {}).reduce(
			(sum, count) => sum + count,
			0,
		);
		let ciRuns = metrics.ciRuns + archivedCount;
		let cacheKey = hmac;
		if (metrics.ciRunsFailed) {
			ciRuns = readExistingCiRuns(filePath) ?? archivedCount;
			cacheKey = "";
			console.error(
				`[${displayName}] ciRuns は取得失敗のため既存値 ${ciRuns} を維持し、キャッシュを無効化します`,
			);
		}
		collectedInThisRun.push({ ...metrics, ciRuns });

		const extLinesRecord: Record<string, number> = {};
		for (const [k, v] of metrics.extLines) {
			extLinesRecord[k] = v;
		}

		const perRepoData: PerRepoFileData = {
			cacheKey,
			addedLines: metrics.addedLines,
			deletedLines: metrics.deletedLines,
			commits: metrics.commits,
			mergedPRs: metrics.mergedPRs,
			ciRuns,
			extLines: extLinesRecord,
			collectedAt: new Date().toISOString(),
		};

		if (isDryRun) {
			process.stdout.write(
				`[dry-run] ${filePath}:\n${JSON.stringify(perRepoData, null, 2)}\n`,
			);
		} else {
			mkdirSync(dirname(filePath), { recursive: true });
			writeFileSync(filePath, `${JSON.stringify(perRepoData, null, 2)}\n`);
			console.error(`[${displayName}] Written to ${filePath}`);
		}
	}

	// repositories/ 以下を全読み込み（手動追加ファイル含む）
	const allRepoMetrics = isDryRun ? collectedInThisRun : readAllPerRepoFiles();

	const aggregated = aggregateMetrics(allRepoMetrics);
	const languages = calcLanguages(aggregated.extLines);

	const ossPRs = loadOssPrCount();

	const result: MetricsResult = {
		addedLines: aggregated.addedLines,
		deletedLines: aggregated.deletedLines,
		commits: aggregated.commits,
		mergedPRs: aggregated.mergedPRs,
		ciRuns: aggregated.ciRuns,
		lastUpdated: new Date().toISOString(),
		languages,
		aiUsage: [],
		aiTokens: 0,
		...(ossPRs !== undefined ? { ossPRs } : {}),
	};

	if (isDryRun) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		const outputPath = resolve(process.cwd(), "src/data/author-status.json");
		writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
		console.log(`Written to ${outputPath}`);
	}
}

async function mainLocal(
	localPath: string,
	outputPath?: string,
): Promise<void> {
	const absPath = resolve(localPath);

	if (!existsSync(absPath)) {
		console.error(`Error: パスが存在しません: ${absPath}`);
		process.exit(1);
	}

	if (!existsSync(join(absPath, ".git"))) {
		console.error(`Error: git リポジトリではありません: ${absPath}`);
		process.exit(1);
	}

	const author: AuthorConfig | undefined =
		args["author-email"]?.length ||
		args["author-name"]?.length ||
		args["author-github"]?.length
			? {
					emails: args["author-email"]?.length
						? args["author-email"]
						: undefined,
					names: args["author-name"]?.length ? args["author-name"] : undefined,
					github: args["author-github"]?.length
						? args["author-github"]
						: undefined,
				}
			: undefined;

	const metrics = await collectSingleRepo({ repo: "local" }, author, absPath);

	const extLinesRecord: Record<string, number> = {};
	for (const [k, v] of metrics.extLines) {
		extLinesRecord[k] = v;
	}

	const perRepoData: PerRepoFileData = {
		cacheKey: "",
		addedLines: metrics.addedLines,
		deletedLines: metrics.deletedLines,
		commits: metrics.commits,
		mergedPRs: metrics.mergedPRs,
		ciRuns: metrics.ciRuns,
		extLines: extLinesRecord,
		collectedAt: new Date().toISOString(),
	};

	const json = `${JSON.stringify(perRepoData, null, 2)}\n`;

	if (outputPath) {
		const absOutput = resolve(outputPath);
		mkdirSync(dirname(absOutput), { recursive: true });
		writeFileSync(absOutput, json);
		console.error(`Written to ${absOutput}`);
	} else {
		process.stdout.write(json);
	}
}

if (isMain && args.local) {
	mainLocal(args.local, args.output).catch((err) => {
		console.error(err);
		process.exit(1);
	});
} else if (isMain) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
