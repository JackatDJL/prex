# Framework adapters and integrations

Prex detects common development stacks at each start from `package.json`, `composer.json`, framework config files and Laravel's `artisan`. Detection is read-only and has no persistent cache. A project can set `framework = ""` for automatic detection, provide a built-in framework name to override it, or use `framework = "generic"` to keep only the generic `PORT` behavior.

Built-in adapters cover Vite, Next.js, Astro, Nuxt, SvelteKit, Laravel and Laravel with Vite. They select each framework's host/port flags, environment and readiness probe. A detected Laravel/Vite app starts Vite first and waits for `/@vite/client`, then starts `php artisan serve` and checks `/up`. The app and Vite process use a temporary symlink view of the project; `artisan`, `bootstrap/app.php` and `public/index.php` are copied into that view so Laravel resolves its bootstrap and public directory under the session directory. This makes the default `public/hot` path private to that session and leaves tracked project files unchanged. Stop the Prex session to remove the temporary view and terminate both service process groups.

The automatic Laravel adapter covers the conventional web server and Vite asset server. It does not infer extra queue workers, log tailers, or arbitrary `composer dev` commands. Define those explicitly with `[scripts.<name>.services.<service>]` tables in `config/prex.toml`.

## Legacy portfolio profile

The `portfolio` profile and `examples/portfolio-runner.mjs` remain available for projects already using the older `HOMEPAGE_PREVIEW_*` contract. New Laravel/Vite projects do not need that profile or a copied runner; use `prex start web`, `prex start -- composer dev`, or a TOML service graph instead. The profile is maintained for compatibility and is not the path for new framework support.
