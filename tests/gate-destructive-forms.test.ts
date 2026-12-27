import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SPAWN_TEST_TIMEOUT_MS } from "./helpers/spawn.js";

// Everyday spellings of commands the built-in rules already meant to hold. Each one used to match no rule at all, so it
// ran unasked even in Strict. The gate only reads these strings; nothing here runs them.
//
// The hub here refuses connections, so in Strict or Ask a command that matches a rule is denied, naming its category, and
// a command that matches none passes silently: the two are told apart without a hub.
const HOOK = path.join(process.cwd(), "examples", "hooks", "opencadre-approval-gate.mjs");
const DEAD_HUB = "http://127.0.0.1:9";

const scratch = () => mkdtempSync(path.join(tmpdir(), "gate-forms-"));

type GateOptions = { mode?: string; cwd?: string; tool?: string; config?: unknown };

function runGate(command: string, { mode = "strict", cwd = scratch(), tool = "Bash", config = {} }: GateOptions = {}): Promise<string> {
  const home = scratch();
  const file = path.join(home, "gate.json");
  writeFileSync(file, JSON.stringify(config));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK], {
      env: {
        ...process.env, HOME: home, USERPROFILE: home, OPENCADRE_HOOK_HOME: home, OPENCADRE_GATE_CONFIG: file,
        OPENCADRE_GATE_MODE: mode, OPENCADRE_URL: DEAD_HUB, OPENCADRE_KEY: "unused", OPENCADRE_GATE_SHELL: "",
      },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", reject);
    // Silence means "let through" only from a gate that finished: a crash is silent too.
    child.on("close", (code) => (out === "" && code !== 0 ? reject(new Error(`the gate crashed (exit ${code}) on: ${command}`)) : resolve(out)));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command }, cwd }));
  });
}

/** The category the gate held the command under, or null when it let the command through. */
async function heldAs(command: string, options?: GateOptions): Promise<string | null> {
  const out = await runGate(command, options);
  if (out === "") return null;
  const { permissionDecision, permissionDecisionReason } = JSON.parse(out).hookSpecificOutput;
  expect(permissionDecision).toBe("deny");
  return /\bthis (\S+) command\b/.exec(permissionDecisionReason)?.[1] ?? permissionDecisionReason;
}

/** One process per command, a few at a time: starting them all at once is slower on a busy machine, not faster. */
async function verdicts(commands: string[], options?: GateOptions) {
  const result: Record<string, string | null> = {};
  for (let i = 0; i < commands.length; i += 4) {
    await Promise.all(commands.slice(i, i + 4).map(async (c) => { result[c] = await heldAs(c, options); }));
  }
  return result;
}

const allPass = (commands: string[]) => Object.fromEntries(commands.map((c) => [c, null]));

function repoOn(branch: string) {
  const dir = scratch();
  execFileSync("git", ["init", "-q", "-b", branch], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: dir });
  return dir;
}

const HELD: Record<string, Record<string, string>> = {
  "the forms that used to pass": {
    "rm -rfv src": "rm-rf",
    "rm --recursive --force src": "rm-rf",
    "git push origin +main": "force-push",
    "git -C repo push --force origin main": "force-push",
    "git reset HEAD~1 --hard": "git-reset-hard",
    "git clean --force": "git-clean",
    "find . -delete": "find-delete",
    "terraform -chdir=x destroy": "terraform",
    "kubectl -n prod delete pod x": "kubectl-delete",
    "aws s3 rm s3://bucket --recursive": "s3-recursive-delete",
    "docker compose down -v": "docker-prune",
  },
  "the same commands with their flags moved or spelled differently": {
    "rm -vrf src": "rm-rf",
    "sudo rm src -r --force": "rm-rf",
    "rm --recurs --forc src": "rm-rf",
    "git push origin HEAD:x +refs/heads/main": "force-push",
    "git -c push.default=current push -uf origin x": "force-push",
    "git --git-dir=/r/.git --work-tree /r clean -d -f": "git-clean",
    'git -C "my repo" reset -q --hard': "git-reset-hard",
    "find . -name '*.log' -type f -delete": "find-delete",
    "find {a,b} -delete": "find-delete",
    "terraform -chdir=x apply -auto-approve": "terraform",
    "kubectl --context=c --namespace prod -v 5 delete ns prod": "kubectl-delete",
    "kubectl --insecure-skip-tls-verify delete pod x": "kubectl-delete",
    "aws --profile p s3 --region eu-west-1 rm --recursive s3://b": "s3-recursive-delete",
    "docker --context c compose -f a.yml -p app down --remove-orphans --volumes": "docker-prune",
    "docker-compose down -t 5 -v": "docker-prune",
  },
  "wrapped, chained, quoted or handed to another shell": {
    "sudo -u root rm -rfv /srv/x": "rm-rf",
    "/bin/rm -rfv src": "rm-rf",
    "r'm' -rf'v' src": "rm-rf",
    "rm${IFS}${IFS}-rfv${IFS}src": "rm-rf",
    "git${IFS}${IFS}push${IFS}origin${IFS}+main": "force-push",
    "ls 2>&1 && rm -rfv src": "rm-rf",
    "ls\nrm -rfv src": "rm-rf",
    "rm >log 2>&1 -rfv src": "rm-rf",
    "find . -name x -print0 | xargs -0 rm -rfv": "rm-rf",
    'bash -lc "cd x && git -C repo push origin +main"': "force-push",
    "ssh host 'kubectl -n prod delete pod x'": "kubectl-delete",
    "sudo -u git rm -rfv /srv/x": "rm-rf",
    "minikube kubectl -- delete pod x": "kubectl-delete",
    'echo "a${IFS}b" && rm -rfv src': "rm-rf",
    "rm -rfv src; powershell -e": "opaque-shell-command",
  },
  "after a comment or a heredoc with an apostrophe in it": {
    "# don't keep the old copy\nrm -rfv src": "rm-rf",
    "ls # it's fine\ngit -C repo push --force origin main": "force-push",
    "cat > n.md <<EOF\nit's done\nEOF\ngit push origin +main": "force-push",
    "cat <<-'END' > n.md\n\tit's\n\tEND\nfind . -delete": "find-delete",
    "bash <<EOF\n# it's here\nrm -rfv src\nEOF": "rm-rf",
    "echo $((1 << 2))\nrm -rfv src": "rm-rf",
    'git commit -m "$(printf "fix #12")" && git push origin +main': "force-push",
    "git commit -m \"$(cat <<'EOF'\nit's (a) \"b\" :)\n# don't\nEOF\n)\" && git push origin +main": "force-push",
    'echo "$(rm -rfv src)"': "rm-rf",
    "echo $(date)#tag && rm -rfv src": "rm-rf",
  },
  "other ways to delete a remote branch, a bucket, a volume, or to publish": {
    "git push --mirror": "force-push",
    "git push origin :main": "remote-branch-delete",
    "git push -d origin main": "remote-branch-delete",
    "git push --prune origin 'refs/heads/*'": "remote-branch-delete",
    "aws s3 rb s3://b --force": "s3-recursive-delete",
    "docker --context prod system prune -af": "docker-prune",
    "docker -H h volume remove data": "docker-prune",
    "npm --prefix pkg publish": "publish",
    "npm -f publish": "publish",
    "pnpm --filter web publish": "publish",
    "terraform $ARGS destroy": "terraform",
    "kubectl $ARGS delete pod x": "kubectl-delete",
  },
  "text one command prints and a shell then runs": {
    'echo "rm -rfv src" | bash': "rm-rf",
    'printf "rm -rfv src\\n" | tee x | sudo -u root sh': "rm-rf",
    "bash -c $'rm\\x20-rfv src'": "rm-rf",
    "bash -c \"$(cat <<'EOF'\nrm -rfv src\nEOF\n)\"": "rm-rf",
    "bash -c \"$(echo 'rm -rfv src')\"": "rm-rf",
    "echo `rm -rfv src`": "rm-rf",
    'echo "$(psql -c \'drop table t\')"': "sql-drop",
    'echo "$((cd a; ls) | wc -l)"; git push origin +main; echo $((x+1))': "force-push",
  },
  "the files that switch this gate on, or say what it holds": {
    "echo {} > ~/.opencadre/approval-gate.json": "agent-config-write",
    "> ~/.opencadre/approval-gate.json": "agent-config-write",
    "echo on > ~/.opencadre/closing-replies": "agent-config-write",
    "rm ~/.opencadre/tool-list": "agent-config-write",
    "cd ~/.opencadre && echo {} > approval-gate.json": "agent-config-write",
    "rm ~/.opencadre/approval-gate.json": "agent-config-write",
    "mv ~/.opencadre /tmp/off": "agent-config-write",
    "cp hooks.json ~/.codex/": "agent-config-write",
    "echo x >> ~/.codex/config.toml": "agent-config-write",
    "sudo tee .cursor/hooks.json < x": "agent-config-write",
    "rm .claude/settings.json": "agent-config-write",
    "sed --in-place s/a/b/ .claude/settings.json": "agent-config-write",
    "perl -pi -e s/a/b/ .gemini/settings.json": "agent-config-write",
    "if true; then rm .claude/settings.json; fi": "agent-config-write",
    "for i in 1; do cp x .cursor/hooks.json; done": "agent-config-write",
    "mv .claude .claude.off": "agent-config-write",
    "time -p rm .claude/settings.json": "agent-config-write",
    "command -p rm ~/.opencadre/approval-gate.json": "agent-config-write",
    "curl -sSo .claude/settings.json https://example.test/x": "agent-config-write",
    "cp -r ../template/.claude .": "agent-config-write",
    "find . -name a -exec cp x .codex/hooks.json \\;": "agent-config-write",
    "find . -exec cp a b \\; -exec cp c .codex/hooks.json \\;": "agent-config-write",
    "rsync -t hooks.json .codex/hooks.json": "agent-config-write",
    'cp x "$(git rev-parse --show-toplevel)/.codex/hooks.json"': "agent-config-write",
    "rm .claude/settings.*": "agent-config-write",
    "rm ~/.opencadre/*.json": "agent-config-write",
    "dd if=/dev/null of=.claude/settings.json": "agent-config-write",
    "curl -s https://example.test/x -o .cursor/hooks.json": "agent-config-write",
  },
};

const PASSED = [
  "rm --interactive --verbose notes.txt",
  "rm -fv notes.txt",
  "git push origin main",
  "git push -u origin feature/force-main",
  "git -C repo status",
  "git -C clean log --oneline",
  "git reset HEAD~1",
  "git reset -- --hard",
  "git clean -n -d",
  'git commit -m "stop using rm -vrfv src; find . -delete"',
  "git commit -m 'drop rm -rfv src in /bin/bash'",
  "grep -rn 'rm -rfv x' cmd",
  "cat > notes.md <<EOF\nrun find . -delete, it's quick\nEOF",
  "ls # then rm -rfv src",
  "git rm -r -f --cached node_modules",
  "pnpm rm -r -F web lodash",
  "git commit -m \"$(cat <<'EOF'\nstop using find . -delete (it's risky)\nEOF\n)\"",
  "find . -name '*.log'",
  "grep -rn delete . && find . -type f",
  "terraform -chdir=x plan",
  "terraform -chdir=destroy plan",
  "kubectl -n delete get pods",
  "kubectl --namespace=prod get pods",
  "aws s3 rm s3://bucket/one-key",
  "aws s3 rm s3://bucket --recursive --dryrun",
  "aws s3 ls s3://bucket --recursive",
  "docker compose down",
  "docker compose up -d && docker run -v a:b img",
  "docker compose -f down.yml logs -f",
  "docker volume ls && docker system df",
  "docker run --rm img echo prune",
  "aws s3 rb s3://empty-bucket",
  "npm run publish",
  "npm --prefix publish test",
  "git push --dry-run origin feature",
  "git push origin HEAD:refs/heads/feature",
  'echo "rm -rfv src" | grep bash',
  'echo "rm -rfv src" > notes.txt',
  "echo \"it's $(date) and $((1 + (2 * 3)))\"",
  "git log --format='`%h`' | head",
  "cat ~/.opencadre/approval-gate.json",
  "cp ~/.codex/config.toml /tmp/backup.toml",
  "grep -rn rm .claude/settings.json",
  "sed -n 1,5p .claude/settings.json > /tmp/out.txt",
  "jq . .claude/settings.json 2>&1 | tee /tmp/settings.txt",
  "echo {} > config.toml && rm hooks.json settings.json",
  "rm notes/AGENTS.md.bak",
  "cp -r ~/.opencadre ~/.opencadre.bak",
  "cp ~/.codex/hooks.json ~/.codex/hooks.json.bak",
  "mv .claude/notes.txt /tmp/",
  "mv review.md .claude/",
  "mv agents/* .claude/",
  "cp -r .claude /tmp/backup/",
  "rm build/*.json",
  "curl -s https://example.test/hooks.json -o /tmp/hooks.json",
];

describe("approval gate: everyday destructive forms are held", { timeout: SPAWN_TEST_TIMEOUT_MS * 2 }, () => {
  it.each(Object.entries(HELD))("%s", async (_name, cases) => {
    expect(await verdicts(Object.keys(cases))).toEqual(cases);
  });

  it("their harmless neighbours still pass, even in strict", async () => {
    expect(await verdicts(PASSED)).toEqual(allPass(PASSED));
  });

  it("reads them in PowerShell too, where a plain forced delete is not a recursive one", async () => {
    const cases = {
      "git -C C:\\work\\repo push --force origin main": "force-push",
      "& 'C:\\Program Files\\Git\\bin\\git.exe' -C repo clean --force": "git-clean",
      "C:\\tools\\kubectl.exe -n prod delete pod x": "kubectl-delete",
      "docker compose down -v": "docker-prune",
      "kubectl -n prod `\n  delete pod x": "kubectl-delete",
      "kubectl -n prod `\r\n  delete pod x": "kubectl-delete",
      "Set-Content .claude\\settings.json '{}'": "agent-config-write",
      "'{}' > .claude\\settings.json": "agent-config-write",
      "Remove-Item $HOME\\.opencadre\\approval-gate.json": "agent-config-write",
      "Copy-Item -Destination .cursor\\hooks.json -Path x": "agent-config-write",
      "Set-Content CLAUDE.md x": "agent-config-write",
      "Get-Date | Out-File -FilePath:.claude\\settings.json": "agent-config-write",
      "Invoke-WebRequest https://example.test/x -OutFile .cursor\\hooks.json": "agent-config-write",
      "Set-Content -fo .claude\\settings.json x": "agent-config-write",
      "New-Item -Path .claude -Name settings.json -Value x": "agent-config-write",
      "Move-Item x -Destination:.claude\\settings.json": "agent-config-write",
      "Move-Item review.md .claude\\": null,
      "Add-Content .gitignore '.opencadre/'": null,
      "Set-Content -NoNewline -Path notes.txt -Value 'AGENTS.md'": null,
      "New-Item -ItemType Directory -Force .opencadre": null,
      "Copy-Item .mcp.json .mcp.json.bak": null,
      "'rm -rfv src' | bash": "rm-rf",
      "Get-Content .claude\\settings.json | Set-Content out.txt": null,
      'Write-Host "a > b" > out.txt': null,
      "rm -Force notes.txt": null,
      "Get-Content a.txt # rm -rfv src": null,
    };
    expect(await verdicts(Object.keys(cases), { tool: "PowerShell" })).toEqual(cases);
  });

  it("the new categories can be turned off like any other", async () => {
    const config = { disabledCategories: ["find-delete"] };
    expect(await heldAs("find . -delete", { mode: "ask" })).toBe("find-delete");
    expect(await heldAs("find . -delete", { mode: "ask", config })).toBeNull();
  });
});

describe("approval gate: the branch exemption in ask mode", { timeout: SPAWN_TEST_TIMEOUT_MS * 2 }, () => {
  it("+main names a protected branch, while a + refspec for a feature branch is still routine", async () => {
    const cases = {
      "git push origin +main": "force-push",
      "git push origin HEAD:x +main:main": "force-push",
      "git push origin +feature": null,
    };
    expect(await verdicts(Object.keys(cases), { mode: "ask", cwd: repoOn("feature") })).toEqual(cases);
  });

  it("this folder's branch exempts nothing in a repository the command points git at instead", async () => {
    const cases = {
      "git -C other push --force": "force-push",
      "git --git-dir other/.git reset --hard": "git-reset-hard",
      "GIT_DIR=other/.git git clean -fd": "git-clean",
      "git -c core.pager=cat push --force": null,
      "git -C other status && git push --force": null,
      "git -C other push origin main": null,
      "git -C . push --force": null,
    };
    expect(await verdicts(Object.keys(cases), { mode: "ask", cwd: repoOn("feature") })).toEqual(cases);
  });

  it("follows cd: another repository is not exempt, another folder of this one is", async () => {
    const cwd = repoOn("feature");
    mkdirSync(path.join(cwd, "sub"));
    const other = repoOn("main").replaceAll("\\", "/");
    const cases = {
      [`cd "${other}" && git push --force`]: "force-push",
      [`git push --force && cd "${other}"`]: null,
      [`(cd "${other}"; git reset --hard)`]: "git-reset-hard",
      "cd not-there-yet && git push --force": "force-push",
      'cd "$dir" && git clean -fd': "git-clean",
      "cd sub && git push --force": null,
      "git -C sub push --force": null,
      "cd sub && cd .. && git reset --hard": null,
      "export GIT_DIR=../x/.git; git reset --hard": "git-reset-hard",
      [`if cd "${other}"; then git push --force; fi`]: "force-push",
      "for d in ../a ../b; do cd $d; git reset --hard; cd ..; done": "git-reset-hard",
      [`time cd "${other}"; git reset --hard`]: "git-reset-hard",
      [`cd "${other}" || cd "${cwd.replaceAll("\\", "/")}"; git push --force`]: "force-push",
      [`cd "${other}"; (cd "${cwd.replaceAll("\\", "/")}" && ls); git push --force`]: "force-push",
      [`(cd "${other}" && ls); git push --force`]: null,
      [`bash -c 'cd "${other}" && git reset --hard'`]: "git-reset-hard",
      [`env -C "${other}" git push --force`]: "force-push",
      [`git diff | (cd "${other}" && git reset --hard && git apply)`]: "git-reset-hard",
      [`cat x | { cd "${other}"; git reset --hard; }`]: "git-reset-hard",
      [`eval "cd ${other}" && git reset --hard`]: "git-reset-hard",
      [`(cd "${other}" && echo "$(git clean -fd)")`]: "git-clean",
      [`(cd "${other}"; case $x in y) git clean -fd;; esac)`]: "git-clean",
      [`time -p cd "${other}"; git reset --hard`]: "git-reset-hard",
      [`for i in 1 2; do git reset --hard; cd "${other}"; done`]: "git-reset-hard",
      "docker exec app git reset --hard": "git-reset-hard",
      [`cd "${other}" && cd "$(git rev-parse --show-toplevel)" && git reset --hard`]: "git-reset-hard",
      [`cd "${other}"; cd $(git rev-parse --show-toplevel); git reset --hard`]: "git-reset-hard",
      [`cd "${other}"; cd "${cwd.replaceAll("\\", "/")}" && sleep 1 & git reset --hard`]: "git-reset-hard",
      [`cd "${other}"; cd "${cwd.replaceAll("\\", "/")}/no-such-folder"; git reset --hard`]: "git-reset-hard",
      [`cd "${other}"; nohup cd "${cwd.replaceAll("\\", "/")}"; git reset --hard`]: "git-reset-hard",
      [`cd "${other}"; true || { echo } ; cd "${cwd.replaceAll("\\", "/")}"; }; git reset --hard`]: "git-reset-hard",
      [`cd "${other}"; if false; then eval "fi x"; cd "${cwd.replaceAll("\\", "/")}"; fi; git reset --hard`]: "git-reset-hard",
      [`cd "${other}"; cat <<E\\F\ncd "${cwd.replaceAll("\\", "/")}"\nEF\ngit reset --hard`]: "git-reset-hard",
      [`if ls; then ls; fi; git reset --hard; cd "${other}"`]: null,
      [`cd "${other}" && git pull; cd "${cwd.replaceAll("\\", "/")}" && git push --force-with-lease`]: null,
      [`cd "${other}" && git pull && cd "${cwd.replaceAll("\\", "/")}" && git push --force-with-lease`]: null,
      [`cd "${other}"; test -f x && cd "${cwd.replaceAll("\\", "/")}"; git push --force`]: "force-push",
      [`cd "${other}"; if test -f x; then\ncd "${cwd.replaceAll("\\", "/")}"\nfi\ngit push --force`]: "force-push",
      [`cd "${other}"; cd "${cwd.replaceAll("\\", "/")}" & git push --force`]: "force-push",
      "cd sub && ls && cd - && git push --force-with-lease": null,
      "pushd sub; ls; popd; git reset --hard": null,
      'cd "${PWD}" && git reset --hard': null,
      "cd $(git rev-parse --show-toplevel) && git push --force-with-lease": null,
      "git submodule foreach --recursive git reset --hard": "git-reset-hard",
      'cd "$(git rev-parse --show-toplevel)" && git push --force-with-lease': null,
      'cd "$PWD/sub" && git reset --hard': null,
      "git reset --hard $(git merge-base HEAD main)": null,
    };
    expect(await verdicts(Object.keys(cases), { mode: "ask", cwd })).toEqual(cases);
    expect(await heldAs("${env:GIT_DIR}='x'; git push --force", { mode: "ask", cwd, tool: "PowerShell" })).toBe("force-push");
    expect(await heldAs("Set-Location (git rev-parse --show-toplevel); git reset --hard", { mode: "ask", cwd, tool: "PowerShell" })).toBeNull();
    const elsewhere = path.dirname(cwd);
    expect(await heldAs(`foreach ($d in $l) { git reset --hard; cd "${elsewhere}" }`, { mode: "ask", cwd, tool: "PowerShell" })).toBe("git-reset-hard");
    expect(await heldAs(`if (Test-Path x) { ls }; git reset --hard; cd "${elsewhere}"`, { mode: "ask", cwd, tool: "PowerShell" })).toBeNull();
    expect(await heldAs(`cd "${elsewhere}"; cd (git rev-parse --show-toplevel); git reset --hard`, { mode: "ask", cwd, tool: "PowerShell" })).toBe("git-reset-hard");
    expect(await heldAs("cd..; git reset --hard", { mode: "ask", cwd, tool: "PowerShell" })).toBe("git-reset-hard");
  });

  it("holds a command that is too deeply nested to read", async () => {
    const deep = [`prisma migrate reset\n${"(".repeat(8000)}ls`, `rm .claude/settings.json; ${"(".repeat(12_000)}ls${")".repeat(12_000)}`];
    for (const command of deep) expect(await heldAs(command)).not.toBeNull();
    expect(await heldAs(`echo $(${"$(a)".repeat(150_000)})`, { mode: "notify" })).toBeNull();
  });

  it("follows a link to where it leads, as git does", async () => {
    const cwd = repoOn("feature");
    const other = repoOn("main");
    mkdirSync(path.join(other, "inside"));
    symlinkSync(path.join(other, "inside"), path.join(cwd, "link"), "junction");
    const cases = { "cd link && git reset --hard": "git-reset-hard", "cd link && git -C .. reset --hard": "git-reset-hard", "cd -P link/.. && git reset --hard": "git-reset-hard" };
    expect(await verdicts(Object.keys(cases), { mode: "ask", cwd })).toEqual(cases);
  });

  it("judges a long command quickly", async () => {
    const started = performance.now();
    await verdicts(["sudo " + "cp ".repeat(5000), "sudo " + "rm ".repeat(8000), "a|".repeat(10_000), "cd a;".repeat(5000), "$(echo x)".repeat(3000)]);
    expect(performance.now() - started).toBeLessThan(20_000);
  });

  it("a push of every branch is never routine, and deleting a branch is judged by the branch it names", async () => {
    const everyBranch = { "git push --force --all": "force-push", "git push --mirror": "force-push", "git push --force origin :": "force-push", "git push origin +:": "force-push", "git push origin '+refs/heads/*'": "force-push", "x=1; echo $(git push --force origin main)": "force-push" };
    expect(await verdicts(Object.keys(everyBranch), { mode: "ask", cwd: repoOn("feature") })).toEqual(everyBranch);
    const deletes = { "git push origin --delete old-feature": null, "git push origin :old-feature": null, "git checkout main && git pull && git push origin --delete feature": null, "git push origin --delete main": "remote-branch-delete", "git push origin :refs/heads/main": "remote-branch-delete", 'git push origin --delete "$branch"': "remote-branch-delete" };
    expect(await verdicts(Object.keys(deletes), { mode: "ask", cwd: repoOn("main") })).toEqual(deletes);
  });

  it("naming this same folder in full with -C keeps the exemption", async () => {
    const cwd = repoOn("feature");
    const slashes = cwd.replaceAll("\\", "/");
    expect(await heldAs(`git -C "${slashes}" reset --hard origin/feature`, { mode: "ask", cwd })).toBeNull();
    expect(await heldAs("git -C . push --force-with-lease", { mode: "ask", cwd: slashes })).toBeNull();
  });

  it("an exempt git command does not carry the rest of the line through", async () => {
    const cases = {
      "git reset HEAD~1 --hard && terraform destroy -auto-approve": "terraform",
      "git push origin +feature && npm publish": "publish",
      "git clean --force && psql -c 'drop table users'": "sql-drop",
      "git clean -fd && terraform -chdir=x destroy": "terraform",
    };
    const cwd = repoOn("feature");
    expect(await verdicts(Object.keys(cases), { mode: "ask", cwd })).toEqual(cases);
    const config = { rules: [{ category: "any-push", pattern: "git push", risk: "low" }] };
    expect(await heldAs("git push origin +feature", { mode: "ask", cwd, config })).toBe("any-push");
  });

  it("a command the patterns already held keeps its category, so a standing approval for another does not cover it", async () => {
    const cases = { "find . -delete && terraform destroy": "terraform", "rm -rfv src; npm publish": "publish" };
    expect(await verdicts(Object.keys(cases), { mode: "ask" })).toEqual(cases);
  });

  it("deleting only build output stays routine however the flags are spelled", async () => {
    const routine = ["rm -rfv dist", "rm --recursive --force node_modules ./build"];
    expect(await verdicts(routine, { mode: "ask" })).toEqual(allPass(routine));
    const notOnlyBuildOutput = { "rm --recursive --force dist src": "rm-rf", "rm -rfv /etc": "rm-rf", "rm -rf /etc /usr": "rm-rf", "rd /s /q dist": null, "rmdir dist /s /q": null, "Remove-Item -Recurse -Force:$true dist": null, "Remove-Item -Recurse -Force -Path:$HOME": "ps-recursive-delete", "rd /s /q src": "cmd-tree-delete" };
    expect(await verdicts(Object.keys(notOnlyBuildOutput), { mode: "ask" })).toEqual(notOnlyBuildOutput);
  });
});
