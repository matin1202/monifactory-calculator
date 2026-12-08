import { CubicSegment, FlowchartEdge, FlowchartEdgeKind, LayoutResult, Point } from "./types.js";

const BASE_SPEED_PX_PER_SEC = 72;
const DASH_SPEED_PX_PER_SEC = 34;

const WIRE_COLORS: { [kind in FlowchartEdgeKind]: string } = {
    inter: "#c96368",
    recycle: "#d99b43",
};

const PARTICLE_COLORS: { [kind in FlowchartEdgeKind]: string } = {
    inter: "#f07a7f",
    recycle: "#f2b25c",
};

interface CachedEdge {
    edge: FlowchartEdge;
    path: Path2D | null;
    segments: CubicSegment[];
    segStarts: number[];
    segLengths: number[];
    totalLength: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    endPoint: Point;
    endAngle: number;
    labelPos?: Point;
    labelText?: string;
    labelWidth: number;
    isRecycle: boolean;
    visible: boolean;
}

interface Particle {
    edgeIdx: number;
    progress: number;
    inactive: boolean;
}

function evalCubic(seg: CubicSegment, t: number): Point {
    const u = 1 - t;
    const u2 = u * u;
    const t2 = t * t;
    const u3 = u2 * u;
    const t3 = t2 * t;
    const uu3t = 3 * u2 * t;
    const u3tt = 3 * u * t2;
    return {
        x: u3 * seg.p0.x + uu3t * seg.p1.x + u3tt * seg.p2.x + t3 * seg.p3.x,
        y: u3 * seg.p0.y + uu3t * seg.p1.y + u3tt * seg.p2.y + t3 * seg.p3.y,
    };
}

function estimateSegmentLength(seg: CubicSegment): number {
    let total = 0;
    let prev = seg.p0;
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
        const pt = evalCubic(seg, i / steps);
        total += Math.hypot(pt.x - prev.x, pt.y - prev.y);
        prev = pt;
    }
    return total;
}

function computeEndTangent(seg: CubicSegment): number {
    let dx = seg.p3.x - seg.p2.x;
    let dy = seg.p3.y - seg.p2.y;
    if (Math.hypot(dx, dy) < 1e-4) {
        dx = seg.p3.x - seg.p1.x;
        dy = seg.p3.y - seg.p1.y;
    }
    if (Math.hypot(dx, dy) < 1e-4) {
        dx = seg.p3.x - seg.p0.x;
        dy = seg.p3.y - seg.p0.y;
    }
    return Math.atan2(dy, dx);
}

function buildRoundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
}

export class FlowchartAnimator {
    private canvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;
    private viewport: HTMLElement | null = null;
    private resizeObserver: ResizeObserver | null = null;

    private viewW: number = 0;
    private viewH: number = 0;
    private dpr: number = 1;

    private tx: number = 0;
    private ty: number = 0;
    private scale: number = 1;

    private edges: CachedEdge[] = [];
    private particles: Particle[] = [];
    private highlightedEdges: Set<string> | null = null;

    private active: boolean = false;
    private paused: boolean = false;
    private speed: number = 1;
    private dashPhase: number = 0;
    private rafId: number = 0;
    private lastTime: number = 0;

    constructor() {
        if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
            this.paused = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        }
        if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", () => {
                this.syncLoop();
            });
        }
    }

    public attachCanvas(canvas: HTMLCanvasElement, viewport: HTMLElement): void {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d");
        this.viewport = viewport;
        this.resizeCanvas();

        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
        }
        if (typeof ResizeObserver === "function") {
            this.resizeObserver = new ResizeObserver(() => {
                this.resizeCanvas();
            });
            this.resizeObserver.observe(viewport);
        } else {
            window.addEventListener("resize", () => this.resizeCanvas());
        }
    }

    private resizeCanvas(): void {
        if (!this.canvas || !this.viewport) return;
        const rect = this.viewport.getBoundingClientRect();
        const w = Math.max(0, Math.round(rect.width));
        const h = Math.max(0, Math.round(rect.height));
        const dpr = Math.min(3, window.devicePixelRatio || 1);
        if (w === this.viewW && h === this.viewH && dpr === this.dpr) return;

        this.viewW = w;
        this.viewH = h;
        this.dpr = dpr;
        this.canvas.width = Math.max(1, Math.round(w * dpr));
        this.canvas.height = Math.max(1, Math.round(h * dpr));
        if (this.active) {
            this.renderNow();
        }
        this.syncLoop();
    }

    public isPaused(): boolean {
        return this.paused;
    }

    public getSpeed(): number {
        return this.speed;
    }

    public setCamera(tx: number, ty: number, scale: number): void {
        this.tx = tx;
        this.ty = ty;
        this.scale = scale;
        if (this.active) {
            this.renderNow();
        }
    }

    public setLayout(layout: LayoutResult): void {
        this.edges = [];
        this.particles = [];

        const hasPath2D = typeof Path2D === "function";

        for (const le of layout.edges) {
            if (le.segments.length === 0 || le.totalLength <= 2) continue;

            const segLengths = le.segments.map(estimateSegmentLength);
            const segStarts: number[] = [];
            let acc = 0;
            for (const len of segLengths) {
                segStarts.push(acc);
                acc += len;
            }
            const totalLen = Math.max(acc, 1);

            let minX = Infinity;
            let minY = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            for (const s of le.segments) {
                for (const pt of [s.p0, s.p1, s.p2, s.p3]) {
                    if (pt.x < minX) minX = pt.x;
                    if (pt.y < minY) minY = pt.y;
                    if (pt.x > maxX) maxX = pt.x;
                    if (pt.y > maxY) maxY = pt.y;
                }
            }
            if (le.labelPos) {
                minX = Math.min(minX, le.labelPos.x - 100);
                maxX = Math.max(maxX, le.labelPos.x + 100);
                minY = Math.min(minY, le.labelPos.y - 20);
                maxY = Math.max(maxY, le.labelPos.y + 20);
            }

            let labelText: string | undefined;
            let labelWidth = 0;
            if (le.labelPos && le.edge.label) {
                const raw = le.edge.formattedAmount
                    ? `${le.edge.label}: ${le.edge.formattedAmount} ${le.edge.goodsName}`
                    : le.edge.label;
                labelText = raw.length > 26 ? `${raw.slice(0, 25)}…` : raw;
                labelWidth = labelText.length * 6.4 + 16;
            }

            const lastSeg = le.segments[le.segments.length - 1];
            const path = hasPath2D && le.svgPath ? new Path2D(le.svgPath) : null;
            const edgeIdx = this.edges.length;

            this.edges.push({
                edge: le.edge,
                path,
                segments: le.segments,
                segStarts,
                segLengths,
                totalLength: totalLen,
                minX: minX - 48,
                minY: minY - 48,
                maxX: maxX + 48,
                maxY: maxY + 48,
                endPoint: lastSeg.p3,
                endAngle: computeEndTangent(lastSeg),
                labelPos: le.labelPos,
                labelText,
                labelWidth,
                isRecycle: le.edge.isRecycle,
                visible: true,
            });

            const count = Math.max(1, Math.min(3, Math.round(totalLen / 160)));
            const isInactive = Boolean(le.edge.inactive);
            for (let i = 0; i < count; i++) {
                this.particles.push({
                    edgeIdx,
                    progress: i / count,
                    inactive: isInactive,
                });
            }
        }

        if (this.active) {
            this.renderNow();
        }
        this.syncLoop();
    }

    public setActive(active: boolean): void {
        this.active = active;
        if (active) {
            this.resizeCanvas();
            this.renderNow();
        }
        this.syncLoop();
    }

    public setPaused(paused: boolean): void {
        this.paused = paused;
        this.syncLoop();
    }

    public setSpeed(multiplier: number): void {
        if (Number.isFinite(multiplier) && multiplier > 0) {
            this.speed = multiplier;
        }
    }

    public setHighlightedEdges(edgeIds: Set<string> | null): void {
        this.highlightedEdges = edgeIds;
        if (this.active) {
            this.renderNow();
        }
    }

    private syncLoop(): void {
        const docHidden = typeof document !== "undefined" && document.hidden;
        const shouldRun = this.active && !this.paused && !docHidden && this.edges.length > 0 && this.viewW > 0;
        if (shouldRun && this.rafId === 0) {
            this.lastTime = performance.now();
            this.rafId = window.requestAnimationFrame(this.tick);
        } else if (!shouldRun && this.rafId !== 0) {
            window.cancelAnimationFrame(this.rafId);
            this.rafId = 0;
        }
    }

    private evalEdgePosition(ce: CachedEdge, progress: number): Point {
        const dist = progress * ce.totalLength;
        for (let i = 0; i < ce.segments.length; i++) {
            const start = ce.segStarts[i];
            const len = ce.segLengths[i];
            if (dist <= start + len || i === ce.segments.length - 1) {
                const localT = len > 1e-6 ? Math.max(0, Math.min(1, (dist - start) / len)) : 0;
                return evalCubic(ce.segments[i], localT);
            }
        }
        return ce.segments[0].p0;
    }

    private strokeEdge(ctx: CanvasRenderingContext2D, ce: CachedEdge): void {
        if (ce.path) {
            ctx.stroke(ce.path);
            return;
        }
        ctx.beginPath();
        ctx.moveTo(ce.segments[0].p0.x, ce.segments[0].p0.y);
        for (const s of ce.segments) {
            ctx.bezierCurveTo(s.p1.x, s.p1.y, s.p2.x, s.p2.y, s.p3.x, s.p3.y);
        }
        ctx.stroke();
    }

    public renderNow(): void {
        const ctx = this.ctx;
        if (!ctx || this.viewW <= 0 || this.viewH <= 0) return;

        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        ctx.clearRect(0, 0, this.viewW, this.viewH);
        if (this.edges.length === 0) return;

        const safeScale = Math.max(this.scale, 0.05);
        const margin = 64 / safeScale;
        const visMinX = -this.tx / safeScale - margin;
        const visMinY = -this.ty / safeScale - margin;
        const visMaxX = (this.viewW - this.tx) / safeScale + margin;
        const visMaxY = (this.viewH - this.ty) / safeScale + margin;

        const hasFocus = this.highlightedEdges !== null && this.highlightedEdges.size > 0;

        ctx.save();
        ctx.translate(this.tx, this.ty);
        ctx.scale(this.scale, this.scale);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        // 1. Draw visible wires, animated dashes, arrowheads, and recycle badges
        for (const ce of this.edges) {
            if (ce.maxX < visMinX || ce.minX > visMaxX || ce.maxY < visMinY || ce.minY > visMaxY) {
                ce.visible = false;
                continue;
            }
            ce.visible = true;

            const isHot = hasFocus && this.highlightedEdges!.has(ce.edge.id);
            const alpha = hasFocus
                ? (isHot ? 1 : 0.14)
                : (ce.edge.inactive ? 0.4 : 1);
            const lineWidth = hasFocus && isHot ? 3 : 2.2;
            const color = WIRE_COLORS[ce.edge.kind];
            const inactiveScale = ce.edge.inactive ? 0.35 : 1;

            // Base wire track
            ctx.setLineDash([]);
            ctx.lineDashOffset = 0;
            ctx.globalAlpha = alpha * 0.32;
            ctx.strokeStyle = color;
            ctx.lineWidth = lineWidth;
            this.strokeEdge(ctx, ce);

            // Flowing dash overlay
            ctx.setLineDash(ce.isRecycle ? [6, 6] : [8, 10]);
            ctx.lineDashOffset = -(this.dashPhase * (isHot ? 1.75 : 1) * inactiveScale);
            ctx.globalAlpha = alpha;
            this.strokeEdge(ctx, ce);

            // Arrowhead at target pin dot
            ctx.setLineDash([]);
            ctx.fillStyle = color;
            ctx.save();
            ctx.translate(ce.endPoint.x, ce.endPoint.y);
            ctx.rotate(ce.endAngle);
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(-9, -3.8);
            ctx.lineTo(-9, 3.8);
            ctx.closePath();
            ctx.fill();
            ctx.restore();

            // Recycle badge pill
            if (ce.labelPos && ce.labelText) {
                const bx = ce.labelPos.x - ce.labelWidth / 2;
                const by = ce.labelPos.y - 9;
                ctx.globalAlpha = alpha;
                buildRoundedRectPath(ctx, bx, by, ce.labelWidth, 18, 3);
                ctx.fillStyle = "#24190d";
                ctx.fill();
                ctx.lineWidth = 1;
                ctx.strokeStyle = "#d99b43";
                ctx.stroke();

                ctx.fillStyle = "#f6c978";
                ctx.font = "9px 'Minecraftia', sans-serif";
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";
                ctx.fillText(ce.labelText, ce.labelPos.x, ce.labelPos.y + 0.5);
            }
        }

        // 2. Draw glowing particles on visible wires only
        ctx.setLineDash([]);
        for (const p of this.particles) {
            const ce = this.edges[p.edgeIdx];
            if (!ce || !ce.visible) continue;

            const isHot = hasFocus && this.highlightedEdges!.has(ce.edge.id);
            const pt = this.evalEdgePosition(ce, p.progress);
            const pColor = PARTICLE_COLORS[ce.edge.kind];

            if (hasFocus && !isHot) {
                ctx.globalAlpha = 0.14;
                ctx.fillStyle = pColor;
                ctx.beginPath();
                ctx.arc(pt.x, pt.y, 2.1, 0, Math.PI * 2);
                ctx.fill();
                continue;
            }

            const baseR = isHot ? 4.1 : (p.inactive ? 2.4 : 3.0);
            const baseAlpha = p.inactive ? 0.45 : 0.96;

            // Soft outer halo (zero shadowBlur overhead)
            ctx.globalAlpha = baseAlpha * 0.24;
            ctx.fillStyle = pColor;
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, baseR * 1.85, 0, Math.PI * 2);
            ctx.fill();

            // Crisp bright core
            ctx.globalAlpha = baseAlpha;
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, baseR, 0, Math.PI * 2);
            ctx.fill();
        }

        ctx.restore();
    }

    private tick = (now: number): void => {
        if (!this.active || this.paused || (typeof document !== "undefined" && document.hidden)) {
            this.rafId = 0;
            return;
        }

        const dt = Math.min(0.05, Math.max(0, (now - this.lastTime) / 1000));
        this.lastTime = now;
        const hasFocus = this.highlightedEdges !== null && this.highlightedEdges.size > 0;

        // Wrap at 1800 (LCM of dash periods 18 and 12) so dash offsets remain seamless forever
        this.dashPhase = (this.dashPhase + DASH_SPEED_PX_PER_SEC * this.speed * dt) % 1800;

        for (const p of this.particles) {
            const ce = this.edges[p.edgeIdx];
            if (!ce) continue;
            const isHot = hasFocus && this.highlightedEdges!.has(ce.edge.id);
            const boost = isHot ? 1.75 : 1;
            const inactiveScale = p.inactive ? 0.35 : 1;
            const pxPerSec = BASE_SPEED_PX_PER_SEC * this.speed * boost * inactiveScale;
            p.progress = (p.progress + (pxPerSec * dt) / ce.totalLength) % 1;
        }

        this.renderNow();
        this.rafId = window.requestAnimationFrame(this.tick);
    };
}
