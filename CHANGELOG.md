# Changelog

## 0.1.15

The local MCP catalog, README and bundled skill now lead with analyze for a first run, and the starter tool is described as a fallback.

### Changes

- starter is described as a fallback for a ready spec of one module. For a first run the instructions say to call analyze first.
- The README lists every tool the server offers, including analyze and share_job, with the starting credit and draft prices.
- The bundled spatial-compiler skill follows the same analyze-first order.
- The connector passes a rigfx module and its inputs through to the hosted service when the service lists it.

### Upgrade notes

- Install 0.1.15. Existing setups keep working. No new environment variables.

## 0.1.14

The local MCP catalog now lists the analyze tool and an analyze prompt. After sign-in, when there are no jobs yet, the first-run instructions say to call analyze first.

### New

- analyze (no arguments) returns guidance for proposing project-specific drafts: a checklist of what to inspect locally, ranking rules, a capability map with draft prices, the credit left, best-default first-run recipes, and a prefilled consent line for one approval. It returns guidance only and accepts no files.
- prompts/list offers an optional analyze prompt.

### Fixes

- The package now has a spatial-compiler command, so npx -y @applied-manifold/spatial-compiler still starts the MCP server after spatial-compiler-check was added.

### Upgrade notes

- Install 0.1.14. Existing setups that already use the connector keep working. No new environment variables.

## 0.1.13

The local MCP catalog now lists the share_job tool, and starter takes an optional module and engine so it can return a meshfx or geofx starter spec, not only the pyrofx fire draft. The bundled spatial-compiler skill covers the meshfx engine target presets.

### New

- share_job mints a permanent public share link for a succeeded job, or an unlisted 30-day private preview link with public=false.
- starter accepts module (pyrofx, meshfx or geofx) and, for meshfx, engine (threejs, godot, unity, unreal or roblox). With no arguments it still returns the pyrofx fire draft.
- The bundled spatial-compiler skill describes the meshfx engine target presets.

### Upgrade notes

- Install 0.1.13. Existing setups that already use the connector keep working. No new environment variables.

## 0.1.12

The npm package now bundles the full spatial-compiler skill, and local uploads can use R2 multipart for large files. This release also adds the Gemini CLI extension manifest.

### New

- The full spatial-compiler skill is bundled beside verify-compiled-job, so an install gets the hosted skill files.
- add_input can upload a large local_path with R2 multipart instead of one PUT.
- A Gemini CLI extension manifest is included.

### Upgrade notes

- Install 0.1.12. Existing setups that already use the connector keep working. No new environment variables.

## 0.1.11

Unauthenticated tools/list now includes starter and bake, so a client can see the first-draft path before sign-in. Drafts are free on the starting credit.

### New

- The local catalog lists starter and bake with the hosted descriptions, ahead of discover, add_input, estimate, submit, get_job, and cancel_job. See [MCP tools](https://appliedmanifold.com/docs/mcp-tools/).

### Upgrade notes

- Install 0.1.11. Existing setups that already use the connector keep working. No new environment variables.


## 0.1.10

Startup no longer waits for a browser sign-in. You can upload a local file and save job files to a folder in one call.

### New

- If no API key is set, the server answers initialize and tools/list right away, then opens a browser sign-in on the first tool call. See [Install via MCP](https://appliedmanifold.com/docs/mcp/).
- add_input accepts local_path: it reads the file, registers it, and uploads the bytes. See [MCP tools](https://appliedmanifold.com/docs/mcp-tools/).
- submit and get_job accept save_dir: on a successful job, files are downloaded into that folder. See [MCP tools](https://appliedmanifold.com/docs/mcp-tools/).

### Upgrade notes

- Install 0.1.10. Existing setups that already use the connector keep working. No new environment variables.


## 0.1.9

Tool parameter descriptions are clearer, so agents can pick the right tool. The Cursor plugin support address is now hello@appliedmanifold.com.

### Changed

- Discover, estimate, add_input, get_job, and cancel_job describe their parameters more clearly, so an agent can choose the right tool. See [MCP tools](https://appliedmanifold.com/docs/mcp-tools/).
- The Cursor plugin lists hello@appliedmanifold.com as the support address.

### Upgrade notes

- Install 0.1.9. Existing setups that already use the connector keep working. No new environment variables.
