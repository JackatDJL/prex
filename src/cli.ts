#!/usr/bin/env -S bun --no-env-file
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

import { Cause, Effect, Exit, FileSystem, LogLevel, Logger, Option, References, Scope, Tracer } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { FetchHttpClient } from "effect/http";
import { BunServices } from "@effect/platform-bun";
import { createConnection } from "node:net";
import { asError, attempt, task } from "./failure.js";
import { compiled, upgrade } from "./upgrade.js";
import { constants as osConstants } from "node:os";
import { fileURLToPath } from "node:url";
import { prepareRun } from "./integrations.js";
import { reservePorts } from "./ports.js";
import { createFrameworkPlan, createLaravelProjectOverlay, isFrameworkCommand, resolveFramework } from "./frameworks.js";
import { loadProjectConfig, type ExpandedService, type ProjectService } from "./project-config.js";
import { serveTailnet, renderQr, printQr } from "./endpoints.js";
import { listSessions, runSession, selectSession, startSession, stopSession, type Endpoint, type Session } from "./sessions.js";

export interface CliOptions {
  readonly help: boolean;
  readonly profile?: string;
  readonly count?: number;
  readonly command: readonly string[];
  readonly name?: string;
  readonly json?: true;
  readonly tailscale?: true;
  readonly qr?: true;
  readonly image?: true;
  readonly external?: true;
}

const usage = `Usage:
  prex <script> [arguments…] (config/prex.toml or detected framework)
  prex [--ports N] [--profile NAME] <program> [arguments…]
  prex run [--ports N] [--profile NAME] -- <program> [arguments…]

  prex start [--name NAME] [options] <script|web> [arguments…]
  prex start [options] -- <program> [arguments…]
  prex status|stop [NAME|ID] [--json]
  prex list|stop-all [--json]
  prex upgrade [--stable | --nightly]
  prex qr|qri [NAME|ID|URL] [-i|--image] [--json]

Project startup:
  prex start web                 Use a matching TOML script or detect a dev server
  prex start -- bun run dev      Adapt a recognized framework command
  prex start -- composer dev    Start the detected Laravel/Vite pair

Set framework = "" in config/prex.toml to detect from project files, or set a
framework name to override detection. Use "generic" for PORT-only behavior.
For multiple processes, define [scripts.<name>.services.<service>] tables with
command, ports, depends_on, env, scheme, and readiness fields. See:
https://prex.djl.foundation/docs/configuration/

Options:
  -t, --tailscale  Forward reserved ports with private Tailscale Serve
  --json           Print machine-readable results
  -qr, --qr, --QR  Render a terminal QR for the first URL
  -i, --image      Write a PNG QR to a temporary directory
  --ports N       Reserve 1 to 5 ports (default: integration-specific)
  --profile NAME  Select a project integration profile
  --loglevel LEVEL  Effect diagnostics to stderr (All, Trace, Debug, Info, Warn, Error, Fatal, None)
  -v, --version   Show the installed version
  -h, --help      Show this help

The child process runs in the current directory with inherited standard streams.`;

export function parseArgs(argv: readonly string[]): CliOptions {
  if (argv.length === 0 || (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h"))) {
    return { help: true, command: [] };
  }

  const explicitRun = argv[0] === "run";
  const args = explicitRun ? argv.slice(1) : argv;
  let index = 0;
  let profile: string | undefined;
  let count: number | undefined;
  const flags: Omit<CliOptions, "help" | "command"> = {};
  const options = (command: readonly string[]) => ({ ...optionsWithCommand(profile, count, command), ...flags });

  while (index < args.length) {
    const arg = args[index];
    if (arg === "--") {
      const command = args.slice(index + 1);
      if (command.length === 0) throw new Error("Nach '--' fehlt das Startprogramm.");
      return { ...options(command), ...(!explicitRun ? { external: true as const } : {}) };
    }
    if (arg === "--help" || arg === "-h") {
      if (index !== args.length - 1) throw new Error("--help muss allein stehen.");
      return { help: true, command: [] };
    }
    if (arg === "--json" || arg === "-t" || arg === "--tailscale" || arg === "-qr" || arg === "--qr" || arg === "--QR" || arg === "-i" || arg === "--image") {
      const key = arg === "--json" ? "json" : arg === "-t" || arg === "--tailscale" ? "tailscale"
        : arg === "-i" || arg === "--image" ? "image" : "qr";
      Object.assign(flags, { [key]: true });
      index += 1;
      continue;
    }
    if (arg === "--ports" || arg === "--profile" || arg === "--name") {
      const value = args[index + 1];
      if (value === undefined || value === "--" || value.startsWith("--")) {
        throw new Error(`${arg} benötigt einen Wert.`);
      }
      if (arg === "--ports") {
        if (!/^[1-5]$/.test(value)) throw new Error("--ports erwartet eine ganze Zahl von 1 bis 5.");
        if (count !== undefined) throw new Error("--ports darf nur einmal angegeben werden.");
        count = Number(value);
      } else if (arg === "--name") {
        if (flags.name !== undefined || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error("Ungültiger Session-Name.");
        Object.assign(flags, { name: value });
      } else {
        if (profile !== undefined) throw new Error("--profile darf nur einmal angegeben werden.");
        profile = value;
      }
      index += 2;
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unbekannte Prex-Option: ${arg}`);
    if (explicitRun) throw new Error("Bei 'prex run' muss das Programm nach '--' stehen.");
    return options(args.slice(index));
  }

  throw new Error(explicitRun ? "'prex run' benötigt '-- <Programm>'." : "Es fehlt ein Startprogramm.");
}

function optionsWithCommand(
  profile: string | undefined,
  count: number | undefined,
  command: readonly string[],
): CliOptions {
  return {
    help: false,
    ...(profile === undefined ? {} : { profile }),
    ...(count === undefined ? {} : { count }),
    command,
  };
}

function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (osConstants.signals[signal] ?? 0);
}

function serviceUrl(service: ExpandedService, port: number): string {
  return `${service.scheme}://127.0.0.1:${port}`;
}

function serviceEndpoints(services: readonly ExpandedService[], tailnetHost?: string): Endpoint[] {
  const priority = (name: string) => name === "web" ? 0 : name === "app" ? 1 : 2;
  return services.flatMap((service) => service.ports.map((port) => ({
    name: service.name,
    scheme: service.scheme,
    port,
    local: serviceUrl(service, port),
    ...(tailnetHost ? { tailscale: `${service.scheme}://${tailnetHost}:${port}` } : {}),
  }))).sort((a, b) => priority(a.name ?? "") - priority(b.name ?? ""));
}

function probeTcp(port: number) {
  return Effect.callback<boolean>((resume) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(500, () => socket.destroy());
    socket.once("connect", () => { resume(Effect.succeed(true)); socket.destroy(); });
    socket.once("error", () => resume(Effect.succeed(false)));
    socket.once("close", () => resume(Effect.succeed(false)));
    return Effect.sync(() => { socket.destroy(); });
  });
}

function probeHttp(url: string) {
  return Effect.promise(() => (async () => {
    try {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(750) });
      await response.body?.cancel();
      return response.status >= 200 && response.status < 300;
    } catch { return false; }
  })());
}

function serviceExitError(service: ExpandedService, child: Bun.Subprocess) {
  return task(() => child.exited).pipe(Effect.flatMap((code) => Effect.fail(new Error(
    `Service "${service.name}" exited during startup (${code}): ${service.command.join(" ")}. Startbefehl vorzeitig beendet (${code}). Check the command and its project dependencies; see the Prex session log for output.`,
  ))));
}

function waitForReadiness(
  service: ExpandedService,
  report: (message: string) => void,
  activeChildren: () => readonly { service: ExpandedService; child: Bun.Subprocess }[],
) {
  return Effect.gen(function* () {
    if (service.ports.length === 0 && !service.readiness) return;
    const readiness = service.readiness ?? { kind: "tcp" as const };
    if (service.ports.length === 0) return yield* Effect.fail(new Error(`Service "${service.name}" has readiness configured but no port.`));
    const targets = service.ports.map((port) => readiness.kind === "http"
      ? `http://127.0.0.1:${port}${readiness.path}`
      : `127.0.0.1:${port}`);
    report(`Waiting for ${service.name} readiness at ${targets.join(", ")}`);
    const started = Date.now();
    let nextNotice = 8_000;
    while (Date.now() - started < 30_000) {
      const results = yield* Effect.forEach(service.ports, (port) => readiness.kind === "http"
        ? probeHttp(`http://127.0.0.1:${port}${readiness.path}`)
        : probeTcp(port), { concurrency: "unbounded" });
      if (results.every(Boolean)) return;
      const elapsed = Date.now() - started;
      if (elapsed >= nextNotice) {
        report(`Still waiting for ${service.name} (${Math.floor(elapsed / 1000)}s)`);
        nextNotice += 8_000;
      }
      const exits = activeChildren().map(({ service: running, child }) => serviceExitError(running, child));
      if (exits.length) {
        const exited = exits.reduce((left, right) => Effect.raceFirst(left, right));
        yield* Effect.raceFirst(Effect.sleep(250), exited);
      } else {
        yield* Effect.sleep(250);
      }
    }
    return yield* Effect.fail(new Error(`Service "${service.name}" did not become ready within 30 seconds at ${targets.join(", ")}. Check its bind address, port flags, and startup output.`));
  });
}

function withHeartbeat<A, E, R>(operation: Effect.Effect<A, E, R>, report: (message: string) => void, message: string) {
  return Effect.gen(function* () {
    const heartbeatScope = yield* Scope.make();
    yield* Effect.forkScoped(Effect.forever(Effect.sleep("8 seconds").pipe(
      Effect.tap(() => Effect.sync(() => report(message))),
    ))).pipe(Scope.provide(heartbeatScope));
    return yield* operation.pipe(Effect.ensuring(Scope.close(heartbeatScope, Exit.void)));
  });
}

function termination(background?: AbortSignal) {
  return Effect.callback<NodeJS.Signals>((resume) => {
    const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => {
      const onSignal = () => finish(signal);
      process.on(signal, onSignal);
      return [signal, onSignal] as const;
    });
    const onStop = () => finish("SIGTERM");
    const cleanup = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      background?.removeEventListener("abort", onStop);
    };
    const finish = (signal: NodeJS.Signals) => {
      cleanup();
      resume(Effect.succeed(signal));
    };
    background?.addEventListener("abort", onStop, { once: true });
    if (background?.aborted) onStop();
    return Effect.sync(cleanup);
  });
}

const run = Effect.fn("run")(function* (
  options: CliOptions,
  named: boolean,
  background?: {
    signal: AbortSignal;
    ready: (urls: Endpoint[], cwd: string) => Effect.Effect<void, Error>;
    progress: (message: string) => void;
  },
) {
  let exitSignal: NodeJS.Signals = "SIGTERM";
  const lifecycle = Effect.gen(function* () {
    const { command, profile, count } = options;
    const invocationCwd = process.cwd();
    const report = (message: string) => {
      if (background) background.progress(message);
      else if (process.stderr.isTTY) process.stderr.write(`Prex: ${message}\n`);
    };
    report("Reading project settings and detecting framework");
    const scriptName = named && !profile && !options.external && /^[a-zA-Z0-9_-]+$/.test(command[0])
      ? command[0]
      : undefined;
    const project = yield* withHeartbeat(
      loadProjectConfig(process.cwd(), scriptName), report, "Still reading project settings",
    );
    const script = project.script;
    const framework = script || profile ? undefined : yield* withHeartbeat(
      resolveFramework(project.cwd, project.framework), report, "Still detecting framework from project files",
    );
    if (framework) report(`Detected framework: ${framework}`);
    const webAlias = named && !options.external && command[0] === "web";
    const frameworkOverride = Boolean(project.framework?.trim());
    const useFramework = Boolean(framework && (frameworkOverride || webAlias || isFrameworkCommand(command, framework)));
    if (framework && !useFramework) report("Using generic PORT for this custom command");

    let cwd = project.cwd;
    let projectRoot = project.cwd;
    let portRoles: string[];
    let expand: (ports: readonly number[]) => ExpandedService[];
    let overlay = false;

    if (script) {
      portRoles = [...script.portRoles];
      if (count !== undefined && count !== portRoles.length) {
        return yield* Effect.fail(new Error("Das Projekt-Script legt seine Portanzahl fest."));
      }
      expand = (ports) => script.expand(ports, command.slice(1));
    } else if (profile) {
      const prepared = yield* prepareRun({ cwd, profile, count, command });
      portRoles = Array.from({ length: prepared.count }, (_value, index) => `profile_${index + 1}`);
      expand = (ports) => [{
        name: profile,
        command: prepared.command,
        ports,
        dependsOn: [],
        environment: prepared.environment(ports),
        readiness: undefined,
        scheme: "http",
      }];
    } else if (framework && useFramework) {
      const selectedCommand = webAlias ? [] : command;
      const extraArgs = webAlias ? command.slice(1) : [];
      const plan = yield* createFrameworkPlan(project.cwd, framework, selectedCommand, extraArgs);
      portRoles = [...plan.portRoles];
      overlay = plan.projectOverlay;
      cwd = plan.cwd;
      projectRoot = plan.projectRoot;
      if (count !== undefined && count !== portRoles.length) {
        return yield* Effect.fail(new Error(`Framework ${framework} requires ${portRoles.length} reserved port(s).`));
      }
      expand = (ports) => expandFrameworkServices(plan.services, portRoles, ports);
    } else {
      cwd = invocationCwd;
      projectRoot = invocationCwd;
      portRoles = Array.from({ length: count ?? 1 }, (_value, index) => `port_${index + 1}`);
      expand = (ports) => {
        const environment: NodeJS.ProcessEnv = {
          PREX_HOST: "127.0.0.1",
          ...(ports[0] === undefined ? {} : { PORT: String(ports[0]), PREX_PORT: String(ports[0]) }),
        };
        ports.forEach((port, index) => { environment[`PREX_PORT_${index + 1}`] = String(port); });
        return [{ name: "web", command, ports, dependsOn: [], environment, readiness: undefined, scheme: "http" }];
      };
    }

    if (portRoles.length > 5) return yield* Effect.fail(new Error("Ein Prex-Start kann höchstens fünf Ports reservieren."));
    const serviceCount = portRoles.length;
    if (serviceCount === 0 && (options.tailscale || options.qr || options.image)) {
      return yield* Effect.fail(new Error("Diese Option benötigt mindestens einen Port."));
    }
    report(`Reserving ${serviceCount} port(s)`);
    const reservation = serviceCount ? yield* withHeartbeat(
      reservePorts(serviceCount), report, "Still reserving free ports",
    ) : undefined;
    const ports = reservation?.ports ?? [];
    yield* Effect.logDebug("Reserved preview ports", ports);
    const services = expand(ports);
    if (services.reduce((total, service) => total + service.ports.length, 0) !== ports.length) {
      return yield* Effect.fail(new Error("Service graph port assignments do not match the reserved ports."));
    }
    const tailnet = options.tailscale ? yield* serveTailnet(ports) : undefined;
    const urls = serviceEndpoints(services, tailnet?.host);
    if (reservation) yield* reservation.releaseProbes;

    let serviceCwd = cwd;
    if (overlay) {
      const fs = yield* FileSystem.FileSystem;
      const runtime = yield* fs.makeTempDirectoryScoped({ prefix: "prex-laravel-" });
      serviceCwd = yield* withHeartbeat(
        createLaravelProjectOverlay(projectRoot, `${runtime}/project`), report, "Still preparing the Laravel session overlay",
      );
      report("Created session-local Laravel/Vite runtime overlay");
    }

    const children: Array<{ service: ExpandedService; child: Bun.Subprocess }> = [];
    yield* Effect.acquireRelease(Effect.sync(() => children), (running) => stopServiceGroups(running, exitSignal));
    const runServices = Effect.gen(function* () {
      for (const service of services) {
        report(`Starting ${service.name}: ${service.command.join(" ")}`);
        const env = { ...process.env, ...service.environment };
        const spawnOptions = {
          cwd: serviceCwd, env, detached: true, stdin: "inherit",
          stdout: options.json && !background ? 2 : "inherit",
          stderr: "inherit",
        } as const;
        let child: Bun.Subprocess;
        try {
          child = Bun.spawn([...service.command], spawnOptions);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOEXEC") {
            const [program, ...args] = service.command;
            const scriptPath = program.includes("/") ? program : Bun.which(program, { cwd: serviceCwd, PATH: env.PATH }) ?? program;
            child = Bun.spawn(["/bin/sh", scriptPath, ...args], spawnOptions);
          } else {
            const reason = error instanceof Error ? error.message : String(error);
            return yield* Effect.fail(new Error(`Could not start service "${service.name}" (${service.command.join(" ")}): ${reason}. Check that the program is installed and available on PATH.`));
          }
        }
        children.push({ service, child });
        const mustCheck = Boolean(background) || services.length > 1 || service.readiness !== undefined;
        if (mustCheck && (service.ports.length > 0 || service.readiness)) {
          yield* waitForReadiness(service, report, () => children);
        }
      }

      if (background) {
        const earlyExit = children.map(({ service, child }) => serviceExitError(service, child))
          .reduce((left, right) => Effect.raceFirst(left, right));
        yield* Effect.raceFirst(background.ready(urls, projectRoot), earlyExit);
      }
      else {
        if (!options.json) printUrls(urls, true);
        const qr = options.qr || options.image ? yield* renderQr(preferredUrl(urls), Boolean(options.image)) : undefined;
        if (options.json) process.stdout.write(JSON.stringify({ urls, ...qr }) + "\n");
        else if (qr) printQr(qr, process.stderr);
      }

      const results = children.map(({ child, service }) => task(() => child.exited).pipe(Effect.map((code) => ({ code, service, child }))));
      const result = results.length ? results.reduce((left, right) => Effect.raceFirst(left, right)).pipe(Effect.map(({ code, child }) => {
        const signal = child.signalCode;
        return typeof signal === "string" ? signalExitCode(signal) : typeof signal === "number" ? 128 + signal : code;
      })) : Effect.succeed(0);
      return yield* tailnet ? Effect.raceFirst(result, tailnet.closed) : result;
    });

    return yield* runServices;
  });
  return yield* Effect.raceFirst(Effect.scoped(lifecycle), termination(background?.signal).pipe(
    Effect.map((signal) => {
      exitSignal = signal;
      return signalExitCode(signal);
    }),
  ));
});

function expandFrameworkServices(
  services: readonly ProjectService[],
  roles: readonly string[],
  ports: readonly number[],
): ExpandedService[] {
  const render = (template: string) => template.replace(/\{\{([^{}]*)\}\}/g, (_match, key: string) => {
    if (key === "host") return "127.0.0.1";
    const index = key.startsWith("port.") ? roles.indexOf(key.slice(5)) : -1;
    if (index >= 0) return String(ports[index]);
    throw new Error(`Unknown framework placeholder {{${key}}}.`);
  });
  return services.map((service) => {
    const assigned = service.ports.map((role) => ports[roles.indexOf(role)]);
    const environment: NodeJS.ProcessEnv = {
      PREX_HOST: "127.0.0.1",
      ...(assigned[0] === undefined ? {} : { PORT: String(assigned[0]), PREX_PORT: String(assigned[0]) }),
    };
    roles.forEach((role, index) => {
      const port = ports[index];
      if (port !== undefined) {
        environment[`PREX_PORT_${index + 1}`] = String(port);
        environment[`PREX_PORT_${role.toUpperCase()}`] = String(port);
      }
    });
    for (const [key, value] of Object.entries(service.environment)) environment[key] = render(value);
    return {
      name: service.name,
      command: service.command.map(render),
      ports: assigned,
      dependsOn: service.dependsOn,
      environment,
      readiness: service.readiness,
      scheme: service.scheme,
    };
  });
}

function stopServiceGroups(running: readonly { service: ExpandedService; child: Bun.Subprocess }[], signal: NodeJS.Signals) {
  const send = (child: Bun.Subprocess, childSignal: NodeJS.Signals) => {
    try { process.kill(-child.pid, childSignal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  return Effect.tryPromise({
    try: async () => {
      for (const { child } of running) send(child, signal);
      await Promise.all(running.map(async ({ child }) => Promise.race([
        child.exited,
        new Promise((resolve) => setTimeout(resolve, 3_000)),
      ])));
      for (const { child } of running) send(child, "SIGKILL");
      await Promise.all(running.map(({ child }) => child.exited));
    },
    catch: (error) => error instanceof Error ? error : new Error(String(error)),
  }).pipe(Effect.orDie);
}

function printUrls(urls: Endpoint[], foreground = false) {
  const output = foreground ? process.stderr : process.stdout;
  if (foreground && urls.length) output.write(`Prex-Ports: ${urls.map(({ port }) => port).join(", ")}\n`);
  for (const url of urls) output.write(`${url.local}${url.tailscale ? `  ${url.tailscale}` : ""}\n`);
}

function preferredUrl(urls: Endpoint[]): string {
  const endpoint = urls.find(({ name }) => name === "web") ?? urls.find(({ scheme }) => !scheme || scheme === "http" || scheme === "https") ?? urls[0];
  if (!endpoint) throw new Error("Keine URL für diese Session.");
  return endpoint.tailscale ?? endpoint.local;
}

function printSessions(sessions: Session[], json: boolean, plural: boolean) {
  if (json) {
    process.stdout.write(JSON.stringify(plural ? sessions : sessions[0]) + "\n");
    return;
  }
  if (!sessions.length) process.stdout.write("Keine laufenden Sessions.\n");
  for (const session of sessions) {
    process.stdout.write(`${session.name} (${session.id})\n`);
    printUrls(session.urls);
    process.stdout.write(`Log: ${session.log}\n`);
  }
}

const manage = Effect.fn("manage")(function* (action: string, args: readonly string[]) {
  const json = args.includes("--json");
  const image = action === "qri" || args.includes("-i") || args.includes("--image");
  const qr = action.toLowerCase() === "qr" || action === "qri";
  const selectors = args.filter((arg) => arg !== "--json" && !(qr && (arg === "-i" || arg === "--image")));
  const bulk = action === "list" || action === "stop-all";
  if (selectors.some((arg) => arg.startsWith("-")) || selectors.length > (bulk ? 0 : 1)) {
    return yield* Effect.fail(new Error(`Ungültige Argumente für 'prex ${action}'.`));
  }
  const target = selectors[0];
  if (qr) {
    const direct = /^https?:\/\/[^\s]+$/i.test(target ?? "")
      ? yield* attempt(() => new URL(target).href)
      : undefined;
    const all = direct ? [] : yield* listSessions();
    const url = direct ?? (yield* attempt(() => preferredUrl(selectSession(all, target).urls)));
    const result = yield* renderQr(url, image);
    if (json) process.stdout.write(JSON.stringify(result) + "\n");
    else printQr(result, process.stdout);
    return 0;
  }
  const all = yield* listSessions();
  const sessions = bulk ? all : [yield* attempt(() => selectSession(all, target))];
  if (action === "stop" || action === "stop-all") {
    const settled = yield* Effect.forEach(sessions, (session) => Effect.exit(stopSession(session)), { concurrency: "unbounded" });
    const stopped = sessions.filter((_, index) => Exit.isSuccess(settled[index]));
    printSessions(stopped, json, bulk);
    const failed = settled.flatMap((result) => Exit.isFailure(result) ? [asError(Cause.squash(result.cause)).message] : []);
    if (failed.length) return yield* Effect.fail(new Error(failed.join("\n")));
    return 0;
  }
  printSessions(sessions, json, bulk);
  return 0;
});
const managementCommands = ["status", "stop", "list", "stop-all", "qr", "QR", "qri"];

function extractLogLevel(argv: readonly string[]) {
  const args: string[] = argv[0] === "__session" ? argv.slice(0, 3) : [];
  const firstOptionIndex = args.length;
  let level: LogLevel.LogLevel | undefined;
  let management = false;
  for (let index = firstOptionIndex; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--loglevel" || arg.startsWith("--loglevel=")) {
      if (level) throw new Error("--loglevel darf nur einmal angegeben werden.");
      const value = arg === "--loglevel" ? argv[++index] : arg.slice("--loglevel=".length);
      level = LogLevel.values.find((candidate) => candidate.toLowerCase() === value?.toLowerCase());
      if (!level) throw new Error(`--loglevel erwartet ${LogLevel.values.join(", ")}.`);
      continue;
    }
    if (arg === "--") {
      args.push(...argv.slice(index));
      break;
    }
    if (args.length === 0 && (managementCommands.includes(arg) || arg === "upgrade")) {
      management = true;
    } else if (!management && !arg.startsWith("-") &&
      !(args.length === 0 && (arg === "start" || arg === "run"))) {
      args.push(...argv.slice(index));
      break;
    }
    args.push(arg);
    if (!management && ["--ports", "--profile", "--name"].includes(arg) && index + 1 < argv.length) {
      args.push(argv[++index]);
    }
  }
  return { args, level };
}

const stderrTracer = Tracer.make({
  span(options) {
    const span = Tracer.nativeTracer.span(options);
    const end = span.end.bind(span);
    span.end = (endTime, exit) => {
      end(endTime, exit);
      if (!span.sampled) return;
      const parent = Option.getOrUndefined(span.parent);
      process.stderr.write(JSON.stringify({
        level: "TRACE",
        span: span.name,
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: parent?.spanId,
        durationMs: Number(endTime - options.startTime) / 1e6,
        outcome: exit._tag,
      }) + "\n");
    };
    return span;
  },
});

export const main = (argv: readonly string[]) => attempt(() => extractLogLevel(argv)).pipe(
  Effect.flatMap(({ args, level }) => {
    const program = execute(args, level).pipe(Effect.provideService(Logger.LogToStderr, true));
    if (!level) return program;
    return program.pipe(
      Effect.provideService(References.MinimumLogLevel, level),
      Effect.withTracer(level === "All" || level === "Trace" ? stderrTracer : Tracer.nativeTracer),
    );
  }),
);

const execute = Effect.fn("prex")(function* (argv: readonly string[], level?: LogLevel.LogLevel) {
  const [action, ...args] = argv;
  yield* Effect.logDebug("Prex command dispatch");
  if (argv.length === 1 && (action === "-v" || action === "--version")) {
    process.stdout.write(packageJson.version + "\n");
    return 0;
  }
  if (action === "upgrade") return yield* upgrade(args);
  if (action === "__session") {
    const [id, name, ...raw] = args;
    return yield* runSession(id, name, (signal, ready, progress) =>
      attempt(() => parseArgs(raw)).pipe(Effect.flatMap((options) => run(options, true, {
        signal, ready, progress,
      }))));
  }
  if (managementCommands.includes(action)) return yield* manage(action, args);
  const background = action === "start";
  const raw = background ? args : argv;
  const options = yield* attempt(() => parseArgs(raw));
  if (options.help) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  if (background) {
    const name = options.name ?? options.command[0];
    const workerArgs = level ? ["--loglevel", level, ...raw] : raw;
    const session = yield* startSession(fileURLToPath(import.meta.url), workerArgs, name, compiled);
    if (!options.json) printSessions([session], false, false);
    const qr = options.qr || options.image ? yield* attempt(() => preferredUrl(session.urls)).pipe(Effect.flatMap((url) => renderQr(url, Boolean(options.image)))) : undefined;
    if (options.json) process.stdout.write(JSON.stringify({ ...session, ...qr }) + "\n");
    else if (qr) printQr(qr, process.stdout);
    return 0;
  }
  if (options.name) return yield* Effect.fail(new Error("--name ist nur mit 'start' verfügbar."));
  return yield* run(options, action !== "run");
});

if (compiled || import.meta.main) {
  // Prex forwards the original signal to its child group and owns the exit code.
  const exit = await Effect.runPromiseExit(main(process.argv.slice(2)).pipe(Effect.provide([BunServices.layer, FetchHttpClient.layer])));
  if (Exit.isSuccess(exit)) process.exitCode = exit.value;
  else {
    process.stderr.write(`prex: ${asError(Cause.squash(exit.cause)).message}\n`);
    process.exitCode = 1;
  }
}
