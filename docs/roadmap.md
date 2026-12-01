# Roadmap

| # | Milestone | State |
|---|---|---|
| 1 | Architecture and technical foundation | Done |
| 2 | Main interface and workspace | Done, except side-by-side comparison and export status (they need rendering and exports) |
| 3 | Creative document model and design ingestion | Done. Verified on a real 970×250 client frame; brand fonts can be uploaded per project. |
| 4 | Agent orchestration and creative planning | Done: MCP server, brief analysis, clarifying questions, versioned plans with approval |
| 5 | Variation generation engine | Done: change-based variations, plan-controlled dimensions, batches, image library, comparison |
| 6 | Creative editing and manipulation | Done: variation editor, undo/redo, versions with restore, conflict protection, agent edits |
| 7 | Animation engine | Done: clip-based animation spec, deterministic compiler and player, shared animations, editor timeline |
| 8 | Intelligent resizing and adaptation | Not started |
| 9 | Rendering, export and validation | Not started |
| 10 | MCP and API platform | MCP server with project, campaign, planning, design and job tools; production tools still to come |
| 11 | Background execution and recipes | Job system only |
| 12 | End-to-end hardening | Not started |

## Sequencing change

Because the agent is an external MCP client rather than a server-side model,
a working MCP server was built in milestone 4, not milestone 10. Milestone 10
completes and hardens it (authentication per user, production tools).
