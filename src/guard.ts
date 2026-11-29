/**
 * The bash guard of subagents, ported from Smith (`core/profiles.ts`,
 * https://github.com/alivault/smith). Smith is AGPL-3.0; its author
 * relicenses this code here under the MIT licence of this package.
 *
 * It refuses `git push` to main or master, `sudo`, and the commands that the
 * parent denies (each one a command with its first words, for example
 * `npm publish`). It is a guard against mistakes, not a sandbox: a script
 * can still do these things.
 */

/** Shell words of a command, split into simple commands at `;`, `&`, `|`, newlines, and `(`. */
export function simpleCommands(command: string): string[][] {
	const segments: string[][] = [];
	let words: string[] = [];
	let word = "";
	let quote: string | undefined;
	const endWord = () => {
		if (word) words.push(word);
		word = "";
	};
	const endSegment = () => {
		endWord();
		if (words.length > 0) segments.push(words);
		words = [];
	};
	for (let index = 0; index < command.length; index += 1) {
		const char = command[index]!;
		if (quote) {
			if (char === quote) quote = undefined;
			else if (char === "\\" && quote === '"' && index + 1 < command.length) word += command[++index];
			else word += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (char === "\\" && index + 1 < command.length) {
			word += command[++index];
			continue;
		}
		if (/\s/.test(char)) {
			if (char === "\n") endSegment();
			else endWord();
			continue;
		}
		if (";&|()`{}".includes(char)) {
			endSegment();
			continue;
		}
		if (char === "$" && command[index + 1] === "(") {
			endSegment();
			index += 1;
			continue;
		}
		word += char;
	}
	endSegment();
	const result: string[][] = [];
	for (const segment of segments) {
		result.push(segment);
		// `bash -c "…"` and `sh -c '…'`: check the inner command too.
		const shell = segment.findIndex((item) => /^(?:.*\/)?(?:ba|z|da|k)?sh$/.test(item));
		const flag = shell >= 0 ? segment.indexOf("-c", shell) : -1;
		if (flag >= 0 && segment[flag + 1]) result.push(...simpleCommands(segment[flag + 1]!));
	}
	return result;
}

/** The words of a simple command without leading `VAR=value`, `env`, `command`, `exec`, or `time`. */
function commandWords(words: string[]): string[] {
	let index = 0;
	while (index < words.length) {
		const word = words[index]!;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) index += 1;
		else if (["env", "command", "exec", "time", "nohup", "!"].includes(word)) index += 1;
		else break;
	}
	return words.slice(index);
}

const PROTECTED_BRANCHES = new Set(["main", "master"]);

/** The branch that a refspec writes to, for example `HEAD:main` gives `main`. */
function destination(refspec: string): string {
	const target = refspec.replace(/^\+/, "").split(":").at(-1) ?? "";
	return target.replace(/^refs\/heads\//, "");
}

/** Why a `git push` writes to main, or undefined. */
async function pushToMain(
	words: string[],
	cwd: string,
	currentBranch: (dir: string) => Promise<string | undefined>,
): Promise<string | undefined> {
	if (words[0] !== "git" && !words[0]?.endsWith("/git")) return undefined;
	let index = 1;
	let dir = cwd;
	while (index < words.length && words[index]!.startsWith("-")) {
		const option = words[index]!;
		if (option === "-C" && words[index + 1]) {
			const next = words[index + 1]!;
			dir = next.startsWith("/") ? next : `${dir}/${next}`;
			index += 2;
		} else if (option === "-c" && words[index + 1]) index += 2;
		else index += 1;
	}
	if (words[index] !== "push") return undefined;
	const rest = words.slice(index + 1);
	if (rest.some((word) => word === "--all" || word === "--mirror")) return "git push --all and --mirror write to main";
	const positional: string[] = [];
	for (let item = 0; item < rest.length; item += 1) {
		const word = rest[item]!;
		if (word.startsWith("-")) {
			// Options that take a separate value.
			if (["-o", "--push-option", "--repo", "--receive-pack"].includes(word)) item += 1;
			continue;
		}
		positional.push(word);
	}
	const refspecs = positional.slice(1);
	if (refspecs.some((refspec) => PROTECTED_BRANCHES.has(destination(refspec)))) return "git push to main or master";
	if (refspecs.length === 0 || refspecs.some((spec) => /^\+?HEAD$/.test(spec))) {
		const branch = await currentBranch(dir);
		if (branch && PROTECTED_BRANCHES.has(branch)) return `git push from branch ${branch}`;
	}
	return undefined;
}

/** True when the words start with the denied command, word by word. */
function startsWith(words: string[], denied: string[]): boolean {
	if (denied.length === 0 || words.length < denied.length) return false;
	return denied.every((part, index) => {
		const word = words[index]!;
		return index === 0 ? word === part || word.endsWith(`/${part}`) : word === part;
	});
}

/** The reason a subagent may not run `command`, or undefined. */
export async function bashGuard(
	command: string,
	options: {
		cwd: string;
		denyCommands?: string[];
		currentBranch: (dir: string) => Promise<string | undefined>;
	},
): Promise<string | undefined> {
	const denied = (options.denyCommands ?? [])
		.map((entry) => entry.trim().split(/\s+/).filter(Boolean))
		.filter((entry) => entry.length > 0);
	for (const segment of simpleCommands(command)) {
		let words = commandWords(segment);
		if (words[0] === "sudo" || words[0]?.endsWith("/sudo") || words[0] === "doas") {
			return "sudo is not allowed in a subagent";
		}
		for (const entry of denied) {
			if (startsWith(words, entry)) return `\`${entry.join(" ")}\` is not allowed in this subagent`;
		}
		words = commandWords(words);
		const push = await pushToMain(words, options.cwd, options.currentBranch);
		if (push) return `${push} is not allowed in a subagent`;
	}
	return undefined;
}

/** The limits as one line, for the subagent's instructions. */
export function guardSummary(denyCommands: readonly string[] = []): string {
	const items = ["git push to main or master", "sudo", ...denyCommands.map((command) => `\`${command}\``)];
	return `Your bash refuses: ${items.join(", ")}.`;
}
