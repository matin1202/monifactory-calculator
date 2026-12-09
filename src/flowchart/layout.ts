import {
    CubicSegment,
    FlowchartEdge,
    FlowchartGraph,
    FlowchartNode,
    FlowchartSubgraph,
    LayoutEdge,
    LayoutNode,
    LayoutResult,
    LayoutSubgraph,
    Point,
} from "./types.js";

export const BP_HEADER_H = 46;
export const BP_BODY_PAD_TOP = 6;
export const BP_BODY_PAD_BOTTOM = 6;
export const BP_PIN_ROW_H = 26;

const NODE_SPACING = 28;
const RANK_SPACING = 76;
const SUBGRAPH_PAD = { top: 40, right: 36, bottom: 24, left: 36 };
const CANVAS_PAD = 40;
const RECYCLE_LANE_GAP = 26;
const EMPTY_SUBGRAPH_W = 200;
const EMPTY_SUBGRAPH_H = 74;

function clamp(min: number, max: number, value: number): number {
    return Math.max(min, Math.min(max, value));
}

function measureNode(node: FlowchartNode): { width: number; height: number } {
    if (node.kind === "note") {
        const lines = (node.noteText ?? "").split("\n");
        const maxChars = lines.reduce((m, l) => Math.max(m, l.length), 14);
        const width = clamp(210, 320, Math.round(34 + Math.min(maxChars, 38) * 7.4));
        const height = Math.max(48, 22 + lines.length * 16);
        return { width, height };
    }

    const name = node.machineName ?? "Machine";
    const subParts: string[] = [];
    if (node.formattedCrafterCount) {
        const built = node.builtMachineCount !== undefined ? ` (${node.builtMachineCount})` : "";
        subParts.push(`×${node.formattedCrafterCount}${built}`);
    }
    if (node.voltageTierName) subParts.push(node.voltageTierName);
    if (node.formattedUtilization) subParts.push(node.formattedUtilization);
    if (node.formattedEuPerTick) subParts.push(node.formattedEuPerTick);
    if (node.fixedCrafterCount !== undefined) subParts.push("FIXED");

    const subStr = subParts.join(" · ");
    const headerW = clamp(220, 410, Math.round(60 + Math.max(name.length, subStr.length) * 7.4));

    let maxInChars = 0;
    for (const pin of node.inputs) {
        const len = Math.min(26, pin.formattedAmount.length + 1 + pin.goodsName.length + (pin.externalDelta ? 4 : 0));
        if (len > maxInChars) maxInChars = len;
    }
    let maxOutChars = 0;
    for (const pin of node.outputs) {
        const len = Math.min(26, pin.formattedAmount.length + 1 + pin.goodsName.length + (pin.isTargetProduct || pin.externalDelta ? 4 : 0));
        if (len > maxOutChars) maxOutChars = len;
    }

    const inColW = node.inputs.length === 0 ? 0 : clamp(134, 202, Math.round(42 + maxInChars * 6.6));
    const outColW = node.outputs.length === 0 ? 0 : clamp(134, 202, Math.round(42 + maxOutChars * 6.6));
    const bodyW = inColW + outColW + (inColW > 0 && outColW > 0 ? 18 : 16);

    const width = clamp(236, 430, Math.max(headerW, bodyW));
    const rows = Math.max(1, node.inputs.length, node.outputs.length);
    const height = BP_HEADER_H + BP_BODY_PAD_TOP + rows * BP_PIN_ROW_H + BP_BODY_PAD_BOTTOM;
    return { width, height };
}

interface ScopeItem {
    id: string;
    kind: "node" | "subgraph";
    node?: FlowchartNode;
    subgraph?: FlowchartSubgraph;
    width: number;
    height: number;
    orderIndex: number;
    x: number;
    y: number;
    rank: number;
}

interface ScopeResult {
    width: number;
    height: number;
    items: ScopeItem[];
    childScopes: Map<string, ScopeResult>;
}

function median(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeCubicLength(seg: CubicSegment, steps: number = 16): number {
    let total = 0;
    let prevX = seg.p0.x;
    let prevY = seg.p0.y;
    for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const u = 1 - t;
        const x = u * u * u * seg.p0.x + 3 * u * u * t * seg.p1.x + 3 * u * t * t * seg.p2.x + t * t * t * seg.p3.x;
        const y = u * u * u * seg.p0.y + 3 * u * u * t * seg.p1.y + 3 * u * t * t * seg.p2.y + t * t * t * seg.p3.y;
        total += Math.hypot(x - prevX, y - prevY);
        prevX = x;
        prevY = y;
    }
    return total;
}

function segmentsToSvgPath(segments: CubicSegment[]): string {
    if (segments.length === 0) return "";
    let d = `M ${segments[0].p0.x.toFixed(1)},${segments[0].p0.y.toFixed(1)}`;
    for (const s of segments) {
        d += ` C ${s.p1.x.toFixed(1)},${s.p1.y.toFixed(1)} ${s.p2.x.toFixed(1)},${s.p2.y.toFixed(1)} ${s.p3.x.toFixed(1)},${s.p3.y.toFixed(1)}`;
    }
    return d;
}

function lineIntersectsBox(x1: number, y1: number, x2: number, y2: number, box: LayoutNode, pad: number): boolean {
    const left = box.x - pad;
    const right = box.x + box.width + pad;
    const top = box.y - pad;
    const bottom = box.y + box.height + pad;
    if (Math.max(x1, x2) < left || Math.min(x1, x2) > right) return false;
    if (Math.max(y1, y2) < top || Math.min(y1, y2) > bottom) return false;

    const dx = x2 - x1;
    if (Math.abs(dx) < 1e-6) return true;
    const t0 = clamp(0, 1, (left - x1) / dx);
    const t1 = clamp(0, 1, (right - x1) / dx);
    const ya = y1 + (y2 - y1) * Math.min(t0, t1);
    const yb = y1 + (y2 - y1) * Math.max(t0, t1);
    return Math.max(ya, yb) >= top && Math.min(ya, yb) <= bottom;
}

export function layoutFlowchart(graph: FlowchartGraph): LayoutResult {
    if (graph.nodes.length === 0 && graph.subgraphs.length === 0) {
        return {
            width: 0,
            height: 0,
            nodes: [],
            nodeMap: new Map(),
            subgraphs: [],
            edges: [],
            pinPositions: new Map(),
        };
    }

    const subgraphById = new Map<string, FlowchartSubgraph>();
    const childrenByParent = new Map<string | null, FlowchartSubgraph[]>();
    const nodesBySubgraph = new Map<string | null, FlowchartNode[]>();

    childrenByParent.set(null, []);
    nodesBySubgraph.set(null, []);
    for (const sg of graph.subgraphs) {
        subgraphById.set(sg.id, sg);
        childrenByParent.set(sg.id, []);
        nodesBySubgraph.set(sg.id, []);
    }
    for (const sg of graph.subgraphs) {
        (childrenByParent.get(sg.parentId) ?? childrenByParent.get(null)!).push(sg);
    }
    for (const node of graph.nodes) {
        (nodesBySubgraph.get(node.subgraphId) ?? nodesBySubgraph.get(null)!).push(node);
    }

    const nodeMapRaw = new Map<string, FlowchartNode>();
    for (const node of graph.nodes) nodeMapRaw.set(node.id, node);

    const ancestorChain = (subgraphId: string | null): string[] => {
        const chain: string[] = [];
        let cur = subgraphId;
        while (cur !== null) {
            chain.push(cur);
            cur = subgraphById.get(cur)?.parentId ?? null;
        }
        return chain;
    };

    const lowestCommonSubgraph = (sgA: string | null, sgB: string | null): string | null => {
        const chainA = new Set(ancestorChain(sgA));
        let cur = sgB;
        while (cur !== null) {
            if (chainA.has(cur)) return cur;
            cur = subgraphById.get(cur)?.parentId ?? null;
        }
        return null;
    };

    const recycleCountByScope = new Map<string, number>();
    for (const edge of graph.edges) {
        if (!edge.isRecycle) continue;
        const srcNode = nodeMapRaw.get(edge.from);
        const dstNode = nodeMapRaw.get(edge.to);
        if (!srcNode || !dstNode) continue;
        const lca = lowestCommonSubgraph(srcNode.subgraphId, dstNode.subgraphId) ?? "__root__";
        recycleCountByScope.set(lca, (recycleCountByScope.get(lca) ?? 0) + 1);
    }

    const resolveItemInScope = (nodeId: string, scopeId: string | null): string | null => {
        const node = nodeMapRaw.get(nodeId);
        if (!node) return null;
        if (node.subgraphId === scopeId) return node.id;
        let cur = node.subgraphId;
        while (cur !== null) {
            const sg = subgraphById.get(cur);
            if (!sg) break;
            if (sg.parentId === scopeId) return sg.id;
            cur = sg.parentId;
        }
        return null;
    };

    const layoutScope = (scopeId: string | null): ScopeResult => {
        const childSgs = [...(childrenByParent.get(scopeId) ?? [])].sort((a, b) => a.orderIndex - b.orderIndex);
        const directNodes = [...(nodesBySubgraph.get(scopeId) ?? [])].sort((a, b) => a.orderIndex - b.orderIndex);
        const childScopes = new Map<string, ScopeResult>();

        const items: ScopeItem[] = [];
        for (const sg of childSgs) {
            const subRes = layoutScope(sg.id);
            childScopes.set(sg.id, subRes);
            items.push({
                id: sg.id,
                kind: "subgraph",
                subgraph: sg,
                width: subRes.width,
                height: subRes.height,
                orderIndex: sg.orderIndex,
                x: 0,
                y: 0,
                rank: 0,
            });
        }
        for (const node of directNodes) {
            const size = measureNode(node);
            items.push({
                id: node.id,
                kind: "node",
                node,
                width: size.width,
                height: size.height,
                orderIndex: node.orderIndex,
                x: 0,
                y: 0,
                rank: 0,
            });
        }

        if (items.length === 0) {
            if (scopeId === null) {
                return { width: 0, height: 0, items: [], childScopes };
            }
            const sg = subgraphById.get(scopeId);
            const titleW = sg ? Math.max(EMPTY_SUBGRAPH_W, Math.round(sg.label.length * 9 + 90)) : EMPTY_SUBGRAPH_W;
            return { width: titleW, height: EMPTY_SUBGRAPH_H, items: [], childScopes };
        }

        const itemMap = new Map<string, ScopeItem>();
        for (const item of items) itemMap.set(item.id, item);

        const adj = new Map<string, Set<string>>();
        const revAdj = new Map<string, Set<string>>();
        for (const item of items) {
            adj.set(item.id, new Set());
            revAdj.set(item.id, new Set());
        }

        for (const edge of graph.edges) {
            if (edge.isRecycle) continue;
            const u = resolveItemInScope(edge.from, scopeId);
            const v = resolveItemInScope(edge.to, scopeId);
            if (!u || !v || u === v) continue;
            adj.get(u)!.add(v);
            revAdj.get(v)!.add(u);
        }

        // Break any macro-cycle among sibling subgraphs
        const color = new Map<string, 0 | 1 | 2>();
        for (const item of items) color.set(item.id, 0);
        const orderedForDfs = [...items].sort((a, b) => a.orderIndex - b.orderIndex);
        const dfsBreak = (u: string) => {
            color.set(u, 1);
            for (const v of Array.from(adj.get(u) ?? [])) {
                const c = color.get(v) ?? 0;
                if (c === 1) {
                    adj.get(u)!.delete(v);
                    revAdj.get(v)!.delete(u);
                } else if (c === 0) {
                    dfsBreak(v);
                }
            }
            color.set(u, 2);
        };
        for (const item of orderedForDfs) {
            if (color.get(item.id) === 0) dfsBreak(item.id);
        }

        // Topological longest-path rank assignment
        const inDeg = new Map<string, number>();
        for (const item of items) {
            inDeg.set(item.id, revAdj.get(item.id)!.size);
        }
        const queue: ScopeItem[] = items
            .filter(item => inDeg.get(item.id) === 0)
            .sort((a, b) => a.orderIndex - b.orderIndex);
        const topoOrder: ScopeItem[] = [];
        while (queue.length > 0) {
            const cur = queue.shift()!;
            topoOrder.push(cur);
            for (const nextId of adj.get(cur.id)!) {
                const nextItem = itemMap.get(nextId)!;
                nextItem.rank = Math.max(nextItem.rank, cur.rank + 1);
                const deg = (inDeg.get(nextId) ?? 0) - 1;
                inDeg.set(nextId, deg);
                if (deg === 0) queue.push(nextItem);
            }
        }
        for (const item of items) {
            if (!topoOrder.includes(item)) topoOrder.push(item);
        }

        let minRank = Infinity;
        let maxRank = -Infinity;
        for (const item of items) {
            minRank = Math.min(minRank, item.rank);
            maxRank = Math.max(maxRank, item.rank);
        }
        for (const item of items) item.rank -= minRank;
        maxRank -= minRank;

        const columns: ScopeItem[][] = Array.from({ length: maxRank + 1 }, () => []);
        for (const item of items) columns[item.rank].push(item);
        for (const col of columns) col.sort((a, b) => a.orderIndex - b.orderIndex);

        const indexInCol = new Map<string, number>();
        for (const col of columns) {
            col.forEach((item, idx) => indexInCol.set(item.id, idx));
        }

        for (let pass = 0; pass < 6; pass++) {
            if (pass % 2 === 0) {
                for (let r = 1; r < columns.length; r++) {
                    const col = columns[r];
                    const score = new Map<string, number>();
                    col.forEach((item, idx) => {
                        const preds = Array.from(revAdj.get(item.id)!);
                        if (preds.length === 0) {
                            score.set(item.id, idx);
                        } else {
                            score.set(item.id, preds.reduce((s, id) => s + (indexInCol.get(id) ?? 0), 0) / preds.length);
                        }
                    });
                    col.sort((a, b) => (score.get(a.id)! - score.get(b.id)!) || (a.orderIndex - b.orderIndex));
                    col.forEach((item, idx) => indexInCol.set(item.id, idx));
                }
            } else {
                for (let r = columns.length - 2; r >= 0; r--) {
                    const col = columns[r];
                    const score = new Map<string, number>();
                    col.forEach((item, idx) => {
                        const succs = Array.from(adj.get(item.id)!);
                        if (succs.length === 0) {
                            score.set(item.id, idx);
                        } else {
                            score.set(item.id, succs.reduce((s, id) => s + (indexInCol.get(id) ?? 0), 0) / succs.length);
                        }
                    });
                    col.sort((a, b) => (score.get(a.id)! - score.get(b.id)!) || (a.orderIndex - b.orderIndex));
                    col.forEach((item, idx) => indexInCol.set(item.id, idx));
                }
            }
        }

        const colWidths = columns.map(col => col.reduce((m, it) => Math.max(m, it.width), 0));
        let curX = 0;
        for (let r = 0; r < columns.length; r++) {
            const colW = colWidths[r];
            for (const item of columns[r]) {
                item.x = curX + (colW - item.width) / 2;
            }
            curX += colW + (r < columns.length - 1 ? RANK_SPACING : 0);
        }

        const colHeights = columns.map(col =>
            col.length === 0 ? 0 : col.reduce((s, it) => s + it.height, 0) + (col.length - 1) * NODE_SPACING
        );
        const maxColH = Math.max(0, ...colHeights);

        for (let r = 0; r < columns.length; r++) {
            let curY = (maxColH - colHeights[r]) / 2;
            for (const item of columns[r]) {
                item.y = curY;
                curY += item.height + NODE_SPACING;
            }
        }

        const packColumn = (col: ScopeItem[], targets: number[]) => {
            for (let i = 0; i < col.length; i++) col[i].y = targets[i];
            for (let i = 1; i < col.length; i++) {
                const minAllowed = col[i - 1].y + col[i - 1].height + NODE_SPACING;
                if (col[i].y < minAllowed) col[i].y = minAllowed;
            }
            for (let i = col.length - 2; i >= 0; i--) {
                const maxAllowed = col[i + 1].y - NODE_SPACING - col[i].height;
                if (col[i].y > maxAllowed) col[i].y = maxAllowed;
            }
        };

        for (let iter = 0; iter < 2; iter++) {
            for (let r = 1; r < columns.length; r++) {
                const col = columns[r];
                const targets = col.map(item => {
                    const preds = Array.from(revAdj.get(item.id)!);
                    if (preds.length === 0) return item.y;
                    return median(preds.map(id => itemMap.get(id)!.y + itemMap.get(id)!.height / 2)) - item.height / 2;
                });
                packColumn(col, targets);
            }
            for (let r = columns.length - 2; r >= 0; r--) {
                const col = columns[r];
                const targets = col.map(item => {
                    const succs = Array.from(adj.get(item.id)!);
                    if (succs.length === 0) return item.y;
                    return median(succs.map(id => itemMap.get(id)!.y + itemMap.get(id)!.height / 2)) - item.height / 2;
                });
                packColumn(col, targets);
            }
        }

        let minItemX = Infinity;
        let minItemY = Infinity;
        let maxItemX = -Infinity;
        let maxItemY = -Infinity;
        for (const item of items) {
            minItemX = Math.min(minItemX, item.x);
            minItemY = Math.min(minItemY, item.y);
            maxItemX = Math.max(maxItemX, item.x + item.width);
            maxItemY = Math.max(maxItemY, item.y + item.height);
        }
        for (const item of items) {
            item.x -= minItemX;
            item.y -= minItemY;
        }
        const contentW = maxItemX - minItemX;
        const contentH = maxItemY - minItemY;

        if (scopeId === null) {
            return { width: contentW, height: contentH, items, childScopes };
        }

        const box = subgraphBoxSize(scopeId, contentW, contentH);
        return { ...box, items, childScopes };
    };

    const subgraphBoxSize = (scopeId: string, contentW: number, contentH: number) => {
        const sg = subgraphById.get(scopeId);
        const minLabelW = sg ? Math.round(sg.label.length * 8.6 + 110) : 180;
        const reservedRecycleCount = recycleCountByScope.get(scopeId) ?? 0;
        const reservedRecycleBottom = reservedRecycleCount > 0 ? 20 + reservedRecycleCount * RECYCLE_LANE_GAP : 0;
        return {
            width: Math.max(contentW + SUBGRAPH_PAD.left + SUBGRAPH_PAD.right, minLabelW),
            height: contentH + SUBGRAPH_PAD.top + SUBGRAPH_PAD.bottom + reservedRecycleBottom,
        };
    };

    const rootLayout = layoutScope(null);

    const layoutNodes: LayoutNode[] = [];
    const layoutNodeMap = new Map<string, LayoutNode>();
    const layoutSubgraphs: LayoutSubgraph[] = [];
    const layoutSubgraphMap = new Map<string, LayoutSubgraph>();

    const flattenScope = (scope: ScopeResult, offsetX: number, offsetY: number) => {
        for (const item of scope.items) {
            const worldX = offsetX + item.x;
            const worldY = offsetY + item.y;
            if (item.kind === "node" && item.node) {
                const ln: LayoutNode = {
                    node: item.node,
                    x: worldX,
                    y: worldY,
                    width: item.width,
                    height: item.height,
                    rank: item.rank,
                };
                layoutNodes.push(ln);
                layoutNodeMap.set(item.node.id, ln);
            } else if (item.kind === "subgraph" && item.subgraph) {
                const lsg: LayoutSubgraph = {
                    subgraph: item.subgraph,
                    x: worldX,
                    y: worldY,
                    width: item.width,
                    height: item.height,
                };
                layoutSubgraphs.push(lsg);
                layoutSubgraphMap.set(item.subgraph.id, lsg);
                const childScope = scope.childScopes.get(item.subgraph.id);
                if (childScope) {
                    flattenScope(childScope, worldX + SUBGRAPH_PAD.left, worldY + SUBGRAPH_PAD.top);
                }
            }
        }
    };

    flattenScope(rootLayout, CANVAS_PAD, CANVAS_PAD);

    // User-dragged nodes override the auto layout; refit every group box around its contents
    let anyPinned = false;
    for (const ln of layoutNodes) {
        if (!ln.node.pinnedPos) continue;
        ln.x = ln.node.pinnedPos.x;
        ln.y = ln.node.pinnedPos.y;
        anyPinned = true;
    }
    if (anyPinned) {
        const deepestFirst = [...layoutSubgraphs].sort((a, b) => b.subgraph.depth - a.subgraph.depth);
        for (const lsg of deepestFirst) {
            const id = lsg.subgraph.id;
            const contents: { x: number; y: number; width: number; height: number }[] = [
                ...layoutNodes.filter(n => n.node.subgraphId === id),
                ...layoutSubgraphs.filter(s => s.subgraph.parentId === id),
            ];
            if (contents.length === 0) continue;
            const minX = Math.min(...contents.map(b => b.x));
            const minY = Math.min(...contents.map(b => b.y));
            const maxX = Math.max(...contents.map(b => b.x + b.width));
            const maxY = Math.max(...contents.map(b => b.y + b.height));
            const box = subgraphBoxSize(id, maxX - minX, maxY - minY);
            lsg.x = minX - SUBGRAPH_PAD.left;
            lsg.y = minY - SUBGRAPH_PAD.top;
            lsg.width = box.width;
            lsg.height = box.height;
        }
    }

    // Local wire-crossing minimization: sort each node's connected pins by connected neighbor Y
    const sourcesByInPin = new Map<string, number[]>();
    const targetsByOutPin = new Map<string, number[]>();
    for (const edge of graph.edges) {
        const src = layoutNodeMap.get(edge.from);
        const dst = layoutNodeMap.get(edge.to);
        if (!src || !dst) continue;
        const sList = sourcesByInPin.get(edge.toPinId) ?? [];
        sList.push(src.y + src.height / 2);
        sourcesByInPin.set(edge.toPinId, sList);

        const tList = targetsByOutPin.get(edge.fromPinId) ?? [];
        tList.push(dst.y + dst.height / 2);
        targetsByOutPin.set(edge.fromPinId, tList);
    }

    const pinPositions = new Map<string, Point>();
    for (const ln of layoutNodes) {
        if (ln.node.kind !== "machine") continue;

        const origInIdx = new Map(ln.node.inputs.map((p, idx) => [p.id, idx]));
        ln.node.inputs.sort((a, b) => {
            const sa = sourcesByInPin.get(a.id);
            const sb = sourcesByInPin.get(b.id);
            if (sa && !sb) return -1;
            if (!sa && sb) return 1;
            if (sa && sb) {
                const avgA = sa.reduce((s, y) => s + y, 0) / sa.length;
                const avgB = sb.reduce((s, y) => s + y, 0) / sb.length;
                if (Math.abs(avgA - avgB) > 1) return avgA - avgB;
            }
            return (origInIdx.get(a.id) ?? 0) - (origInIdx.get(b.id) ?? 0);
        });

        const origOutIdx = new Map(ln.node.outputs.map((p, idx) => [p.id, idx]));
        ln.node.outputs.sort((a, b) => {
            const ta = targetsByOutPin.get(a.id);
            const tb = targetsByOutPin.get(b.id);
            if (ta && !tb) return -1;
            if (!ta && tb) return 1;
            if (ta && tb) {
                const avgA = ta.reduce((s, y) => s + y, 0) / ta.length;
                const avgB = tb.reduce((s, y) => s + y, 0) / tb.length;
                if (Math.abs(avgA - avgB) > 1) return avgA - avgB;
            }
            return (origOutIdx.get(a.id) ?? 0) - (origOutIdx.get(b.id) ?? 0);
        });

        ln.node.inputs.forEach((pin, idx) => {
            pinPositions.set(pin.id, {
                x: ln.x,
                y: ln.y + BP_HEADER_H + BP_BODY_PAD_TOP + idx * BP_PIN_ROW_H + BP_PIN_ROW_H / 2,
            });
        });
        ln.node.outputs.forEach((pin, idx) => {
            pinPositions.set(pin.id, {
                x: ln.x + ln.width,
                y: ln.y + BP_HEADER_H + BP_BODY_PAD_TOP + idx * BP_PIN_ROW_H + BP_PIN_ROW_H / 2,
            });
        });
    }

    let totalW = Math.max(280, rootLayout.width + CANVAS_PAD * 2);
    let totalH = Math.max(200, rootLayout.height + CANVAS_PAD * 2);

    // Pin-to-pin wire routing
    const forwardEdges: FlowchartEdge[] = [];
    const lowerArcEdges: FlowchartEdge[] = [];

    for (const edge of graph.edges) {
        const src = layoutNodeMap.get(edge.from);
        const dst = layoutNodeMap.get(edge.to);
        if (!src || !dst) continue;
        const pStart = pinPositions.get(edge.fromPinId);
        const pEnd = pinPositions.get(edge.toPinId);
        if (!pStart || !pEnd) continue;

        const isBackward = pEnd.x < pStart.x - 8;
        if (edge.isRecycle || isBackward) {
            lowerArcEdges.push(edge);
        } else {
            forwardEdges.push(edge);
        }
    }

    const layoutEdges: LayoutEdge[] = [];

    for (const edge of forwardEdges) {
        const pStart = pinPositions.get(edge.fromPinId)!;
        const pEnd = pinPositions.get(edge.toPinId)!;
        const x1 = pStart.x;
        const y1 = pStart.y;
        const x2 = pEnd.x;
        const y2 = pEnd.y;

        let blocker: LayoutNode | null = null;
        if (x2 - x1 > RANK_SPACING + 120) {
            for (const cand of layoutNodes) {
                if (cand.node.id === edge.from || cand.node.id === edge.to) continue;
                if (cand.x + cand.width <= x1 + 8 || cand.x >= x2 - 8) continue;
                if (lineIntersectsBox(x1, y1, x2, y2, cand, 6)) {
                    blocker = cand;
                    break;
                }
            }
        }

        let segments: CubicSegment[];
        if (blocker) {
            const midX = blocker.x + blocker.width / 2;
            const centerChordY = (y1 + y2) / 2;
            const blockerCenterY = blocker.y + blocker.height / 2;
            const detourY = centerChordY <= blockerCenterY ? blocker.y - 22 : blocker.y + blocker.height + 22;
            const dx1 = Math.max(32, (midX - x1) * 0.45);
            const dx2 = Math.max(32, (x2 - midX) * 0.45);
            segments = [
                {
                    p0: { x: x1, y: y1 },
                    p1: { x: x1 + dx1, y: y1 },
                    p2: { x: midX - dx1, y: detourY },
                    p3: { x: midX, y: detourY },
                },
                {
                    p0: { x: midX, y: detourY },
                    p1: { x: midX + dx2, y: detourY },
                    p2: { x: x2 - dx2, y: y2 },
                    p3: { x: x2, y: y2 },
                },
            ];
        } else {
            const dx = clamp(42, 165, Math.abs(x2 - x1) * 0.48);
            segments = [
                {
                    p0: { x: x1, y: y1 },
                    p1: { x: x1 + dx, y: y1 },
                    p2: { x: x2 - dx, y: y2 },
                    p3: { x: x2, y: y2 },
                },
            ];
        }

        const totalLength = segments.reduce((s, seg) => s + computeCubicLength(seg), 0);
        layoutEdges.push({
            edge,
            svgPath: segmentsToSvgPath(segments),
            segments,
            totalLength,
            endAngle: 0,
        });
    }

    const isDescendantOf = (subgraphId: string | null, ancestorId: string | null): boolean => {
        if (ancestorId === null) return true;
        let cur = subgraphId;
        while (cur !== null) {
            if (cur === ancestorId) return true;
            cur = subgraphById.get(cur)?.parentId ?? null;
        }
        return false;
    };

    const laneCounts = new Map<string, number>();
    lowerArcEdges.sort((a, b) => {
        const la = layoutNodeMap.get(a.from)!.x - layoutNodeMap.get(a.to)!.x;
        const lb = layoutNodeMap.get(b.from)!.x - layoutNodeMap.get(b.to)!.x;
        return la - lb;
    });

    for (const edge of lowerArcEdges) {
        const src = layoutNodeMap.get(edge.from)!;
        const dst = layoutNodeMap.get(edge.to)!;
        const pStart = pinPositions.get(edge.fromPinId)!;
        const pEnd = pinPositions.get(edge.toPinId)!;
        const x1 = pStart.x;
        const y1 = pStart.y;
        const x2 = pEnd.x;
        const y2 = pEnd.y;

        const lcaId = lowestCommonSubgraph(src.node.subgraphId, dst.node.subgraphId);
        const lcaKey = lcaId ?? "__root__";
        const laneIdx = laneCounts.get(lcaKey) ?? 0;
        laneCounts.set(lcaKey, laneIdx + 1);

        const lcaBox = lcaId ? layoutSubgraphMap.get(lcaId) : undefined;
        let baseBottom = Math.max(src.y + src.height, dst.y + dst.height);
        const minX = Math.min(src.x, dst.x);
        const maxX = Math.max(src.x + src.width, dst.x + dst.width);
        for (const n of layoutNodes) {
            if (!isDescendantOf(n.node.subgraphId, lcaId)) continue;
            if (n.x + n.width >= minX && n.x <= maxX) {
                baseBottom = Math.max(baseBottom, n.y + n.height);
            }
        }
        if (lcaBox) {
            const rCount = recycleCountByScope.get(lcaId!) ?? 0;
            const reserved = rCount * RECYCLE_LANE_GAP + (rCount > 0 ? 20 : 0);
            baseBottom = Math.max(baseBottom, lcaBox.y + lcaBox.height - SUBGRAPH_PAD.bottom - reserved);
        }

        const laneY = baseBottom + 24 + laneIdx * RECYCLE_LANE_GAP;
        const turnPull = 36;
        const segments: CubicSegment[] = [
            {
                p0: { x: x1, y: y1 },
                p1: { x: x1 + turnPull, y: y1 },
                p2: { x: x1 + turnPull, y: laneY },
                p3: { x: x1, y: laneY },
            },
            {
                p0: { x: x1, y: laneY },
                p1: { x: x1 + (x2 - x1) * 0.33, y: laneY },
                p2: { x: x1 + (x2 - x1) * 0.67, y: laneY },
                p3: { x: x2, y: laneY },
            },
            {
                p0: { x: x2, y: laneY },
                p1: { x: x2 - turnPull, y: laneY },
                p2: { x: x2 - turnPull, y: y2 },
                p3: { x: x2, y: y2 },
            },
        ];

        const neededBottom = laneY + 22;
        let expandSg: string | null = lcaId;
        while (expandSg !== null) {
            const box = layoutSubgraphMap.get(expandSg);
            if (box && neededBottom - box.y > box.height) {
                box.height = neededBottom - box.y;
            }
            expandSg = subgraphById.get(expandSg)?.parentId ?? null;
        }
        totalW = Math.max(totalW, x1 + turnPull + CANVAS_PAD);
        totalH = Math.max(totalH, neededBottom + CANVAS_PAD);

        const totalLength = segments.reduce((s, seg) => s + computeCubicLength(seg), 0);
        layoutEdges.push({
            edge,
            svgPath: segmentsToSvgPath(segments),
            segments,
            totalLength,
            labelPos: { x: (x1 + x2) / 2, y: laneY },
            endAngle: 0,
        });
    }

    for (const sg of layoutSubgraphs) {
        totalW = Math.max(totalW, sg.x + sg.width + CANVAS_PAD);
        totalH = Math.max(totalH, sg.y + sg.height + CANVAS_PAD);
    }
    for (const ln of layoutNodes) {
        totalW = Math.max(totalW, ln.x + ln.width + CANVAS_PAD);
        totalH = Math.max(totalH, ln.y + ln.height + CANVAS_PAD);
    }

    return {
        width: totalW,
        height: totalH,
        nodes: layoutNodes,
        nodeMap: layoutNodeMap,
        subgraphs: layoutSubgraphs,
        edges: layoutEdges,
        pinPositions,
    };
}
