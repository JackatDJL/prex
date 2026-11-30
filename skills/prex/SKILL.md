---
name: prex
description: Use when the user asks for a preview, a preview URL, or to start, inspect, share, or stop a local development server. Prex assigns free ports and manages named previews.
---

# Prex

1. Work from the target project and read its local preview instructions and `config/prex.toml`, if present. Prefer the project's named script or existing integration. Use `prex`, or use `npx --yes --package @jkxrx/prex prex` when the CLI is absent.
2. For a supported framework, use `prex start web` or `prex start -- bun run dev`. For Laravel with Vite, `prex start -- composer dev` starts the standard web and asset servers. Prex detects common stacks and passes their host/port flags. `framework = ""` requests detection, a framework name overrides detection, and `"generic"` keeps generic `PORT` behavior. For custom commands, Prex supplies `PORT` and `PREX_PORT`; use a named TOML service graph for multiple services, dependencies or cross-service URLs. For an attached process use `prex run -- <program> [args...]`.
3. Report the returned URL and session ID. Background starts wait for the framework adapter or TOML readiness check. If the task needs a stronger application-level check, also request the main page or project's health endpoint.
4. Use `--tailscale` only when the user wants Tailnet access. Report the returned Tailnet URL. For a QR, use `prex qr <id>`, or `prex qri <id> --json` and embed the PNG from the `image` field if the client supports local attachments.
5. Inspect with `prex list --json` or `prex status <id> --json`. Stop temporary previews you created with `prex stop <id>` when finished. Keep previews that the user asked to use running. Use the session ID to avoid stopping another preview with a similar name.

See [Prex configuration docs](https://prex.djl.foundation/docs/configuration/) for the service graph schema and [session docs](https://prex.djl.foundation/docs/sessions/) for readiness, JSON output and cleanup.
