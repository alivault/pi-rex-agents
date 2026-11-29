// Ported from Smith (apps/smith/server/test/subagents.test.ts), relicensed here under MIT by its author.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bashGuard, guardSummary } from "../src/guard.ts";

const guard = (command: string, branch = "feature", denyCommands?: string[]) =>
	bashGuard(command, {
		cwd: "/repo",
		...(denyCommands ? { denyCommands } : {}),
		currentBranch: () => Promise.resolve(branch),
	});

test("the bash guard refuses sudo, pushes to main, and denied commands", async () => {
	assert.match((await guard("sudo apt install x")) ?? "", /sudo/);
	assert.match((await guard("ls && sudo rm x")) ?? "", /sudo/);
	assert.match((await guard("FOO=1 sudo ls")) ?? "", /sudo/);
	assert.match((await guard("bash -c 'sudo ls'")) ?? "", /sudo/);
	assert.equal(await guard("grep sudo notes.txt"), undefined);
	assert.equal(await guard("echo 'sudo'"), undefined);

	assert.match((await guard("git push origin main")) ?? "", /main/);
	assert.match((await guard("git push origin HEAD:main")) ?? "", /main/);
	assert.match((await guard("git push -f origin feature:refs/heads/master")) ?? "", /main or master/);
	assert.match((await guard("git -C sub push --all")) ?? "", /--all/);
	assert.match((await guard("git push", "main")) ?? "", /branch main/);
	assert.match((await guard("git push -u origin HEAD", "master")) ?? "", /master/);
	assert.equal(await guard("git push"), undefined);
	assert.equal(await guard("git push origin feature"), undefined);
	assert.equal(await guard("git log main"), undefined);

	const deny = ["npm publish", "git reset --hard"];
	assert.match((await guard("npm publish --tag next", "x", deny)) ?? "", /npm publish/);
	assert.match((await guard("cd a; git reset --hard HEAD~1", "x", deny)) ?? "", /git reset --hard/);
	assert.equal(await guard("npm test", "x", deny), undefined);
	assert.equal(await guard("git reset --soft HEAD~1", "x", deny), undefined);
});

test("the summary names every refused command", () => {
	assert.equal(guardSummary(["npm publish"]), "Your bash refuses: git push to main or master, sudo, `npm publish`.");
});
