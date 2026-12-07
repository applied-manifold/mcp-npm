---
name: spatial-compiler
description: Compile fire, smoke, mesh cleanup, and terrain assets with Spatial Compiler's hosted MCP tools. Use when writing a spec, getting a price, submitting a bake, or inspecting a finished job.
---

# Spatial Compiler

Spatial Compiler turns a TOML spec into engine-ready 3D, plus a report. The hosted service runs Spatial Compiler **0.5.13** (`pyrofx` 0.5.13, `meshfx` 0.4.35, `geofx` 0.4.3). Jobs run on the hosted service, not on the user's machine.

Connect at `https://spatialcompiler.dev/mcp` (or `https://mcp.spatialcompiler.dev`, OAuth) or run `npx -y @applied-manifold/spatial-compiler`. Docs: https://appliedmanifold.com/docs/ and https://appliedmanifold.com/llms.txt.

## Modules

- **pyrofx** (alias `pyro`): fire, smoke, explosions, and dust flipbook sheets from a `.spc.toml` or `.pyrofx.toml` spec (`.pyro.toml` still works). Runs on a GPU worker.
- **meshfx**: clean up, repair, and LOD a GLB, STL, OBJ, PLY, or FBX model from a `.spc.toml` or `.meshfx.toml` spec. Runs on a CPU worker, with GPU routing when GPU detail baking or UV unwrap is requested. Also turns a Gaussian splat capture (3DGS `.ply`, `.splat`, or `.spz`) into a mesh. Interactive zero-login preview: `https://console.appliedmanifold.com/fix`.
- **geofx**: terrain from a `.spc.toml` or `.geofx.toml` spec (`.geo.toml` still works), with optional terrain shadows, on a CPU worker.

Name the spec `<name>.spc.toml` (module-specific `<name>.pyrofx.toml`, `<name>.meshfx.toml`, `<name>.geofx.toml`, and legacy `.pyro.toml` / `.geo.toml` stay accepted, or pass `module` with a short name on MCP).

### Engine targets (`meshfx`)

Set `[export] targets = [...]` and `lod_layout = "files"` to match the user's engine (`threejs`, `godot`, `unity`, `unreal`, or `roblox`). Recommended starting budgets for AI-generated meshes (`[source] kind = "generated"`, `[repair] enabled = true, fill_holes = "all", remesh = "auto", floaters = "detached"`):

- **Three.js / Web**: `export.targets = ["threejs"]`, `simplify.triangles = 10000`, `lod.count = 3`, `collision.mode = "none"`.
- **Godot 4**: `export.targets = ["godot"]`, `simplify.triangles = 15000`, `lod.count = 4`, `collision.mode = "hull"`.
- **Unity**: `export.targets = ["unity"]`, `simplify.triangles = 20000`, `lod.count = 4`, `collision.mode = "hull"`.
- **Unreal Engine**: `export.targets = ["unreal"]`, `simplify.triangles = 35000`, `lod.count = 4`, `collision.mode = "hull"`.
- **Roblox**: `export.targets = ["roblox"]`, `simplify.triangles = 9500`, `lod.count = 2`, `collision.mode = "hull"`.

Prefer Draft quality while iterating. Use Final when the user wants shippable detail. A draft never costs more than the same spec as a final.

## Fast path (first draft)

1. For a first run, or when the user says "Look at my project and suggest what to compile.", call `analyze` with no arguments. It returns guidance only and accepts no project files or file lists.
2. Inspect the project locally using the checklist from `analyze`, rank the matching draft options (fire draft $0.05, meshfx draft $0.10, geofx draft $0.50; new accounts start with $5), and show the user the ranked options with one approval line.
3. After approval, run the approved drafts in parallel with `bake`, each with a unique `idempotency_key`. Each `bake` call checks and estimates the spec, runs a draft, waits on the server, and returns the finished result in one call. Drafts do not require `estimate` or `accept_quote` first.
4. If you need a ready spec for one module without inspecting the project, call `starter` as a fallback: `starter()` for pyrofx, `starter(module="meshfx", engine=...)`, or `starter(module="geofx")`.
5. If `bake` returns a `job_id` with state still running, call `get_job` with that `job_id` and `wait_ms` 35000 until the state is succeeded, partial, failed, cancelled, or rejected. Do not call `bake` again.
6. For a different module or a custom spec, `discover(module)` returns a compact summary: `recipes`, `quickstart_spec`, and `schema_sections` (pass `section="<name>"` or `include_schema=true` only when you need detailed field docs).
7. For files the spec reads (e.g. a `.glb` for `meshfx`), register them with `add_input` (or pass `local_path` when using the local npm connector), then `bake(module=..., spec=..., inputs=[{input_id, as}])`.
8. After a run, use the `verify-compiled-job` skill: read the compact QA receipt, open the framed still, and send `preview_url` to the user.

## Full loop (custom finals, batches, sweeps)

1. `discover(module, recipe=...)` or `discover(module, section=...)` for detailed field docs.
2. Register files with `add_input`, named by their `as` name.
3. `submit` with `operation="check"` (free, answered inline) until the report is ok.
4. `estimate` (free) for price, cache, and a labelled time.
5. `bake` (one job, waits for the result) or `submit` (a sweep or batch, or a job you do not want to wait for) with a unique `idempotency_key`. If you lose the job, recover it with `get_job` and that key; never submit again to find it.

`submit` with `operation` set to `inspect` is free and can measure or compare finished jobs.

## Price and size

When `estimate` says `accept_required`, the price is above the usual one. Show the user the price and its summary, and ask before submitting with `accept_quote`. Never accept a price above the usual one for them. A standalone bake also accepts `max_price_usd`.

`quote_required` means pass the quote id. You may accept a usual-price batch or sweep quote within the user's standing budget.

When `estimate` carries `quote_warning`, show its message and the suggested `domain.voxel_m` and price, and ask before accepting the higher price.

If the estimate is too large, follow the named knob. For pyrofx, `sides = false` on each `[[views]]` entry, or a coarser `domain.voxel_m`, is often the first cut.

## After a job

A succeeded job returns the report, file links, compact QA, and a framed PNG. Send `preview_url` to the user. Read `report.warnings`. Ignore expected draft info notices such as `GRID_REDUCED`; bake at quality final when the user wants shippable detail. For actionable warnings, follow `fix.key` and `fix.hint`, estimate the revision, and ask before you spend.

To report a bug, crash, missing capability, or unexpected result, call `submit_feedback` (or `POST /v1/feedback`) with repro details and no secrets.
