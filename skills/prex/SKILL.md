---
name: prex
description: Use when the user asks for a preview, a preview URL, or to start, inspect, share, or stop a local development server. Prex assigns free ports and manages named previews.
---

# Prex

1. Work from the target project and read its local preview instructions and `config/prex.toml`, if present. Prefer the project's named script or existing integration. Use `prex`, or use `bunx --package @jkxrx/prex prex` when the CLI is absent.
2. For a supported framework, use `prex start web` or `prex start -- bun run dev`. In a detected Laravel/Vite project, Prex starts the standard Vite and `php artisan serve` processes; it does not run the project's `composer dev` script or its extra workers. Use a named TOML service graph for additional processes, dependencies or cross-service URLs. For a custom server, define a script whose command reads `PORT`, or use a framework name override for a supported adapter. For an attached process use `prex run -- <program> [args...]`.
3. Report the returned URL and session ID. Background starts wait for the framework adapter or TOML readiness check. If the task needs a stronger application-level check, also request the main page or project's health endpoint.
4. Use `--tailscale` only when the user wants Tailnet access. Report the returned Tailnet URL. For a QR, use `prex qr <id>`, or `prex qri <id> --json` and embed the PNG from the `image` field if the client supports local attachments.
5. Inspect with `prex list --json` or `prex status <id> --json`. Stop temporary previews you created with `prex stop <id>` when finished. Keep previews that the user asked to use running. Use the session ID to avoid stopping another preview with a similar name.

See [Prex configuration docs](https://prex.djl.foundation/docs/configuration/) for the service graph schema and [session docs](https://prex.djl.foundation/docs/sessions/) for readiness, JSON output and cleanup.
