import * as fs from "fs";
import * as path from "path";
import {
    addProductToPage,
    addRecipeToGroup,
    addSubgroup,
    deleteGroup,
    deleteRecipeFromGroup,
    listAllGroups,
    moveEntryToGroup,
    removeProductFromPage,
    renameGroup,
    resetFlowchartPositions,
    setRecipeFixedCrafterCount,
    setRecipeVoltageTier,
    toggleGroupLinkIgnore,
    updateProductAmount,
    upsertProductGoal,
} from "../flowchart/editorActions";
import { buildFlowchartGraph, formatUtilization } from "../flowchart/graphBuilder";
import { BP_HEADER_H, layoutFlowchart } from "../flowchart/layout";
import { exportFlowchartToMermaid } from "../flowchart/mermaidExport";
import { LinkAlgorithm, ModelObject, ModelObjectVisitor, PageModel, RecipeModel, SetCurrentPage } from "../page";
import { Goods, Recipe, RecipeIoType, Repository } from "../repository";
import { SolvePage } from "../solver";
import { TIER_HV, TIER_IV, TIER_LUV } from "../utils";
import { hasData, setupRepository } from "./setup";

const isOutput = (t: RecipeIoType) => t === RecipeIoType.ItemOutput || t === RecipeIoType.FluidOutput;
const isInput = (t: RecipeIoType) => t === RecipeIoType.ItemInput || t === RecipeIoType.FluidInput;

function allRecipes(): Recipe[] {
    const repo: any = Repository.current;
    return Array.from(repo.recipes as Int32Array).map((ptr: number) => repo.GetObject(ptr, Recipe));
}

function findSimpleChain(): { producer: Recipe; consumer: Recipe; linkGoodsId: string; productGoodsId: string } {
    const recipes = allRecipes().filter(
        r =>
            r.recipeType.usesEnergy &&
            r.gtRecipe?.durationTicks > 0 &&
            r.items.every(s => isInput(s.type) || isOutput(s.type)) &&
            r.items.every(s => s.probability === 1)
    );
    const producers = new Map<string, Recipe>();
    for (const r of recipes) {
        const outs = r.items.filter(s => isOutput(s.type));
        if (outs.length !== 1) continue;
        if (!producers.has(outs[0].goods.id)) {
            producers.set(outs[0].goods.id, r);
        }
    }
    for (const consumer of recipes) {
        const inputs = consumer.items.filter(s => isInput(s.type));
        const outputs = consumer.items.filter(s => isOutput(s.type));
        if (inputs.length !== 1 || outputs.length === 0) continue;
        const linkGoodsId = inputs[0].goods.id;
        const producer = producers.get(linkGoodsId);
        if (!producer || producer === consumer) continue;
        const producerInputs = new Set(producer.items.filter(s => isInput(s.type)).map(s => s.goods.id));
        if (outputs.some(o => producerInputs.has(o.goods.id) || o.goods.id === linkGoodsId)) continue;
        return {
            producer,
            consumer,
            linkGoodsId,
            productGoodsId: outputs[0].goods.id,
        };
    }
    throw new Error("No suitable simple chain found in repository");
}

function findCyclePair(): { r1: Recipe; r2: Recipe } {
    const recipes = allRecipes().filter(
        r =>
            r.gtRecipe?.durationTicks > 0 &&
            r.items.every(s => isInput(s.type) || isOutput(s.type)) &&
            r.items.every(s => s.probability === 1)
    );
    const byInput = new Map<string, Recipe[]>();
    for (const r of recipes) {
        for (const slot of r.items) {
            if (!isInput(slot.type)) continue;
            const list = byInput.get(slot.goods.id) ?? [];
            list.push(r);
            byInput.set(slot.goods.id, list);
        }
    }
    for (const r1 of recipes) {
        const r1Outs = r1.items.filter(s => isOutput(s.type)).map(s => s.goods.id);
        const r1Ins = new Set(r1.items.filter(s => isInput(s.type)).map(s => s.goods.id));
        if (r1Outs.length === 0 || r1Ins.size === 0) continue;
        for (const outId of r1Outs) {
            const cands = byInput.get(outId) ?? [];
            for (const r2 of cands) {
                if (r2 === r1) continue;
                const r2Outs = r2.items.filter(s => isOutput(s.type)).map(s => s.goods.id);
                if (r2Outs.some(id => r1Ins.has(id))) {
                    return { r1, r2 };
                }
            }
        }
    }
    throw new Error("No 2-recipe cycle pair found in repository");
}

function assertForwardIsDag(edges: { from: string; to: string; isRecycle: boolean }[]) {
    const adj = new Map<string, string[]>();
    const nodes = new Set<string>();
    for (const e of edges) {
        nodes.add(e.from);
        nodes.add(e.to);
        if (e.isRecycle) continue;
        const list = adj.get(e.from) ?? [];
        list.push(e.to);
        adj.set(e.from, list);
    }
    const color = new Map<string, number>();
    const dfs = (u: string) => {
        color.set(u, 1);
        for (const v of adj.get(u) ?? []) {
            expect(color.get(v)).not.toBe(1);
            if ((color.get(v) ?? 0) === 0) dfs(v);
        }
        color.set(u, 2);
    };
    for (const n of nodes) {
        if ((color.get(n) ?? 0) === 0) dfs(n);
    }
}

describe("Blueprint Flowchart subsystem", () => {
    beforeAll(async () => {
        await setupRepository();
    });

    describe("buildFlowchartGraph & utilization", () => {
        it("merges inputs and outputs into unified machine pin nodes with time-unit scaling", () => {
            const { producer, consumer, linkGoodsId, productGoodsId } = findSimpleChain();
            const pageMin = new PageModel({
                name: "Chain Test",
                products: [{ goodsId: productGoodsId, amount: 10 }],
                settings: { minVoltage: TIER_LUV, timeUnit: "min", defaultCrafters: {}, defaultChoices: {} },
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        { type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, choices: {} },
                        { type: "recipe", recipeId: consumer.id, voltageTier: TIER_LUV, choices: {} },
                    ],
                },
            });
            SolvePage(pageMin);
            expect(pageMin.status).toBe("solved");

            const gMin = buildFlowchartGraph(pageMin);
            expect(gMin.stats.recipeCount).toBe(2);
            expect(gMin.nodes).toHaveLength(2);
            expect(gMin.nodes.every(n => n.kind === "machine")).toBe(true);

            const [pNode, cNode] = gMin.nodes;
            expect(pNode.inputs.every(p => p.status === "external")).toBe(true);
            const pOutLink = pNode.outputs.find(p => p.goodsId === linkGoodsId)!;
            const cInLink = cNode.inputs.find(p => p.goodsId === linkGoodsId)!;
            expect(pOutLink.status).toBe("linked");
            expect(cInLink.status).toBe("linked");

            expect(gMin.edges).toHaveLength(1);
            expect(gMin.edges[0].from).toBe(pNode.id);
            expect(gMin.edges[0].fromPinId).toBe(pOutLink.id);
            expect(gMin.edges[0].to).toBe(cNode.id);
            expect(gMin.edges[0].toPinId).toBe(cInLink.id);

            const targetPin = cNode.outputs.find(p => p.goodsId === productGoodsId)!;
            expect(targetPin.status).toBe("target");
            expect(targetPin.isTargetProduct).toBe(true);
            expect(targetPin.amount).toBeCloseTo(10, 4);

            // Switch to per-second timeUnit -> amount should be 10/60
            const pageSec = new PageModel({
                name: "Chain Test Sec",
                products: [{ goodsId: productGoodsId, amount: 10 }],
                settings: { minVoltage: TIER_LUV, timeUnit: "sec", defaultCrafters: {}, defaultChoices: {} },
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        { type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, choices: {} },
                        { type: "recipe", recipeId: consumer.id, voltageTier: TIER_LUV, choices: {} },
                    ],
                },
            });
            SolvePage(pageSec);
            const gSec = buildFlowchartGraph(pageSec);
            const outSec = gSec.nodes[1].outputs.find(p => p.goodsId === productGoodsId)!;
            expect(outSec.amount).toBeCloseTo(10 / 60, 4);
        });

        it("computes exact per-machine, per-subgraph, and overall average utilization", () => {
            expect(formatUtilization(0.735)).toBe("73.5%");
            expect(formatUtilization(1)).toBe("100%");
            expect(formatUtilization(0)).toBe("0%");

            const { producer, consumer } = findSimpleChain();
            const pageUtil = new PageModel({
                name: "Utilization",
                products: [],
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        {
                            type: "recipe_group",
                            name: "Prod Group",
                            links: {},
                            elements: [
                                { type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, fixedCrafterCount: 1.47, choices: {} },
                            ],
                        },
                        {
                            type: "recipe_group",
                            name: "Exact Group",
                            links: {},
                            elements: [
                                { type: "recipe", recipeId: consumer.id, voltageTier: TIER_LUV, fixedCrafterCount: 2, choices: {} },
                            ],
                        },
                    ],
                },
            });
            // Ignore link so each fixed recipe keeps exact specified crafterCount
            const { linkGoodsId } = findSimpleChain();
            pageUtil.rootGroup.links[linkGoodsId] = LinkAlgorithm.Ignore;
            SolvePage(pageUtil);
            expect(pageUtil.status).toBe("solved");

            const graph = buildFlowchartGraph(pageUtil);
            const [m1, m2] = graph.nodes;
            expect(m1.builtMachineCount).toBe(2);
            expect(m1.utilization).toBeCloseTo(1.47 / 2, 4);
            expect(m1.formattedUtilization).toBe("73.5%");

            expect(m2.builtMachineCount).toBe(2);
            expect(m2.utilization).toBeCloseTo(1, 4);
            expect(m2.formattedUtilization).toBe("100%");

            const sg1 = graph.subgraphs.find(s => s.label === "Prod Group")!;
            expect(sg1.totalBuiltMachines).toBe(2);
            expect(sg1.avgUtilization).toBeCloseTo(0.735, 4);
            expect(sg1.formattedAvgUtilization).toBe("73.5%");

            expect(graph.stats.totalBuiltMachines).toBe(4);
            expect(graph.stats.totalMachines).toBeCloseTo(3.47, 4);
            expect(graph.stats.avgUtilization).toBeCloseTo(3.47 / 4, 4);
            expect(graph.stats.formattedAvgUtilization).toBe("86.8%");
        });

        it("creates nested subgraphs and respects LinkAlgorithm.Ignore on pins", () => {
            const { producer, consumer, linkGoodsId, productGoodsId } = findSimpleChain();
            const pageNested = new PageModel({
                name: "Nested & Ignored",
                products: [{ goodsId: productGoodsId, amount: 5 }],
                rootGroup: {
                    type: "recipe_group",
                    links: { [linkGoodsId]: LinkAlgorithm.Ignore },
                    elements: [
                        {
                            type: "recipe_group",
                            name: "Stage 1",
                            links: {},
                            elements: [
                                {
                                    type: "recipe_group",
                                    name: "Inner Producer",
                                    links: {},
                                    elements: [{ type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, choices: {} }],
                                },
                            ],
                        },
                        {
                            type: "recipe_group",
                            name: "Stage 2",
                            links: {},
                            elements: [{ type: "recipe", recipeId: consumer.id, voltageTier: TIER_LUV, choices: {} }],
                        },
                    ],
                },
            });
            SolvePage(pageNested);
            const graph = buildFlowchartGraph(pageNested);

            expect(graph.subgraphs).toHaveLength(3);
            const stage1 = graph.subgraphs.find(s => s.label === "Stage 1")!;
            const inner = graph.subgraphs.find(s => s.label === "Inner Producer")!;
            expect(stage1.depth).toBe(0);
            expect(inner.depth).toBe(1);
            expect(inner.parentId).toBe(stage1.id);

            expect(graph.edges).toHaveLength(0);
            const consumerNode = graph.nodes[1];
            const splitPin = consumerNode.inputs.find(p => p.goodsId === linkGoodsId)!;
            expect(splitPin.status).toBe("ignored");
            expect(splitPin.linkIgnored).toBe(true);
            expect(splitPin.linkGroupIid).toBe(pageNested.rootGroup.iid);
        });

        it("detects recycle cycles on pin wires and keeps forward wires acyclic", () => {
            const { r1, r2 } = findCyclePair();
            const pageCycle = new PageModel({
                name: "Cycle",
                products: [],
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        { type: "recipe", recipeId: r1.id, voltageTier: TIER_IV, choices: {} },
                        { type: "recipe", recipeId: r2.id, voltageTier: TIER_IV, choices: {} },
                    ],
                },
            });
            SolvePage(pageCycle);
            const graph = buildFlowchartGraph(pageCycle);
            const recycleEdge = graph.edges.find(e => e.isRecycle);
            expect(recycleEdge).toBeDefined();
            expect(recycleEdge!.kind).toBe("recycle");
            expect(recycleEdge!.label).toBe("Recycle");
            assertForwardIsDag(graph.edges);
        });

        it("marks partial surplus outputs on fixed crafter chains and handles empty/infeasible pages", () => {
            const { producer, consumer, linkGoodsId } = findSimpleChain();
            const balanced = new PageModel({
                products: [],
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        { type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, fixedCrafterCount: 1, choices: {} },
                        { type: "recipe", recipeId: consumer.id, voltageTier: TIER_LUV, choices: {} },
                    ],
                },
            });
            SolvePage(balanced);
            const balancedConsumer = (balanced.rootGroup.elements[1] as RecipeModel).crafterCount;

            const surplusPage = new PageModel({
                products: [],
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        { type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, fixedCrafterCount: 1, choices: {} },
                        { type: "recipe", recipeId: consumer.id, voltageTier: TIER_LUV, fixedCrafterCount: balancedConsumer / 3, choices: {} },
                    ],
                },
            });
            SolvePage(surplusPage);
            const gSurplus = buildFlowchartGraph(surplusPage);
            const prodPin = gSurplus.nodes[0].outputs.find(p => p.goodsId === linkGoodsId)!;
            expect(prodPin.status).toBe("partial");
            expect(prodPin.externalDelta).toBeGreaterThan(0);

            const emptyPage = new PageModel({ name: "Empty" });
            SolvePage(emptyPage);
            const gEmpty = buildFlowchartGraph(emptyPage);
            expect(gEmpty.nodes).toHaveLength(0);
            expect(gEmpty.edges).toHaveLength(0);

            const infeasiblePage = new PageModel({
                products: [],
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        { type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, fixedCrafterCount: 1, choices: {} },
                        { type: "recipe", recipeId: consumer.id, voltageTier: TIER_LUV, fixedCrafterCount: balancedConsumer * 4, choices: {} },
                    ],
                },
            });
            SolvePage(infeasiblePage);
            expect(infeasiblePage.status).toBe("infeasible");
            const gInfeasible = buildFlowchartGraph(infeasiblePage);
            expect(gInfeasible.nodes.some(n => n.kind === "note")).toBe(true);
            expect(gInfeasible.nodes.filter(n => n.kind === "machine")).toHaveLength(2);
        });
    });

    describe("layoutFlowchart Blueprint geometry invariants", () => {
        it("produces non-overlapping cards, aligned pin positions, pin-to-pin wires, and subgraph containment", () => {
            const { producer, consumer, productGoodsId } = findSimpleChain();
            const { r1, r2 } = findCyclePair();

            const page = new PageModel({
                name: "Complex Blueprint",
                products: [{ goodsId: productGoodsId, amount: 8 }],
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        {
                            type: "recipe_group",
                            name: "Main Chain",
                            links: {},
                            elements: [
                                { type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, choices: {} },
                                {
                                    type: "recipe_group",
                                    name: "Nested Step",
                                    links: {},
                                    elements: [{ type: "recipe", recipeId: consumer.id, voltageTier: TIER_LUV, choices: {} }],
                                },
                            ],
                        },
                        {
                            type: "recipe_group",
                            name: "Recycle Loop",
                            links: {},
                            elements: [
                                { type: "recipe", recipeId: r1.id, voltageTier: TIER_IV, choices: {} },
                                { type: "recipe", recipeId: r2.id, voltageTier: TIER_IV, choices: {} },
                            ],
                        },
                    ],
                },
            });
            SolvePage(page);

            const graph = buildFlowchartGraph(page);
            const layout = layoutFlowchart(graph);

            expect(layout.width).toBeGreaterThan(0);
            expect(layout.height).toBeGreaterThan(0);
            expect(layout.nodes.length).toBe(graph.nodes.length);

            for (let i = 0; i < layout.nodes.length; i++) {
                const a = layout.nodes[i];
                expect(Number.isFinite(a.x)).toBe(true);
                expect(Number.isFinite(a.y)).toBe(true);
                expect(a.width).toBeGreaterThan(0);
                expect(a.height).toBeGreaterThan(0);
                for (let j = i + 1; j < layout.nodes.length; j++) {
                    const b = layout.nodes[j];
                    const overlapX = a.x < b.x + b.width - 0.5 && a.x + a.width > b.x + 0.5;
                    const overlapY = a.y < b.y + b.height - 0.5 && a.y + a.height > b.y + 0.5;
                    expect(overlapX && overlapY).toBe(false);
                }

                // Pin positions must match exact card border and pin body bounds
                if (a.node.kind === "machine") {
                    for (const pin of a.node.inputs) {
                        const pos = layout.pinPositions.get(pin.id)!;
                        expect(pos).toBeDefined();
                        expect(pos.x).toBeCloseTo(a.x, 4);
                        expect(pos.y).toBeGreaterThan(a.y + BP_HEADER_H);
                        expect(pos.y).toBeLessThan(a.y + a.height);
                    }
                    for (const pin of a.node.outputs) {
                        const pos = layout.pinPositions.get(pin.id)!;
                        expect(pos).toBeDefined();
                        expect(pos.x).toBeCloseTo(a.x + a.width, 4);
                        expect(pos.y).toBeGreaterThan(a.y + BP_HEADER_H);
                        expect(pos.y).toBeLessThan(a.y + a.height);
                    }
                }
            }

            // Subgraph containment
            const sgBoxMap = new Map(layout.subgraphs.map(s => [s.subgraph.id, s]));
            for (const ln of layout.nodes) {
                if (!ln.node.subgraphId) continue;
                const box = sgBoxMap.get(ln.node.subgraphId)!;
                expect(ln.x).toBeGreaterThanOrEqual(box.x);
                expect(ln.y).toBeGreaterThanOrEqual(box.y);
                expect(ln.x + ln.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
                expect(ln.y + ln.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
            }
            for (const lsg of layout.subgraphs) {
                if (!lsg.subgraph.parentId) continue;
                const parentBox = sgBoxMap.get(lsg.subgraph.parentId)!;
                expect(lsg.x).toBeGreaterThanOrEqual(parentBox.x);
                expect(lsg.y).toBeGreaterThanOrEqual(parentBox.y);
                expect(lsg.x + lsg.width).toBeLessThanOrEqual(parentBox.x + parentBox.width + 0.5);
                expect(lsg.y + lsg.height).toBeLessThanOrEqual(parentBox.y + parentBox.height + 0.5);
            }

            // Wire endpoints connect to exact pinPositions
            for (const le of layout.edges) {
                expect(le.segments.length).toBeGreaterThan(0);
                expect(le.totalLength).toBeGreaterThan(0);
                expect(le.svgPath.startsWith("M ")).toBe(true);

                const pStart = layout.pinPositions.get(le.edge.fromPinId)!;
                const pEnd = layout.pinPositions.get(le.edge.toPinId)!;
                expect(le.segments[0].p0.x).toBeCloseTo(pStart.x, 4);
                expect(le.segments[0].p0.y).toBeCloseTo(pStart.y, 4);
                const lastSeg = le.segments[le.segments.length - 1];
                expect(lastSeg.p3.x).toBeCloseTo(pEnd.x, 4);
                expect(lastSeg.p3.y).toBeCloseTo(pEnd.y, 4);

                const src = layout.nodeMap.get(le.edge.from)!;
                const dst = layout.nodeMap.get(le.edge.to)!;
                if (!le.edge.isRecycle && src.node.subgraphId === dst.node.subgraphId) {
                    expect(dst.x).toBeGreaterThanOrEqual(src.x);
                }
                if (le.edge.isRecycle) {
                    expect(le.labelPos).toBeDefined();
                    expect(le.labelPos!.y).toBeGreaterThanOrEqual(0);
                    expect(le.labelPos!.y).toBeLessThanOrEqual(layout.height);
                }
            }
        });
    });

    describe("dragged node positions", () => {
        it("pins a dragged node, refits its group around it, persists the position, and resets to auto layout", () => {
            const { producer, consumer, productGoodsId } = findSimpleChain();
            const page = new PageModel({
                name: "Pinned Layout",
                products: [{ goodsId: productGoodsId, amount: 8 }],
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        {
                            type: "recipe_group",
                            name: "Main Chain",
                            links: {},
                            elements: [
                                { type: "recipe", recipeId: producer.id, voltageTier: TIER_LUV, choices: {} },
                                {
                                    type: "recipe",
                                    recipeId: consumer.id,
                                    voltageTier: TIER_LUV,
                                    choices: {},
                                    flowchartPos: { x: 1500, y: 900 },
                                },
                            ],
                        },
                    ],
                },
            });
            SetCurrentPage(page);

            const group = page.rootGroup.elements[0] as any;
            const pinnedModel = group.elements[1] as RecipeModel;
            expect(pinnedModel.flowchartPos).toEqual({ x: 1500, y: 900 });

            // Persisted through the model visitor (used for save / share URL)
            const saved: Record<string, any> = {};
            class Collector extends ModelObjectVisitor {
                VisitData(_p: ModelObject, key: string, data: any) { saved[key] = data; }
                VisitObject() {}
            }
            pinnedModel.Visit(new Collector());
            expect(saved.flowchartPos).toEqual({ x: 1500, y: 900 });

            const layout = layoutFlowchart(buildFlowchartGraph(page));
            const ln = layout.nodeMap.get(`m_${pinnedModel.iid}`)!;
            expect(ln.x).toBe(1500);
            expect(ln.y).toBe(900);

            const box = layout.subgraphs.find(s => s.subgraph.groupIid === group.iid)!;
            for (const n of layout.nodes.filter(n => n.node.subgraphId === box.subgraph.id)) {
                expect(n.x).toBeGreaterThanOrEqual(box.x);
                expect(n.y).toBeGreaterThanOrEqual(box.y);
                expect(n.x + n.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
                expect(n.y + n.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
            }
            for (const le of layout.edges) {
                const pEnd = layout.pinPositions.get(le.edge.toPinId)!;
                const last = le.segments[le.segments.length - 1];
                expect(last.p3.x).toBeCloseTo(pEnd.x, 4);
                expect(last.p3.y).toBeCloseTo(pEnd.y, 4);
            }
            expect(layout.width).toBeGreaterThan(1500);

            resetFlowchartPositions(page.rootGroup);
            expect(pinnedModel.flowchartPos).toBeUndefined();
            const autoLayout = layoutFlowchart(buildFlowchartGraph(page));
            expect(autoLayout.nodeMap.get(`m_${pinnedModel.iid}`)!.x).toBeLessThan(1500);
        });
    });

    describe("exportFlowchartToMermaid", () => {
        it("emits example.md-compliant Mermaid syntax with utilization, subgraphs, and recycle wires", () => {
            const { r1, r2 } = findCyclePair();
            const page = new PageModel({
                name: "Mermaid Test",
                products: [],
                rootGroup: {
                    type: "recipe_group",
                    links: {},
                    elements: [
                        {
                            type: "recipe_group",
                            name: 'Loop "Alpha" [1]',
                            links: {},
                            elements: [
                                { type: "recipe", recipeId: r1.id, voltageTier: TIER_HV, fixedCrafterCount: 1.5, choices: {} },
                                { type: "recipe", recipeId: r2.id, voltageTier: TIER_HV, choices: {} },
                            ],
                        },
                    ],
                },
            });
            SolvePage(page);
            const graph = buildFlowchartGraph(page);
            const mmd = exportFlowchartToMermaid(graph);

            expect(mmd.startsWith("```mermaid\n")).toBe(true);
            expect(mmd.endsWith("\n```")).toBe(true);
            expect(mmd).toContain("'theme': 'dark'");
            expect(mmd).toContain("'curve': 'basis'");
            expect(mmd).toContain("flowchart LR");
            expect(mmd).toContain("classDef input   fill:#1c2a3e,stroke:#4a6fa5,color:#ffffff,stroke-width:1.5px;");
            expect(mmd).toContain("classDef machine fill:#1d331d,stroke:#4e8c4e,color:#ffffff,stroke-width:1.5px;");
            expect(mmd).toContain('#quot;Alpha#quot; (1)');
            expect(mmd).toContain("75.0%");
            expect(mmd).toContain(']]:::machine');
            expect(mmd).toContain('-. "Recycle:');
            expect(mmd).toContain("fill:#141414,stroke:#555555,color:#dddddd");
        });
    });

    describe("editorActions", () => {
        it("supports full CRUD, link toggling, and group move with cycle protection", () => {
            const { producer, consumer, linkGoodsId, productGoodsId } = findSimpleChain();
            const testPage = new PageModel({
                name: "Editable",
                products: [],
                rootGroup: { type: "recipe_group", links: {}, elements: [] },
            });
            SetCurrentPage(testPage);

            const productGoods = Repository.current.GetById<Goods>(productGoodsId)!;
            const prodModel = addProductToPage(testPage, productGoods, 12);
            expect(testPage.products).toHaveLength(1);
            expect(prodModel.amount).toBe(12);

            expect(updateProductAmount(testPage, prodModel.iid, 24)).toBe(true);
            expect(prodModel.amount).toBe(24);

            const rProd = addRecipeToGroup(testPage, producer, testPage.rootGroup);
            const rCons = addRecipeToGroup(testPage, consumer, testPage.rootGroup);
            expect(testPage.rootGroup.elements).toHaveLength(2);
            expect(testPage.status).toBe("solved");

            const sg1 = addSubgroup(testPage.rootGroup, "Stage 1");
            const sg2 = addSubgroup(sg1, "Nested Stage");
            renameGroup(sg2, "Inner Stage");
            expect(sg2.name).toBe("Inner Stage");

            expect(moveEntryToGroup(sg1.iid, sg2.iid)).toBe(false);
            expect(moveEntryToGroup(rProd.iid, sg2.iid)).toBe(true);
            expect(sg2.elements.includes(rProd)).toBe(true);

            const groups = listAllGroups(testPage.rootGroup);
            expect(groups.length).toBe(3);

            setRecipeVoltageTier(rCons, TIER_LUV);
            expect(rCons.voltageTier).toBe(TIER_LUV);
            setRecipeFixedCrafterCount(rCons, 2);
            expect(rCons.fixedCrafterCount).toBe(2);
            setRecipeFixedCrafterCount(rCons, undefined);
            expect(rCons.fixedCrafterCount).toBeUndefined();

            const ignoredNow = toggleGroupLinkIgnore(testPage.rootGroup, linkGoodsId);
            expect(ignoredNow).toBe(true);
            expect(testPage.rootGroup.links[linkGoodsId]).toBe(LinkAlgorithm.Ignore);
            expect(toggleGroupLinkIgnore(testPage.rootGroup, linkGoodsId)).toBe(false);
            expect(testPage.rootGroup.links[linkGoodsId]).toBeUndefined();

            upsertProductGoal(testPage, productGoodsId, 30);
            expect(testPage.products.find(p => p.goodsId === productGoodsId)?.amount).toBe(30);
            expect(removeProductFromPage(testPage, prodModel.iid)).toBe(true);
            expect(testPage.products).toHaveLength(0);

            expect(deleteRecipeFromGroup(rCons.iid)).toBe(true);
            expect(deleteGroup(sg1.iid)).toBe(true);
            expect(testPage.rootGroup.elements).toHaveLength(0);
        });
    });

    const rareEarthPath = path.join(process.cwd(), "playground", "RareEarth.gtnh");
    const describeHard = hasData("hard") && fs.existsSync(rareEarthPath) ? describe : describe.skip;

    describeHard("Real multi-group line (RareEarth.gtnh)", () => {
        beforeAll(async () => {
            await setupRepository("hard");
        });

        it("builds compact Blueprint cards with utilization, zero overlaps, and valid Mermaid for RareEarth", () => {
            const json = JSON.parse(fs.readFileSync(rareEarthPath, "utf8"));
            const rareEarthPage = new PageModel(json);
            SolvePage(rareEarthPage);
            expect(rareEarthPage.status).toBe("solved");

            const graph = buildFlowchartGraph(rareEarthPage);
            expect(graph.subgraphs.length).toBeGreaterThanOrEqual(4);
            expect(graph.stats.recipeCount).toBeGreaterThan(10);
            // Unified Blueprint nodes: 1 card per recipe, no extra material boxes
            expect(graph.nodes.length).toBe(graph.stats.recipeCount);
            expect(graph.stats.totalBuiltMachines).toBeGreaterThanOrEqual(graph.stats.totalMachines);
            expect(graph.stats.avgUtilization).toBeGreaterThan(0);
            expect(graph.stats.avgUtilization).toBeLessThanOrEqual(1);

            const layout = layoutFlowchart(graph);
            expect(layout.nodes.length).toBe(graph.nodes.length);

            for (let i = 0; i < layout.nodes.length; i++) {
                const a = layout.nodes[i];
                for (let j = i + 1; j < layout.nodes.length; j++) {
                    const b = layout.nodes[j];
                    const overlapX = a.x < b.x + b.width - 0.5 && a.x + a.width > b.x + 0.5;
                    const overlapY = a.y < b.y + b.height - 0.5 && a.y + a.height > b.y + 0.5;
                    expect(overlapX && overlapY).toBe(false);
                }
            }

            const sgBoxMap = new Map(layout.subgraphs.map(s => [s.subgraph.id, s]));
            for (const ln of layout.nodes) {
                if (!ln.node.subgraphId) continue;
                const box = sgBoxMap.get(ln.node.subgraphId)!;
                expect(ln.x).toBeGreaterThanOrEqual(box.x);
                expect(ln.y).toBeGreaterThanOrEqual(box.y);
                expect(ln.x + ln.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
                expect(ln.y + ln.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
            }

            const mmd = exportFlowchartToMermaid(graph);
            expect(mmd).toContain("flowchart LR");
            expect(mmd).toContain("subgraph ");
            expect(mmd).toContain("style ");
        });
    });
});
