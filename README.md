# MMGIS-Plugins

Official plugin collection for [MMGIS](https://github.com/NASA-AMMOS/MMGIS) — vetted tools, backends, and components maintained by the MMGIS team.

## Installation

```bash
# From within your MMGIS installation:
npm run plugins -- install https://github.com/NASA-AMMOS/MMGIS-Plugins.git

# Or install only specific plugins:
npm run plugins -- install MMGIS-Plugins --only PluginA,PluginB

# Then install plugin dependencies and rebuild:
npm run plugins:install
npm run build
```

## Available Plugins

| Plugin    | Type    | Tier         | Description                                                                             | Notes                             |
| --------- | ------- | ------------ | ---------------------------------------------------------------------------------------- | ---------------------------------- |
| Agent     | backend | experimental | AI Agent backend — LLM providers (Azure AI Foundry, Gemini), generic MMGIS tool registry, and REST routes exposed at /api/agent. |  |
| AgentChat | tool    | experimental | Natural-language chat panel that sends queries to the Agent backend and renders tool-call results directly on the map. | Requires the Agent backend plugin. |
| Analysis  | tool    | experimental | A graphing and analysis tool for data visualization and statistical analysis.             | Backend server not yet released.  |
| Chemistry | tool    | official     | Display chemistry percentages via graphs of a clicked point.                             |                                    |
| CopilotMCP | backend | experimental | Model Context Protocol server (official MCP SDK, Streamable HTTP at /api/copilot-mcp/mcp) exposing every MMGIS Assistant capability as MCP tools. Map actions run in a live MMGIS browser session and return the verified resulting state. See [README](backend/CopilotMCP/README.md) and [COVERAGE](backend/CopilotMCP/COVERAGE.md). | Disabled unless `WITH_COPILOT_MCP=true`. Requires Agent and AgentChat (declared in `pluginDependencies`). Its MCP SDK is installed by `npm run plugins:install`. |
| CopilotMCPBridge | component | experimental | Connects a logged-in MMGIS page to CopilotMCP so the user's MCP clients can drive that mission's map with the Assistant's own handlers. | Enable per mission. Dormant unless CopilotMCP is enabled. |
| Isochrone | tool    | official     | Find the range of locations accessible to an explorer within a given time                |                                    |
| S3MissionFiles | backend | experimental | Serves mission files that are not on disk from an S3 prefix, so relative URLs (such as images named in GeoJSON) resolve to S3 under the mission's access control. Read-only; the browser caches. See [README](backend/S3MissionFiles/README.md). | Disabled unless `MISSIONS_S3_URI` is set. |
| Segment   | tool    | experimental | Segment map features using SAM3 AI model with text prompts.                              | Backend server not yet released.  |
| Workflows | tool, backend | experimental | Submit jobs to an external workflows API and add completed runs' outputs as map layers. | Requires an external workflows API; set its base URL in the tool's configuration. |

## Plugin Tiers

| Tier             | Meaning                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| **official**     | Fully supported and tested against the latest MMGIS release                                        |
| **experimental** | Functional but may have breaking changes between releases and may rely on unreleased code/services |

## Structure

```
MMGIS-Plugins/
├── tools/
│   └── PluginName/
│       └── plugin.json
├── backend/
│   └── PluginName/
│       ├── plugin.json
│       └── plugin.js
└── components/
    └── PluginName/
        └── plugin.json
```

Each plugin has a `plugin.json` manifest with metadata, dependencies, and configuration. See the [MMGIS Plugin System docs](https://github.com/NASA-AMMOS/MMGIS/blob/development/plugins/README.md) for the full schema.

## Updating

```bash
npm run plugins -- update MMGIS-Plugins
npm run plugins:install
npm run build
```

## Contributing

To propose a new official plugin:

1. Follow the plugin template structure (`npm run plugins -- create tool|backend|component MyPlugin`)
2. Include a complete `plugin.json` with `tier`, `description`, `author`, `license`, and `pluginDependencies`
3. Include tests in a `tests/` directory
4. Open a PR against this repo

For more information, see [CONTRIBUTING](CONTRIBUTING.md).

## License

This repository is licensed under the Apache License 2.0. See [LICENSE](LICENSE) for the full text.

Individual plugins may declare their own license in their `plugin.json` manifest. When a plugin includes its own `LICENSE` file, that file governs the plugin's use. In the absence of a plugin-specific license, the repository-level Apache-2.0 license applies.
