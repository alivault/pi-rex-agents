/**
 * Git worktrees for subagents that write in parallel. A worktree goes next to
 * the main repository: `<parent>/<repo>.worktrees/<label>-<id>`, on the branch
 * `rex-agents/<label>-<id>`.
 */
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { run } from "./rex.ts";
import type { WorktreeInfo } from "./store.ts";

async function git(cwd: string, args: string[]): Promise<string> {
	return (await run("git", ["-C", cwd, ...args], 30_000)).trim();
}

export async function findRepoRoot(cwd: string): Promise<string | null> {
	try {
		const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
		return top ? await realpath(top) : null;
	} catch {
		return null;
	}
}

async function mainRepoRoot(repoRoot: string): Promise<string> {
	try {
		const common = await realpath(resolve(repoRoot, await git(repoRoot, ["rev-parse", "--git-common-dir"])));
		return basename(common) === ".git" ? dirname(common) : repoRoot;
	} catch {
		return repoRoot;
	}
}

export function slug(label: string): string {
	return (
		label
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "agent"
	);
}

export async function createWorktree(
	cwd: string,
	label: string,
	id: string,
): Promise<{ worktree: WorktreeInfo; cwd: string }> {
	const repoRoot = await findRepoRoot(cwd);
	if (!repoRoot) throw new Error(`worktree: true needs a git repository, and ${cwd} is not in one`);
	const mainRoot = await mainRepoRoot(repoRoot);
	const name = `${slug(label)}-${id.slice(-6)}`;
	const container = join(dirname(mainRoot), `${basename(mainRoot)}.worktrees`);
	const path = join(container, name);
	const branch = `rex-agents/${name}`;
	const base = await git(repoRoot, ["rev-parse", "--verify", "HEAD"]);
	await mkdir(container, { recursive: true });
	await git(repoRoot, ["worktree", "add", "-q", "-b", branch, path, base]);
	return {
		worktree: { path, branch, base, repository: mainRoot },
		cwd: join(path, relative(await realpath(repoRoot), await realpath(cwd))),
	};
}

/** A short summary of the worktree's changes against its base, for reports. */
export async function worktreeSummary(worktree: WorktreeInfo): Promise<string> {
	try {
		const dirty = await git(worktree.path, ["status", "--short"]);
		const commits = await git(worktree.path, ["log", "--oneline", `${worktree.base}..HEAD`]);
		const stat = await git(worktree.path, ["diff", "--stat", worktree.base]);
		const parts = [`Worktree: ${worktree.path} (branch ${worktree.branch})`];
		if (commits) parts.push(`Commits:\n${commits}`);
		if (stat) parts.push(`Changes against the base:\n${stat}`);
		if (dirty) parts.push(`Not committed:\n${dirty}`);
		if (!commits && !stat && !dirty) parts.push("No changes.");
		return parts.join("\n");
	} catch (error) {
		return `Worktree: ${worktree.path} (could not read it: ${String(error)})`;
	}
}

/** Remove the worktree and its branch when nothing is in them. */
export async function removeWorktreeIfClean(worktree: WorktreeInfo): Promise<{ removed: boolean; reason?: string }> {
	try {
		if (await git(worktree.path, ["status", "--porcelain", "--untracked-files=all"])) {
			return { removed: false, reason: "it has changes that are not committed" };
		}
		if (await git(worktree.path, ["log", "--oneline", `${worktree.base}..HEAD`])) {
			return { removed: false, reason: `it has commits on ${worktree.branch}` };
		}
		await git(worktree.repository, ["worktree", "remove", worktree.path]);
		await git(worktree.repository, ["branch", "-D", worktree.branch]).catch(() => "");
		return { removed: true };
	} catch (error) {
		return { removed: false, reason: String(error) };
	}
}
