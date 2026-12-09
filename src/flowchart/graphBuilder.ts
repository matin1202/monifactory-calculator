import {
    LinkAlgorithm,
    PageModel,
    RecipeGroupModel,
    RecipeModel,
} from "../page.js";
import {
    Fluid,
    Goods,
    Item,
    OreDict,
    Recipe,
    RecipeIoType,
    RecipeObject,
    Repository,
} from "../repository.js";
import { formatAmount, stripFormatting, voltageTier } from "../utils.js";
import {
    BlueprintPin,
    FlowchartEdge,
    FlowchartGraph,
    FlowchartNode,
    FlowchartSubgraph,
} from "./types.js";

const EPS = 1e-6;

interface OpenPinFlow {
    machineNodeId: string;
    pin: BlueprintPin;
    subgraphId: string | null;
    groupIid: number;
    amount: number;
    orderIndex: number;
    inactive: boolean;
}

interface GroupProcessResult {
    openOut: Map<string, OpenPinFlow[]>;
    openIn: Map<string, OpenPinFlow[]>;
    totalEuPerTick: number;
    totalMachines: number;
    totalBuiltMachines: number;
    hasContent: boolean;
}

function getGoodsDisplayName(goods: Goods | null | undefined, fallbackId: string): string {
    if (!goods) return fallbackId;
    const cleaned = stripFormatting(goods.name);
    return cleaned.length > 0 ? cleaned : fallbackId;
}

function formatFlowAmount(amount: number, goods: Goods | null | undefined): string {
    const base = formatAmount(amount);
    return goods instanceof Fluid ? `${base} mB` : base;
}

export function formatUtilization(utilization: number): string {
    const clamped = Math.max(0, Math.min(1, utilization));
    if (clamped <= 0.0005) return "0%";
    if (clamped >= 0.9995) return "100%";
    return `${(clamped * 100).toFixed(1)}%`;
}

function resolveRecipeFallbackIo(recipeModel: RecipeModel, recipe: Recipe): {
    inputs: Map<string, number>;
    outputs: Map<string, number>;
} {
    const inputs = new Map<string, number>();
    const outputs = new Map<string, number>();
    const items = recipeModel.recipeItems.length > 0 ? recipeModel.recipeItems : recipe.items;

    const addAmount = (target: Map<string, number>, goods: Goods, amt: number) => {
        if (amt <= EPS) return;
        target.set(goods.id, (target.get(goods.id) ?? 0) + amt);
    };

    for (const slot of items) {
        let goodsObj: RecipeObject = slot.goods;
        if (slot.type === RecipeIoType.OreDictInput || slot.type === RecipeIoType.FluidOreDictInput) {
            if (recipeModel.selectedOreDicts[slot.goods.id]) {
                goodsObj = recipeModel.selectedOreDicts[slot.goods.id];
            } else if (slot.goods instanceof OreDict && slot.goods.items.length > 0) {
                goodsObj = slot.goods.items[0];
            }
        }
        if (!(goodsObj instanceof Goods)) continue;

        const prob = Math.min(1, Math.max(0, slot.probability + slot.tierChanceBoost * recipeModel.overclockTiers));
        const amount = slot.amount * prob;
        if (amount <= EPS) continue;

        const isOutput = slot.type === RecipeIoType.ItemOutput || slot.type === RecipeIoType.FluidOutput;
        const targetMap = isOutput ? outputs : inputs;
        const container = goodsObj instanceof Item ? goodsObj.container : null;
        if (container) {
            addAmount(targetMap, container.fluid, amount * container.amount);
            addAmount(targetMap, container.empty, amount);
        } else {
            addAmount(targetMap, goodsObj, amount);
        }
    }

    return { inputs, outputs };
}

function getRecipeIoMaps(recipeModel: RecipeModel, recipe: Recipe, page: PageModel): {
    inputs: Map<string, number>;
    outputs: Map<string, number>;
    inactive: boolean;
} {
    const timeScale = page.timeScale || 1;
    if (page.status === "solved" && recipeModel.recipesPerMinute > EPS) {
        const inputs = new Map<string, number>();
        const outputs = new Map<string, number>();
        for (const [goodsId, amt] of Object.entries(recipeModel.flow.input)) {
            const scaled = amt / timeScale;
            if (scaled > EPS) inputs.set(goodsId, scaled);
        }
        for (const [goodsId, amt] of Object.entries(recipeModel.flow.output)) {
            const scaled = amt / timeScale;
            if (scaled > EPS) outputs.set(goodsId, scaled);
        }
        return { inputs, outputs, inactive: false };
    }

    const fallback = resolveRecipeFallbackIo(recipeModel, recipe);
    return {
        inputs: fallback.inputs,
        outputs: fallback.outputs,
        inactive: page.status === "solved",
    };
}

function appendOpenFlows(target: Map<string, OpenPinFlow[]>, source: Map<string, OpenPinFlow[]>) {
    for (const [goodsId, list] of source) {
        let bucket = target.get(goodsId);
        if (!bucket) {
            bucket = [];
            target.set(goodsId, bucket);
        }
        bucket.push(...list);
    }
}

function detectRecycleEdges(
    nodes: FlowchartNode[],
    edges: FlowchartEdge[],
    pinById: Map<string, BlueprintPin>
): void {
    const outgoing = new Map<string, FlowchartEdge[]>();
    const incomingWireCount = new Map<string, number>();
    for (const node of nodes) {
        outgoing.set(node.id, []);
        incomingWireCount.set(node.id, 0);
    }
    for (const edge of edges) {
        outgoing.get(edge.from)?.push(edge);
        incomingWireCount.set(edge.to, (incomingWireCount.get(edge.to) ?? 0) + 1);
    }

    // Prefer machines with external inputs or no incoming linked wires as DFS roots
    const orderedNodes = [...nodes].sort((a, b) => {
        const tier = (n: FlowchartNode): number => {
            if (n.kind === "note") return 0;
            const hasExtIn = n.inputs.some(p => p.status === "external" || p.status === "partial" || p.status === "ignored");
            if (hasExtIn && (incomingWireCount.get(n.id) ?? 0) === 0) return 1;
            if ((incomingWireCount.get(n.id) ?? 0) === 0) return 2;
            if (hasExtIn) return 3;
            return 4;
        };
        const ta = tier(a);
        const tb = tier(b);
        if (ta !== tb) return ta - tb;
        return a.orderIndex - b.orderIndex;
    });

    const color = new Map<string, 0 | 1 | 2>();
    for (const node of nodes) color.set(node.id, 0);

    const visit = (nodeId: string) => {
        color.set(nodeId, 1);
        for (const edge of outgoing.get(nodeId) ?? []) {
            const targetColor = color.get(edge.to) ?? 0;
            if (targetColor === 1) {
                edge.isRecycle = true;
                edge.kind = "recycle";
                edge.label = "Recycle";
                const fromPin = pinById.get(edge.fromPinId);
                const toPin = pinById.get(edge.toPinId);
                if (fromPin && fromPin.status !== "partial") fromPin.status = "recycle";
                if (toPin && toPin.status !== "partial") toPin.status = "recycle";
            } else if (targetColor === 0) {
                visit(edge.to);
            }
        }
        color.set(nodeId, 2);
    };

    for (const node of orderedNodes) {
        if (color.get(node.id) === 0) visit(node.id);
    }
}

export function buildFlowchartGraph(page: PageModel): FlowchartGraph {
    const repo = Repository.current;
    const nodes: FlowchartNode[] = [];
    const edges: FlowchartEdge[] = [];
    const subgraphs: FlowchartSubgraph[] = [];
    const pinById = new Map<string, BlueprintPin>();
    const timeScale = page.timeScale || 1;

    const targetProductIds = new Set<string>(
        page.products.filter(p => p.amount > EPS).map(p => p.goodsId)
    );
    const targetInputIds = new Set<string>(
        page.products.filter(p => p.amount < -EPS).map(p => p.goodsId)
    );

    let orderCounter = 0;
    let edgeCounter = 0;

    const totalPageInput = new Map<string, number>();
    const totalPageOutput = new Map<string, number>();

    const addEdge = (
        from: string,
        fromPinId: string,
        to: string,
        toPinId: string,
        goods: Goods | null | undefined,
        goodsId: string,
        amount: number | undefined,
        inactive: boolean
    ): FlowchartEdge => {
        const edge: FlowchartEdge = {
            id: `e_${++edgeCounter}`,
            from,
            fromPinId,
            to,
            toPinId,
            kind: "inter",
            isRecycle: false,
            goodsId,
            goodsName: getGoodsDisplayName(goods, goodsId),
            amount,
            formattedAmount: amount !== undefined ? formatFlowAmount(amount, goods) : undefined,
            isFluid: goods instanceof Fluid,
            inactive,
        };
        edges.push(edge);
        return edge;
    };

    const processGroup = (
        group: RecipeGroupModel,
        groupSubgraphId: string | null,
        parentSubgraphId: string | null,
        depth: number
    ): GroupProcessResult => {
        const openOut = new Map<string, OpenPinFlow[]>();
        const openIn = new Map<string, OpenPinFlow[]>();
        let totalEuPerTick = 0;
        let totalMachines = 0;
        let totalBuiltMachines = 0;
        let hasContent = false;

        let sgEntry: FlowchartSubgraph | null = null;
        if (groupSubgraphId !== null) {
            const ignoredLinks = Object.entries(group.links)
                .filter(([, alg]) => alg === LinkAlgorithm.Ignore)
                .map(([goodsId]) => goodsId);
            sgEntry = {
                id: groupSubgraphId,
                groupIid: group.iid,
                label: group.name?.trim() || "Group",
                parentId: parentSubgraphId,
                depth,
                orderIndex: ++orderCounter,
                totalEuPerTick: 0,
                totalMachines: 0,
                totalBuiltMachines: 0,
                ignoredLinks,
            };
            subgraphs.push(sgEntry);
        }

        for (const entry of group.elements) {
            if (entry instanceof RecipeGroupModel) {
                const childSgId = `sg_${entry.iid}`;
                const childResult = processGroup(entry, childSgId, groupSubgraphId, depth + 1);
                appendOpenFlows(openOut, childResult.openOut);
                appendOpenFlows(openIn, childResult.openIn);
                totalEuPerTick += childResult.totalEuPerTick;
                totalMachines += childResult.totalMachines;
                totalBuiltMachines += childResult.totalBuiltMachines;
                if (childResult.hasContent) hasContent = true;
            } else if (entry instanceof RecipeModel) {
                hasContent = true;
                const machineOrder = ++orderCounter;
                const machineId = `m_${entry.iid}`;
                const recipe = entry.recipe ?? repo?.GetById<Recipe>(entry.recipeId) ?? null;

                if (!recipe) {
                    nodes.push({
                        id: machineId,
                        kind: "machine",
                        subgraphId: groupSubgraphId,
                        groupIid: group.iid,
                        orderIndex: machineOrder,
                        inactive: false,
                        recipeModelIid: entry.iid,
                        pinnedPos: entry.flowchartPos,
                        recipeId: entry.recipeId,
                        machineName: "Missing Recipe",
                        crafterId: null,
                        missing: true,
                        inputs: [],
                        outputs: [],
                    });
                    continue;
                }

                const crafter =
                    entry.multiblockCrafter ??
                    recipe.recipeType.singleblocks[entry.voltageTier] ??
                    recipe.recipeType.defaultCrafter ??
                    null;
                const gtRecipe = recipe.gtRecipe;
                const hasDuration = Boolean(gtRecipe && gtRecipe.durationTicks > 0);
                const usesEnergy = hasDuration && recipe.recipeType.usesEnergy;

                let euPerTick = 0;
                for (const v of Object.values(entry.flow.energy)) euPerTick += v;
                totalEuPerTick += euPerTick;

                let builtMachineCount: number | undefined;
                let utilization: number | undefined;
                let formattedUtilization: string | undefined;

                if (hasDuration && page.status === "solved") {
                    if (entry.crafterCount > EPS) {
                        builtMachineCount = Math.max(1, Math.ceil(entry.crafterCount - 1e-6));
                        utilization = Math.min(1, entry.crafterCount / builtMachineCount);
                        formattedUtilization = formatUtilization(utilization);
                        totalMachines += entry.crafterCount;
                        totalBuiltMachines += builtMachineCount;
                    } else {
                        builtMachineCount = 0;
                        utilization = 0;
                        formattedUtilization = "0%";
                    }
                }

                const { inputs: rawIn, outputs: rawOut, inactive } = getRecipeIoMaps(entry, recipe, page);
                const inputPins: BlueprintPin[] = [];
                const outputPins: BlueprintPin[] = [];

                // Cancel same-recipe catalyst self-loops cleanly
                const allGoodsIds = new Set<string>([...rawIn.keys(), ...rawOut.keys()]);
                for (const goodsId of allGoodsIds) {
                    const inAmt = rawIn.get(goodsId) ?? 0;
                    const outAmt = rawOut.get(goodsId) ?? 0;
                    const net = outAmt - inAmt;
                    const goods = repo?.GetById<Goods>(goodsId) ?? null;

                    if (net < -EPS) {
                        const amt = -net;
                        const pin: BlueprintPin = {
                            id: `${machineId}:in:${goodsId}`,
                            side: "input",
                            goodsId,
                            goodsName: getGoodsDisplayName(goods, goodsId),
                            iconId: goods?.iconId,
                            isFluid: goods instanceof Fluid,
                            amount: amt,
                            formattedAmount: formatFlowAmount(amt, goods),
                            status: "external",
                            isTargetInput: targetInputIds.has(goodsId),
                            inactive,
                        };
                        inputPins.push(pin);
                        pinById.set(pin.id, pin);

                        const bucket = openIn.get(goodsId) ?? [];
                        bucket.push({
                            machineNodeId: machineId,
                            pin,
                            subgraphId: groupSubgraphId,
                            groupIid: group.iid,
                            amount: amt,
                            orderIndex: machineOrder,
                            inactive,
                        });
                        openIn.set(goodsId, bucket);
                    } else if (net > EPS) {
                        const isTarget = targetProductIds.has(goodsId);
                        const pin: BlueprintPin = {
                            id: `${machineId}:out:${goodsId}`,
                            side: "output",
                            goodsId,
                            goodsName: getGoodsDisplayName(goods, goodsId),
                            iconId: goods?.iconId,
                            isFluid: goods instanceof Fluid,
                            amount: net,
                            formattedAmount: formatFlowAmount(net, goods),
                            status: isTarget ? "target" : "output",
                            isTargetProduct: isTarget,
                            inactive,
                        };
                        outputPins.push(pin);
                        pinById.set(pin.id, pin);

                        const bucket = openOut.get(goodsId) ?? [];
                        bucket.push({
                            machineNodeId: machineId,
                            pin,
                            subgraphId: groupSubgraphId,
                            groupIid: group.iid,
                            amount: net,
                            orderIndex: machineOrder,
                            inactive,
                        });
                        openOut.set(goodsId, bucket);
                    }
                }

                nodes.push({
                    id: machineId,
                    kind: "machine",
                    subgraphId: groupSubgraphId,
                    groupIid: group.iid,
                    orderIndex: machineOrder,
                    inactive,
                    recipeModelIid: entry.iid,
                    pinnedPos: entry.flowchartPos,
                    recipeId: entry.recipeId,
                    machineName: stripFormatting(crafter?.name ?? recipe.recipeType.name),
                    crafterId: crafter?.id ?? null,
                    iconId: crafter?.iconId,
                    crafterCount: hasDuration ? entry.crafterCount : undefined,
                    formattedCrafterCount: hasDuration ? formatAmount(entry.crafterCount) : undefined,
                    builtMachineCount,
                    utilization,
                    formattedUtilization,
                    voltageTier: usesEnergy ? entry.voltageTier : undefined,
                    voltageTierName: usesEnergy ? (voltageTier[entry.voltageTier]?.name ?? null) : null,
                    euPerTick,
                    formattedEuPerTick: euPerTick !== 0 ? `${formatAmount(euPerTick)} EU/t` : undefined,
                    parallels: entry.parallels,
                    overclockName: entry.overclockName,
                    fixedCrafterCount: entry.fixedCrafterCount,
                    missing: false,
                    inputs: inputPins,
                    outputs: outputPins,
                });
            }
        }

        if (sgEntry) {
            sgEntry.totalEuPerTick = totalEuPerTick;
            sgEntry.totalMachines = totalMachines;
            sgEntry.totalBuiltMachines = totalBuiltMachines;
            if (totalBuiltMachines > 0) {
                sgEntry.avgUtilization = Math.min(1, totalMachines / totalBuiltMachines);
                sgEntry.formattedAvgUtilization = formatUtilization(sgEntry.avgUtilization);
            }
        }

        // Match open outputs and inputs at this group scope into direct pin-to-pin wires
        for (const goodsId of Array.from(openIn.keys())) {
            const prods = openOut.get(goodsId);
            const cons = openIn.get(goodsId);
            if (!prods || prods.length === 0 || !cons || cons.length === 0) continue;

            if (group.links[goodsId] === LinkAlgorithm.Ignore) {
                for (const p of prods) {
                    p.pin.linkGroupIid = group.iid;
                    p.pin.linkIgnored = true;
                    p.pin.status = "ignored";
                }
                for (const c of cons) {
                    c.pin.linkGroupIid = group.iid;
                    c.pin.linkIgnored = true;
                    c.pin.status = "ignored";
                }
                continue;
            }

            const goods = repo?.GetById<Goods>(goodsId) ?? null;
            for (const p of prods) {
                p.pin.linkGroupIid = group.iid;
                p.pin.linkIgnored = false;
            }
            for (const c of cons) {
                c.pin.linkGroupIid = group.iid;
                c.pin.linkIgnored = false;
            }

            const activeProds = prods.filter(p => !p.inactive);
            const activeCons = cons.filter(c => !c.inactive);
            const isSolvedMatch =
                page.status === "solved" && activeProds.length > 0 && activeCons.length > 0;

            if (isSolvedMatch) {
                const remProd = activeProds.map(p => p.amount);
                const remCons = activeCons.map(c => c.amount);
                let pi = 0;
                let ci = 0;
                while (pi < activeProds.length && ci < activeCons.length) {
                    const flow = Math.min(remProd[pi], remCons[ci]);
                    if (flow > EPS) {
                        addEdge(
                            activeProds[pi].machineNodeId,
                            activeProds[pi].pin.id,
                            activeCons[ci].machineNodeId,
                            activeCons[ci].pin.id,
                            goods,
                            goodsId,
                            flow,
                            false
                        );
                        remProd[pi] -= flow;
                        remCons[ci] -= flow;
                    }
                    if (remProd[pi] <= EPS) pi++;
                    if (remCons[ci] <= EPS) ci++;
                }

                // Wire any inactive producers/consumers on the same link cleanly as inactive
                for (const p of prods) {
                    if (p.inactive) {
                        const targetC = activeCons[0] ?? cons[0];
                        addEdge(
                            p.machineNodeId,
                            p.pin.id,
                            targetC.machineNodeId,
                            targetC.pin.id,
                            goods,
                            goodsId,
                            p.amount,
                            true
                        );
                        p.pin.status = "linked";
                    }
                }
                for (const c of cons) {
                    if (c.inactive) {
                        const sourceP = activeProds[0] ?? prods[0];
                        addEdge(
                            sourceP.machineNodeId,
                            sourceP.pin.id,
                            c.machineNodeId,
                            c.pin.id,
                            goods,
                            goodsId,
                            c.amount,
                            true
                        );
                        c.pin.status = "linked";
                    }
                }

                // Update active pin statuses & surplus/deficit deltas
                activeProds.forEach((p, idx) => {
                    const rem = remProd[idx];
                    if (rem > EPS) {
                        p.pin.status = "partial";
                        p.pin.externalDelta = rem;
                        p.pin.formattedExternalDelta = formatFlowAmount(rem, goods);
                        totalPageOutput.set(goodsId, (totalPageOutput.get(goodsId) ?? 0) + rem);
                    } else {
                        p.pin.status = "linked";
                    }
                });
                activeCons.forEach((c, idx) => {
                    const rem = remCons[idx];
                    if (rem > EPS) {
                        c.pin.status = "partial";
                        c.pin.externalDelta = rem;
                        c.pin.formattedExternalDelta = formatFlowAmount(rem, goods);
                        totalPageInput.set(goodsId, (totalPageInput.get(goodsId) ?? 0) + rem);
                    } else {
                        c.pin.status = "linked";
                    }
                });
            } else {
                // Unsolved / infeasible / inactive: connect sequentially without creating O(M*K) wire clutter
                const maxLen = Math.max(prods.length, cons.length);
                for (let k = 0; k < maxLen; k++) {
                    const p = prods[Math.min(k, prods.length - 1)];
                    const c = cons[Math.min(k, cons.length - 1)];
                    addEdge(
                        p.machineNodeId,
                        p.pin.id,
                        c.machineNodeId,
                        c.pin.id,
                        goods,
                        goodsId,
                        undefined,
                        p.inactive && c.inactive
                    );
                }
                for (const p of prods) p.pin.status = "linked";
                for (const c of cons) c.pin.status = "linked";
            }

            openOut.delete(goodsId);
            openIn.delete(goodsId);
        }

        return {
            openOut,
            openIn,
            totalEuPerTick,
            totalMachines,
            totalBuiltMachines,
            hasContent,
        };
    };

    const rootResult = processGroup(page.rootGroup, null, null, -1);

    // Accumulate remaining root external inputs and final outputs into page totals
    for (const [goodsId, flows] of rootResult.openIn) {
        for (const f of flows) {
            if (!f.inactive) {
                totalPageInput.set(goodsId, (totalPageInput.get(goodsId) ?? 0) + f.amount);
            }
        }
    }
    for (const [goodsId, flows] of rootResult.openOut) {
        for (const f of flows) {
            if (!f.inactive) {
                totalPageOutput.set(goodsId, (totalPageOutput.get(goodsId) ?? 0) + f.amount);
            }
        }
    }

    // Stamp totalPageAmount onto every pin
    for (const node of nodes) {
        for (const pin of node.inputs) {
            const total = totalPageInput.get(pin.goodsId);
            if (total !== undefined && total > EPS) pin.totalPageAmount = total;
        }
        for (const pin of node.outputs) {
            const total = totalPageOutput.get(pin.goodsId);
            if (total !== undefined && total > EPS) pin.totalPageAmount = total;
        }
    }

    // Add status note when infeasible/unbounded
    const machineNodes = nodes.filter(n => n.kind === "machine");
    if (machineNodes.length > 0 && (page.status === "infeasible" || page.status === "unbounded")) {
        nodes.push({
            id: "note_status",
            kind: "note",
            subgraphId: null,
            groupIid: page.rootGroup.iid,
            orderIndex: -1,
            inputs: [],
            outputs: [],
            noteText:
                page.status === "infeasible"
                    ? "Infeasible: no valid flow solution.\nTry ignoring a conflicting link or check products."
                    : "Unbounded: cycle or item can scale infinitely.\nSet a product goal or fix crafter count.",
        });
    }

    detectRecycleEdges(nodes, edges, pinById);

    let externalInputCount = 0;
    let finalOutputCount = 0;
    for (const n of machineNodes) {
        for (const p of n.inputs) {
            if (p.status === "external" || p.status === "partial" || p.status === "ignored") {
                externalInputCount++;
            }
        }
        for (const p of n.outputs) {
            if (p.status === "output" || p.status === "target" || p.status === "partial" || p.status === "ignored") {
                finalOutputCount++;
            }
        }
    }

    const avgUtilization =
        rootResult.totalBuiltMachines > 0
            ? Math.min(1, rootResult.totalMachines / rootResult.totalBuiltMachines)
            : undefined;

    return {
        pageName: page.name,
        status: page.status,
        timeUnit: page.settings.timeUnit,
        timeScale,
        nodes,
        edges,
        subgraphs,
        stats: {
            recipeCount: machineNodes.length,
            totalMachines: rootResult.totalMachines,
            totalBuiltMachines: rootResult.totalBuiltMachines,
            avgUtilization,
            formattedAvgUtilization:
                avgUtilization !== undefined ? formatUtilization(avgUtilization) : undefined,
            totalEuPerTick: rootResult.totalEuPerTick,
            externalInputCount,
            finalOutputCount,
            recycleCount: edges.filter(e => e.isRecycle).length,
        },
    };
}
