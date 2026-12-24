---
sidebar_position: 0
---

# CLI Installation

The Rayfin CLI (`@microsoft/rayfin-cli`) scaffolds projects,
runs local infrastructure, and deploys to Microsoft Fabric.
This page covers how to install it and verify it is working.

## Prerequisites

- [Node.js](https://nodejs.org/) 20 or later
- [Docker Desktop](https://www.docker.com/products/docker-desktop/)
  (or Docker Engine on Linux) for local development

## Installation

### New project

Scaffold a project from a template.
This installs the CLI automatically as a dev dependency:

```bash
npm create @microsoft/rayfin@latest my-app
cd my-app
```

### Existing project

If you already have a project and want to add Rayfin,
install the CLI as a dev dependency first:

```bash
npm install --save-dev @microsoft/rayfin-cli
```

Then run the interactive setup to create the `rayfin/`
directory with starter configuration files:

```bash
npx rayfin init
```

## Verify the installation

Confirm the CLI is available and check the installed version:

```bash
npx rayfin --version
```

You should see the version number printed to the terminal.

Run `npx rayfin --help` to list all available commands:

```bash
npx rayfin --help
```

## First steps

In standard interactive Fabric workflows, `npm run dev` (`rayfin dev`) and `npx rayfin up` prompt for sign-in automatically when no session is cached.
To sign in ahead of time or switch accounts from your project directory (with `@microsoft/rayfin-cli` installed), run:

```bash
npx rayfin login
```

For additional sign-in options and status checks,
see [Sign in](../app-backend/deploy.md#sign-in).

Start the complete development session:

```bash
npm run dev
```

The bundled templates' script runs `rayfin dev`.
It provisions or reuses the Fabric backend, applies declared state, generates framework environment variables, and starts the frontend and enabled Functions locally.

Apply schema changes after updating your data models:

```bash
npx rayfin up db apply
```

## Update the CLI

To get the latest version:

```bash
npm update --save
npm install
```

Verify the update:

```bash
npx rayfin --version
```

## Next steps

- [CLI Quickstart](./quickstart.md) for a full walkthrough
  of creating, developing, and deploying a project.
- [CLI command reference](./index.md) for the complete
  list of commands and options.
- [Build your first Rayfin app](../getting-started/create-app-with-cli.md)
  for a step-by-step tutorial.
