- All files related to user-requested recipe calculation tasks are located in the `playground` folder. Work exclusively within that folder; if a needed file does not exist, create it there.
- When searching or refactoring TypeScript/JavaScript code structurally (e.g., AST patterns, function calls, imports, or types), prefer `ast-grep` via `npm run ast-grep -- ...` over plain-text search (`grep`/`rg`).
  - Example: `npm run ast-grep -- --lang ts -p '$PATTERN' src/`
  - In PowerShell, wrap patterns containing `$` metavariables in single quotes (`'...'`) to prevent variable expansion.

## Processing Line Design Workflow (Monifactory Hard Mode / GTCEu)

Follow this workflow when designing or auditing a GTCEu processing line so results are accurate, verifiable, and ready to build in-game:

1. **Confirm Base Constraints & Scope**
   - Identify recipe mode (`export_hard/recipes/gtceu/` for Hard Mode), current power generation (voltage & amps, e.g., `IV 1A = 8,192 EU/t`), unlocked progression tier & EBF coil tier (e.g., Cupronickel `1,800 K`), target outputs vs. buffered/deferred intermediates (e.g., RMM), and logistics setup (e.g., AE2 Isolated Subnet + LaserIO).

2. **Verify Every Recipe Directly from JSON (`export_hard/recipes/gtceu/*.json`)**
   - Never guess voltages, durations, catalysts, programmed circuits, or I/O ratios from memory.
   - Inspect the exact recipe JSONs for `voltage`, `duration`, `ebf_temp`, item/fluid `inputs`/`outputs`, `circuit` (`not_consumed`), and non-consumed catalysts (e.g., `vanadium_pentoxide_dust`, `glycerol`).
   - **Voltage Tier Audit**: Verify every machine meets the recipe's minimum EU/t (`LV <= 32`, `MV <= 128`, `HV <= 512`, `EV <= 2,048`). Recipes at `60–64 EU/t` (e.g., `sulfuric_nickel_solution`, `zinc_sulfate`, `potassium_sulfate_to_potassium_pyrosulfate`) strictly require **MV** machines, not LV.

3. **Stoichiometric Mass Balance & Closed-Loop Optimization**
   - Normalize all quantities to **1 unit of primary input** (e.g., 1 `purified_pentlandite_dust`).
   - Trace and close all internal chemical loops (`NH4Cl`, `K2S2O7`, `Ca`, `Zn`, `Soda Ash`, `HCl`/`Cl2`, `HNO3`) before calculating net external inputs and net surplus outputs.
   - Double-check electrolysis products and stoichiometry (e.g., `CaCl2` electrolysis outputs `Cl2`, not `HCl`; check whether recycled `HCl` is 100% consumed by `NH4Cl` regeneration).
   - Evaluate self-sufficiency upgrades when requested (e.g., `Na-NaOH` H₂/O₂ loop, oxalic-acid formic acid loop, EBF steam recovery, element-based `HNO3` synthesis).

4. **Bottleneck, Duty Cycle & Power Tree Analysis**
   - Calculate ticks per primary input and duty cycle at target throughput (e.g., `1 ore/min = 1,200 ticks`). Flag slow steps (e.g., 60s LV CR) and leave space or plan MV overclocking/parallels.
   - Sum total EU per input, average EU/t, and worst-case simultaneous peak EU/t. Size transformers (`IV -> EV -> HV -> MV -> LV`, 4A per step) and battery buffers to prevent cable burnout or trips.

5. **Mermaid Flowchart & Checklist Conventions**
   - Store design docs in `playground/` and edit them with `write_file`/`edit_file` (avoid PowerShell `Get-Content`/`Set-Content` on UTF-8/Korean markdown files).
   - **Mermaid `flowchart TD` rules** (prevents parser/dagre subgraph errors):
     - Place shared resource pools (`WATER_POOL`, `H2_POOL`, `O2_POOL`, `STEAM_POOL`, `CO2_POOL`, `CL2_POOL`) in a dedicated `S_POOLS` subgraph (or top level) before stage subgraphs.
     - Keep **all cross-subgraph edges outside `subgraph ... end` blocks** (grouped at the bottom) so no node is captured by an earlier subgraph.
     - Use `<br/>` for line breaks and quote edge labels containing parentheses or line breaks (`|"..."|`).
   - Ensure machine checklist headers match the exact item counts, and list all programmed circuits, permanent catalysts, and one-time startup seed dusts.

6. **Physical Factory Layout (2×2 Chunk Target)**
   - Use a **Central Spine** (main power transformers, EV battery buffer, AE2 Subnet Controller / Storage Bus / Interface, shared fluid pool tanks) surrounded by **4 Zones** grouped by shared LaserIO channels (keeping node hops within 8 blocks).
   - **Wallshare** same-tier EBFs in a dedicated cluster, place heavy EV consumers right next to the battery buffer, and keep expansion space beside bottleneck machines.
