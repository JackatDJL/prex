/**
 * Built-in development framework adapters.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { Effect, FileSystem, Path } from "effect";
import { copyFile, mkdir, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { task } from "./failure.js";
import type { ProjectService } from "./project-config.js";

export type Framework = "vite" | "next" | "astro" | "nuxt" | "sveltekit" | "laravel" | "laravel-vite";

export interface FrameworkPlan {
  readonly framework: Framework;
  readonly cwd: string;
  readonly projectRoot: string;
  readonly portRoles: readonly string[];
  readonly services: readonly ProjectService[];
  readonly projectOverlay: boolean;
}

type PackageJson = {
  packageManager?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

type ComposerJson = {
  require?: Record<string, string>;
  "require-dev"?: Record<string, string>;
};

const supported = ["vite", "next", "astro", "nuxt", "sveltekit", "laravel", "laravel-vite", "generic"] as const;
const packageManagers = ["bun", "npm", "pnpm", "yarn"] as const;

export function isFrameworkCommand(command: readonly string[], framework: Framework): boolean {
  if (command.length === 0) return true;
  const executable = command[0].split(/[\\/]/).at(-1)?.toLowerCase();
  const script = executable === "bun" && command[1] === "run" ? command[2]
    : (executable === "npm" || executable === "pnpm") && command[1] === "run" ? command[2]
      : executable === "yarn" ? command[1]
        : undefined;
  if (script === "dev" || script === "start" || script === "serve") return true;
  const laravelServe = isLaravelServe(command);
  const composerScript = executable === "composer"
    ? command[1] === "run" || command[1] === "run-script" ? command[2] : command[1]
    : undefined;
  const direct: Readonly<Record<Framework, readonly string[]>> = {
    vite: ["vite"], next: ["next"], astro: ["astro"], nuxt: ["nuxt"],
    sveltekit: ["svelte-kit"], laravel: [], "laravel-vite": [],
  };
  return direct[framework].includes(executable ?? "") ||
    ((framework === "laravel" || framework === "laravel-vite") && laravelServe) ||
    (framework === "laravel-vite" && composerScript === "dev");
}

function parseManifest<T>(source: string, label: string): T {
  try {
    return JSON.parse(source) as T;
  } catch (error) {
    throw new Error(label + " ist ungültiges JSON: " + (error instanceof Error ? error.message : String(error)));
  }
}

function dependencies(packageJson: PackageJson): Set<string> {
  return new Set(Object.keys({
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
    ...packageJson.optionalDependencies,
  }));
}

export const resolveFramework = Effect.fn("resolveFramework")(function* (root: string, framework?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (framework !== undefined && framework.trim() !== "") {
    const selected = framework.trim();
    if (!(supported as readonly string[]).includes(selected)) {
      return yield* Effect.fail(new Error('Unbekanntes framework "' + selected + '". Unterstützt: ' + supported.join(", ") + "."));
    }
    return selected === "generic" ? undefined : selected as Framework;
  }

  const packageSource = yield* fs.readFileString(path.join(root, "package.json")).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
  );
  const composerSource = yield* fs.readFileString(path.join(root, "composer.json")).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
  );
  const pkg = packageSource === undefined ? {} : parseManifest<PackageJson>(packageSource, "package.json");
  const composer = composerSource === undefined ? {} : parseManifest<ComposerJson>(composerSource, "composer.json");
  const deps = dependencies(pkg);
  const present = (file: string) => fs.exists(path.join(root, file));
  const hasLaravel = (yield* present("artisan")) && (
    Object.hasOwn(composer.require ?? {}, "laravel/framework") ||
    Object.hasOwn(composer["require-dev"] ?? {}, "laravel/framework")
  );
  const viteConfigFiles = yield* Effect.all([
    present("vite.config.js"), present("vite.config.ts"), present("vite.config.mjs"), present("vite.config.mts"),
  ]);
  const viteConfig = viteConfigFiles.some(Boolean);
  const hasVite = deps.has("vite") || viteConfig;
  const candidates: Framework[] = [];
  if (hasLaravel) candidates.push(hasVite ? "laravel-vite" : "laravel");
  if (deps.has("next") || (yield* present("next.config.js")) || (yield* present("next.config.mjs")) || (yield* present("next.config.ts"))) candidates.push("next");
  if (deps.has("astro") || (yield* present("astro.config.mjs")) || (yield* present("astro.config.ts")) || (yield* present("astro.config.js"))) candidates.push("astro");
  if (deps.has("nuxt") || (yield* present("nuxt.config.ts")) || (yield* present("nuxt.config.js"))) candidates.push("nuxt");
  if (deps.has("@sveltejs/kit")) candidates.push("sveltekit");
  if (!hasLaravel && candidates.length === 0 && hasVite) candidates.push("vite");
  else if (!hasLaravel && candidates.includes("next") && hasVite) candidates.push("vite");
  const unique = [...new Set(candidates)];
  if (unique.length > 1) {
    return yield* Effect.fail(new Error("Framework-Erkennung ist mehrdeutig (" + unique.join(", ") + "). Setze framework in config/prex.toml explizit."));
  }
  return unique[0];
});

function packageManager(pkg: PackageJson, files: ReadonlySet<string>): typeof packageManagers[number] {
  const declared = pkg.packageManager?.split("@")[0];
  if (declared && (packageManagers as readonly string[]).includes(declared)) return declared as typeof packageManagers[number];
  if (files.has("bun.lock") || files.has("bun.lockb")) return "bun";
  if (files.has("pnpm-lock.yaml")) return "pnpm";
  if (files.has("yarn.lock")) return "yarn";
  return "npm";
}

function scriptCommand(manager: typeof packageManagers[number], script: string): string[] {
  switch (manager) {
    case "bun": return ["bun", "run", script];
    case "npm": return ["npm", "run", script];
    case "pnpm": return ["pnpm", "run", script];
    case "yarn": return ["yarn", script];
  }
}

function addFlags(command: readonly string[], flags: readonly string[]): string[] {
  const copy = [...command];
  const executable = copy[0]?.split(/[\\/]/).at(-1);
  const packageManagerCommand = executable === "npm" || executable === "pnpm" || executable === "yarn" ||
    (executable === "bun" && copy[1] === "run");
  return [...copy, ...(packageManagerCommand ? ["--"] : []), ...flags];
}

function service(
  name: string,
  command: readonly string[],
  ports: readonly string[],
  readiness: ProjectService["readiness"],
  options: Partial<Pick<ProjectService, "dependsOn" | "environment" | "scheme">> = {},
): ProjectService {
  return {
    name,
    command,
    ports,
    readiness,
    dependsOn: options.dependsOn ?? [],
    environment: options.environment ?? {},
    scheme: options.scheme ?? "http",
  };
}

export const createFrameworkPlan = Effect.fn("createFrameworkPlan")(function* (
  root: string,
  framework: Framework,
  command: readonly string[],
  extraArgs: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const packageSource = yield* fs.readFileString(path.join(root, "package.json")).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
  );
  const pkg = packageSource === undefined ? {} : parseManifest<PackageJson>(packageSource, "package.json");
  const lockNames = ["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock"];
  const lockExists = yield* Effect.all(lockNames.map((file) => fs.exists(path.join(root, file))));
  const manager = packageManager(pkg, new Set(lockNames.filter((_name, index) => lockExists[index])));
  const provided = command.length > 0 ? [...command] : scriptCommand(manager, "dev");
  let services: ProjectService[];
  let projectOverlay = false;

  if (framework === "laravel-vite") {
    const viteCommand = addFlags(scriptCommand(manager, "dev"), ["--host", "{{host}}", "--port", "{{port.vite}}", "--strictPort", ...extraArgs]);
    const appCommand = isLaravelServe(command) ? command : ["php", "artisan", "serve"];
    services = [
      service("vite", viteCommand, ["vite"], { kind: "http", path: "/@vite/client" }),
      service("app", [...appCommand, "--host", "{{host}}", "--port", "{{port.app}}"], ["app"], { kind: "http", path: "/up" }, {
        dependsOn: ["vite"],
        environment: { SERVER_HOST: "{{host}}", SERVER_PORT: "{{port.app}}", APP_URL: "http://{{host}}:{{port.app}}" },
      }),
    ];
    projectOverlay = true;
  } else if (framework === "laravel") {
    const appCommand = isLaravelServe(command) ? command : ["php", "artisan", "serve"];
    services = [service("app", [...appCommand, "--host", "{{host}}", "--port", "{{port.app}}", ...extraArgs], ["app"], { kind: "http", path: "/up" }, {
      environment: { SERVER_HOST: "{{host}}", SERVER_PORT: "{{port.app}}", APP_URL: "http://{{host}}:{{port.app}}" },
    })];
  } else {
    const portRole = "web";
    let flags: string[];
    switch (framework) {
      case "vite": flags = ["--host", "{{host}}", "--port", "{{port.web}}", "--strictPort"]; break;
      case "next": flags = ["--hostname", "{{host}}", "--port", "{{port.web}}"]; break;
      // Astro does not expose Vite's strict-port flag through its CLI.
      case "astro": flags = ["--host", "{{host}}", "--port", "{{port.web}}"]; break;
      case "nuxt": flags = ["--host", "{{host}}", "--port", "{{port.web}}", "--strictPort"]; break;
      case "sveltekit": flags = ["--host", "{{host}}", "--port", "{{port.web}}"]; break;
      default: return yield* Effect.fail(new Error("Kein Adapter für " + framework + "."));
    }
    services = [service("web", addFlags(provided, [...flags, ...extraArgs]), [portRole], { kind: "http", path: "/" })];
  }

  return {
    framework,
    cwd: root,
    projectRoot: root,
    portRoles: services.flatMap(({ ports }) => ports),
    services,
    projectOverlay,
  } satisfies FrameworkPlan;
});

function isLaravelServe(command: readonly string[]): boolean {
  return command[0]?.split(/[\\/]/).at(-1)?.toLowerCase() === "php" &&
    command[1] === "artisan" && command[2] === "serve";
}

/**
 * Build a session-local Laravel project root using symlinks for source files.
 * Laravel and its Vite plugin resolve the default hot file through public/,
 * so a session-local public directory isolates it without editing the project.
 */
export const createLaravelProjectOverlay = Effect.fn("createLaravelProjectOverlay")(function* (root: string, destination: string) {
  const path = yield* Path.Path;
  const bootstrap = path.join(root, "bootstrap");
  const artisan = path.join(root, "artisan");
  const bootstrapApp = path.join(bootstrap, "app.php");
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(artisan)) || !(yield* fs.exists(bootstrapApp))) {
    return yield* Effect.fail(new Error("Laravel session overlay benötigt artisan und bootstrap/app.php; starte Laravel mit einem expliziten TOML-Servicegraph."));
  }
  yield* task(async () => {
    await mkdir(destination, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (["artisan", "bootstrap", "public"].includes(entry.name)) continue;
      await symlink(join(root, entry.name), join(destination, entry.name));
    }
    await mkdir(join(destination, "bootstrap"), { recursive: true, mode: 0o700 });
    for (const entry of await readdir(bootstrap, { withFileTypes: true })) {
      if (entry.name === "app.php") continue;
      await symlink(join(bootstrap, entry.name), join(destination, "bootstrap", entry.name));
    }
    await copyFile(bootstrapApp, join(destination, "bootstrap", "app.php"));
    await copyFile(artisan, join(destination, "artisan"));
    await mkdir(join(destination, "public"), { recursive: true, mode: 0o700 });
    const publicRoot = join(root, "public");
    const publicEntries = await readdir(publicRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of publicEntries) {
      if (entry.name === "hot") continue;
      const source = join(publicRoot, entry.name);
      const target = join(destination, "public", entry.name);
      if (entry.name === "index.php") await copyFile(source, target);
      else await symlink(source, target);
    }
  });
  return destination;
});
