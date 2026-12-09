import type { PageModel } from "../page.js";

export type BlueprintPinSide = "input" | "output";

export type BlueprintPinStatus =
    | "external"
    | "linked"
    | "partial"
    | "recycle"
    | "output"
    | "target"
    | "ignored";

export interface BlueprintPin {
    id: string;
    side: BlueprintPinSide;
    goodsId: string;
    goodsName: string;
    iconId?: number;
    isFluid: boolean;
    amount: number;
    formattedAmount: string;
    externalDelta?: number;
    formattedExternalDelta?: string;
    totalPageAmount?: number;
    status: BlueprintPinStatus;
    isTargetProduct?: boolean;
    isTargetInput?: boolean;
    linkGroupIid?: number;
    linkIgnored?: boolean;
    inactive?: boolean;
}

export type FlowchartNodeKind = "machine" | "note";

export type FlowchartEdgeKind = "inter" | "recycle";

export interface FlowchartNode {
    id: string;
    kind: FlowchartNodeKind;
    subgraphId: string | null;
    groupIid: number;
    orderIndex: number;
    inactive?: boolean;
    // User-dragged world position; overrides the auto layout
    pinnedPos?: Point;

    // Machine fields (kind === "machine")
    recipeModelIid?: number;
    recipeId?: string;
    machineName?: string;
    crafterId?: string | null;
    iconId?: number | null;
    crafterCount?: number;
    formattedCrafterCount?: string;
    builtMachineCount?: number;
    utilization?: number;
    formattedUtilization?: string;
    voltageTier?: number;
    voltageTierName?: string | null;
    euPerTick?: number;
    formattedEuPerTick?: string;
    parallels?: number;
    overclockName?: string;
    fixedCrafterCount?: number;
    missing?: boolean;

    // Blueprint pins
    inputs: BlueprintPin[];
    outputs: BlueprintPin[];

    // Note fields (kind === "note")
    noteText?: string;
}

export interface FlowchartEdge {
    id: string;
    from: string;
    fromPinId: string;
    to: string;
    toPinId: string;
    kind: FlowchartEdgeKind;
    isRecycle: boolean;
    goodsId: string;
    goodsName: string;
    amount?: number;
    formattedAmount?: string;
    isFluid: boolean;
    label?: string;
    inactive?: boolean;
}

export interface FlowchartSubgraph {
    id: string;
    groupIid: number;
    label: string;
    parentId: string | null;
    depth: number;
    orderIndex: number;
    totalEuPerTick: number;
    totalMachines: number;
    totalBuiltMachines: number;
    avgUtilization?: number;
    formattedAvgUtilization?: string;
    ignoredLinks: string[];
}

export interface FlowchartStats {
    recipeCount: number;
    totalMachines: number;
    totalBuiltMachines: number;
    avgUtilization?: number;
    formattedAvgUtilization?: string;
    totalEuPerTick: number;
    externalInputCount: number;
    finalOutputCount: number;
    recycleCount: number;
}

export interface FlowchartGraph {
    pageName: string;
    status: PageModel["status"];
    timeUnit: PageModel["settings"]["timeUnit"];
    timeScale: number;
    nodes: FlowchartNode[];
    edges: FlowchartEdge[];
    subgraphs: FlowchartSubgraph[];
    stats: FlowchartStats;
}

export interface Point {
    x: number;
    y: number;
}

export interface CubicSegment {
    p0: Point;
    p1: Point;
    p2: Point;
    p3: Point;
}

export interface LayoutNode {
    node: FlowchartNode;
    x: number;
    y: number;
    width: number;
    height: number;
    rank: number;
}

export interface LayoutSubgraph {
    subgraph: FlowchartSubgraph;
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface LayoutEdge {
    edge: FlowchartEdge;
    svgPath: string;
    segments: CubicSegment[];
    totalLength: number;
    labelPos?: Point;
    endAngle: number;
}

export interface LayoutResult {
    width: number;
    height: number;
    nodes: LayoutNode[];
    nodeMap: Map<string, LayoutNode>;
    subgraphs: LayoutSubgraph[];
    edges: LayoutEdge[];
    pinPositions: Map<string, Point>;
}
