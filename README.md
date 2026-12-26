<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme/hero.svg" />
    <img src="./assets/readme/hero.svg" alt="LenDeck — Make room for better work." width="1200" />
  </picture>
</p>

<h1 align="center">A home for your AI coding work.</h1>

<p align="center">Conversations, tools, and collaboration in one browser or desktop workspace.</p>

**English** · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [Docs](./docs/README.md) · [Releases](https://github.com/LenceLink/len-deck/releases)

> Forked from [xing-shuyin/pi-web-ui](https://github.com/xing-shuyin/pi-web-ui) (MIT). Released under the [GNU AGPL v3.0 License](./LICENSE).

![The LenDeck workspace in action](./assets/readme/workspace.gif)

[Watch the walkthrough · MP4](./assets/readme/showcase.mp4)

## Your project, within reach

| Keep your flow                                                                                                                      | Make room for more                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **Conversations that stay organized.** Run parallel conversations, revisit history, and bring files and images into the discussion. | **A choice of engines.** Work with pi, DSH, Claude Code, and Codex, with capabilities specific to each engine.  |
| **Tools beside the conversation.** Browse and edit files, preview changes, open a terminal, and inspect Git status and diffs.       | **Collaboration you can follow.** Connect work on a canvas, coordinate Bot groups, and reach connected devices. |
| **A workspace that feels like yours.** Choose themes and languages, with layouts for desktop and mobile.                            | **Room to extend.** Add Skills, MCP servers, plugins, and UI extensions as your workflow grows.                 |

## Start from source

Requires **Node.js 22.19.0 or later**.

```bash
git clone https://github.com/LenceLink/len-deck.git
cd len-deck
npm install
npm run build
npm link
```

Then run `len .` from any project directory (`len` and `len-deck` are equivalent commands; all subcommands and options work with each). Without `npm link`, run `node bin/pi-web-ui.mjs [directory]`.

> Once published to npm, you will also be able to install with `npm install -g len-deck@latest`.

Open `http://127.0.0.1:8788` if the browser does not open automatically.
In workspace settings, configure a model provider and its credentials, select a model, and send your first task.

Prefer a packaged app? Choose an [Electron desktop build or Windows portable package](https://github.com/LenceLink/len-deck/releases).

[Deployment & installation guide](./docs/deployment.md) · [Workspace documentation](./docs/README.md)

## More than one way to work

Use chat for a focused task, parallel conversations for separate threads, and subagents for delegated work.
Plan mode, goal mode, and review delegation provide different ways to organize execution.
Tool approvals let you review tool actions as part of that workflow.

The workspace supports **pi, DSH, Claude Code, and Codex** through their respective integrations.
Session formats, configuration, tools, and available controls vary by engine.

In a pi-hosted workspace, native CLI conversations can also run local pi, Claude Code, Codex, or a configured DSH terminal profile.
These are interactive terminal sessions that use each CLI's own installation, login, and permissions; they do not inherit every chat feature.

[Execution modes](./docs/goal-conversation-design.md) · [Native CLI details](./docs/architecture-terminal.md#原生-cli-工作台)

## Give the work a canvas

Connect task steps, follow runs, and inspect logs and artifacts in a visual workflow.
Canvas collaboration brings handoffs and review into view, so the shape of a larger task stays readable.

![The canvas workspace in action](./assets/readme/canvas.gif)

Canvas supports execution tracking, approval branches, and reviewable artifacts.
Where Git isolation is enabled and supported, changes remain available for inspection and explicit adoption.

[Canvas architecture and behavior](./docs/architecture-canvas.md)

## Connect people, agents, and machines

Use the device center to work with connected machines and their supported remote desktop and file capabilities.
Bot groups bring device-backed agents into a shared conversation for coordination and task dispatch.

Extend the workspace with **Skills, MCP, and plugins**: add tools, reusable instructions, or your own interface contributions.
Browse the [plugin catalog](./plugins/catalog.json), or start with the [plugin SDK](./plugin-sdk/README.md).

[Device center](./docs/device-center.md) · [Bot groups and collaboration](./docs/device-collaboration.md) · [MCP and browser tools](./docs/architecture-browser.md)

## Pick your place to work

| Entry point                     | A good fit for                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------- |
| **Web**                         | Opening the workspace in a browser, locally or through a configured service.     |
| **Electron desktop**            | A desktop application with a built-in browser and local workflow integration.    |
| **Windows portable**            | A packaged Windows entry point; check the release notes for included components. |
| **Background service / Docker** | Keeping the workspace available on your own machine or server.                   |

Model credentials are configured separately from the app installation.
For remote access, use the deployment guide to configure authentication and your network entry point.

[Deployment guide](./docs/deployment.md) · [CLI and environment](./docs/env-vars.md)

## Build with us

To run from source:

```bash
git clone https://github.com/LenceLink/len-deck.git
cd len-deck
npm ci
npm run dev
```

The default development frontend is `http://localhost:5173`.
See the [development guide](./docs/development.md) for checks, builds, and contribution conventions, or explore the [documentation index](./docs/README.md).

## Repository & Releases

- **Repository:** [len-deck](https://github.com/LenceLink/len-deck)
- **Issues:** [Issues](https://github.com/LenceLink/len-deck/issues)
- **Releases:** [Downloads and release notes](https://github.com/LenceLink/len-deck/releases)

Thanks to [pi](https://github.com/badlogic/pi-mono) and its contributors for the upstream coding-agent foundation.

Based on [xing-shuyin/pi-web-ui](https://github.com/xing-shuyin/pi-web-ui) (MIT); see [NOTICE](./NOTICE) for upstream copyright and license details.

Licensed under [GNU AGPL v3.0](./LICENSE).
