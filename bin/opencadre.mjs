#!/usr/bin/env node
// The `opencadre` command of the npm package.
//
//   npx opencadre            run a hub on this computer, connect its AI tools, and open the console
//   npx opencadre ask ...    ask another installed coding agent, read-only (docs/ask.md); needs no hub
//
// Everything else (connect, doctor, inbox, ...) belongs to the helper package each hub serves, which matches that hub's
// build. This one never runs those, so it can never install helpers from a different build.

const [command = "start", ...rest] = process.argv.slice(2);
const only = (args) => { process.argv = [process.argv[0], process.argv[1], ...args]; };

if (command === "ask") {
  only(["ask", ...rest]);
  await import("../cli/bin/opencadre.mjs");
} else if (command === "start" || command.startsWith("-")) {
  only(["--setup", ...(command === "start" ? rest : [command, ...rest])]);
  await import("../scripts/quickstart.mjs");
} else {
  process.stderr.write(`Unknown command "${command}".

  npx opencadre          run a hub on this computer, connect your AI tools, and open the console
  npx opencadre ask      ask another installed coding agent a question

For connect, doctor and the other commands, copy the command from your hub's console: Add a computer.\n`);
  process.exit(2);
}
