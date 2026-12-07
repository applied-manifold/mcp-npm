# Spatial Compiler

[![Spatial Compiler MCP server](https://glama.ai/mcp/servers/applied-manifold/mcp-npm/badges/score.svg)](https://glama.ai/mcp/servers/applied-manifold/mcp-npm)
[![Spatial Compiler MCP connector](https://glama.ai/mcp/connectors/com.appliedmanifold/spatial-compiler/badges/score.svg)](https://glama.ai/mcp/connectors/com.appliedmanifold/spatial-compiler)

Your agent gets fully simulated, engine-ready 3D in seconds, from one call.

You write a spec, or your agent does. Spatial Compiler compiles it on the hosted service and sends back assets you can load in Godot, three.js, Unity, and Unreal. You can compile fire and smoke, clean up a generated mesh and build levels of detail, or write a terrain map. You do not wait for your agent to write simulation or shader code from scratch.

You get real simulation quality in seconds, not hours. The same spec gives you the same result. You see the price before you run. It works from any MCP client, including Claude Code, Cursor, and Codex, and over HTTP.

You can use the results in Godot, Unity, Unreal, and three.js.

Games are a common starting point. The same call also serves robotics, ecommerce, and other 3D work that needs a fully simulated, engine-ready result.

This repository is the npm package [`@applied-manifold/spatial-compiler`](https://www.npmjs.com/package/@applied-manifold/spatial-compiler). It is a small connector that forwards MCP calls to [https://mcp.spatialcompiler.dev](https://mcp.spatialcompiler.dev). You can also point a client at that URL directly. Nothing compiles on your machine. Jobs are billed the same as when you use the hosted server directly.

This repository does not include Spatial Compiler or any compiler source.

[Get Free API Key](https://console.appliedmanifold.com)

More about Spatial Compiler: [https://appliedmanifold.com](https://appliedmanifold.com)

## Install and run

You need Node.js 18 or newer and an API key. [Get Free API Key](https://console.appliedmanifold.com)

```sh
SPATIAL_API_KEY=YOUR_KEY npx -y @applied-manifold/spatial-compiler
```

Your MCP client normally starts this command for you. Use one of the setups below. If you omit the key, the connector opens a browser sign-in and remembers the session.

### Claude Code

```sh
claude mcp add spatial-compiler -e SPATIAL_API_KEY=YOUR_KEY -- npx -y @applied-manifold/spatial-compiler
```

### Cursor (stdio via npm)

Add this to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "spatial-compiler": {
      "command": "npx",
      "args": ["-y", "@applied-manifold/spatial-compiler"],
      "env": {
        "SPATIAL_API_KEY": "YOUR_KEY"
      }
    }
  }
}
```

### Cursor or any client (hosted MCP, no npm)

```json
{
  "mcpServers": {
    "spatial-compiler": {
      "url": "https://mcp.spatialcompiler.dev"
    }
  }
}
```

The hosted server signs you in through [console.appliedmanifold.com](https://console.appliedmanifold.com) when the client supports OAuth.

### Codex

Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.spatial-compiler]
command = "npx"
args = ["-y", "@applied-manifold/spatial-compiler"]
env = { SPATIAL_API_KEY = "YOUR_KEY" }
```

Or from a terminal:

```sh
codex mcp add spatial-compiler --env SPATIAL_API_KEY=YOUR_KEY -- npx -y @applied-manifold/spatial-compiler
```

Any other MCP client that can start a stdio server works the same way: run `npx -y @applied-manifold/spatial-compiler` with `SPATIAL_API_KEY` in its environment.

## Sign in without an API key

If you start the server without a key, it answers `initialize` and `tools/list` right away so your MCP client connects without timing out. On the first tool call, it opens a browser sign-in against the hosted service and saves the session (including the refresh token) in `~/.config/spatial-compiler/mcp-oauth.json` (or under `$XDG_CONFIG_HOME`) with file mode 0600, so later runs start without asking. If the process cannot open a browser, it still answers `initialize` and `tools/list`, and `tools/call` returns an error until you set `SPATIAL_API_KEY` or sign in.

## Local file upload and artifact download

When using this local connector:

- Pass `local_path` to `add_input` (for example `{ "local_path": "./model.glb" }`) and the connector reads, hashes (`sha256`), registers, and uploads the file automatically in one tool call.
- Pass `save_dir` to `submit` or `get_job` (for example `{ "job_id": "...", "save_dir": "./out" }`) and the connector downloads every artifact from a succeeded job straight into that folder.

If your client cannot open a browser, sign in once from a terminal:

```sh
npx -y @applied-manifold/spatial-compiler login
```

To forget the saved session:

```sh
npx -y @applied-manifold/spatial-compiler logout
```

## Environment variables

| Variable | Purpose |
| --- | --- |
| `SPATIAL_API_KEY` | API key (`spck_live_...` or `spck_test_...`). Preferred, matches the public docs. |
| `SPATIAL_COMPILER_API_KEY` | Same, used when `SPATIAL_API_KEY` is not set. |
| `SPATIAL_COMPILER_MCP_URL` | Optional. Hosted MCP URL without a trailing slash. Default `https://mcp.spatialcompiler.dev`. |

With a key set, the server sends `Authorization: Bearer <key>` and does not use the browser sign-in.

Logs go to stderr. stdout carries only the MCP stream.

Run `npx -y @applied-manifold/spatial-compiler --help` for a summary.

## What the hosted server can do

The hosted service compiles fire and smoke with pyrofx, repairs and lightens meshes with meshfx, and writes terrain maps with geofx, including optional terrain shadows. meshfx accepts a GLB through `add_input`, including a model from an image-to-3D generator, and can repair it, make it lighter, and build levels of detail. The result loads in Godot and three.js. The hosted bake keeps the source UVs.

The server lists `analyze`, `starter`, `bake`, `discover`, `add_input`, `estimate`, `submit`, `get_job`, `cancel_job`, and `share_job`. New accounts start with $5 (fire draft $0.05, meshfx draft $0.10, geofx draft $0.50). For a first run, call `analyze` with no arguments to inspect the project locally and propose ranked draft options with one approval line; use `starter` only as a fallback for a ready spec of one module. Calling `estimate` is free.

Ask your agent to write a `.spc.toml` spec, get a free price estimate, and run a job. You get back fully simulated, engine-ready 3D, plus a report your code can check. The package bundles both the `spatial-compiler` skill (with example specs for `pyrofx`, `meshfx`, and `geofx`) and the `verify-compiled-job` skill (which reads the QA receipt and inspects a framed still).

## Clean up generated meshes (meshfx)

Send a GLB from an image-to-3D generator, or any other GLB, with `add_input`. meshfx repairs the surface and builds lighter levels of detail. You get a GLB back that loads in Godot and three.js, plus a report your agent can read. The hosted bake keeps the source UVs.

The hosted API accepts a GLB of at most 64 MB, in the `source.file` slot.

A Draft bake costs $0.10. A Final bake is priced by the triangle count of the uploaded GLB. It is $1 up to 50,000 triangles, $2 up to 500,000, $4 up to 2,000,000, and $6 above that. Repeats of an unchanged spec are free. `estimate` shows the exact price and is free.

On the hosted service, meshfx can:

- Repair the surface: weld nearby vertices, fix face winding, fill small holes, remove floating fragments, and remesh a solid part when you ask
- When reduction leaves an edge shared by three or more faces, a pinch split turns that edge into two sheets
- Build levels of detail, including a reduced triangle budget for the first level
- Keep the source UVs
- Write a box, sphere, capsule or hull collider, named for Godot, Unity, Unreal or OMI. Import is checked in Godot only

For a generated model, set `source.kind = "generated"` and `units.size_m` to the real-world size you want, in metres, so cleanup defaults and scale are applied.

Ask your agent:

> Clean up this generated GLB. Repair the mesh, make it lighter, and build 3 levels of detail. Set the height to 2 metres.

Tool call flow:

1. Call `add_input` with the GLB filename, byte size, and sha256, then PUT the file to the upload URL until the input is ready.
2. Call `estimate` with module `meshfx` and a `.meshfx.toml` spec that sets `source.file` to that input. Use quality `draft` or `final`.
3. Call `submit` with the same spec to start the bake.
4. Call `get_job` until the job finishes, then download the GLB and `bake_report.json`.

[Get Free API Key](https://console.appliedmanifold.com)

See the [meshfx module](https://appliedmanifold.com/modules/mesh/) and the [meshfx docs](https://appliedmanifold.com/docs/mesh/).

## Links

- Site: [https://appliedmanifold.com](https://appliedmanifold.com)
- Glama listing: [https://glama.ai/mcp/servers/applied-manifold/mcp-npm](https://glama.ai/mcp/servers/applied-manifold/mcp-npm)
- Glama connector: [https://glama.ai/mcp/connectors/com.appliedmanifold/spatial-compiler](https://glama.ai/mcp/connectors/com.appliedmanifold/spatial-compiler)
- Console and API keys: [https://console.appliedmanifold.com](https://console.appliedmanifold.com)
- Hosted MCP: [https://mcp.spatialcompiler.dev](https://mcp.spatialcompiler.dev)
- Agent docs: [https://appliedmanifold.com/docs/agents/](https://appliedmanifold.com/docs/agents/)
- MCP tools docs: [https://appliedmanifold.com/docs/mcp-tools/](https://appliedmanifold.com/docs/mcp-tools/)
- Modules: [https://appliedmanifold.com/modules/](https://appliedmanifold.com/modules/)
- Examples: [https://appliedmanifold.com/modules/pyrofx/](https://appliedmanifold.com/modules/pyrofx/)
- Terms: [https://appliedmanifold.com/terms/](https://appliedmanifold.com/terms/)
- Privacy: [https://appliedmanifold.com/privacy/](https://appliedmanifold.com/privacy/)

## License

MIT. Copyright 10356689 Canada Inc. (Applied Manifold). See [LICENSE](./LICENSE). This package does not include Spatial Compiler or any compiler source.
