/**
 * Prex
 *
 * @description Preview manager extended
 * @author Jack Ruder <jack@djl.foundation>
 * @copyright 2026 Jack Ruder
 * @see https://jack.djl.foundation
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { parseArgs } from "./cli.js";
import { isFrameworkCommand } from "./frameworks.js";

const cli = process.env.PREX_TEST_BINARY ?? join(import.meta.dir, "cli.ts");
const executable = process.env.PREX_TEST_BINARY ? [cli] : [process.execPath, "--no-env-file", cli];
const child = (source: string) => [process.execPath, "-e", source, "--"];
const server = "Bun.listen({hostname:'127.0.0.1',port:Number(process.env.PORT),socket:{data(){}}})";

const fixture = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "prex-test-" });
  const launch = ([program, ...args]: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
    Effect.scoped(Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const proc = yield* spawner.spawn(ChildProcess.make(program, args, {
        cwd: options.cwd ?? root, stdin: "ignore",
        env: { ...process.env, XDG_STATE_HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root, ...options.env },
      }));
      const [code, stdout, stderr] = yield* Effect.all([
        proc.exitCode,
        proc.stdout.pipe(Stream.decodeText(), Stream.mkString),
        proc.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ], { concurrency: "unbounded" });
      return { code, stdout, stderr };
    })).pipe(Effect.timeout("20 seconds"));
  const invoke = (args: string[], options?: Parameters<typeof launch>[1]) => launch([...executable, ...args], options);
  const ok = (args: string[], options?: Parameters<typeof invoke>[1]) => invoke(args, options).pipe(
    Effect.tap(({ code, stderr }) => Effect.sync(() => assert.equal(code, 0, stderr))),
    Effect.map(({ stdout }) => stdout),
  );
  return { fs, root, launch, invoke, ok };
});

function integration<A, E>(name: string, program: Effect.Effect<A, E,
  import("effect/Layer").Success<typeof BunServices.layer> | import("effect/Scope").Scope>) {
  test(name, () => Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(BunServices.layer))), 30_000);
}

test("short form preserves child arguments exactly", () => {
  const options = parseArgs(["bun", "run", "dev", "", "--label", "feature A"]);
  assert.deepEqual(options, {
    help: false,
    command: ["bun", "run", "dev", "", "--label", "feature A"],
  });
});

test("run form parses profile and port count before the separator", () => {
  const options = parseArgs(["run", "--ports", "2", "--profile", "portfolio", "--", "composer", "dev", "--turbo"]);
  assert.deepEqual(options, {
    help: false,
    count: 2,
    profile: "portfolio",
    command: ["composer", "dev", "--turbo"],
  });
});

test("short form accepts options before the program", () => {
  const options = parseArgs(["--profile", "vite", "--ports", "1", "node", "server.js"]);
  assert.deepEqual(options, {
    help: false,
    count: 1,
    profile: "vite",
    command: ["node", "server.js"],
  });
});

test("invalid counts and a missing run separator are rejected", () => {
  assert.throws(() => parseArgs(["run", "--ports", "0", "--", "dev"]), /1 bis 5/);
  assert.throws(() => parseArgs(["run", "dev"]), /nach '--'/);
});

test("Laravel adapters only claim server commands", () => {
  assert.equal(isFrameworkCommand(["php", "artisan", "serve"], "laravel"), true);
  assert.equal(isFrameworkCommand(["php", "artisan", "migrate"], "laravel"), false);
  assert.equal(isFrameworkCommand(["composer", "dev"], "laravel-vite"), true);
  assert.equal(isFrameworkCommand(["composer", "install"], "laravel-vite"), false);
});

integration("help, argv forwarding, port environment, exit status and start failures", Effect.gen(function* () {
  const { invoke, ok } = yield* fixture();
  const help = yield* ok(["--help"]);
  assert.match(help, /Usage:/);
  assert.match(help, /prex start -- composer dev/);
  assert.match(help, /scripts\.<name>\.services\.<service>/);
  assert.match(help, /https:\/\/prex\.djl\.foundation\/docs\/configuration/);
  const result = yield* invoke(["run", "--ports", "1", "--", ...child(
    "console.log(JSON.stringify({args:process.argv.slice(1),port:process.env.PORT,same:process.env.PORT===process.env.PREX_PORT}));process.exit(7)",
  ), "feature A", ""]);
  assert.equal(result.code, 7);
  const [, port] = result.stderr.match(/^Prex-Ports: (\d+)\nhttp:\/\/127.0.0.1:\1\n$/) ?? [];
  assert.ok(port);
  assert.deepEqual(JSON.parse(result.stdout), { args: ["feature A", ""], port, same: true });
  const missing = yield* invoke(["run", "--", "prex-command-that-does-not-exist"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /^prex: .*prex-command-that-does-not-exist/);
}));

integration("named scripts expand roles from the project root and support zero ports", Effect.gen(function* () {
  const { fs, root, invoke } = yield* fixture();
  const cwd = join(root, "nested");
  yield* fs.makeDirectory(cwd);
  yield* fs.makeDirectory(join(root, "config"));
  const command = child("console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1),url:process.env.SIGNALING_URL}))");
  yield* fs.writeFileString(join(root, "config", "prex.toml"), `
version = 1
[scripts.web]
ports = ["signalling", "web"]
command = ${JSON.stringify([...command, "--port", "{{port.web}}"])}
env = { SIGNALING_URL = "ws://{{host}}:{{port.signalling}}" }
[scripts.check]
command = ${JSON.stringify(child("process.exit(0)"))}
`);
  const web = yield* invoke(["web", "feature A"], { cwd });
  assert.equal(web.code, 0, web.stderr);
  const [, signalPort, webPort] = /^Prex-Ports: (\d+), (\d+)\n/.exec(web.stderr) ?? [];
  assert.ok(signalPort && webPort && signalPort !== webPort);
  assert.deepEqual(JSON.parse(web.stdout), {
    cwd: yield* fs.realPath(root), args: ["--port", webPort, "feature A"], url: `ws://127.0.0.1:${signalPort}`,
  });
  assert.deepEqual(yield* invoke(["check"], { cwd }), { code: 0, stderr: "", stdout: "" });
}));

integration("legacy hyphenated script names remain valid without ports", Effect.gen(function* () {
  const { fs, root, invoke } = yield* fixture();
  yield* fs.makeDirectory(join(root, "config"), { recursive: true });
  yield* fs.writeFileString(join(root, "config", "prex.toml"), `
version = 1
[scripts.check-all]
command = ${JSON.stringify([process.execPath, "-e", "console.log('ran')"])}
`);

  const result = yield* invoke(["check-all"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "ran\n");
}));

integration("generic commands keep the invocation directory when config is found above", Effect.gen(function* () {
  const { fs, root, invoke } = yield* fixture();
  const tools = join(root, "tools");
  yield* fs.makeDirectory(join(root, "config"), { recursive: true });
  yield* fs.makeDirectory(tools, { recursive: true });
  yield* fs.writeFileString(join(root, "config", "prex.toml"), 'version = 1\nframework = "generic"\n');
  yield* fs.writeFileString(join(tools, "dev-server"), "#!/bin/sh\npwd\n", { mode: 0o700 });

  const result = yield* invoke(["run", "--", "./dev-server"], { cwd: tools });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), yield* fs.realPath(tools));
}));

integration("portfolio profile sets two roles and removes its runtime directory", Effect.gen(function* () {
  const { fs, invoke } = yield* fixture();
  const output = yield* invoke(["--profile", "portfolio", ...child(
    "console.log(JSON.stringify({app:process.env.PREX_PORT_APP,vite:process.env.PREX_PORT_VITE,dir:process.env.HOMEPAGE_PREVIEW_ENV_DIR,exists:require('node:fs').existsSync(process.env.HOMEPAGE_PREVIEW_ENV_DIR)}))",
  )]);
  assert.equal(output.code, 0, output.stderr);
  const { app, vite, dir, exists } = JSON.parse(output.stdout);
  assert.ok(app && vite && app !== vite && exists);
  assert.equal(yield* fs.exists(dir), false);
  const invalid = yield* invoke(["--ports", "1", "--profile", "portfolio", ...child("")]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /genau 2 Ports/);
}));

integration("start, list, status, QR, stop and stop-all operate on live sessions", Effect.gen(function* () {
  const { fs, root, invoke, ok } = yield* fixture();
  yield* Effect.addFinalizer(() => invoke(["stop-all", "--json"]).pipe(Effect.ignore));
  const first = JSON.parse(yield* ok(["start", "--name", "web", "--json", "--", ...child(server)]));
  const second = JSON.parse(yield* ok(["start", "--name", "signalling", "--json", "--", ...child(server)]));
  assert.notEqual(first.urls[0].port, second.urls[0].port);
  assert.equal(JSON.parse(yield* ok(["status", "web", "--json"])).id, first.id);
  assert.equal(JSON.parse(yield* ok(["list", "--json"])).length, 2);
  const { url, qr } = JSON.parse(yield* ok(["qr", "web", "--json"]));
  assert.equal(url, first.urls[0].local);
  assert.match(qr, /[▄▀█]/);
  const { image } = JSON.parse(yield* ok(["qri", "web", "--json"]));
  assert.deepEqual(Array.from((yield* fs.readFile(image)).subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(JSON.parse(yield* ok(["stop", "web", "--json"])).id, first.id);
  assert.deepEqual(JSON.parse(yield* ok(["stop-all", "--json"])).map(({ id }: {id: string}) => id), [second.id]);
  assert.deepEqual(JSON.parse(yield* ok(["list", "--json"])), []);
  assert.deepEqual(yield* fs.readDirectory(join(root, "prex", "ports")), []);
}));

integration("foreground JSON and Tailscale cleanup preserve the CLI contract", Effect.gen(function* () {
  const { fs, root, invoke } = yield* fixture();
  yield* fs.writeFileString(join(root, "tailscale"), `#!/bin/sh
case "$1:$2" in
  status:--json) echo '{"BackendState":"Running","Self":{"DNSName":"prex.example.ts.net."}}';;
  serve:status) echo '{}';;
  serve:--tcp=*)
    test "$3" = "tcp://127.0.0.1:\${2#--tcp=}" || exit 9
    trap 'echo closed > "$XDG_STATE_HOME/serve-closed"; exit 0' TERM
    echo 'Press Ctrl+C to exit.'
    while :; do sleep .1; done;;
  *) exit 9;;
esac
`, { mode: 0o700 });
  const result = yield* invoke(["run", "--json", "-t", "--", ...child("console.log('child output')")],
    { env: { PATH: root + ":" + process.env.PATH } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "child output\n");
  const [url] = JSON.parse(result.stdout).urls;
  assert.equal(url.tailscale, `http://prex.example.ts.net:${url.port}`);
  assert.equal(yield* fs.readFileString(join(root, "serve-closed")), "closed\n");
}));

integration("custom port range reclaims stale reservations and releases on failure", Effect.gen(function* () {
  const { fs, root, invoke } = yield* fixture();
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  const directory = join(root, "prex");
  yield* Effect.ensuring(Effect.gen(function* () {
    yield* fs.makeDirectory(join(directory, "ports"), { recursive: true });
    yield* fs.writeFileString(join(directory, "config.json"), JSON.stringify({ version: 1, ports: { min: port, max: port } }));
    const blocked = yield* invoke(["--", ...child("")]);
    assert.equal(blocked.code, 1);
    assert.match(blocked.stderr, /Unable to reserve/);
  }), Effect.sync(() => probe.stop()));
  const record = join(directory, "ports", `port-${port}.json`);
  yield* fs.writeFileString(record, JSON.stringify({ version: 1, pid: 2147483647, port, runId: "stale" }));
  const failed = yield* invoke(["--", "prex-command-that-does-not-exist"]);
  assert.match(failed.stderr, /prex-command-that-does-not-exist/);
  assert.equal(yield* fs.exists(record), false);
  const reused = yield* invoke(["--json", "--", ...child("process.exit(0)")]);
  assert.equal(reused.code, 0, reused.stderr);
  assert.equal(JSON.parse(reused.stdout).urls[0].port, port);
}));

integration("QR accepts a direct URL and upgrade validates arguments and installation", Effect.gen(function* () {
  const { ok, invoke } = yield* fixture();
  assert.equal(JSON.parse(yield* ok(["QR", "https://example.com", "--json"])).url, "https://example.com/");
  const invalid = yield* invoke(["upgrade", "--invalid"]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /Usage: prex upgrade/);
  const unmanaged = yield* invoke(["upgrade", "--nightly"]);
  assert.equal(unmanaged.code, 1);
  assert.match(unmanaged.stderr, /Use the package manager/);
}));

integration("SIGTERM exits with 143 and frees the foreground port lease", Effect.gen(function* () {
  const { fs, root } = yield* fixture();
  const proc = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.spawn([...executable, "run", "--json", "--", ...child(server)], {
      cwd: root, stdout: "pipe", stderr: "inherit", stdin: "ignore",
      env: { ...process.env, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root },
    })),
    (proc) => Effect.promise(async () => {
      proc.kill("SIGTERM");
      await proc.exited;
    }),
  );
  const reader = proc.stdout.getReader();
  const output = yield* Effect.promise(() => reader.read()).pipe(Effect.timeout("10 seconds"));
  assert.ok(output.value);
  assert.equal(JSON.parse(new TextDecoder().decode(output.value)).urls.length, 1);
  proc.kill("SIGTERM");
  assert.equal(yield* Effect.promise(() => proc.exited).pipe(Effect.timeout("10 seconds")), 143);
  assert.deepEqual(yield* fs.readDirectory(join(root, "prex", "ports")), []);
}));

integration("failed background startup leaves no published session or port lease", Effect.gen(function* () {
  const { fs, root, invoke, ok } = yield* fixture();
  const result = yield* invoke(["start", "--name", "failed", "--json", "--", ...child("process.exit(9)")]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /vorzeitig beendet \(9\).*Log:/);
  assert.deepEqual(JSON.parse(yield* ok(["list", "--json"])), []);
  assert.deepEqual(yield* fs.readDirectory(join(root, "prex", "ports")), []);
}));

integration("managed upgrade downloads the installer and streams it to bash with the selected channel", Effect.gen(function* () {
  const { fs, root, launch } = yield* fixture();
  yield* fs.writeFileString(join(root, "channel"), "nightly\n");
  // Run the real upgrade Effect and bash in an isolated Bun process. Supply
  // the installation identity and HTTP response without touching the network.
  const script = `
    import assert from "node:assert/strict";
    import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
    import { BunServices } from ${JSON.stringify(import.meta.resolve("@effect/platform-bun"))};
    import { HttpClient, HttpClientResponse } from ${JSON.stringify(import.meta.resolve("effect/http"))};
    globalThis.PREX_COMPILED = true;
    process.execPath = process.env.PREX_INSTALL + "/bin/prex";
    const { upgrade } = await import(${JSON.stringify(new URL("./upgrade.ts", import.meta.url).href)});
    const client = HttpClient.make((request) => {
      assert.equal(request.url, "https://prex.djl.foundation/install");
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(
        'printf "%s %s\\\\n" "$1" "$PREX_INSTALL"; exit 12'
      )));
    });
    process.exitCode = await Effect.runPromise(upgrade(process.argv.slice(1)).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(BunServices.layer),
    ));
  `;
  const options = { env: { PREX_INSTALL: root } };
  const defaultChannel = yield* launch(child(script), options);
  assert.deepEqual(defaultChannel, { code: 12, stdout: `--nightly ${root}\n`, stderr: "" });
  const stable = yield* launch([...child(script), "--stable"], options);
  assert.deepEqual(stable, { code: 12, stdout: `--stable ${root}\n`, stderr: "" });
}));

integration("executable shell scripts preserve arguments and only inherit caller environment", Effect.gen(function* () {
  const { fs, root, ok } = yield* fixture();
  yield* fs.writeFileString(join(root, ".env"), "PREX_DOTENV_TEST=local\n");
  yield* fs.writeFileString(join(root, "plain"), 'printf "%s|%s|%s|%s\\n" "$0" "${PREX_DOTENV_TEST-unset}" "$1" "$2"\n', { mode: 0o700 });
  assert.equal(yield* ok(["--", "./plain", "feature A", ""]), "./plain|unset|feature A|\n");
  assert.equal(yield* ok(["--", "plain", "feature A", ""], { env: { PATH: root + ":" + process.env.PATH } }), `${join(root, "plain")}|unset|feature A|\n`);
}));

integration("version aliases report the package version", Effect.gen(function* () {
  const { fs, ok } = yield* fixture();
  const { version } = JSON.parse(yield* fs.readFileString(join(import.meta.dir, "../package.json")));
  assert.equal(yield* ok(["-v"]), version + "\n");
  assert.equal(yield* ok(["--version"]), version + "\n");
}));

integration("Effect log levels filter diagnostics and traces without changing child arguments or JSON", Effect.gen(function* () {
  const { invoke } = yield* fixture();
  const cmd = ["--json", "--", ...child("console.log(JSON.stringify(process.argv.slice(1)))"), "--loglevel", "ignore"];
  const debug = yield* invoke(["run", "--loglevel", "debug", ...cmd]);
  assert.equal(debug.code, 0, debug.stderr);
  assert.equal(JSON.parse(debug.stdout).urls.length, 1);
  assert.match(debug.stderr, /DEBUG.*Reserved preview ports/);
  assert.match(debug.stderr, /\["--loglevel","ignore"\]/);
  assert.doesNotMatch(debug.stderr, /"spanId":/);

  const trace = yield* invoke(["--loglevel=Trace", "run", ...cmd]);
  assert.equal(trace.code, 0, trace.stderr);
  assert.equal(JSON.parse(trace.stdout).urls.length, 1);
  const spans = trace.stderr.split("\n").filter((line) => line.startsWith('{"level":"TRACE"')).map((line) => JSON.parse(line));
  assert.ok(spans.some((span) => span.span === "reservePorts" && span.traceId && span.durationMs >= 0));

  const quiet = yield* invoke(["run", "--loglevel", "None", ...cmd]);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(quiet.stderr, '["--loglevel","ignore"]\n');
  const invalid = yield* invoke(["list", "--loglevel", "verbose"]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /--loglevel erwartet/);
}));

integration("Vite autodetection supports both start forms and parallel worktree ports", Effect.gen(function* () {
  const { fs, root, invoke, ok } = yield* fixture();
  const viteServer = `
    import { createServer } from 'node:http';
    const args = process.argv.slice(2);
    const value = (name) => args[args.indexOf(name) + 1];
    const host = value('--host');
    const port = Number(value('--port'));
    if (!host || !port || !args.includes('--strictPort')) process.exit(19);
    console.log(JSON.stringify({ host, port, strict: args.includes('--strictPort') }));
    createServer((_request, response) => response.end('vite-ready')).listen(port, host);
  `;
  const worktrees = [join(root, "worktree-a"), join(root, "worktree-b")];
  for (const worktree of worktrees) {
    yield* fs.makeDirectory(worktree, { recursive: true });
    yield* fs.makeDirectory(join(worktree, "config"), { recursive: true });
    yield* fs.writeFileString(join(worktree, "package.json"), JSON.stringify({
      packageManager: "bun@1.4.4", scripts: { dev: "node dev.mjs" }, devDependencies: { vite: "^7.0.0" },
    }));
    yield* fs.writeFileString(join(worktree, "config", "prex.toml"), 'version = 1\nframework = ""\n');
    yield* fs.writeFileString(join(worktree, "vite.config.ts"), "export default {}\n");
    yield* fs.writeFileString(join(worktree, "dev.mjs"), viteServer);
  }
  const [alias, direct] = yield* Effect.all([
    invoke(["start", "--name", "vite-a", "--json", "web"], { cwd: worktrees[0] }),
    invoke(["start", "--name", "vite-b", "--json", "--", "bun", "run", "dev"], { cwd: worktrees[1] }),
  ], { concurrency: "unbounded" });
  const aliasLog = alias.stderr.match(/Log: (.+)/)?.[1];
  const directLog = direct.stderr.match(/Log: (.+)/)?.[1];
  assert.equal(alias.code, 0, alias.stderr + (aliasLog ? yield* fs.readFileString(aliasLog) : ""));
  assert.equal(direct.code, 0, direct.stderr + (directLog ? yield* fs.readFileString(directLog) : ""));
  const first = JSON.parse(alias.stdout);
  const second = JSON.parse(direct.stdout);
  assert.notEqual(first.urls[0].port, second.urls[0].port);
  assert.equal((yield* Effect.promise(() => fetch(first.urls[0].local))).status, 200);
  assert.equal((yield* Effect.promise(() => fetch(second.urls[0].local))).status, 200);
  assert.match(alias.stderr, /Waiting for web readiness/);
  assert.match(yield* fs.readFileString(first.log), /"strict":true/);
  assert.match(yield* fs.readFileString(second.log), /"strict":true/);
  assert.deepEqual(JSON.parse(yield* ok(["stop-all", "--json"])).map(({ name }: { name: string }) => name).sort(), ["vite-a", "vite-b"]);
  assert.deepEqual(yield* fs.readDirectory(join(root, "prex", "ports")), []);
}));

integration("Laravel Artisan maintenance commands pass through unchanged", Effect.gen(function* () {
  const { fs, root, invoke } = yield* fixture();
  const bin = join(root, "bin");
  const argsFile = join(root, "php-args.txt");
  yield* fs.makeDirectory(bin, { recursive: true });
  yield* fs.writeFileString(join(root, "artisan"), "", { mode: 0o600 });
  yield* fs.writeFileString(join(root, "composer.json"), JSON.stringify({
    require: { "laravel/framework": "^12.0" },
  }));
  yield* fs.writeFileString(join(bin, "php"), [
    "#!/bin/sh",
    "printf '%s\\n' \"$@\" > \"$PREX_TEST_ARGS_FILE\"",
    "printf '%s\\n' \"$PORT\"",
    "",
  ].join("\n"), { mode: 0o700 });

  const result = yield* invoke(["run", "--", "php", "artisan", "migrate", "--force"], {
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}`, PREX_TEST_ARGS_FILE: argsFile },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual((yield* fs.readFileString(argsFile)).trim().split("\n"), ["artisan", "migrate", "--force"]);
  const port = result.stdout.trim();
  assert.match(port, /^\d+$/);
  assert.match(result.stderr, new RegExp(`http://127\\.0\\.0\\.1:${port}`));
}));

integration("Laravel and Vite auto-start in order with isolated session hot files", Effect.gen(function* () {
  const { fs, root, invoke, ok } = yield* fixture();
  const bin = join(root, "bin");
  const publicRoot = join(root, "public");
  const bootstrap = join(root, "bootstrap");
  const events = join(root, "events.log");
  yield* fs.makeDirectory(bin, { recursive: true });
  yield* fs.makeDirectory(publicRoot, { recursive: true });
  yield* fs.makeDirectory(bootstrap, { recursive: true });
  yield* fs.writeFileString(join(root, "artisan"), "#!/usr/bin/env php\n", { mode: 0o700 });
  yield* fs.writeFileString(join(bootstrap, "app.php"), "<?php return [];\n");
  yield* fs.writeFileString(join(publicRoot, "index.php"), "<?php\n");
  yield* fs.writeFileString(join(root, "composer.json"), JSON.stringify({ require: { "laravel/framework": "^12.0" } }));
  yield* fs.writeFileString(join(root, "package.json"), JSON.stringify({
    packageManager: "bun@1.4.4", scripts: { dev: "vite" }, devDependencies: { vite: "^7.0.0", "laravel-vite-plugin": "^2.0.0" },
  }));
  const viteScript = join(root, "fake-vite.mjs");
  const phpScript = join(root, "fake-php.mjs");
  yield* fs.writeFileString(viteScript, `
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    const port = Number(args[args.indexOf('--port') + 1]);
    fs.appendFileSync(process.env.PREX_TEST_EVENTS, 'vite|' + process.cwd() + '|' + port + '\\n');
    fs.mkdirSync('public', { recursive: true });
    fs.writeFileSync('public/hot', 'http://127.0.0.1:' + port);
    Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('vite') });
  `);
  yield* fs.writeFileString(phpScript, `
    import fs from 'node:fs';
    const port = Number(process.argv[2]);
    const hasHot = fs.existsSync('public/hot');
    fs.appendFileSync(process.env.PREX_TEST_EVENTS, 'app|' + process.cwd() + '|' + port + '|' + hasHot + '|' + process.env.SERVER_PORT + '|' + process.env.APP_URL + '\\n');
    if (!hasHot) process.exit(31);
    Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('laravel') });
  `);
  yield* fs.writeFileString(join(bin, "bun"), `#!/bin/sh\nshift 2\nexec "$PREX_TEST_BUN" "$PREX_TEST_VITE_SCRIPT" "$@"\n`, { mode: 0o700 });
  yield* fs.writeFileString(join(bin, "php"), `#!/bin/sh\nport=0\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--port" ]; then shift; port="$1"; fi; shift; done\nexec "$PREX_TEST_BUN" "$PREX_TEST_PHP_SCRIPT" "$port"\n`, { mode: 0o700 });
  const env = {
    PATH: bin + ":" + process.env.PATH,
    PREX_TEST_BUN: process.execPath,
    PREX_TEST_VITE_SCRIPT: viteScript,
    PREX_TEST_PHP_SCRIPT: phpScript,
    PREX_TEST_EVENTS: events,
  };
  const [left, right] = yield* Effect.all([
    invoke(["start", "--name", "laravel-a", "--json", "--", "composer", "dev"], { cwd: root, env }),
    invoke(["start", "--name", "laravel-b", "--json", "--", "composer", "dev"], { cwd: root, env }),
  ], { concurrency: "unbounded" });
  assert.equal(left.code, 0, left.stderr);
  assert.equal(right.code, 0, right.stderr);
  const sessions = [JSON.parse(left.stdout), JSON.parse(right.stdout)];
  const allPorts = sessions.flatMap((session) => session.urls.map(({ port }: { port: number }) => port));
  assert.equal(new Set(allPorts).size, 4);
  const lines = (yield* fs.readFileString(events)).trim().split("\n");
  const overlays = lines.filter((line) => line.startsWith("vite|")).map((line) => line.split("|")[1]);
  assert.equal(overlays.length, 2);
  assert.equal(new Set(overlays).size, 2);
  const indexContents = yield* fs.readFileString(join(publicRoot, "index.php"));
  yield* fs.writeFileString(join(publicRoot, "index.php"), "<?php // project file changed\n");
  for (const overlay of overlays) {
    assert.equal(yield* fs.readFileString(join(overlay, "public", "index.php")), indexContents);
    const viteIndex = lines.findIndex((line) => line.startsWith("vite|" + overlay + "|"));
    const appIndex = lines.findIndex((line) => line.startsWith("app|" + overlay + "|"));
    assert.ok(viteIndex >= 0 && appIndex > viteIndex);
    const app = lines[appIndex].split("|");
    assert.equal(app[3], "true");
    assert.equal(app[4], app[2]);
    assert.equal(app[5], `http://127.0.0.1:${app[2]}`);
    assert.equal(yield* fs.exists(join(overlay, "public", "hot")), true);
  }
  assert.equal(yield* fs.exists(join(publicRoot, "hot")), false);
  assert.equal(JSON.parse(yield* ok(["stop-all", "--json"])).length, 2);
  for (const overlay of overlays) assert.equal(yield* fs.exists(overlay), false);
}));

integration("three-service TOML graph injects URLs, orders startup, and waits for HTTP readiness", Effect.gen(function* () {
  const { fs, root, invoke, ok } = yield* fixture();
  const source = `
    const name = process.env.SERVICE_NAME;
    const healthyAt = Date.now() + (name === 'web' ? 350 : 0);
    console.log(JSON.stringify({ service: name, signaling: process.env.SIGNALING_URL, web: process.env.WEB_URL }));
    Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: (request) =>
      new Response('ready', { status: request.url.endsWith('/ready') && Date.now() < healthyAt ? 503 : 200 }) });
  `;
  const command = JSON.stringify(child(source));
  yield* fs.makeDirectory(join(root, "config"), { recursive: true });
  yield* fs.writeFileString(join(root, "config", "prex.toml"), `
version = 1
framework = ""

[scripts.stack.services.signalling]
command = ${command}
ports = ["signal"]
scheme = "ws"
readiness = "tcp"
env = { SERVICE_NAME = "signalling" }

[scripts.stack.services.web]
command = ${command}
ports = ["web"]
depends_on = ["signalling"]
readiness = { http = "/ready" }
env = { SERVICE_NAME = "web", SIGNALING_URL = "{{url.signalling}}" }

[scripts.stack.services.expo]
command = ${command}
ports = ["expo"]
depends_on = ["web"]
readiness = "tcp"
env = { SERVICE_NAME = "expo", WEB_URL = "{{url.web}}" }
`);
  const result = yield* invoke(["start", "--name", "stack", "--json", "stack"]);
  assert.equal(result.code, 0, result.stderr);
  const session = JSON.parse(result.stdout);
  const byName = Object.fromEntries(session.urls.map((url: { name: string }) => [url.name, url]));
  assert.deepEqual(Object.keys(byName).sort(), ["expo", "signalling", "web"]);
  assert.match(byName.signalling.local, /^ws:\/\//);
  assert.match(byName.web.local, /^http:\/\//);
  assert.equal((yield* Effect.promise(() => fetch(byName.web.local + "/ready"))).status, 200);
  const log = yield* fs.readFileString(session.log);
  const services = log.trim().split("\n").map((line: string) => JSON.parse(line));
  assert.deepEqual(services.map(({ service }: { service: string }) => service), ["signalling", "web", "expo"]);
  assert.equal(services[1].signaling, byName.signalling.local);
  assert.equal(services[2].web, byName.web.local);
  assert.equal(JSON.parse(yield* ok(["stop", "stack", "--json"])).id, session.id);
}));

integration("foreground HTTP readiness waits for a successful response", Effect.gen(function* () {
  const { fs, root, invoke } = yield* fixture();
  const source = `
    import { createServer } from 'node:http';
    const started = Date.now();
    const server = createServer((request, response) => {
      if (request.url === '/redirect') {
        console.log('/redirect 302');
        response.writeHead(302, { Location: '/available' }).end();
      } else if (request.url === '/available') {
        console.log('/available 204');
        response.writeHead(204).end();
      } else {
        const ready = Date.now() - started >= 400;
        console.log(ready ? '204' : '404');
        response.writeHead(ready ? 204 : 404).end();
      }
    }).listen(Number(process.env.PORT), '127.0.0.1');
    setTimeout(() => server.close(), 900);
  `;
  yield* fs.makeDirectory(join(root, "config"), { recursive: true });
  yield* fs.writeFileString(join(root, "config", "prex.toml"), `
version = 1
[scripts.health.services.web]
command = ${JSON.stringify(child(source))}
ports = ["web"]
readiness = { http = "/ready" }

[scripts.redirect.services.web]
command = ${JSON.stringify(child(source))}
ports = ["web"]
readiness = { http = "/redirect" }
`);

  const result = yield* invoke(["health"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /204/);
  assert.match(result.stdout, /404/);

  const redirected = yield* invoke(["redirect"]);
  assert.equal(redirected.code, 1, redirected.stderr);
  assert.match(redirected.stderr, /exited during startup/);
  assert.match(redirected.stdout, /\/redirect 302/);
  assert.doesNotMatch(redirected.stdout, /\/available 204/);
}));

integration("config validation, ambiguous detection, early failures, and process-tree cleanup are actionable", Effect.gen(function* () {
  const { fs, root, invoke, ok } = yield* fixture();
  const configRoot = join(root, "config");
  const portRecords = () => fs.readDirectory(join(root, "prex", "ports")).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
  );
  yield* fs.makeDirectory(configRoot, { recursive: true });
  const badGraph = `
version = 1
[scripts.stack.services.api]
command = ["bun", "-e", "setInterval(() => {}, 1000)"]
ports = ["api"]
depends_on = ["web"]
env = { WEB_URL = "{{url.web}}" }
[scripts.stack.services.web]
command = ["bun", "-e", "setInterval(() => {}, 1000)"]
ports = ["web"]
depends_on = ["api"]
env = { API_URL = "{{url.api}}" }
`;
  yield* fs.writeFileString(join(configRoot, "prex.toml"), badGraph);
  const invalid = yield* invoke(["start", "--json", "stack"]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /Abhängigkeitszyklus/);
  assert.deepEqual(yield* portRecords(), []);

  yield* fs.remove(join(configRoot, "prex.toml"));
  yield* fs.writeFileString(join(root, "package.json"), JSON.stringify({
    packageManager: "bun@1.4.4", scripts: { dev: "node dev.mjs" }, dependencies: { vite: "x", next: "x" },
  }));
  const ambiguous = yield* invoke(["start", "--json", "--", "bun", "run", "dev"]);
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.stderr, /mehrdeutig.*vite.*next|mehrdeutig.*next.*vite/i);
  assert.deepEqual(yield* portRecords(), []);

  yield* fs.writeFileString(join(root, "artisan"), "", { mode: 0o600 });
  yield* fs.writeFileString(join(root, "composer.json"), JSON.stringify({
    require: { "laravel/framework": "^12.0" },
  }));
  const ambiguousLaravel = yield* invoke(["start", "--json", "web"]);
  assert.equal(ambiguousLaravel.code, 1);
  assert.match(ambiguousLaravel.stderr, /mehrdeutig.*laravel-vite.*next/i);
  assert.deepEqual(yield* portRecords(), []);
  yield* fs.remove(join(root, "artisan"));
  yield* fs.remove(join(root, "composer.json"));

  const nextScript = `
    import { createServer } from 'node:http';
    const args = process.argv.slice(2);
    const host = args[args.indexOf('--hostname') + 1];
    const port = Number(args[args.indexOf('--port') + 1]);
    console.log(JSON.stringify({ framework: 'next', host, port }));
    createServer((_request, response) => response.end('next-ready')).listen(port, host);
  `;
  yield* fs.writeFileString(join(root, "dev.mjs"), nextScript);
  yield* fs.writeFileString(join(configRoot, "prex.toml"), 'version = 1\nframework = "next"\n');
  const overrideResult = yield* invoke(["start", "--name", "override", "--json", "--", "bun", "run", "dev"]);
  assert.equal(overrideResult.code, 0, overrideResult.stderr);
  const overrideSession = JSON.parse(overrideResult.stdout);
  assert.match(yield* fs.readFileString(overrideSession.log), /"framework":"next"/);
  assert.equal(JSON.parse(yield* ok(["stop", overrideSession.id, "--json"])).id, overrideSession.id);
  yield* fs.remove(join(configRoot, "prex.toml"));
  yield* fs.remove(join(root, "package.json"));

  const failure = yield* invoke(["start", "--name", "broken", "--json", "--", "prex-command-that-does-not-exist"]);
  assert.equal(failure.code, 1);
  assert.match(failure.stderr, /service "web".*prex-command-that-does-not-exist/i);
  assert.match(failure.stderr, /PATH/);
  assert.match(failure.stderr, /Log:/);
  assert.deepEqual(JSON.parse(yield* ok(["list", "--json"])), []);
  assert.deepEqual(yield* portRecords(), []);

  const pidFile = join(root, "descendant.pid");
  const tree = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.PREX_TEST_PID_FILE, String(child.pid));
    Bun.listen({ hostname: '127.0.0.1', port: Number(process.env.PORT), socket: { data() {} } });
  `;
  const session = JSON.parse(yield* ok(["start", "--name", "tree", "--json", "--", ...child(tree)], { env: { PREX_TEST_PID_FILE: pidFile } }));
  const descendant = Number(yield* fs.readFileString(pidFile));
  assert.ok(descendant > 0);
  assert.equal(JSON.parse(yield* ok(["stop", session.id, "--json"])).id, session.id);
  const gone = yield* Effect.promise(async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try { process.kill(descendant, 0); } catch { return true; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  });
  assert.equal(gone, true, `descendant process ${descendant} survived prex stop`);
}));
