/**
 * Prex project configuration and service graph decoding.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Effect, FileSystem, Path } from "effect";
import { parse } from "smol-toml";

const host = "127.0.0.1";
const rolePattern = /^[a-z][a-z0-9_]*$/;
const variablePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type Readiness = { readonly kind: "tcp" } | { readonly kind: "http"; readonly path: string };

export interface ProjectService {
  readonly name: string;
  readonly command: readonly string[];
  readonly ports: readonly string[];
  readonly dependsOn: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly readiness?: Readiness;
  readonly scheme: string;
}

export interface ProjectScript {
  readonly cwd: string;
  readonly name: string;
  readonly services: readonly ProjectService[];
  readonly portRoles: readonly string[];
  readonly expand: (assignedPorts: readonly number[], extraArgs: readonly string[]) => ExpandedService[];
}

export interface ExpandedService {
  readonly name: string;
  readonly command: readonly string[];
  readonly ports: readonly number[];
  readonly dependsOn: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly readiness?: Readiness;
  readonly scheme: string;
}

export interface ProjectConfig {
  readonly cwd: string;
  readonly framework?: string;
  readonly script?: ProjectScript;
}

function table(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function validRoles(value: unknown, label: string): string[] {
  if (!strings(value) || new Set(value).size !== value.length || !value.every((role) => rolePattern.test(role))) {
    throw new Error(`${label} erwartet eindeutige Portrollen aus Kleinbuchstaben, Zahlen und Unterstrichen.`);
  }
  return value;
}

function parseReadiness(value: unknown): Readiness | undefined {
  if (value === undefined) return undefined;
  if (value === "tcp") return { kind: "tcp" };
  const entry = table(value);
  if (entry && typeof entry.http === "string" && entry.http.startsWith("/")) {
    return { kind: "http", path: entry.http };
  }
  throw new Error('readiness erwartet "tcp" oder { http = "/health" }.');
}

function decodeService(name: string, value: unknown): ProjectService {
  const entry = table(value);
  if (!entry) throw new Error(`Service ${name} muss eine TOML-Tabelle sein.`);
  const { command, ports = [], depends_on = [], env = {}, readiness, scheme = "http" } = entry;
  if (!strings(command) || !command[0]) throw new Error(`Service ${name}: command braucht ein nichtleeres Programm und String-Argumente.`);
  if (!Array.isArray(depends_on) || !depends_on.every((dependency) => typeof dependency === "string")) {
    throw new Error(`Service ${name}: depends_on muss eine Liste von Servicenamen sein.`);
  }
  if (typeof scheme !== "string" || !/^[a-z][a-z0-9+.-]*$/.test(scheme)) {
    throw new Error(`Service ${name}: scheme ist ungültig.`);
  }
  const roles = validRoles(ports, `Service ${name}: ports`);
  const parsedReadiness = parseReadiness(readiness);
  if (parsedReadiness && roles.length === 0) throw new Error(`Service ${name}: readiness benötigt mindestens einen Port.`);
  const environment = table(env);
  if (!environment || Object.entries(environment).some(([key, value]) =>
    !variablePattern.test(key) || key.startsWith("PREX_") || typeof value !== "string"
  )) {
    throw new Error(`Service ${name}: env erwartet String-Werte und gültige Variablennamen außerhalb von PREX_*.`);
  }
  return {
    name,
    command,
    ports: roles,
    dependsOn: depends_on as string[],
    environment: environment as Record<string, string>,
    readiness: parsedReadiness,
    scheme,
  };
}

function topologicalOrder(services: readonly ProjectService[]): ProjectService[] {
  const byName = new Map(services.map((service) => [service.name, service]));
  if (byName.size !== services.length || services.some(({ name }) => !rolePattern.test(name))) {
    throw new Error("Service-Namen müssen eindeutig sein und mit Kleinbuchstaben beginnen.");
  }
  for (const service of services) {
    for (const dependency of service.dependsOn) {
      if (!byName.has(dependency)) throw new Error(`Service ${service.name}: unbekannte Abhängigkeit ${dependency}.`);
      if (dependency === service.name) throw new Error(`Service ${service.name} darf nicht von sich selbst abhängen.`);
    }
  }
  const ordered: ProjectService[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (service: ProjectService) => {
    if (visited.has(service.name)) return;
    if (visiting.has(service.name)) throw new Error(`Abhängigkeitszyklus bei Service ${service.name}.`);
    visiting.add(service.name);
    for (const dependency of service.dependsOn) visit(byName.get(dependency)!);
    visiting.delete(service.name);
    visited.add(service.name);
    ordered.push(service);
  };
  for (const service of services) visit(service);
  return ordered;
}

function decodeScript(cwd: string, name: string, value: unknown): ProjectScript {
  const entry = table(value);
  if (!entry) throw new Error("Script muss eine TOML-Tabelle sein.");

  if (entry.services !== undefined && !table(entry.services)) {
    throw new Error("services muss eine Tabelle mit benannten Services sein.");
  }
  const serviceTable = table(entry.services);
  let services: ProjectService[];
  if (serviceTable) {
    if (entry.command !== undefined || entry.ports !== undefined || entry.env !== undefined) {
      throw new Error("Ein Script mit services darf command, ports und env nicht zusätzlich auf Script-Ebene definieren.");
    }
    services = Object.entries(serviceTable).map(([serviceName, service]) => decodeService(serviceName, service));
    if (services.length === 0) throw new Error("services darf nicht leer sein.");
  } else {
    const { command, ports = [], env = {} } = entry;
    if (!strings(command) || !command[0]) throw new Error("command braucht ein nichtleeres Programm und String-Argumente.");
    const roles = validRoles(ports, "ports");
    const environment = table(env);
    if (!environment || Object.entries(environment).some(([key, value]) =>
      !variablePattern.test(key) || key.startsWith("PREX_") || typeof value !== "string"
    )) {
      throw new Error("env erwartet String-Werte und gültige Variablennamen außerhalb von PREX_*.");
    }
    services = [{
      name: rolePattern.test(name) ? name : "web",
      command,
      ports: roles,
      dependsOn: [],
      environment: environment as Record<string, string>,
      scheme: "http",
    }];
  }

  const ordered = topologicalOrder(services);
  const portRoles = ordered.flatMap(({ ports }) => ports);
  if (portRoles.length > 5 || new Set(portRoles).size !== portRoles.length) {
    throw new Error("Ein Script erwartet bis zu fünf eindeutige Ports über alle Services.");
  }

  const serviceByName = new Map(ordered.map((service) => [service.name, service]));
  const render = (template: string, assignedPorts: readonly number[]) => template.replace(/\{\{([^{}]*)\}\}/g, (_match, key: string) => {
    if (key === "host") return host;
    if (key.startsWith("port.")) {
      const index = portRoles.indexOf(key.slice(5));
      if (index >= 0) return String(assignedPorts[index]);
    }
    if (key.startsWith("url.")) {
      const dependency = serviceByName.get(key.slice(4));
      const role = dependency?.ports[0];
      const index = role ? portRoles.indexOf(role) : -1;
      if (dependency && index >= 0) return `${dependency.scheme}://${host}:${assignedPorts[index]}`;
    }
    throw new Error(`Unbekannter Platzhalter {{${key}}}.`);
  });

  for (const service of ordered) {
    for (const dependency of service.dependsOn) {
      const roles = serviceByName.get(dependency)?.ports ?? [];
      if (roles.length === 0) throw new Error(`Service ${service.name}: Abhängigkeit ${dependency} braucht mindestens einen Port.`);
    }
    for (const template of [...service.command, ...Object.values(service.environment)]) {
      for (const [, dependency] of template.matchAll(/\{\{url\.([a-z][a-z0-9_]*)\}\}/g)) {
        if (!service.dependsOn.includes(dependency)) {
          throw new Error(`Service ${service.name}: {{url.${dependency}}} benötigt depends_on = ["${dependency}"].`);
        }
      }
      render(template, portRoles.map(() => 0));
    }
  }

  return {
    cwd,
    name,
    services: ordered,
    portRoles,
    expand(assignedPorts, extraArgs) {
      if (assignedPorts.length !== portRoles.length) {
        throw new Error(`Erwartet werden ${portRoles.length} Ports, erhalten wurden ${assignedPorts.length}.`);
      }
      const primary = ordered.find(({ name }) => name === "web") ?? ordered[0];
      return ordered.map((service) => {
        const rolePorts = service.ports.map((role) => assignedPorts[portRoles.indexOf(role)]);
        const overrides: NodeJS.ProcessEnv = {
          PREX_HOST: host,
          ...(rolePorts[0] === undefined ? {} : { PORT: String(rolePorts[0]), PREX_PORT: String(rolePorts[0]) }),
        };
        for (const [index, port] of assignedPorts.entries()) {
          overrides[`PREX_PORT_${index + 1}`] = String(port);
          overrides[`PREX_PORT_${portRoles[index].toUpperCase()}`] = String(port);
        }
        for (const role of service.ports) {
          const port = assignedPorts[portRoles.indexOf(role)];
          overrides[`PREX_PORT_${role.toUpperCase()}`] = String(port);
        }
        for (const [serviceName, target] of serviceByName) {
          const role = target.ports[0];
          const index = role ? portRoles.indexOf(role) : -1;
          if (index >= 0) overrides[`PREX_URL_${serviceName.toUpperCase()}`] = `${target.scheme}://${host}:${assignedPorts[index]}`;
        }
        for (const [key, template] of Object.entries(service.environment)) overrides[key] = render(template, assignedPorts);
        return {
          name: service.name,
          command: [...service.command.map((arg) => render(arg, assignedPorts)), ...(service === primary ? extraArgs : [])],
          ports: rolePorts,
          dependsOn: service.dependsOn,
          environment: overrides,
          readiness: service.readiness,
          scheme: service.scheme,
        };
      });
    },
  };
}

/** Load the nearest project config, while still allowing framework autodetection without TOML. */
export const loadProjectConfig = Effect.fn("loadProjectConfig")(function* (cwd: string, scriptName?: string) {
  const fs = yield* FileSystem.FileSystem;
  const { dirname, join, resolve } = yield* Path.Path;
  for (let root = resolve(cwd); ; root = dirname(root)) {
    const path = join(root, "config", "prex.toml");
    const source = yield* fs.readFileString(path).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
    );
    if (source !== undefined) {
      return yield* Effect.try({
        try: () => {
          const config = parse(source);
          if (config.version !== 1) throw new Error("version muss 1 sein.");
          if (config.framework !== undefined && typeof config.framework !== "string") {
            throw new Error("framework muss ein String sein; leer bedeutet automatische Erkennung.");
          }
          const scripts = config.scripts === undefined ? {} : table(config.scripts);
          if (!scripts) throw new Error("[scripts] muss eine Tabelle sein.");
          return {
            cwd: root,
            ...(typeof config.framework === "string" ? { framework: config.framework } : {}),
            ...(scriptName && Object.hasOwn(scripts, scriptName)
              ? { script: decodeScript(root, scriptName, scripts[scriptName]) }
              : {}),
          } satisfies ProjectConfig;
        },
        catch: (error) => new Error(`${path}${scriptName ? ` (Script ${scriptName})` : ""}: ${String(error instanceof Error ? error.message : error)}`),
      });
    }
    if (dirname(root) === root) return { cwd: resolve(cwd) } satisfies ProjectConfig;
  }
});

/** Kept as a small compatibility wrapper for existing callers. */
export const findProjectScript = Effect.fn("findProjectScript")(function* (cwd: string, name: string) {
  return (yield* loadProjectConfig(cwd, name)).script;
});
