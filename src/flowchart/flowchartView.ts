import { GetParameter } from "../machines.js";
import { ShowNei, ShowNeiMode } from "../nei.js";
import {
    addProjectChangeListener,
    GetByIid,
    LinkAlgorithm,
    page,
    PageModel,
    ProductModel,
    RecipeGroupModel,
    RecipeModel,
    UpdateProject,
} from "../page.js";
import { Fluid, Goods, Recipe, Repository } from "../repository.js";
import { currentTooltipElement, HideTooltip, ShowTooltip } from "../tooltip.js";
import { formatAmount, stripFormatting, voltageTier } from "../utils.js";
import { FlowchartAnimator } from "./animator.js";
import {
    addProductToPage,
    addRecipeToGroup,
    addSubgroup,
    deleteGroup,
    deleteRecipeFromGroup,
    getAvailableCrafters,
    listAllGroups,
    moveEntryToGroup,
    removeProductFromPage,
    renameGroup,
    replaceRecipe,
    resetFlowchartPositions,
    setRecipeCrafter,
    setRecipeFixedCrafterCount,
    setRecipeMachineChoice,
    setRecipeVoltageTier,
    toggleDefaultCrafter,
    toggleGroupLinkIgnore,
    updateProductAmount,
    upsertProductGoal,
} from "./editorActions.js";
import { buildFlowchartGraph } from "./graphBuilder.js";
import { layoutFlowchart } from "./layout.js";
import { exportFlowchartToMermaid } from "./mermaidExport.js";
import {
    BlueprintPin,
    BlueprintPinSide,
    FlowchartEdge,
    FlowchartGraph,
    FlowchartNode,
    LayoutResult,
    LayoutSubgraph,
} from "./types.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2.5;

type InspectorSelection =
    | { type: "machine"; recipeModelIid: number; nodeId: string }
    | { type: "pin"; nodeId: string; pinId: string; goodsId: string; side: BlueprintPinSide; groupIid: number }
    | { type: "subgraph"; groupIid: number; subgraphId: string };

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, ch => {
        switch (ch) {
            case "&": return "&amp;";
            case "<": return "&lt;";
            case ">": return "&gt;";
            case '"': return "&quot;";
            case "'": return "&#39;";
            default: return ch;
        }
    });
}

function renderAtlasIconHtml(iconId: number | null | undefined, extraClass: string = ""): string {
    if (iconId === null || iconId === undefined || iconId < 0)
        return "";
    const ix = iconId % 256;
    const iy = Math.floor(iconId / 256);
    return `<span class="icon ${extraClass}" style="--pos-x:${ix * -32}px;--pos-y:${iy * -32}px" aria-hidden="true"></span>`;
}

function getUtilClass(utilization: number | undefined): string {
    if (utilization === undefined) return "fc-util-none";
    if (utilization >= 0.8) return "fc-util-high";
    if (utilization >= 0.4) return "fc-util-mid";
    return "fc-util-low";
}

function isEditableElement(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export class FlowchartView {
    private root: HTMLElement;
    private recipeListEl: HTMLElement;
    private tabButtons: NodeListOf<HTMLButtonElement>;
    private menuFlowchartLink: HTMLElement | null;

    private productsBar: HTMLElement;
    private toolbarEl: HTMLElement;
    private legendBar: HTMLElement;
    private viewportEl: HTMLElement;
    private bgWorldEl: HTMLElement;
    private fxCanvas: HTMLCanvasElement;
    private fgWorldEl: HTMLElement;
    private svgEl: SVGSVGElement;
    private nodesLayerEl: HTMLElement;
    private emptyStateEl: HTMLElement;
    private inspectorEl: HTMLElement;

    private timeUnitSelect: HTMLSelectElement;
    private playPauseBtn: HTMLButtonElement;
    private speedSelect: HTMLSelectElement;
    private zoomLabelEl: HTMLElement;
    private copyMermaidBtn: HTMLButtonElement;

    private animator: FlowchartAnimator = new FlowchartAnimator();
    private activeView: "recipes" | "flowchart" = "recipes";
    private dirty: boolean = true;
    private needsAutoFit: boolean = true;
    private lastPageRef: PageModel | null = null;
    private currentGraph: FlowchartGraph | null = null;
    private currentLayout: LayoutResult | null = null;
    private pinMap: Map<string, { node: FlowchartNode; pin: BlueprintPin }> = new Map();

    // Cached DOM element maps for O(active) focus diffing
    private nodeElMap: Map<string, HTMLElement> = new Map();
    private pinElMap: Map<string, HTMLElement> = new Map();
    private sgHeaderMap: Map<number, HTMLElement> = new Map();
    private prevActiveNodeIds: Set<string> = new Set();
    private prevActivePinIds: Set<string> = new Set();
    private prevFocusedNodeId: string | null = null;
    private prevSelectedPinId: string | null = null;
    private prevSelectedGroupIid: number | null = null;
    private lastFocusNodeId: string | null = null;
    private lastFocusPinId: string | null = null;

    // Camera transform state
    private tx: number = 0;
    private ty: number = 0;
    private scale: number = 1;
    private cameraRafId: number = 0;

    // Hover & selection state
    private hoveredNodeId: string | null = null;
    private hoveredPinId: string | null = null;
    private selection: InspectorSelection | null = null;

    // Pointer pan / pinch state
    private activePointers: Map<number, { x: number; y: number }> = new Map();
    private isPanning: boolean = false;
    private panMoved: boolean = false;
    private panDownTarget: HTMLElement | null = null;
    // Dragging a wire out of a pin dot to add a connected recipe
    private wireDrag: {
        pointerId: number;
        pin: BlueprintPin;
        groupIid: number;
        startX: number;
        startY: number;
        downX: number;
        downY: number;
        moved: boolean;
        pathEl: SVGPathElement;
    } | null = null;
    // Dragging a machine node to a user-chosen position (saved on the RecipeModel)
    private nodeDrag: {
        pointerId: number;
        model: RecipeModel;
        grabDx: number;
        grabDy: number;
        downX: number;
        downY: number;
        moved: boolean;
    } | null = null;
    private nodeDragRafId: number = 0;
    private panStartX: number = 0;
    private panStartY: number = 0;
    private panStartTx: number = 0;
    private panStartTy: number = 0;
    private pinchStartDist: number = 0;
    private pinchStartScale: number = 1;
    private pinchWorldX: number = 0;
    private pinchWorldY: number = 0;

    private copyResetTimer: number = 0;

    constructor() {
        this.root = document.getElementById("flowchart-view")!;
        this.recipeListEl = document.getElementById("recipe-list")!;
        this.tabButtons = document.querySelectorAll<HTMLButtonElement>(".workspace-tab");
        this.menuFlowchartLink = document.getElementById("flowchart-link");

        this.productsBar = this.root.querySelector(".fc-products-bar")!;
        this.toolbarEl = this.root.querySelector(".fc-toolbar")!;
        this.legendBar = this.root.querySelector(".fc-legend-bar")!;
        this.viewportEl = this.root.querySelector(".fc-viewport")!;
        this.bgWorldEl = this.root.querySelector(".fc-bg-world")!;
        this.fxCanvas = this.root.querySelector(".fc-fx-canvas")! as HTMLCanvasElement;
        this.fgWorldEl = this.root.querySelector(".fc-fg-world")!;
        this.svgEl = this.root.querySelector(".fc-svg-layer")! as SVGSVGElement;
        this.nodesLayerEl = this.root.querySelector(".fc-nodes-layer")!;
        this.emptyStateEl = this.root.querySelector(".fc-empty-state")!;
        this.inspectorEl = this.root.querySelector(".fc-inspector")!;

        this.timeUnitSelect = this.toolbarEl.querySelector('[data-fc-action="time_unit"]') as HTMLSelectElement;
        this.playPauseBtn = this.toolbarEl.querySelector('[data-fc-action="toggle_play"]') as HTMLButtonElement;
        this.speedSelect = this.toolbarEl.querySelector('[data-fc-action="speed"]') as HTMLSelectElement;
        this.zoomLabelEl = this.toolbarEl.querySelector(".fc-zoom-label")!;
        this.copyMermaidBtn = this.toolbarEl.querySelector('[data-fc-action="copy_mermaid"]') as HTMLButtonElement;

        this.animator.attachCanvas(this.fxCanvas, this.viewportEl);
        this.syncAnimationControls();
        this.setupTabs();
        this.setupToolbar();
        this.setupProductsBar();
        this.setupViewportInteraction();
        this.setupNodeInteraction();
        this.setupInspectorEvents();
        this.setupKeyboardShortcuts();

        addProjectChangeListener(() => {
            if (!page) return;
            const pageSwitched = this.lastPageRef !== page;
            if (pageSwitched) {
                this.lastPageRef = page;
                this.selection = null;
                this.hoveredNodeId = null;
                this.hoveredPinId = null;
                this.needsAutoFit = true;
            }
            this.dirty = true;
            if (this.activeView === "flowchart") {
                this.render();
            }
        });
    }

    private setupTabs(): void {
        this.tabButtons.forEach(btn => {
            btn.addEventListener("click", () => {
                const view = btn.dataset.view === "flowchart" ? "flowchart" : "recipes";
                this.setActiveView(view);
            });
        });

        this.menuFlowchartLink?.addEventListener("click", e => {
            e.preventDefault();
            this.setActiveView("flowchart");
        });
    }

    public setActiveView(view: "recipes" | "flowchart"): void {
        if (this.activeView === view) return;
        this.activeView = view;

        this.tabButtons.forEach(btn => {
            const isMatch = btn.dataset.view === view;
            btn.classList.toggle("active", isMatch);
            btn.setAttribute("aria-selected", isMatch ? "true" : "false");
        });

        if (view === "flowchart") {
            this.recipeListEl.classList.add("hidden");
            this.root.classList.remove("hidden");
            if (this.dirty || !this.currentLayout) {
                this.render();
            }
            this.animator.setActive(true);
            if (this.needsAutoFit) {
                requestAnimationFrame(() => this.fitToView());
            } else {
                this.applyCameraTransform();
            }
        } else {
            this.root.classList.add("hidden");
            this.recipeListEl.classList.remove("hidden");
            this.animator.setActive(false);
            if (currentTooltipElement) HideTooltip(currentTooltipElement);
        }
    }

    private getTargetGroupForAdd(): RecipeGroupModel {
        if (this.selection) {
            if (this.selection.type === "subgraph") {
                const res = GetByIid(this.selection.groupIid);
                if (res?.current instanceof RecipeGroupModel) return res.current;
            } else if (this.selection.type === "machine") {
                const res = GetByIid(this.selection.recipeModelIid);
                if (res?.parent instanceof RecipeGroupModel) return res.parent;
            } else if (this.selection.type === "pin") {
                const res = GetByIid(this.selection.groupIid);
                if (res?.current instanceof RecipeGroupModel) return res.current;
            }
        }
        return page.rootGroup;
    }

    private setupToolbar(): void {
        this.toolbarEl.addEventListener("click", e => {
            const btn = (e.target as HTMLElement).closest("[data-fc-action]") as HTMLElement | null;
            if (!btn || !page) return;
            const action = btn.dataset.fcAction;
            switch (action) {
                case "add_recipe": {
                    const targetGroup = this.getTargetGroupForAdd();
                    ShowNei(null, ShowNeiMode.Production, {
                        onSelectRecipe: recipe => {
                            const created = addRecipeToGroup(page, recipe, targetGroup);
                            this.selection = {
                                type: "machine",
                                recipeModelIid: created.iid,
                                nodeId: `m_${created.iid}`,
                            };
                        },
                    });
                    break;
                }
                case "add_group": {
                    const targetGroup = this.getTargetGroupForAdd();
                    const created = addSubgroup(targetGroup);
                    this.selection = {
                        type: "subgraph",
                        groupIid: created.iid,
                        subgraphId: `sg_${created.iid}`,
                    };
                    break;
                }
                case "toggle_play":
                    this.togglePlayPause();
                    break;
                case "zoom_in":
                    this.zoomByFactor(1.25);
                    break;
                case "zoom_out":
                    this.zoomByFactor(0.8);
                    break;
                case "zoom_fit":
                    this.fitToView();
                    break;
                case "copy_mermaid":
                    this.copyMermaidToClipboard();
                    break;
                case "reset_layout":
                    resetFlowchartPositions(page.rootGroup);
                    break;
            }
        });

        this.timeUnitSelect.addEventListener("change", () => {
            if (!page) return;
            const val = this.timeUnitSelect.value;
            if (val === "hour" || val === "min" || val === "sec" || val === "tick") {
                page.settings.timeUnit = val;
                UpdateProject();
            }
        });

        this.speedSelect.addEventListener("change", () => {
            const val = parseFloat(this.speedSelect.value);
            if (Number.isFinite(val) && val > 0) {
                this.animator.setSpeed(val);
            }
        });
    }

    private setupProductsBar(): void {
        this.productsBar.addEventListener("click", e => {
            const target = (e.target as HTMLElement).closest("[data-fc-action]") as HTMLElement | null;
            if (!target || !page) return;
            const action = target.dataset.fcAction;
            if (action === "add_product") {
                ShowNei(null, ShowNeiMode.Production, {
                    onSelectGoods: goods => addProductToPage(page, goods),
                });
            } else if (action === "delete_product") {
                const iid = Number(target.dataset.productIid);
                if (Number.isFinite(iid)) removeProductFromPage(page, iid);
            } else if (action === "product_nei") {
                const goodsId = target.dataset.goodsId;
                const goods = goodsId ? Repository.current?.GetById<Goods>(goodsId) : null;
                if (goods) ShowNei(goods, ShowNeiMode.Production, null);
            }
        });

        this.productsBar.addEventListener("change", e => {
            const input = e.target as HTMLInputElement;
            if (!page || input.dataset.fcAction !== "update_product_amount") return;
            const iid = Number(input.dataset.productIid);
            const value = parseFloat(input.value);
            if (Number.isFinite(iid) && Number.isFinite(value)) {
                updateProductAmount(page, iid, value);
            }
        });
    }

    private setupViewportInteraction(): void {
        this.viewportEl.addEventListener(
            "wheel",
            e => {
                if (!this.currentLayout || this.currentLayout.nodes.length === 0) return;
                const target = e.target as HTMLElement;
                if (target.closest("#tooltip")) return;

                e.preventDefault();
                const rect = this.viewportEl.getBoundingClientRect();
                const mouseX = e.clientX - rect.left;
                const mouseY = e.clientY - rect.top;
                const factor = Math.exp(-e.deltaY * 0.0014);
                this.zoomAtPoint(this.scale * factor, mouseX, mouseY, true);
            },
            { passive: false }
        );

        this.viewportEl.addEventListener("pointerdown", e => {
            this.panMoved = false;
            const target = e.target as HTMLElement;
            if (target.closest("button, input, select, a")) {
                this.panDownTarget = null;
                return;
            }

            const dotEl = target.closest(".fc-pin-dot") as HTMLElement | null;
            if (dotEl && this.activePointers.size === 0 && !this.wireDrag) {
                const pinEl = dotEl.closest(".fc-pin") as HTMLElement | null;
                const entry = pinEl?.dataset.pinId ? this.pinMap.get(pinEl.dataset.pinId) : undefined;
                if (pinEl && entry) {
                    this.startWireDrag(e, dotEl, pinEl, entry.node, entry.pin);
                    return;
                }
            }

            const nodeEl = target.closest(".fc-node") as HTMLElement | null;
            if (nodeEl && this.activePointers.size === 0 && !this.nodeDrag) {
                const ln = this.currentLayout?.nodeMap.get(nodeEl.dataset.nodeId ?? "");
                const res = ln?.node.recipeModelIid !== undefined ? GetByIid(ln.node.recipeModelIid) : null;
                if (ln && res?.current instanceof RecipeModel) {
                    const grab = this.clientToWorld(e.clientX, e.clientY);
                    this.nodeDrag = {
                        pointerId: e.pointerId,
                        model: res.current,
                        grabDx: grab.x - ln.x,
                        grabDy: grab.y - ln.y,
                        downX: e.clientX,
                        downY: e.clientY,
                        moved: false,
                    };
                    return;
                }
            }

            this.panDownTarget = target;
            this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

            if (this.activePointers.size === 1) {
                this.isPanning = true;
                this.panStartX = e.clientX;
                this.panStartY = e.clientY;
                this.panStartTx = this.tx;
                this.panStartTy = this.ty;
            } else if (this.activePointers.size === 2) {
                this.isPanning = false;
                try {
                    this.viewportEl.setPointerCapture(e.pointerId);
                } catch {
                    // Ignore capture errors for synthetic/unsupported pointer IDs
                }
                const pts = Array.from(this.activePointers.values());
                this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                this.pinchStartScale = this.scale;
                const rect = this.viewportEl.getBoundingClientRect();
                const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
                const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
                this.pinchWorldX = (midX - this.tx) / this.scale;
                this.pinchWorldY = (midY - this.ty) / this.scale;
            }
        });

        this.viewportEl.addEventListener("pointermove", e => {
            if (this.wireDrag?.pointerId === e.pointerId) {
                this.updateWireDrag(e);
                return;
            }
            if (this.nodeDrag?.pointerId === e.pointerId) {
                this.updateNodeDrag(e);
                return;
            }
            if (!this.activePointers.has(e.pointerId)) return;
            this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

            if (this.activePointers.size === 2 && this.pinchStartDist > 0) {
                const pts = Array.from(this.activePointers.values());
                const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
                const rect = this.viewportEl.getBoundingClientRect();
                const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
                const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
                const nextScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.pinchStartScale * (dist / this.pinchStartDist)));
                this.scale = nextScale;
                this.tx = midX - this.pinchWorldX * nextScale;
                this.ty = midY - this.pinchWorldY * nextScale;
                this.scheduleCameraApply();
                return;
            }

            if (this.isPanning && this.activePointers.size === 1) {
                const dx = e.clientX - this.panStartX;
                const dy = e.clientY - this.panStartY;
                if (!this.panMoved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
                    this.panMoved = true;
                    this.viewportEl.classList.add("panning");
                    // Defer pointer capture until actual drag begins so plain clicks keep their original DOM target
                    try {
                        this.viewportEl.setPointerCapture(e.pointerId);
                    } catch {
                        // Ignore capture errors
                    }
                }
                if (this.panMoved) {
                    this.tx = this.panStartTx + dx;
                    this.ty = this.panStartTy + dy;
                    this.scheduleCameraApply();
                }
            }
        });

        const endPointer = (e: PointerEvent) => {
            if (this.wireDrag?.pointerId === e.pointerId) {
                this.endWireDrag(e);
                return;
            }
            if (this.nodeDrag?.pointerId === e.pointerId) {
                this.endNodeDrag(e);
                return;
            }
            if (!this.activePointers.has(e.pointerId)) return;
            const wasMoved = this.panMoved;
            const downTarget = this.panDownTarget;
            this.activePointers.delete(e.pointerId);
            if (this.viewportEl.hasPointerCapture(e.pointerId)) {
                this.viewportEl.releasePointerCapture(e.pointerId);
            }
            if (this.activePointers.size < 2) {
                this.pinchStartDist = 0;
            }
            if (this.activePointers.size === 0) {
                this.isPanning = false;
                this.panDownTarget = null;
                this.viewportEl.classList.remove("panning");
                if (!wasMoved && e.type === "pointerup") {
                    if (!downTarget?.closest(".fc-node, .fc-subgraph-header, .fc-edge-hit")) {
                        this.clearSelection();
                    }
                }
                if (wasMoved) {
                    window.setTimeout(() => {
                        this.panMoved = false;
                    }, 0);
                }
            }
        };

        this.viewportEl.addEventListener("pointerup", endPointer);
        this.viewportEl.addEventListener("pointercancel", endPointer);

        // Double-click on empty canvas → add a recipe to the innermost group under the cursor
        this.viewportEl.addEventListener("dblclick", e => {
            if (!page || this.panMoved) return;
            const target = e.target as HTMLElement;
            if (target.closest(".fc-node, .fc-subgraph-header, .fc-edge-hit, button, input, select, a, #tooltip")) {
                return;
            }
            e.preventDefault();
            const pt = this.clientToWorld(e.clientX, e.clientY);
            let hit: LayoutSubgraph | null = null;
            for (const lsg of this.currentLayout?.subgraphs ?? []) {
                const inside =
                    pt.x >= lsg.x && pt.x <= lsg.x + lsg.width && pt.y >= lsg.y && pt.y <= lsg.y + lsg.height;
                if (inside && (!hit || lsg.subgraph.depth > hit.subgraph.depth)) hit = lsg;
            }
            const groupIid = hit?.subgraph.groupIid ?? page.rootGroup.iid;
            this.addRecipeForGoods(null, ShowNeiMode.Production, groupIid);
        });
    }

    private clientToWorld(clientX: number, clientY: number): { x: number; y: number } {
        const rect = this.viewportEl.getBoundingClientRect();
        return {
            x: (clientX - rect.left - this.tx) / this.scale,
            y: (clientY - rect.top - this.ty) / this.scale,
        };
    }

    private startWireDrag(
        e: PointerEvent,
        dotEl: HTMLElement,
        pinEl: HTMLElement,
        node: FlowchartNode,
        pin: BlueprintPin
    ): void {
        const dotRect = dotEl.getBoundingClientRect();
        const start = this.clientToWorld(dotRect.left + dotRect.width / 2, dotRect.top + dotRect.height / 2);
        const pathEl = document.createElementNS(SVG_NS, "path");
        pathEl.setAttribute("class", "fc-wire-drag");
        HideTooltip(pinEl);
        this.wireDrag = {
            pointerId: e.pointerId,
            pin,
            groupIid: node.groupIid,
            startX: start.x,
            startY: start.y,
            downX: e.clientX,
            downY: e.clientY,
            moved: false,
            pathEl,
        };
    }

    private updateWireDrag(e: PointerEvent): void {
        const drag = this.wireDrag!;
        if (!drag.moved) {
            if (Math.abs(e.clientX - drag.downX) <= 4 && Math.abs(e.clientY - drag.downY) <= 4) return;
            drag.moved = true;
            this.panMoved = true; // suppress the click that follows the drag
            this.viewportEl.classList.add("fc-wiring");
            this.svgEl.appendChild(drag.pathEl);
            try {
                this.viewportEl.setPointerCapture(e.pointerId);
            } catch {
                // Ignore capture errors
            }
        }
        const end = this.clientToWorld(e.clientX, e.clientY);
        const dir = drag.pin.side === "output" ? 1 : -1;
        const k = Math.max(40, Math.abs(end.x - drag.startX) / 2);
        drag.pathEl.setAttribute(
            "d",
            `M ${drag.startX} ${drag.startY} C ${drag.startX + k * dir} ${drag.startY}, ${end.x - k * dir} ${end.y}, ${end.x} ${end.y}`
        );
    }

    private endWireDrag(e: PointerEvent): void {
        const drag = this.wireDrag!;
        this.wireDrag = null;
        drag.pathEl.remove();
        this.viewportEl.classList.remove("fc-wiring");
        if (this.viewportEl.hasPointerCapture(e.pointerId)) {
            this.viewportEl.releasePointerCapture(e.pointerId);
        }
        if (!drag.moved) return; // plain click: let the pin click handler select it
        window.setTimeout(() => {
            this.panMoved = false;
        }, 0);
        if (e.type !== "pointerup") return;
        const goods = Repository.current?.GetById<Goods>(drag.pin.goodsId);
        if (!goods) return;
        // Output wire → recipes that consume it; input wire → recipes that produce it
        const mode = drag.pin.side === "output" ? ShowNeiMode.Consumption : ShowNeiMode.Production;
        this.addRecipeForGoods(goods, mode, drag.groupIid);
    }

    private updateNodeDrag(e: PointerEvent): void {
        const drag = this.nodeDrag!;
        if (!drag.moved) {
            if (Math.abs(e.clientX - drag.downX) <= 4 && Math.abs(e.clientY - drag.downY) <= 4) return;
            drag.moved = true;
            this.panMoved = true; // suppress the click that follows the drag
            this.viewportEl.classList.add("fc-node-dragging");
            if (currentTooltipElement) HideTooltip(currentTooltipElement);
            try {
                this.viewportEl.setPointerCapture(e.pointerId);
            } catch {
                // Ignore capture errors
            }
        }
        const pt = this.clientToWorld(e.clientX, e.clientY);
        // Keep nodes in positive world space so Fit and the SVG viewBox still cover them
        drag.model.flowchartPos = {
            x: Math.max(0, Math.round(pt.x - drag.grabDx)),
            y: Math.max(0, Math.round(pt.y - drag.grabDy)),
        };
        // Re-layout without re-solving; edges and group boxes follow the node live
        if (this.nodeDragRafId === 0) {
            this.nodeDragRafId = window.requestAnimationFrame(() => {
                this.nodeDragRafId = 0;
                this.render();
            });
        }
    }

    private endNodeDrag(e: PointerEvent): void {
        const drag = this.nodeDrag!;
        this.nodeDrag = null;
        this.viewportEl.classList.remove("fc-node-dragging");
        if (this.viewportEl.hasPointerCapture(e.pointerId)) {
            this.viewportEl.releasePointerCapture(e.pointerId);
        }
        if (!drag.moved) return; // plain click: let the node click handler select it
        window.setTimeout(() => {
            this.panMoved = false;
        }, 0);
        if (this.nodeDragRafId !== 0) {
            window.cancelAnimationFrame(this.nodeDragRafId);
            this.nodeDragRafId = 0;
        }
        UpdateProject(true); // persist the position and notify other views
    }

    private addRecipeForGoods(goods: Goods | null, mode: ShowNeiMode, groupIid: number): void {
        const groupRes = GetByIid(groupIid);
        const targetGroup = groupRes?.current instanceof RecipeGroupModel ? groupRes.current : page.rootGroup;
        ShowNei(goods, mode, {
            onSelectRecipe: recipe => {
                const created = addRecipeToGroup(page, recipe, targetGroup);
                this.selection = {
                    type: "machine",
                    recipeModelIid: created.iid,
                    nodeId: `m_${created.iid}`,
                };
            },
        });
    }

    private setupNodeInteraction(): void {
        this.nodesLayerEl.addEventListener("mouseover", e => {
            if (this.isPanning || this.nodeDrag?.moved) return;
            const target = e.target as HTMLElement;
            const pinEl = target.closest(".fc-pin") as HTMLElement | null;
            if (pinEl) {
                const related = e.relatedTarget as HTMLElement | null;
                if (related && pinEl.contains(related)) return;
                const pinId = pinEl.dataset.pinId;
                const entry = pinId ? this.pinMap.get(pinId) : undefined;
                if (entry) {
                    this.hoveredNodeId = entry.node.id;
                    this.hoveredPinId = entry.pin.id;
                    this.updateFocusHighlight();
                    this.showPinTooltip(pinEl, entry.node, entry.pin);
                }
                return;
            }

            const nodeEl = target.closest(".fc-node") as HTMLElement | null;
            if (!nodeEl) return;
            const related = e.relatedTarget as HTMLElement | null;
            if (related && nodeEl.contains(related) && !related.closest(".fc-pin")) return;

            const nodeId = nodeEl.dataset.nodeId;
            if (!nodeId) return;
            const node = this.currentLayout?.nodeMap.get(nodeId)?.node;
            if (!node) return;

            this.hoveredNodeId = nodeId;
            this.hoveredPinId = null;
            this.updateFocusHighlight();
            this.showMachineTooltip(nodeEl, node);
        });

        this.nodesLayerEl.addEventListener("mouseout", e => {
            const target = e.target as HTMLElement;
            const pinEl = target.closest(".fc-pin") as HTMLElement | null;
            if (pinEl) {
                const related = e.relatedTarget as HTMLElement | null;
                if (related && pinEl.contains(related)) return;
                if (this.hoveredPinId === pinEl.dataset.pinId) {
                    this.hoveredPinId = null;
                }
                HideTooltip(pinEl);
                const parentNode = pinEl.closest(".fc-node") as HTMLElement | null;
                if (parentNode && related && parentNode.contains(related) && !related.closest(".fc-pin")) {
                    const node = this.currentLayout?.nodeMap.get(parentNode.dataset.nodeId!)?.node;
                    if (node) {
                        this.hoveredNodeId = node.id;
                        this.updateFocusHighlight();
                        this.showMachineTooltip(parentNode, node);
                        return;
                    }
                }
                if (!related || !parentNode || !parentNode.contains(related)) {
                    this.hoveredNodeId = null;
                    this.updateFocusHighlight();
                }
                return;
            }

            const nodeEl = target.closest(".fc-node") as HTMLElement | null;
            if (!nodeEl) return;
            const related = e.relatedTarget as HTMLElement | null;
            if (related && nodeEl.contains(related)) return;

            if (this.hoveredNodeId === nodeEl.dataset.nodeId) {
                this.hoveredNodeId = null;
                this.hoveredPinId = null;
                this.updateFocusHighlight();
            }
            HideTooltip(nodeEl);
        });

        this.nodesLayerEl.addEventListener("click", e => {
            if (this.panMoved) return;
            const target = e.target as HTMLElement;

            const sgAddBtn = target.closest('[data-fc-action="subgraph_add_recipe"]') as HTMLElement | null;
            if (sgAddBtn && page) {
                e.stopPropagation();
                const groupIid = Number(sgAddBtn.dataset.groupIid);
                const res = GetByIid(groupIid);
                if (res?.current instanceof RecipeGroupModel) {
                    const group = res.current;
                    ShowNei(null, ShowNeiMode.Production, {
                        onSelectRecipe: recipe => {
                            const created = addRecipeToGroup(page, recipe, group);
                            this.selection = {
                                type: "machine",
                                recipeModelIid: created.iid,
                                nodeId: `m_${created.iid}`,
                            };
                        },
                    });
                }
                return;
            }

            const sgHeader = target.closest(".fc-subgraph-header") as HTMLElement | null;
            if (sgHeader) {
                e.stopPropagation();
                const groupIid = Number(sgHeader.dataset.groupIid);
                const subgraphId = sgHeader.dataset.subgraphId!;
                if (Number.isFinite(groupIid)) {
                    this.selectTarget({ type: "subgraph", groupIid, subgraphId });
                }
                return;
            }

            const pinEl = target.closest(".fc-pin") as HTMLElement | null;
            if (pinEl) {
                e.stopPropagation();
                const pinId = pinEl.dataset.pinId;
                const entry = pinId ? this.pinMap.get(pinId) : undefined;
                if (entry) {
                    this.selectTarget({
                        type: "pin",
                        nodeId: entry.node.id,
                        pinId: entry.pin.id,
                        goodsId: entry.pin.goodsId,
                        side: entry.pin.side,
                        groupIid: entry.node.groupIid,
                    });
                }
                return;
            }

            const nodeEl = target.closest(".fc-node") as HTMLElement | null;
            if (!nodeEl) return;
            e.stopPropagation();
            const nodeId = nodeEl.dataset.nodeId!;
            const node = this.currentLayout?.nodeMap.get(nodeId)?.node;
            if (node?.kind === "machine" && node.recipeModelIid !== undefined) {
                this.selectTarget({
                    type: "machine",
                    recipeModelIid: node.recipeModelIid,
                    nodeId: node.id,
                });
            }
        });

        this.svgEl.addEventListener("click", e => {
            if (this.panMoved) return;
            const hitPath = (e.target as HTMLElement).closest(".fc-edge-hit") as SVGElement | null;
            if (!hitPath) return;
            e.stopPropagation();
            const edgeId = hitPath.getAttribute("data-edge-id");
            const le = this.currentLayout?.edges.find(ed => ed.edge.id === edgeId);
            if (!le) return;
            const srcNode = this.currentLayout?.nodeMap.get(le.edge.from)?.node;
            if (srcNode) {
                this.selectTarget({
                    type: "pin",
                    nodeId: srcNode.id,
                    pinId: le.edge.fromPinId,
                    goodsId: le.edge.goodsId,
                    side: "output",
                    groupIid: srcNode.groupIid,
                });
            }
        });

        this.nodesLayerEl.addEventListener("dblclick", e => {
            const target = e.target as HTMLElement;
            const pinEl = target.closest(".fc-pin") as HTMLElement | null;
            if (pinEl) {
                const pinId = pinEl.dataset.pinId;
                const entry = pinId ? this.pinMap.get(pinId) : undefined;
                if (entry) {
                    const goods = Repository.current?.GetById<Goods>(entry.pin.goodsId);
                    if (goods) ShowNei(goods, ShowNeiMode.Production, null);
                }
                return;
            }

            const nodeEl = target.closest(".fc-node") as HTMLElement | null;
            if (!nodeEl) return;
            const node = this.currentLayout?.nodeMap.get(nodeEl.dataset.nodeId!)?.node;
            if (node?.kind === "machine" && node.recipeModelIid !== undefined) {
                this.jumpToRecipeInTable(node.recipeModelIid);
            }
        });

        this.nodesLayerEl.addEventListener("contextmenu", e => {
            if (e.ctrlKey || e.metaKey) return;
            const pinEl = (e.target as HTMLElement).closest(".fc-pin") as HTMLElement | null;
            if (!pinEl) return;
            const pinId = pinEl.dataset.pinId;
            const entry = pinId ? this.pinMap.get(pinId) : undefined;
            if (entry) {
                const goods = Repository.current?.GetById<Goods>(entry.pin.goodsId);
                if (goods) {
                    e.preventDefault();
                    ShowNei(goods, ShowNeiMode.Consumption, null);
                }
            }
        });
    }

    private setupInspectorEvents(): void {
        this.inspectorEl.addEventListener("click", e => {
            const btn = (e.target as HTMLElement).closest("[data-fc-action]") as HTMLElement | null;
            if (!btn || !page) return;
            const action = btn.dataset.fcAction;
            e.preventDefault();

            switch (action) {
                case "close_inspector":
                    this.clearSelection();
                    break;
                case "select_crafter": {
                    const recipeIid = Number(btn.dataset.recipeIid);
                    const crafterId = btn.dataset.crafterId || null;
                    const res = GetByIid(recipeIid);
                    if (res?.current instanceof RecipeModel) {
                        setRecipeCrafter(res.current, crafterId);
                    }
                    break;
                }
                case "toggle_default_crafter": {
                    const recipeType = btn.dataset.recipeType;
                    const crafterId = btn.dataset.crafterId;
                    if (recipeType && crafterId) {
                        toggleDefaultCrafter(page, recipeType, crafterId);
                    }
                    break;
                }
                case "change_recipe": {
                    const recipeIid = Number(btn.dataset.recipeIid);
                    const res = GetByIid(recipeIid);
                    if (res?.current instanceof RecipeModel) {
                        const model = res.current;
                        ShowNei(null, ShowNeiMode.Production, {
                            onSelectRecipe: recipe => replaceRecipe(model, recipe),
                        });
                    }
                    break;
                }
                case "delete_recipe": {
                    const recipeIid = Number(btn.dataset.recipeIid);
                    if (deleteRecipeFromGroup(recipeIid)) {
                        this.clearSelection();
                    }
                    break;
                }
                case "jump_to_table": {
                    const recipeIid = Number(btn.dataset.recipeIid);
                    if (Number.isFinite(recipeIid)) this.jumpToRecipeInTable(recipeIid);
                    break;
                }
                case "add_producing_recipe":
                case "add_consuming_recipe": {
                    const goodsId = btn.dataset.goodsId;
                    const goods = goodsId ? Repository.current?.GetById<Goods>(goodsId) : null;
                    if (goods) {
                        const mode =
                            action === "add_producing_recipe"
                                ? ShowNeiMode.Production
                                : ShowNeiMode.Consumption;
                        this.addRecipeForGoods(goods, mode, Number(btn.dataset.groupIid));
                    }
                    break;
                }
                case "toggle_link_ignore": {
                    const groupIid = Number(btn.dataset.groupIid);
                    const goodsId = btn.dataset.goodsId;
                    const res = GetByIid(groupIid);
                    if (res?.current instanceof RecipeGroupModel && goodsId) {
                        toggleGroupLinkIgnore(res.current, goodsId);
                    }
                    break;
                }
                case "upsert_product_goal": {
                    const goodsId = btn.dataset.goodsId;
                    const input = this.inspectorEl.querySelector<HTMLInputElement>(
                        '[data-fc-role="goal_amount_input"]'
                    );
                    if (goodsId && input) {
                        const val = parseFloat(input.value);
                        if (Number.isFinite(val) && val !== 0) {
                            upsertProductGoal(page, goodsId, val);
                        }
                    }
                    break;
                }
                case "remove_product_goal": {
                    const productIid = Number(btn.dataset.productIid);
                    if (Number.isFinite(productIid)) removeProductFromPage(page, productIid);
                    break;
                }
                case "view_nei": {
                    const goodsId = btn.dataset.goodsId;
                    const goods = goodsId ? Repository.current?.GetById<Goods>(goodsId) : null;
                    if (goods) ShowNei(goods, ShowNeiMode.Production, null);
                    break;
                }
                case "group_add_recipe": {
                    const groupIid = Number(btn.dataset.groupIid);
                    const res = GetByIid(groupIid);
                    if (res?.current instanceof RecipeGroupModel) {
                        const group = res.current;
                        ShowNei(null, ShowNeiMode.Production, {
                            onSelectRecipe: recipe => {
                                const created = addRecipeToGroup(page, recipe, group);
                                this.selection = {
                                    type: "machine",
                                    recipeModelIid: created.iid,
                                    nodeId: `m_${created.iid}`,
                                };
                            },
                        });
                    }
                    break;
                }
                case "group_add_subgroup": {
                    const groupIid = Number(btn.dataset.groupIid);
                    const res = GetByIid(groupIid);
                    if (res?.current instanceof RecipeGroupModel) {
                        const created = addSubgroup(res.current);
                        this.selection = {
                            type: "subgraph",
                            groupIid: created.iid,
                            subgraphId: `sg_${created.iid}`,
                        };
                    }
                    break;
                }
                case "delete_group": {
                    const groupIid = Number(btn.dataset.groupIid);
                    if (deleteGroup(groupIid)) {
                        this.clearSelection();
                    }
                    break;
                }
            }
        });

        this.inspectorEl.addEventListener("change", e => {
            const target = e.target as HTMLInputElement | HTMLSelectElement;
            if (!page) return;
            const action = target.dataset.fcAction;
            switch (action) {
                case "voltage_tier": {
                    const recipeIid = Number(target.dataset.recipeIid);
                    const res = GetByIid(recipeIid);
                    if (res?.current instanceof RecipeModel) {
                        setRecipeVoltageTier(res.current, parseInt(target.value, 10));
                    }
                    break;
                }
                case "machine_choice": {
                    const recipeIid = Number(target.dataset.recipeIid);
                    const key = target.dataset.choiceKey;
                    const res = GetByIid(recipeIid);
                    if (res?.current instanceof RecipeModel && key) {
                        setRecipeMachineChoice(res.current, key, parseFloat(target.value));
                    }
                    break;
                }
                case "toggle_fixed_count": {
                    const recipeIid = Number(target.dataset.recipeIid);
                    const res = GetByIid(recipeIid);
                    if (res?.current instanceof RecipeModel) {
                        const checked = (target as HTMLInputElement).checked;
                        setRecipeFixedCrafterCount(
                            res.current,
                            checked ? res.current.crafterCount : undefined
                        );
                    }
                    break;
                }
                case "fixed_count_value": {
                    const recipeIid = Number(target.dataset.recipeIid);
                    const res = GetByIid(recipeIid);
                    if (res?.current instanceof RecipeModel) {
                        setRecipeFixedCrafterCount(res.current, parseFloat(target.value));
                    }
                    break;
                }
                case "move_entry_group": {
                    const entryIid = Number(target.dataset.entryIid);
                    const targetGroupIid = Number(target.value);
                    if (Number.isFinite(entryIid) && Number.isFinite(targetGroupIid)) {
                        moveEntryToGroup(entryIid, targetGroupIid);
                    }
                    break;
                }
                case "rename_group": {
                    const groupIid = Number(target.dataset.groupIid);
                    const res = GetByIid(groupIid);
                    if (res?.current instanceof RecipeGroupModel) {
                        renameGroup(res.current, target.value);
                    }
                    break;
                }
            }
        });
    }

    private setupKeyboardShortcuts(): void {
        document.addEventListener("keydown", e => {
            if (this.activeView !== "flowchart") return;

            if (e.key === "Escape") {
                if (isEditableElement(e.target)) {
                    (e.target as HTMLElement).blur();
                    return;
                }
                if (this.selection) {
                    this.clearSelection();
                }
                return;
            }

            if (e.ctrlKey || e.metaKey || e.altKey || isEditableElement(e.target)) return;

            const panelsVisible = document.querySelector("#panels > :not(.hidden)");
            if (panelsVisible) return;

            if (e.code === "Space") {
                e.preventDefault();
                this.togglePlayPause();
            } else if (e.key === "0" || e.key === "f" || e.key === "F") {
                e.preventDefault();
                this.fitToView();
            } else if (e.key === "+" || e.key === "=") {
                e.preventDefault();
                this.zoomByFactor(1.2);
            } else if (e.key === "-") {
                e.preventDefault();
                this.zoomByFactor(0.83);
            }
        });
    }

    private togglePlayPause(): void {
        this.animator.setPaused(!this.animator.isPaused());
        this.syncAnimationControls();
    }

    private syncAnimationControls(): void {
        const paused = this.animator.isPaused();
        this.root.classList.toggle("fc-paused", paused);
        this.playPauseBtn.textContent = paused ? "▶ Play" : "❚❚ Pause";
        this.playPauseBtn.setAttribute("aria-pressed", paused ? "true" : "false");
    }

    private showMachineTooltip(nodeEl: HTMLElement, node: FlowchartNode): void {
        if (node.kind !== "machine" || node.recipeModelIid === undefined) return;
        const res = GetByIid(node.recipeModelIid);
        const obj = res?.current instanceof RecipeModel ? res.current : null;
        if (!obj) return;
        const recipe = obj.recipe ?? Repository.current?.GetById<Recipe>(obj.recipeId) ?? null;
        if (!recipe) {
            ShowTooltip(nodeEl, {
                header: "Missing recipe",
                text: `Recipe ID: ${obj.recipeId}\nClick to replace or delete.`,
            });
            return;
        }
        let text = `${formatAmount(obj.recipesPerMinute / (page.timeScale || 1))} recipes/${page.settings.timeUnit}`;
        if (recipe.gtRecipe) {
            const initialTier = recipe.gtRecipe.voltageTier;
            const finalTier = initialTier + obj.overclockTiers;
            const initialTierName = voltageTier[initialTier]?.name ?? "";
            const finalTierName = voltageTier[finalTier]?.name ?? "";
            const ocText = obj.overclockName ? obj.overclockName : "No overclocks";
            const utilLine = node.builtMachineCount !== undefined && node.formattedUtilization
                ? `${formatAmount(obj.crafterCount)}x needed (${node.builtMachineCount} built · ${node.formattedUtilization} avg util)\n`
                : "";
            text =
                utilLine +
                `${obj.parallels} parallels\n` +
                `${ocText} ${initialTier === finalTier ? `(${initialTierName})` : `(${initialTierName} → ${finalTierName})`}\n` +
                text +
                `\n${formatAmount(obj.overclockFactor)}x machine speed` +
                `\n${formatAmount(obj.powerFactor / (recipe.gtRecipe.amperage ?? 1))}x eu per recipe`;
        }
        ShowTooltip(nodeEl, {
            header: `${recipe.recipeType.name} recipe`,
            text,
            recipe,
            overrideIo: obj.recipeItems,
            action: "Click: Edit & pin · Double-click: View in table",
        });
    }

    private showPinTooltip(pinEl: HTMLElement, node: FlowchartNode, pin: BlueprintPin): void {
        const goods = Repository.current?.GetById<Goods>(pin.goodsId);
        if (!goods) return;

        const roleLabel =
            pin.status === "external"
                ? "External Input"
                : pin.status === "target"
                    ? "Target Product"
                    : pin.status === "output"
                        ? "Final Output / Byproduct"
                        : pin.status === "partial"
                            ? (pin.side === "input" ? "Linked + External Deficit" : "Linked + Surplus Output")
                            : pin.status === "recycle"
                                ? "Recycle Loop"
                                : pin.status === "ignored"
                                    ? "Ignored Link (Split)"
                                    : "Linked Wire";

        const lines = [
            `${roleLabel}: ${pin.formattedAmount}/${page.settings.timeUnit}`,
        ];
        if (pin.status === "partial" && pin.formattedExternalDelta) {
            lines.push(
                pin.side === "input"
                    ? `External top-up: +${pin.formattedExternalDelta}/${page.settings.timeUnit}`
                    : `Net surplus: +${pin.formattedExternalDelta}/${page.settings.timeUnit}`
            );
        }
        if (
            pin.totalPageAmount !== undefined &&
            Math.abs(pin.totalPageAmount - (pin.externalDelta ?? pin.amount)) > 0.01
        ) {
            const totalStr =
                formatAmount(pin.totalPageAmount) + (goods instanceof Fluid ? " mB" : "");
            lines.push(`Page total: ${totalStr}/${page.settings.timeUnit}`);
        }
        lines.push(`Node: ${node.machineName ?? "Machine"}`);
        ShowTooltip(pinEl, {
            goods,
            text: lines.join("\n"),
            action: "Click: Edit pin/link · Double-click/Right-click: NEI",
        });
    }

    private selectTarget(sel: InspectorSelection): void {
        this.selection = sel;
        this.updateFocusHighlight();
        this.renderInspector();
    }

    private clearSelection(): void {
        if (!this.selection) return;
        this.selection = null;
        this.updateFocusHighlight();
        this.renderInspector();
    }

    private reconcileSelectionAfterRender(): void {
        if (!this.selection || !this.currentGraph || !this.currentLayout) return;
        if (this.selection.type === "machine") {
            if (!this.currentLayout.nodeMap.has(this.selection.nodeId)) {
                this.selection = null;
            }
            return;
        }
        if (this.selection.type === "subgraph") {
            const res = GetByIid(this.selection.groupIid);
            if (!(res?.current instanceof RecipeGroupModel)) {
                this.selection = null;
            }
            return;
        }
        if (this.selection.type === "pin") {
            if (this.pinMap.has(this.selection.pinId)) return;
            const sel = this.selection;
            for (const { node, pin } of this.pinMap.values()) {
                if (pin.goodsId === sel.goodsId && pin.side === sel.side && node.groupIid === sel.groupIid) {
                    this.selection = {
                        type: "pin",
                        nodeId: node.id,
                        pinId: pin.id,
                        goodsId: pin.goodsId,
                        side: pin.side,
                        groupIid: node.groupIid,
                    };
                    return;
                }
            }
            this.selection = null;
        }
    }

    private computeReachablePath(
        seedNodeId: string,
        seedPinId: string | null
    ): { nodes: Set<string>; edges: Set<string>; pins: Set<string> } {
        const graph = this.currentGraph;
        const activeNodes = new Set<string>([seedNodeId]);
        const activeEdges = new Set<string>();
        const activePins = new Set<string>();
        if (seedPinId) activePins.add(seedPinId);
        if (!graph) return { nodes: activeNodes, edges: activeEdges, pins: activePins };

        const forward = new Map<string, FlowchartEdge[]>();
        const backward = new Map<string, FlowchartEdge[]>();
        for (const e of graph.edges) {
            const f = forward.get(e.from) ?? [];
            f.push(e);
            forward.set(e.from, f);

            const b = backward.get(e.to) ?? [];
            b.push(e);
            backward.set(e.to, b);
        }

        if (seedPinId) {
            const pinEntry = this.pinMap.get(seedPinId);
            const seedSide = pinEntry?.pin.side;

            if (seedSide === "output") {
                const downEdges = (forward.get(seedNodeId) ?? []).filter(e => e.fromPinId === seedPinId);
                if (downEdges.length > 0) {
                    const downQueue: string[] = [];
                    const downVisited = new Set<string>([seedNodeId]);
                    for (const e of downEdges) {
                        activeEdges.add(e.id);
                        activePins.add(e.fromPinId);
                        activePins.add(e.toPinId);
                        activeNodes.add(e.to);
                        if (!downVisited.has(e.to)) {
                            downVisited.add(e.to);
                            downQueue.push(e.to);
                        }
                    }
                    while (downQueue.length > 0) {
                        const cur = downQueue.shift()!;
                        for (const e of forward.get(cur) ?? []) {
                            activeEdges.add(e.id);
                            activePins.add(e.fromPinId);
                            activePins.add(e.toPinId);
                            activeNodes.add(e.to);
                            if (!downVisited.has(e.to)) {
                                downVisited.add(e.to);
                                downQueue.push(e.to);
                            }
                        }
                    }
                    return { nodes: activeNodes, edges: activeEdges, pins: activePins };
                }

                // Final / target output pin with no outgoing wires: trace upstream production chain
                const upQueue = [seedNodeId];
                const upVisited = new Set<string>([seedNodeId]);
                while (upQueue.length > 0) {
                    const cur = upQueue.shift()!;
                    for (const edge of backward.get(cur) ?? []) {
                        activeEdges.add(edge.id);
                        activePins.add(edge.fromPinId);
                        activePins.add(edge.toPinId);
                        activeNodes.add(edge.from);
                        if (!upVisited.has(edge.from)) {
                            upVisited.add(edge.from);
                            upQueue.push(edge.from);
                        }
                    }
                }
                return { nodes: activeNodes, edges: activeEdges, pins: activePins };
            }

            if (seedSide === "input") {
                const upEdges = (backward.get(seedNodeId) ?? []).filter(e => e.toPinId === seedPinId);
                if (upEdges.length > 0) {
                    const upQueue: string[] = [];
                    const upVisited = new Set<string>([seedNodeId]);
                    for (const e of upEdges) {
                        activeEdges.add(e.id);
                        activePins.add(e.fromPinId);
                        activePins.add(e.toPinId);
                        activeNodes.add(e.from);
                        if (!upVisited.has(e.from)) {
                            upVisited.add(e.from);
                            upQueue.push(e.from);
                        }
                    }
                    while (upQueue.length > 0) {
                        const cur = upQueue.shift()!;
                        for (const e of backward.get(cur) ?? []) {
                            activeEdges.add(e.id);
                            activePins.add(e.fromPinId);
                            activePins.add(e.toPinId);
                            activeNodes.add(e.from);
                            if (!upVisited.has(e.from)) {
                                upVisited.add(e.from);
                                upQueue.push(e.from);
                            }
                        }
                    }
                    return { nodes: activeNodes, edges: activeEdges, pins: activePins };
                }

                // External input pin with no incoming wires: trace downstream consumers
                const downQueue = [seedNodeId];
                const downVisited = new Set<string>([seedNodeId]);
                while (downQueue.length > 0) {
                    const cur = downQueue.shift()!;
                    for (const edge of forward.get(cur) ?? []) {
                        activeEdges.add(edge.id);
                        activePins.add(edge.fromPinId);
                        activePins.add(edge.toPinId);
                        activeNodes.add(edge.to);
                        if (!downVisited.has(edge.to)) {
                            downVisited.add(edge.to);
                            downQueue.push(edge.to);
                        }
                    }
                }
                return { nodes: activeNodes, edges: activeEdges, pins: activePins };
            }
        }

        const downQueue = [seedNodeId];
        const downVisited = new Set<string>([seedNodeId]);
        while (downQueue.length > 0) {
            const cur = downQueue.shift()!;
            for (const edge of forward.get(cur) ?? []) {
                activeEdges.add(edge.id);
                activePins.add(edge.fromPinId);
                activePins.add(edge.toPinId);
                activeNodes.add(edge.to);
                if (!downVisited.has(edge.to)) {
                    downVisited.add(edge.to);
                    downQueue.push(edge.to);
                }
            }
        }

        const upQueue = [seedNodeId];
        const upVisited = new Set<string>([seedNodeId]);
        while (upQueue.length > 0) {
            const cur = upQueue.shift()!;
            for (const edge of backward.get(cur) ?? []) {
                activeEdges.add(edge.id);
                activePins.add(edge.fromPinId);
                activePins.add(edge.toPinId);
                activeNodes.add(edge.from);
                if (!upVisited.has(edge.from)) {
                    upVisited.add(edge.from);
                    upQueue.push(edge.from);
                }
            }
        }

        return { nodes: activeNodes, edges: activeEdges, pins: activePins };
    }

    private updateFocusHighlight(): void {
        // Subgraph selection diff
        const nextGroupIid = this.selection?.type === "subgraph" ? this.selection.groupIid : null;
        if (this.prevSelectedGroupIid !== nextGroupIid) {
            if (this.prevSelectedGroupIid !== null) {
                this.sgHeaderMap.get(this.prevSelectedGroupIid)?.classList.remove("fc-selected");
            }
            if (nextGroupIid !== null) {
                this.sgHeaderMap.get(nextGroupIid)?.classList.add("fc-selected");
            }
            this.prevSelectedGroupIid = nextGroupIid;
        }

        // Pin selection ring diff
        const pinnedPinId = this.selection?.type === "pin" ? this.selection.pinId : null;
        if (this.prevSelectedPinId !== pinnedPinId) {
            if (this.prevSelectedPinId !== null) {
                this.pinElMap.get(this.prevSelectedPinId)?.classList.remove("fc-pin-selected");
            }
            if (pinnedPinId !== null) {
                this.pinElMap.get(pinnedPinId)?.classList.add("fc-pin-selected");
            }
            this.prevSelectedPinId = pinnedPinId;
        }

        const pinnedNodeId =
            this.selection?.type === "machine" || this.selection?.type === "pin"
                ? this.selection.nodeId
                : null;
        const focusNodeId = pinnedNodeId ?? this.hoveredNodeId;
        const focusPinId = pinnedNodeId ? pinnedPinId : this.hoveredPinId;

        if (!focusNodeId) {
            this.lastFocusNodeId = null;
            this.lastFocusPinId = null;
            this.fgWorldEl.classList.remove("fc-has-focus");
            for (const id of this.prevActiveNodeIds) {
                this.nodeElMap.get(id)?.classList.remove("fc-active");
            }
            this.prevActiveNodeIds.clear();

            if (this.prevFocusedNodeId !== null) {
                this.nodeElMap.get(this.prevFocusedNodeId)?.classList.remove("fc-focused");
                this.prevFocusedNodeId = null;
            }

            for (const pid of this.prevActivePinIds) {
                this.pinElMap.get(pid)?.classList.remove("fc-pin-active");
            }
            this.prevActivePinIds.clear();

            this.animator.setHighlightedEdges(null);
            return;
        }

        if (this.lastFocusNodeId === focusNodeId && this.lastFocusPinId === focusPinId) {
            return;
        }
        this.lastFocusNodeId = focusNodeId;
        this.lastFocusPinId = focusPinId;

        const { nodes: activeNodes, edges: activeEdges, pins: activePins } =
            this.computeReachablePath(focusNodeId, focusPinId);

        this.fgWorldEl.classList.add("fc-has-focus");

        // O(active) diff on nodes
        for (const oldId of this.prevActiveNodeIds) {
            if (!activeNodes.has(oldId)) {
                this.nodeElMap.get(oldId)?.classList.remove("fc-active");
            }
        }
        for (const newId of activeNodes) {
            if (!this.prevActiveNodeIds.has(newId)) {
                this.nodeElMap.get(newId)?.classList.add("fc-active");
            }
        }
        this.prevActiveNodeIds = activeNodes;

        // Focused node ring
        const nextFocused = focusPinId === null ? focusNodeId : null;
        if (this.prevFocusedNodeId !== nextFocused) {
            if (this.prevFocusedNodeId !== null) {
                this.nodeElMap.get(this.prevFocusedNodeId)?.classList.remove("fc-focused");
            }
            if (nextFocused !== null) {
                this.nodeElMap.get(nextFocused)?.classList.add("fc-focused");
            }
            this.prevFocusedNodeId = nextFocused;
        }

        // O(active) diff on pins
        for (const oldPid of this.prevActivePinIds) {
            if (!activePins.has(oldPid)) {
                this.pinElMap.get(oldPid)?.classList.remove("fc-pin-active");
            }
        }
        for (const newPid of activePins) {
            if (!this.prevActivePinIds.has(newPid)) {
                this.pinElMap.get(newPid)?.classList.add("fc-pin-active");
            }
        }
        this.prevActivePinIds = activePins;

        this.animator.setHighlightedEdges(activeEdges);
    }

    private jumpToRecipeInTable(recipeModelIid: number): void {
        let changedCollapse = false;
        let curIid = recipeModelIid;
        while (true) {
            const res = GetByIid(curIid);
            if (!res || !(res.parent instanceof RecipeGroupModel)) break;
            if (res.parent.iid !== page.rootGroup.iid && res.parent.collapsed) {
                res.parent.collapsed = false;
                changedCollapse = true;
            }
            if (res.parent.iid === page.rootGroup.iid) break;
            curIid = res.parent.iid;
        }
        if (changedCollapse) {
            UpdateProject(true);
        }

        this.setActiveView("recipes");
        requestAnimationFrame(() => {
            const row = this.recipeListEl.querySelector<HTMLElement>(`tr.recipe-item[data-iid="${recipeModelIid}"]`);
            if (row) {
                row.scrollIntoView({ behavior: "smooth", block: "center" });
                row.classList.remove("fc-jump-flash");
                void row.offsetWidth;
                row.classList.add("fc-jump-flash");
            }
        });
    }

    private zoomByFactor(factor: number): void {
        const rect = this.viewportEl.getBoundingClientRect();
        this.zoomAtPoint(this.scale * factor, rect.width / 2, rect.height / 2, false);
    }

    private zoomAtPoint(newScale: number, viewX: number, viewY: number, coalesce: boolean): void {
        const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, newScale));
        const worldX = (viewX - this.tx) / this.scale;
        const worldY = (viewY - this.ty) / this.scale;
        this.scale = clamped;
        this.tx = viewX - worldX * clamped;
        this.ty = viewY - worldY * clamped;
        if (coalesce) {
            this.scheduleCameraApply();
        } else {
            this.applyCameraTransform();
        }
    }

    public fitToView(): void {
        const layout = this.currentLayout;
        if (!layout || layout.width <= 0 || layout.height <= 0) return;

        const rect = this.viewportEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        const pad = 24;
        const availW = Math.max(120, rect.width - pad * 2);
        const availH = Math.max(120, rect.height - pad * 2);
        let fitScale = Math.max(
            MIN_ZOOM,
            Math.min(1.15, Math.min(availW / layout.width, availH / layout.height))
        );
        if (fitScale >= 0.92 && fitScale <= 1.05) {
            fitScale = 1;
        }
        this.scale = fitScale;
        this.tx = (rect.width - layout.width * fitScale) / 2;
        this.ty = (rect.height - layout.height * fitScale) / 2;
        this.applyCameraTransform();
        this.needsAutoFit = false;
    }

    private scheduleCameraApply(): void {
        if (this.cameraRafId !== 0) return;
        this.cameraRafId = window.requestAnimationFrame(() => {
            this.cameraRafId = 0;
            this.applyCameraTransform();
        });
    }

    private applyCameraTransform(): void {
        if (this.cameraRafId !== 0) {
            window.cancelAnimationFrame(this.cameraRafId);
            this.cameraRafId = 0;
        }
        const dpr = Math.min(3, window.devicePixelRatio || 1);
        const stx = Math.round(this.tx * dpr) / dpr;
        const sty = Math.round(this.ty * dpr) / dpr;
        const t = `translate(${stx}px, ${sty}px) scale(${this.scale})`;
        this.bgWorldEl.style.transform = t;
        this.fgWorldEl.style.transform = t;
        this.animator.setCamera(stx, sty, this.scale);
        this.zoomLabelEl.textContent = `${Math.round(this.scale * 100)}%`;
    }

    private async copyMermaidToClipboard(): Promise<void> {
        if (!this.currentGraph) return;
        const mermaid = exportFlowchartToMermaid(this.currentGraph);
        let copied = false;
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(mermaid);
                copied = true;
            }
        } catch {
            copied = false;
        }
        if (!copied) {
            const ta = document.createElement("textarea");
            ta.value = mermaid;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            try {
                copied = document.execCommand("copy");
            } catch {
                copied = false;
            }
            document.body.removeChild(ta);
        }

        window.clearTimeout(this.copyResetTimer);
        this.copyMermaidBtn.textContent = copied ? "Copied!" : "Copy failed";
        this.copyResetTimer = window.setTimeout(() => {
            this.copyMermaidBtn.textContent = "Copy Mermaid";
        }, 1600);
    }

    public render(): void {
        if (!page) return;
        this.dirty = false;
        if (currentTooltipElement) HideTooltip(currentTooltipElement);

        const graph = buildFlowchartGraph(page);
        const layout = layoutFlowchart(graph);
        this.currentGraph = graph;
        this.currentLayout = layout;

        this.pinMap.clear();
        for (const node of graph.nodes) {
            for (const pin of node.inputs) this.pinMap.set(pin.id, { node, pin });
            for (const pin of node.outputs) this.pinMap.set(pin.id, { node, pin });
        }

        this.reconcileSelectionAfterRender();
        this.renderProductsBar();
        this.timeUnitSelect.value = page.settings.timeUnit;
        this.renderLegendAndStatus(graph);

        if (graph.nodes.length === 0 && graph.subgraphs.length === 0) {
            this.svgEl.textContent = "";
            this.nodesLayerEl.textContent = "";
            this.nodeElMap.clear();
            this.pinElMap.clear();
            this.sgHeaderMap.clear();
            this.prevActiveNodeIds.clear();
            this.prevActivePinIds.clear();
            this.prevFocusedNodeId = null;
            this.prevSelectedPinId = null;
            this.prevSelectedGroupIid = null;
            this.lastFocusNodeId = null;
            this.lastFocusPinId = null;

            this.bgWorldEl.style.width = "0px";
            this.bgWorldEl.style.height = "0px";
            this.fgWorldEl.style.width = "0px";
            this.fgWorldEl.style.height = "0px";
            this.emptyStateEl.classList.remove("hidden");
            this.emptyStateEl.innerHTML = `
                <div class="fc-empty-card">
                    <div class="fc-empty-title">No recipes in "${escapeHtml(page.name)}" yet</div>
                    <div class="fc-empty-sub">Add a target product above or click <strong>+ Recipe</strong> / <strong>+ Group</strong> to build your processing line.</div>
                </div>
            `;
            this.animator.setLayout(layout);
            this.renderInspector();
            return;
        }

        this.emptyStateEl.classList.add("hidden");
        const wPx = `${layout.width}px`;
        const hPx = `${layout.height}px`;
        this.bgWorldEl.style.width = wPx;
        this.bgWorldEl.style.height = hPx;
        this.fgWorldEl.style.width = wPx;
        this.fgWorldEl.style.height = hPx;

        this.renderSvgLayer(layout);
        this.renderNodesLayer(layout);
        this.animator.setLayout(layout);
        this.animator.setActive(this.activeView === "flowchart");

        this.updateFocusHighlight();
        this.renderInspector();

        if (this.needsAutoFit) {
            requestAnimationFrame(() => this.fitToView());
        } else {
            this.applyCameraTransform();
        }
    }

    private renderProductsBar(): void {
        const products = page.products
            .filter(p => p instanceof ProductModel && p.amount !== 0)
            .sort((a, b) => b.amount - a.amount);

        const chipsHtml = products
            .map(product => {
                const goods = Repository.current?.GetById<Goods>(product.goodsId) ?? null;
                const displayAmt = product.amount / (page.timeScale || 1);
                const iconHtml = goods ? renderAtlasIconHtml(goods.iconId, "fc-product-icon") : "";
                const label = goods ? stripFormatting(goods.name) : `Unknown (${product.goodsId})`;
                return `
                    <div class="product-item fc-product-chip">
                        <span class="fc-product-icon-btn" data-fc-action="product_nei" data-goods-id="${escapeHtml(product.goodsId)}" title="Open in NEI">${iconHtml}</span>
                        <input type="number" class="amount" value="${displayAmt}" step="any" data-fc-action="update_product_amount" data-product-iid="${product.iid}">
                        <span class="amount-unit">/${escapeHtml(page.settings.timeUnit)}</span>
                        <span class="fc-product-name">${escapeHtml(label)}</span>
                        <button type="button" class="delete-btn" data-fc-action="delete_product" data-product-iid="${product.iid}">x</button>
                    </div>
                `;
            })
            .join("");

        this.productsBar.innerHTML = `
            <span class="fc-products-label">Products:</span>
            <div class="fc-products-list">${chipsHtml}</div>
            <button type="button" class="fc-btn fc-btn-primary" data-fc-action="add_product">+ Product</button>
        `;
    }

    private renderLegendAndStatus(graph: FlowchartGraph): void {
        const statusText =
            graph.status === "solved"
                ? "Solved"
                : graph.status === "infeasible"
                    ? "Infeasible"
                    : graph.status === "unbounded"
                        ? "Unbounded"
                        : "Not solved";

        const machineSummary = graph.stats.totalBuiltMachines > 0
            ? `${formatAmount(graph.stats.totalMachines)} / ${graph.stats.totalBuiltMachines} machines`
            : `${formatAmount(graph.stats.totalMachines)} machines`;
        const statsParts = [
            `${graph.stats.recipeCount} recipes`,
            machineSummary,
        ];
        if (graph.stats.formattedAvgUtilization) {
            statsParts.push(`Avg Util ${graph.stats.formattedAvgUtilization}`);
        }
        statsParts.push(`${formatAmount(graph.stats.totalEuPerTick)} EU/t`);
        if (graph.stats.recycleCount > 0) {
            statsParts.push(`${graph.stats.recycleCount} recycle`);
        }

        const utilClass = getUtilClass(graph.stats.avgUtilization);
        const utilBadgeHtml = graph.stats.formattedAvgUtilization
            ? `<span class="fc-util-pill ${utilClass}" title="Machine-weighted average utilization across all built machines">Avg Util ${escapeHtml(graph.stats.formattedAvgUtilization)}</span>`
            : "";

        this.legendBar.innerHTML = `
            <div class="fc-status-group">
                <span class="fc-status-pill fc-status-${escapeHtml(graph.status.replace(/\s+/g, "-"))}">${statusText}</span>
                ${utilBadgeHtml}
                <span class="fc-stats-text">${escapeHtml(statsParts.join(" · "))}</span>
            </div>
            <div class="fc-legend-items">
                <span class="fc-legend-item"><span class="fc-legend-pin fc-legend-pin-ext"></span>External In</span>
                <span class="fc-legend-item"><span class="fc-legend-pin fc-legend-pin-link"></span>Linked Wire</span>
                <span class="fc-legend-item"><span class="fc-legend-pin fc-legend-pin-out"></span>Final Out</span>
                <span class="fc-legend-item"><span class="fc-legend-pin fc-legend-pin-target"></span>Target ★</span>
                <span class="fc-legend-item"><span class="fc-swatch fc-swatch-recycle"></span>Recycle</span>
            </div>
        `;
    }

    private renderSvgLayer(layout: LayoutResult): void {
        this.svgEl.setAttribute("width", String(layout.width));
        this.svgEl.setAttribute("height", String(layout.height));
        this.svgEl.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
        this.svgEl.textContent = "";

        const sgGroup = document.createElementNS(SVG_NS, "g");
        sgGroup.setAttribute("class", "fc-subgraphs");
        const sortedSgs = [...layout.subgraphs].sort((a, b) => a.subgraph.depth - b.subgraph.depth);
        for (const lsg of sortedSgs) {
            const rect = document.createElementNS(SVG_NS, "rect");
            rect.setAttribute("class", `fc-subgraph-rect fc-subgraph-depth-${lsg.subgraph.depth === 0 ? "0" : "nested"}`);
            rect.setAttribute("x", lsg.x.toFixed(1));
            rect.setAttribute("y", lsg.y.toFixed(1));
            rect.setAttribute("width", lsg.width.toFixed(1));
            rect.setAttribute("height", lsg.height.toFixed(1));
            rect.setAttribute("rx", "5");
            sgGroup.appendChild(rect);
        }
        this.svgEl.appendChild(sgGroup);

        // Transparent hit paths only; wires & particles render on HiDPI canvas
        const hitGroup = document.createElementNS(SVG_NS, "g");
        hitGroup.setAttribute("class", "fc-edge-hits");
        for (const le of layout.edges) {
            const hitPath = document.createElementNS(SVG_NS, "path");
            hitPath.setAttribute("class", "fc-edge-hit");
            hitPath.setAttribute("data-edge-id", le.edge.id);
            hitPath.setAttribute("d", le.svgPath);
            hitGroup.appendChild(hitPath);
        }
        this.svgEl.appendChild(hitGroup);
    }

    private renderPinHtml(pin: BlueprintPin): string {
        const iconHtml = renderAtlasIconHtml(pin.iconId, "fc-pin-icon");
        const dotHtml = `<span class="fc-pin-dot fc-pin-dot-${pin.status}"></span>`;
        const iconWrap = iconHtml ? `<span class="fc-pin-icon-wrap">${iconHtml}</span>` : "";
        const badges: string[] = [];
        if (pin.isTargetProduct) {
            badges.push(`<span class="fc-pin-badge fc-pin-badge-target" title="Target Product">★</span>`);
        }
        if (pin.status === "partial" && pin.formattedExternalDelta) {
            badges.push(
                `<span class="fc-pin-badge fc-pin-badge-partial" title="Partial external ${pin.side === "input" ? "deficit" : "surplus"}">+${escapeHtml(pin.formattedExternalDelta)}</span>`
            );
        }
        if (pin.linkIgnored) {
            badges.push(`<span class="fc-pin-badge fc-pin-badge-ignored" title="Link ignored">IGN</span>`);
        }

        const badgeStr = badges.join("");
        const inactiveCls = pin.inactive ? " fc-pin-inactive" : "";

        if (pin.side === "input") {
            return `
                <div class="fc-pin fc-pin-in fc-pin-status-${pin.status}${inactiveCls}"
                    data-pin-id="${escapeHtml(pin.id)}"
                    data-goods-id="${escapeHtml(pin.goodsId)}"
                    data-pin-side="input">
                    ${dotHtml}
                    ${iconWrap}
                    <span class="fc-pin-amount">${escapeHtml(pin.formattedAmount)}</span>
                    <span class="fc-pin-name">${escapeHtml(pin.goodsName)}</span>
                    ${badgeStr}
                </div>
            `;
        }

        return `
            <div class="fc-pin fc-pin-out fc-pin-status-${pin.status}${inactiveCls}"
                data-pin-id="${escapeHtml(pin.id)}"
                data-goods-id="${escapeHtml(pin.goodsId)}"
                data-pin-side="output">
                ${badgeStr}
                <span class="fc-pin-name">${escapeHtml(pin.goodsName)}</span>
                <span class="fc-pin-amount">${escapeHtml(pin.formattedAmount)}</span>
                ${iconWrap}
                ${dotHtml}
            </div>
        `;
    }

    private renderNodesLayer(layout: LayoutResult): void {
        const htmlParts: string[] = [];

        const sortedSgs = [...layout.subgraphs].sort((a, b) => a.subgraph.depth - b.subgraph.depth);
        for (const lsg of sortedSgs) {
            const sg = lsg.subgraph;
            const utilBadge = sg.formattedAvgUtilization
                ? `<span class="fc-sg-util ${getUtilClass(sg.avgUtilization)}" title="Average utilization (${formatAmount(sg.totalMachines)} / ${sg.totalBuiltMachines} machines)">Avg ${escapeHtml(sg.formattedAvgUtilization)}</span>`
                : "";
            const euBadge =
                sg.totalEuPerTick !== 0
                    ? `<span class="fc-sg-eu">${escapeHtml(formatAmount(sg.totalEuPerTick))} EU/t</span>`
                    : "";
            const ignoredBadge =
                sg.ignoredLinks.length > 0
                    ? `<span class="fc-sg-ignored" title="Ignored links in group">${sg.ignoredLinks.length} ignored</span>`
                    : "";
            htmlParts.push(`
                <div class="fc-subgraph-header fc-sg-depth-${sg.depth === 0 ? "0" : "nested"}"
                    data-group-iid="${sg.groupIid}"
                    data-subgraph-id="${escapeHtml(sg.id)}"
                    style="left:${lsg.x.toFixed(1)}px;top:${lsg.y.toFixed(1)}px;width:${lsg.width.toFixed(1)}px;height:30px;">
                    <span class="fc-sg-title">${escapeHtml(sg.label)}</span>
                    ${ignoredBadge}
                    ${utilBadge}
                    ${euBadge}
                    <button type="button" class="fc-sg-add-btn" data-fc-action="subgraph_add_recipe" data-group-iid="${sg.groupIid}" title="Add recipe to ${escapeHtml(sg.label)}">+</button>
                </div>
            `);
        }

        for (const ln of layout.nodes) {
            const node = ln.node;
            const posStyle = `left:${ln.x.toFixed(1)}px;top:${ln.y.toFixed(1)}px;width:${ln.width.toFixed(1)}px;height:${ln.height.toFixed(1)}px;`;

            if (node.kind === "note") {
                htmlParts.push(`
                    <div class="fc-node fc-node-note"
                        data-node-id="${escapeHtml(node.id)}"
                        style="${posStyle}">
                        <div class="fc-note-text">${escapeHtml(node.noteText ?? "")}</div>
                    </div>
                `);
                continue;
            }

            const inactiveClass = node.inactive ? " fc-node-inactive" : "";
            const missingClass = node.missing ? " fc-node-missing" : "";
            const iconHtml = renderAtlasIconHtml(node.iconId, "fc-bp-header-icon");
            const ledHtml = !node.inactive && !node.missing
                ? `<span class="fc-bp-led" aria-hidden="true"></span>`
                : "";

            const metaChips: string[] = [];
            if (node.formattedCrafterCount) {
                const builtStr = node.builtMachineCount !== undefined ? ` (${node.builtMachineCount})` : "";
                metaChips.push(`<span class="fc-bp-chip">×${escapeHtml(node.formattedCrafterCount)}${builtStr}</span>`);
            }
            if (node.voltageTierName) {
                metaChips.push(`<span class="fc-bp-chip fc-bp-chip-tier">${escapeHtml(node.voltageTierName)}</span>`);
            }
            if (node.formattedUtilization) {
                const uCls = getUtilClass(node.utilization);
                metaChips.push(`<span class="fc-bp-chip fc-bp-chip-util ${uCls}">${escapeHtml(node.formattedUtilization)}</span>`);
            }
            if (node.formattedEuPerTick) {
                metaChips.push(`<span class="fc-bp-chip fc-bp-chip-eu">${escapeHtml(node.formattedEuPerTick)}</span>`);
            }
            if (node.fixedCrafterCount !== undefined) {
                metaChips.push(`<span class="fc-bp-chip fc-bp-chip-fixed">FIXED</span>`);
            }

            const utilPct = node.utilization !== undefined ? Math.round(node.utilization * 100) : 0;
            const utilBarHtml = node.utilization !== undefined
                ? `<div class="fc-util-bar"><div class="fc-util-fill ${getUtilClass(node.utilization)}" style="width:${utilPct}%"></div></div>`
                : "";

            const inputsHtml = node.inputs.map(p => this.renderPinHtml(p)).join("");
            const outputsHtml = node.outputs.map(p => this.renderPinHtml(p)).join("");
            const bodyClass =
                node.inputs.length > 0 && node.outputs.length > 0
                    ? "fc-bp-body fc-bp-body-both"
                    : "fc-bp-body fc-bp-body-single";

            htmlParts.push(`
                <div class="fc-node fc-node-machine${inactiveClass}${missingClass}"
                    data-node-id="${escapeHtml(node.id)}"
                    data-recipe-iid="${node.recipeModelIid ?? ""}"
                    style="${posStyle}">
                    <div class="fc-bp-header">
                        ${iconHtml}
                        <div class="fc-bp-header-text">
                            <div class="fc-bp-title-row">
                                <div class="fc-bp-title">${escapeHtml(node.machineName ?? "Machine")}</div>
                                ${ledHtml}
                            </div>
                            <div class="fc-bp-meta">${metaChips.join("")}</div>
                        </div>
                        ${utilBarHtml}
                    </div>
                    <div class="${bodyClass}">
                        ${node.inputs.length > 0 ? `<div class="fc-bp-col fc-bp-col-in">${inputsHtml}</div>` : ""}
                        ${node.outputs.length > 0 ? `<div class="fc-bp-col fc-bp-col-out">${outputsHtml}</div>` : ""}
                    </div>
                </div>
            `);
        }

        this.nodesLayerEl.innerHTML = htmlParts.join("");

        // Populate element caches for O(active) focus diffing
        this.nodeElMap.clear();
        this.pinElMap.clear();
        this.sgHeaderMap.clear();
        this.prevActiveNodeIds.clear();
        this.prevActivePinIds.clear();
        this.prevFocusedNodeId = null;
        this.prevSelectedPinId = null;
        this.prevSelectedGroupIid = null;
        this.lastFocusNodeId = null;
        this.lastFocusPinId = null;

        this.nodesLayerEl.querySelectorAll<HTMLElement>(".fc-node").forEach(el => {
            const id = el.dataset.nodeId;
            if (id) this.nodeElMap.set(id, el);
        });
        this.nodesLayerEl.querySelectorAll<HTMLElement>(".fc-pin").forEach(el => {
            const pid = el.dataset.pinId;
            if (pid) this.pinElMap.set(pid, el);
        });
        this.nodesLayerEl.querySelectorAll<HTMLElement>(".fc-subgraph-header").forEach(el => {
            const gid = Number(el.dataset.groupIid);
            if (Number.isFinite(gid)) this.sgHeaderMap.set(gid, el);
        });
    }

    private renderInspector(): void {
        if (!this.selection || !page) {
            this.inspectorEl.classList.add("hidden");
            this.inspectorEl.textContent = "";
            return;
        }

        if (this.selection.type === "machine") {
            const res = GetByIid(this.selection.recipeModelIid);
            if (!(res?.current instanceof RecipeModel) || !(res.parent instanceof RecipeGroupModel)) {
                this.selection = null;
                this.inspectorEl.classList.add("hidden");
                return;
            }
            const layoutNode = this.currentLayout?.nodeMap.get(this.selection.nodeId)?.node;
            this.renderMachineInspector(res.current, res.parent, layoutNode);
            this.inspectorEl.classList.remove("hidden");
            return;
        }

        if (this.selection.type === "subgraph") {
            const res = GetByIid(this.selection.groupIid);
            if (!(res?.current instanceof RecipeGroupModel) || !(res.parent instanceof RecipeGroupModel)) {
                this.selection = null;
                this.inspectorEl.classList.add("hidden");
                return;
            }
            const sg = this.currentGraph?.subgraphs.find(s => s.groupIid === res.current.iid);
            this.renderSubgraphInspector(res.current, res.parent, sg);
            this.inspectorEl.classList.remove("hidden");
            return;
        }

        if (this.selection.type === "pin") {
            const entry = this.pinMap.get(this.selection.pinId);
            if (!entry) {
                this.selection = null;
                this.inspectorEl.classList.add("hidden");
                return;
            }
            this.renderPinInspector(entry.node, entry.pin);
            this.inspectorEl.classList.remove("hidden");
        }
    }

    private renderMachineInspector(
        recipeModel: RecipeModel,
        parentGroup: RecipeGroupModel,
        layoutNode?: FlowchartNode
    ): void {
        const recipe = recipeModel.recipe ?? Repository.current?.GetById<Recipe>(recipeModel.recipeId) ?? null;
        const crafter = recipe
            ? (recipeModel.multiblockCrafter ?? recipe.recipeType.singleblocks[recipeModel.voltageTier] ?? recipe.recipeType.defaultCrafter)
            : null;
        const title = stripFormatting(crafter?.name ?? recipe?.recipeType.name ?? "Missing Recipe");
        const iconHtml = renderAtlasIconHtml(crafter?.iconId, "fc-insp-icon");

        const allGroups = listAllGroups(page.rootGroup);
        const groupOptions = allGroups
            .map(g => `<option value="${g.group.iid}" ${g.group.iid === parentGroup.iid ? "selected" : ""}>${escapeHtml(g.label)}</option>`)
            .join("");

        if (!recipe) {
            this.inspectorEl.innerHTML = `
                <div class="fc-insp-header">
                    <div class="fc-insp-title-wrap">
                        <div>
                            <div class="fc-insp-title">Missing Recipe</div>
                            <div class="fc-insp-subtitle">${escapeHtml(recipeModel.recipeId)}</div>
                        </div>
                    </div>
                    <button type="button" class="delete-btn" data-fc-action="close_inspector">x</button>
                </div>
                <div class="fc-insp-section">
                    <button type="button" class="fc-btn" data-fc-action="change_recipe" data-recipe-iid="${recipeModel.iid}">↔ Replace Recipe</button>
                    <button type="button" class="fc-btn fc-btn-danger" data-fc-action="delete_recipe" data-recipe-iid="${recipeModel.iid}">Delete Recipe</button>
                </div>
            `;
            return;
        }

        const gtRecipe = recipe.gtRecipe;
        let euPerTick = 0;
        for (const v of Object.values(recipeModel.flow.energy)) euPerTick += v;
        const builtCount = layoutNode?.builtMachineCount;
        const utilPct = layoutNode?.utilization !== undefined ? Math.round(layoutNode.utilization * 100) : 0;
        const utilHtml = layoutNode?.formattedUtilization
            ? `
                <div class="fc-insp-util-wrap">
                    <div class="fc-insp-util-row">
                        <span>Avg Utilization</span>
                        <strong class="${getUtilClass(layoutNode.utilization)}">${escapeHtml(layoutNode.formattedUtilization)}</strong>
                    </div>
                    <div class="fc-util-bar fc-util-bar-insp">
                        <div class="fc-util-fill ${getUtilClass(layoutNode.utilization)}" style="width:${utilPct}%"></div>
                    </div>
                </div>
            `
            : "";

        const statsHtml = gtRecipe && gtRecipe.durationTicks > 0
            ? `
                <div class="fc-insp-stats">
                    <div><span>Needed:</span> <strong>${escapeHtml(formatAmount(recipeModel.crafterCount))}</strong></div>
                    <div><span>Built:</span> <strong>${builtCount !== undefined ? builtCount : "-"}</strong></div>
                    <div><span>Power:</span> <strong>${escapeHtml(formatAmount(euPerTick))} EU/t</strong></div>
                    <div><span>Parallels:</span> <strong>${recipeModel.parallels}</strong></div>
                    <div><span>Rate:</span> <strong>${escapeHtml(formatAmount(recipeModel.recipesPerMinute / (page.timeScale || 1)))}/${escapeHtml(page.settings.timeUnit)}</strong></div>
                </div>
                ${utilHtml}
            `
            : "";

        let voltageHtml = "";
        if (gtRecipe && gtRecipe.durationTicks > 0 && recipe.recipeType.usesEnergy && recipeModel.machineInfo.fixedVoltageTier === undefined) {
            const minTier = gtRecipe.voltageTier;
            const availableTiers = recipeModel.multiblockCrafter === null
                ? recipe.recipeType.singleblocks
                    .map((item, idx) => (item && idx >= minTier ? idx : -1))
                    .filter(idx => idx >= 0)
                : voltageTier.map((_, idx) => idx).slice(minTier);
            const opts = availableTiers
                .map(idx => `<option value="${idx}" ${idx === recipeModel.voltageTier ? "selected" : ""}>${escapeHtml(voltageTier[idx].name)}</option>`)
                .join("");
            voltageHtml = `
                <div class="fc-insp-field">
                    <label>Voltage Tier</label>
                    <select data-fc-action="voltage_tier" data-recipe-iid="${recipeModel.iid}">${opts}</select>
                </div>
            `;
        }

        const crafters = getAvailableCrafters(recipeModel, page);
        const craftersHtml = crafters.length > 0
            ? `
                <div class="fc-insp-field">
                    <label>Crafter</label>
                    <div class="fc-crafter-list">
                        ${crafters.map(c => `
                            <div class="fc-crafter-row ${c.isSelected ? "selected" : ""}">
                                <button type="button" class="fc-crafter-pick" data-fc-action="select_crafter" data-recipe-iid="${recipeModel.iid}" data-crafter-id="${c.isMultiblock ? escapeHtml(c.item.id) : ""}">
                                    ${renderAtlasIconHtml(c.item.iconId, "fc-crafter-icon")}
                                    <span>${escapeHtml(c.displayName)}</span>
                                </button>
                                ${c.isMultiblock ? `
                                    <button type="button" class="fc-default-toggle ${c.isDefault ? "active" : ""}"
                                        data-fc-action="toggle_default_crafter"
                                        data-recipe-type="${escapeHtml(recipe.recipeType.name)}"
                                        data-crafter-id="${escapeHtml(c.item.id)}">${c.isDefault ? "Default ✓" : "Default"}</button>
                                ` : ""}
                            </div>
                        `).join("")}
                    </div>
                </div>
            `
            : "";

        let choicesHtml = "";
        if (recipeModel.machineInfo.choices) {
            const parts = Object.entries(recipeModel.machineInfo.choices).map(([key, choice]) => {
                const minIdx = Math.max(choice.min ?? 0, choice.minIndex ? choice.minIndex(recipeModel) : 0);
                const maxIdx = choice.maxIndex
                    ? Math.min(choice.max ?? Number.POSITIVE_INFINITY, choice.maxIndex(recipeModel))
                    : (choice.max ?? Number.POSITIVE_INFINITY);
                const currentValue = recipeModel.choices[key] ?? minIdx;
                let ctrlHtml = "";
                if (choice.choices) {
                    const opts = choice.choices
                        .map((opt, idx) => (idx < minIdx || idx > maxIdx)
                            ? ""
                            : `<option value="${idx}" ${idx === currentValue ? "selected" : ""}>${escapeHtml(opt)}</option>`)
                        .join("");
                    ctrlHtml = `<select data-fc-action="machine_choice" data-recipe-iid="${recipeModel.iid}" data-choice-key="${escapeHtml(key)}">${opts}</select>`;
                } else {
                    ctrlHtml = `<input type="number" data-fc-action="machine_choice" data-recipe-iid="${recipeModel.iid}" data-choice-key="${escapeHtml(key)}" value="${currentValue}" min="${minIdx}" max="${Number.isFinite(maxIdx) ? maxIdx : ""}">`;
                }
                return `<div class="fc-insp-field"><label>${escapeHtml(choice.description)}</label>${ctrlHtml}</div>`;
            });
            choicesHtml = parts.join("");
        }

        const machineInfoNote = recipeModel.machineInfo.info
            ? GetParameter(recipeModel.machineInfo.info, recipeModel)
            : "";

        const fixedCountHtml = gtRecipe && gtRecipe.durationTicks > 0
            ? `
                <div class="fc-insp-field">
                    <label class="fc-checkbox-label">
                        <input type="checkbox" data-fc-action="toggle_fixed_count" data-recipe-iid="${recipeModel.iid}" ${recipeModel.fixedCrafterCount !== undefined ? "checked" : ""}>
                        Set fixed crafter count
                    </label>
                    ${recipeModel.fixedCrafterCount !== undefined ? `
                        <input type="number" min="0" step="any" data-fc-action="fixed_count_value" data-recipe-iid="${recipeModel.iid}" value="${recipeModel.fixedCrafterCount}">
                    ` : ""}
                </div>
            `
            : "";

        this.inspectorEl.innerHTML = `
            <div class="fc-insp-header">
                <div class="fc-insp-title-wrap">
                    ${iconHtml}
                    <div>
                        <div class="fc-insp-title">${escapeHtml(title)}</div>
                        <div class="fc-insp-subtitle">${escapeHtml(recipe.recipeType.name)}</div>
                    </div>
                </div>
                <button type="button" class="delete-btn" data-fc-action="close_inspector">x</button>
            </div>
            ${statsHtml}
            ${voltageHtml}
            ${choicesHtml}
            ${machineInfoNote ? `<div class="fc-insp-note">${escapeHtml(machineInfoNote)}</div>` : ""}
            ${fixedCountHtml}
            ${craftersHtml}
            <div class="fc-insp-field">
                <label>Group</label>
                <select data-fc-action="move_entry_group" data-entry-iid="${recipeModel.iid}">${groupOptions}</select>
            </div>
            <div class="fc-insp-actions">
                <button type="button" class="fc-btn" data-fc-action="change_recipe" data-recipe-iid="${recipeModel.iid}">↔ Change Recipe</button>
                <button type="button" class="fc-btn" data-fc-action="jump_to_table" data-recipe-iid="${recipeModel.iid}">Show in Table</button>
                <button type="button" class="fc-btn fc-btn-danger" data-fc-action="delete_recipe" data-recipe-iid="${recipeModel.iid}">Delete Recipe</button>
            </div>
        `;
    }

    private renderPinInspector(node: FlowchartNode, pin: BlueprintPin): void {
        const goodsId = pin.goodsId;
        const goods = Repository.current?.GetById<Goods>(goodsId) ?? null;
        const iconHtml = renderAtlasIconHtml(pin.iconId, "fc-insp-icon");
        const roleLabel =
            pin.status === "external"
                ? "External Input Pin"
                : pin.status === "target"
                    ? "Target Product Pin ★"
                    : pin.status === "output"
                        ? "Final Output Pin"
                        : pin.status === "partial"
                            ? (pin.side === "input" ? "Linked + Deficit Pin" : "Linked + Surplus Pin")
                            : pin.status === "recycle"
                                ? "Recycle Wire Pin"
                                : pin.status === "ignored"
                                    ? "Ignored Link Pin"
                                    : "Linked Wire Pin";

        const existingProduct = page.products.find(p => p.goodsId === goodsId);
        const timeScale = page.timeScale || 1;
        const defaultGoalVal = existingProduct
            ? existingProduct.amount / timeScale
            : (goods instanceof Fluid ? 1000 : 1);

        let linkHtml = "";
        if (pin.linkGroupIid !== undefined) {
            const res = GetByIid(pin.linkGroupIid);
            if (res?.current instanceof RecipeGroupModel) {
                const grp = res.current;
                const isIgnored = grp.links[goodsId] === LinkAlgorithm.Ignore;
                const grpLabel = grp.iid === page.rootGroup.iid ? "Root" : (grp.name || "Group");
                linkHtml = `
                    <div class="fc-insp-field">
                        <label>Link in "${escapeHtml(grpLabel)}"</label>
                        <div class="fc-inline-row">
                            <span class="fc-link-state">${isIgnored ? "Ignored (Split)" : "Matched"}</span>
                            <button type="button" class="fc-btn" data-fc-action="toggle_link_ignore" data-group-iid="${grp.iid}" data-goods-id="${escapeHtml(goodsId)}">
                                ${isIgnored ? "Restore Match" : "Ignore Link"}
                            </button>
                        </div>
                    </div>
                `;
            }
        }

        const deltaHtml = pin.status === "partial" && pin.formattedExternalDelta
            ? `<div><span>${pin.side === "input" ? "Deficit" : "Surplus"}:</span> <strong>+${escapeHtml(pin.formattedExternalDelta)}/${escapeHtml(page.settings.timeUnit)}</strong></div>`
            : "";

        const pageTotalHtml =
            pin.totalPageAmount !== undefined &&
            Math.abs(pin.totalPageAmount - (pin.externalDelta ?? pin.amount)) > 0.01
                ? `<div><span>Page Total:</span> <strong>${escapeHtml(formatAmount(pin.totalPageAmount))}${pin.isFluid ? " mB" : ""}/${escapeHtml(page.settings.timeUnit)}</strong></div>`
                : "";

        this.inspectorEl.innerHTML = `
            <div class="fc-insp-header">
                <div class="fc-insp-title-wrap">
                    ${iconHtml}
                    <div>
                        <div class="fc-insp-title">${escapeHtml(pin.goodsName)}</div>
                        <div class="fc-insp-subtitle">${roleLabel} · ${escapeHtml(node.machineName ?? "Machine")}</div>
                    </div>
                </div>
                <button type="button" class="delete-btn" data-fc-action="close_inspector">x</button>
            </div>
            <div class="fc-insp-stats">
                <div><span>Pin Rate:</span> <strong>${escapeHtml(pin.formattedAmount)}/${escapeHtml(page.settings.timeUnit)}</strong></div>
                ${deltaHtml}
                ${pageTotalHtml}
            </div>
            <div class="fc-insp-section">
                <div class="fc-insp-section-title">Connect Recipes</div>
                <div class="fc-insp-actions">
                    <button type="button" class="fc-btn fc-btn-primary" data-fc-action="add_producing_recipe" data-goods-id="${escapeHtml(goodsId)}" data-group-iid="${node.groupIid}">+ Producing Recipe</button>
                    <button type="button" class="fc-btn fc-btn-primary" data-fc-action="add_consuming_recipe" data-goods-id="${escapeHtml(goodsId)}" data-group-iid="${node.groupIid}">+ Consuming Recipe</button>
                </div>
            </div>
            ${linkHtml}
            <div class="fc-insp-field">
                <label>Page Product / Input Goal (/${escapeHtml(page.settings.timeUnit)})</label>
                <div class="fc-inline-row">
                    <input type="number" step="any" data-fc-role="goal_amount_input" value="${defaultGoalVal}">
                    <button type="button" class="fc-btn" data-fc-action="upsert_product_goal" data-goods-id="${escapeHtml(goodsId)}">${existingProduct ? "Update" : "Set Goal"}</button>
                </div>
                ${existingProduct ? `
                    <button type="button" class="fc-btn fc-btn-danger" data-fc-action="remove_product_goal" data-product-iid="${existingProduct.iid}">Remove Goal</button>
                ` : ""}
                <div class="fc-insp-hint">Positive = output target, negative = input cap.</div>
            </div>
            <div class="fc-insp-actions">
                <button type="button" class="fc-btn" data-fc-action="view_nei" data-goods-id="${escapeHtml(goodsId)}">Open in NEI</button>
            </div>
        `;
    }

    private renderSubgraphInspector(
        group: RecipeGroupModel,
        parentGroup: RecipeGroupModel,
        sgInfo?: FlowchartGraph["subgraphs"][number]
    ): void {
        const allGroups = listAllGroups(page.rootGroup);
        const isSelfOrDescendant = (candidate: RecipeGroupModel): boolean => {
            if (candidate.iid === group.iid) return true;
            const check = (g: RecipeGroupModel): boolean => {
                if (g.iid === candidate.iid) return true;
                return g.elements.some(el => el instanceof RecipeGroupModel && check(el));
            };
            return check(group);
        };
        const parentOptions = allGroups
            .filter(item => !isSelfOrDescendant(item.group))
            .map(item => `<option value="${item.group.iid}" ${item.group.iid === parentGroup.iid ? "selected" : ""}>${escapeHtml(item.label)}</option>`)
            .join("");

        const ignoredIds = Object.entries(group.links)
            .filter(([, alg]) => alg === LinkAlgorithm.Ignore)
            .map(([id]) => id);
        const ignoredHtml = ignoredIds.length > 0
            ? `
                <div class="fc-insp-section">
                    <div class="fc-insp-section-title">Ignored Links in Group</div>
                    <div class="fc-ignored-list">
                        ${ignoredIds.map(id => {
                            const g = Repository.current?.GetById<Goods>(id);
                            const name = g ? stripFormatting(g.name) : id;
                            return `
                                <div class="fc-ignored-row">
                                    ${renderAtlasIconHtml(g?.iconId, "fc-crafter-icon")}
                                    <span>${escapeHtml(name)}</span>
                                    <button type="button" class="fc-btn" data-fc-action="toggle_link_ignore" data-group-iid="${group.iid}" data-goods-id="${escapeHtml(id)}">Match</button>
                                </div>
                            `;
                        }).join("")}
                    </div>
                </div>
            `
            : "";

        const sgStatsHtml = sgInfo && sgInfo.totalBuiltMachines > 0
            ? `
                <div class="fc-insp-stats">
                    <div><span>Machines:</span> <strong>${escapeHtml(formatAmount(sgInfo.totalMachines))} / ${sgInfo.totalBuiltMachines}</strong></div>
                    <div><span>Avg Util:</span> <strong class="${getUtilClass(sgInfo.avgUtilization)}">${escapeHtml(sgInfo.formattedAvgUtilization ?? "-")}</strong></div>
                    <div><span>Power:</span> <strong>${escapeHtml(formatAmount(sgInfo.totalEuPerTick))} EU/t</strong></div>
                </div>
            `
            : "";

        this.inspectorEl.innerHTML = `
            <div class="fc-insp-header">
                <div class="fc-insp-title-wrap">
                    <div>
                        <div class="fc-insp-title">${escapeHtml(group.name || "Group")}</div>
                        <div class="fc-insp-subtitle">Subgraph Group (${group.elements.length} items)</div>
                    </div>
                </div>
                <button type="button" class="delete-btn" data-fc-action="close_inspector">x</button>
            </div>
            ${sgStatsHtml}
            <div class="fc-insp-field">
                <label>Group Name</label>
                <input type="text" data-fc-action="rename_group" data-group-iid="${group.iid}" value="${escapeHtml(group.name || "")}">
            </div>
            <div class="fc-insp-field">
                <label>Parent Group</label>
                <select data-fc-action="move_entry_group" data-entry-iid="${group.iid}">${parentOptions}</select>
            </div>
            <div class="fc-insp-actions">
                <button type="button" class="fc-btn fc-btn-primary" data-fc-action="group_add_recipe" data-group-iid="${group.iid}">+ Add Recipe</button>
                <button type="button" class="fc-btn" data-fc-action="group_add_subgroup" data-group-iid="${group.iid}">+ Add Subgroup</button>
            </div>
            ${ignoredHtml}
            <div class="fc-insp-actions">
                <button type="button" class="fc-btn fc-btn-danger" data-fc-action="delete_group" data-group-iid="${group.iid}">Delete Group</button>
            </div>
        `;
    }
}

new FlowchartView();
