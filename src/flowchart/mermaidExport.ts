import { FlowchartEdge, FlowchartGraph, FlowchartNode, FlowchartSubgraph } from "./types.js";

function sanitizeMermaidId(raw: string): string {
    const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
    return /^[A-Za-z_]/.test(cleaned) ? cleaned : `n_${cleaned}`;
}

function escapeMermaidLabel(raw: string): string {
    return raw
        .replace(/\r\n?/g, "\n")
        .replace(/"/g, "#quot;")
        .replace(/\[/g, "(")
        .replace(/\]/g, ")")
        .replace(/\n/g, "<br/>")
        .trim();
}

function formatMachineNodeDeclaration(node: FlowchartNode): string {
    const id = sanitizeMermaidId(node.id);
    if (node.kind === "note") {
        const label = escapeMermaidLabel(node.noteText ?? "");
        return `${id}(["${label}"]):::note`;
    }

    const name = node.machineName ?? "Machine";
    const details: string[] = [];
    if (node.formattedCrafterCount) {
        const built = node.builtMachineCount !== undefined ? ` (${node.builtMachineCount})` : "";
        details.push(`x${node.formattedCrafterCount}${built}`);
    }
    if (node.voltageTierName) details.push(node.voltageTierName);
    if (node.formattedUtilization) details.push(node.formattedUtilization);
    if (node.fixedCrafterCount !== undefined) details.push("FIXED");
    const suffix = details.length > 0 ? `<br/>${details.join(" · ")}` : "";
    const label = escapeMermaidLabel(`${name}${suffix}`);
    return `${id}[["${label}"]]:::machine`;
}

function formatWireDeclaration(edge: FlowchartEdge): string {
    const from = sanitizeMermaidId(edge.from);
    const to = sanitizeMermaidId(edge.to);
    const matLabel = escapeMermaidLabel(
        edge.formattedAmount ? `${edge.formattedAmount} ${edge.goodsName}` : edge.goodsName
    );
    if (edge.isRecycle) {
        return `${from} -. "Recycle: ${matLabel}" .-> ${to}`;
    }
    return `${from} -- "${matLabel}" --> ${to}`;
}

export function exportFlowchartToMermaid(graph: FlowchartGraph): string {
    const lines: string[] = [];
    lines.push("```mermaid");
    lines.push("%%{init: {");
    lines.push("  'theme': 'dark',");
    lines.push("  'flowchart': {");
    lines.push("    'nodeSpacing': 24,");
    lines.push("    'rankSpacing': 48,");
    lines.push("    'curve': 'basis'");
    lines.push("  }");
    lines.push("}}%%");
    lines.push("flowchart LR");
    lines.push("    %% ===== Node Color Styles =====");
    lines.push("    classDef input   fill:#1c2a3e,stroke:#4a6fa5,color:#ffffff,stroke-width:1.5px;");
    lines.push("    classDef inter   fill:#3b1f22,stroke:#9e4b4f,color:#ffffff,stroke-width:1.5px;");
    lines.push("    classDef machine fill:#1d331d,stroke:#4e8c4e,color:#ffffff,stroke-width:1.5px;");
    lines.push("    classDef output  fill:#2e2036,stroke:#7a548e,color:#ffffff,stroke-width:1.5px;");
    lines.push("    classDef note    fill:#3d2814,stroke:#8f5d2b,color:#ffffff,stroke-width:1.5px;");
    lines.push("");

    const sgById = new Map<string, FlowchartSubgraph>();
    const childrenByParent = new Map<string | null, FlowchartSubgraph[]>();
    const nodesBySubgraph = new Map<string | null, FlowchartNode[]>();
    childrenByParent.set(null, []);
    nodesBySubgraph.set(null, []);

    for (const sg of graph.subgraphs) {
        sgById.set(sg.id, sg);
        childrenByParent.set(sg.id, []);
        nodesBySubgraph.set(sg.id, []);
    }
    for (const sg of graph.subgraphs) {
        (childrenByParent.get(sg.parentId) ?? childrenByParent.get(null)!).push(sg);
    }
    for (const node of graph.nodes) {
        (nodesBySubgraph.get(node.subgraphId) ?? nodesBySubgraph.get(null)!).push(node);
    }

    const nodeMap = new Map<string, FlowchartNode>();
    for (const n of graph.nodes) nodeMap.set(n.id, n);

    const ancestorChain = (sgId: string | null): string[] => {
        const res: string[] = [];
        let cur = sgId;
        while (cur !== null) {
            res.push(cur);
            cur = sgById.get(cur)?.parentId ?? null;
        }
        return res;
    };

    const lowestCommonSubgraph = (a: string | null, b: string | null): string | null => {
        const setA = new Set(ancestorChain(a));
        let cur = b;
        while (cur !== null) {
            if (setA.has(cur)) return cur;
            cur = sgById.get(cur)?.parentId ?? null;
        }
        return null;
    };

    const edgesByLca = new Map<string | null, FlowchartEdge[]>();
    edgesByLca.set(null, []);
    for (const sg of graph.subgraphs) edgesByLca.set(sg.id, []);
    for (const edge of graph.edges) {
        const src = nodeMap.get(edge.from);
        const dst = nodeMap.get(edge.to);
        if (!src || !dst) continue;
        const lca = lowestCommonSubgraph(src.subgraphId, dst.subgraphId);
        (edgesByLca.get(lca) ?? edgesByLca.get(null)!).push(edge);
    }

    let ioCounter = 0;

    const emitScope = (scopeId: string | null, indent: string) => {
        const childSgs = [...(childrenByParent.get(scopeId) ?? [])].sort((a, b) => a.orderIndex - b.orderIndex);
        const directNodes = [...(nodesBySubgraph.get(scopeId) ?? [])].sort((a, b) => a.orderIndex - b.orderIndex);
        const scopeEdges = edgesByLca.get(scopeId) ?? [];

        const externalEdgeLines: string[] = [];

        for (const node of directNodes) {
            lines.push(`${indent}${formatMachineNodeDeclaration(node)}`);
            const machineId = sanitizeMermaidId(node.id);

            for (const pin of node.inputs) {
                if (pin.status === "external" || pin.status === "partial" || pin.status === "ignored") {
                    const inId = `in_${++ioCounter}`;
                    const amt = pin.status === "partial" && pin.formattedExternalDelta
                        ? pin.formattedExternalDelta
                        : pin.formattedAmount;
                    const label = escapeMermaidLabel(`${amt} ${pin.goodsName}`);
                    lines.push(`${indent}${inId}["${label}"]:::input`);
                    externalEdgeLines.push(`${indent}${inId} --> ${machineId}`);
                }
            }

            for (const pin of node.outputs) {
                if (
                    pin.status === "output" ||
                    pin.status === "target" ||
                    pin.status === "partial" ||
                    pin.status === "ignored"
                ) {
                    const outId = `out_${++ioCounter}`;
                    const amt = pin.status === "partial" && pin.formattedExternalDelta
                        ? pin.formattedExternalDelta
                        : pin.formattedAmount;
                    const label = escapeMermaidLabel(`${amt} ${pin.goodsName}`);
                    lines.push(`${indent}${outId}["${label}"]:::output`);
                    externalEdgeLines.push(`${indent}${machineId} --> ${outId}`);
                }
            }
        }

        if (externalEdgeLines.length > 0) {
            lines.push("");
            lines.push(...externalEdgeLines);
        }

        if ((directNodes.length > 0 || externalEdgeLines.length > 0) && (childSgs.length > 0 || scopeEdges.length > 0)) {
            lines.push("");
        }

        for (const sg of childSgs) {
            const sgId = sanitizeMermaidId(sg.id);
            const label = escapeMermaidLabel(sg.label);
            lines.push(`${indent}subgraph ${sgId} ["${label}"]`);
            lines.push(`${indent}    direction LR`);
            emitScope(sg.id, `${indent}    `);
            lines.push(`${indent}end`);
            lines.push("");
        }

        for (const edge of scopeEdges) {
            lines.push(`${indent}${formatWireDeclaration(edge)}`);
        }
    };

    emitScope(null, "    ");

    if (graph.subgraphs.length > 0) {
        lines.push("");
        lines.push("    %% ===== Subgraph Styles =====");
        for (const sg of graph.subgraphs) {
            const sgId = sanitizeMermaidId(sg.id);
            if (sg.depth === 0) {
                lines.push(`    style ${sgId} fill:#141414,stroke:#555555,color:#dddddd`);
            } else {
                lines.push(`    style ${sgId} fill:#1b1b1b,stroke:#444444,color:#cccccc`);
            }
        }
    }

    lines.push("```");
    return lines.join("\n");
}
