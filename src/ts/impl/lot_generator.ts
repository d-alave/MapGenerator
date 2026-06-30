import * as log from 'loglevel';
import Vector from '../vector';
import PolygonUtil from './polygon_util';

export interface LotParams {
    lotSize: number;
    roadSetback: number;
    lotGap: number;
    alleyWidth: number;
}

interface RoadSegment {
    a: Vector;
    b: Vector;
    clearSq: number;
}

export default class LotGenerator {
    private _lots: Vector[][] = [];
    private roadSegments: RoadSegment[] = [];

    // Wide roads (main + coastline, drawn at mainWidth=5) need generous clearance.
    private static readonly WIDE_ROAD_CLEAR = 6;
    // Narrow roads (minor hw≈1, major hw≈2) — small clearance, only rejects curve bulge.
    // Normal frontage lots sit ~4 units from their own road centreline, so they pass.
    private static readonly NARROW_ROAD_CLEAR = 2.5;
    // Beyond this distance from a lot's centre, a road segment can't touch the lot.
    private static readonly LOT_REACH = 6;

    constructor(public params: LotParams) {}

    get lots(): Vector[][] { return this._lots; }
    reset(): void { this._lots = []; }

    subdivide(blocks: Vector[][], allStreamlines: Vector[][], mainRoadStreamlines: Vector[][], _shrinkSpacing: number): void {
        this._lots = [];
        this.buildRoadSegments(allStreamlines ?? [], mainRoadStreamlines ?? []);

        let empty = 0;
        for (const block of blocks) {
            if (block.length < 3) continue;
            try {
                if (!this.fillBlock(block)) empty++;
            } catch (e) {
                log.error('LotGenerator: fillBlock error', e);
            }
        }
        log.warn(`LotGenerator: ${empty}/${blocks.length} blocks produced no lots`);
    }

    private buildRoadSegments(allStreamlines: Vector[][], wideStreamlines: Vector[][]): void {
        this.roadSegments = [];
        const narrowSq = LotGenerator.NARROW_ROAD_CLEAR ** 2;
        const wideSq = LotGenerator.WIDE_ROAD_CLEAR ** 2;
        for (const sl of allStreamlines) {
            for (let i = 0; i < sl.length - 1; i++) {
                this.roadSegments.push({a: sl[i], b: sl[i + 1], clearSq: narrowSq});
            }
        }
        for (const sl of wideStreamlines) {
            for (let i = 0; i < sl.length - 1; i++) {
                this.roadSegments.push({a: sl[i], b: sl[i + 1], clearSq: wideSq});
            }
        }
    }

    // -------------------------------------------------------------------------
    // Fill strategy
    // -------------------------------------------------------------------------

    private fillBlock(block: Vector[]): boolean {
        const s = this.params.lotSize;
        if (PolygonUtil.calcPolygonArea(block) < s * s) return false;

        const allPlaced: Vector[][] = [];

        // Outer ring: lots facing the block perimeter (= real roads)
        const outer = this.placeRingLots(block, allPlaced);
        allPlaced.push(...outer);

        // Interior: shrink by one strip depth to find leftover space
        const stripDepth = s + this.params.roadSetback;
        const interior = PolygonUtil.resizeGeometry(block, -stripDepth, true);
        if (interior.length >= 3 && PolygonUtil.calcPolygonArea(interior) >= s * s) {
            this.fillInteriorWithAlley(interior, allPlaced, 0);
        }

        this._lots.push(...allPlaced);
        return allPlaced.length > 0;
    }

    // Split the interior polygon down the middle, fill each half.
    // The gap between the two halves' inward-facing lots is the implicit alley.
    private fillInteriorWithAlley(poly: Vector[], allPlaced: Vector[][], depth: number): void {
        // One split level only: outer ring + two interior rows facing a shared alley gap.
        // Deeper recursion buries lots with no plausible access.
        if (depth > 0) return;
        const s = this.params.lotSize;

        const halves = this.splitAtCentroid(poly);
        if (!halves) return;

        for (const half of halves) {
            if (half.length < 3 || PolygonUtil.calcPolygonArea(half) < s * s) continue;

            // Lots from all edges of this half — the cut edge faces the alley
            const halfLots = this.placeRingLots(half, allPlaced);
            allPlaced.push(...halfLots);

            // Recurse into the interior of this half
            const stripDepth = s + this.params.roadSetback;
            const inner = PolygonUtil.resizeGeometry(half, -stripDepth, true);
            if (inner.length >= 3 && PolygonUtil.calcPolygonArea(inner) >= s * s) {
                this.fillInteriorWithAlley(inner, allPlaced, depth + 1);
            }
        }
    }

    // Splits a polygon at its bounding-box centroid, cutting along the longer axis.
    // Wide polygon → horizontal cut (top + bottom halves).
    // Tall polygon → vertical cut (left + right halves).
    private splitAtCentroid(poly: Vector[]): [Vector[], Vector[]] | null {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const v of poly) {
            if (v.x < minX) minX = v.x;
            if (v.x > maxX) maxX = v.x;
            if (v.y < minY) minY = v.y;
            if (v.y > maxY) maxY = v.y;
        }
        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;
        const ext = Math.max(maxX - minX, maxY - minY) + 100;

        // Cut perpendicular to the shorter axis (= along the longer axis)
        let p1: Vector, p2: Vector;
        if ((maxX - minX) >= (maxY - minY)) {
            // Wide: horizontal cut at y = cy
            p1 = new Vector(minX - ext, cy);
            p2 = new Vector(maxX + ext, cy);
        } else {
            // Tall: vertical cut at x = cx
            p1 = new Vector(cx, minY - ext);
            p2 = new Vector(cx, maxY + ext);
        }

        return PolygonUtil.splitPolygon(poly, p1, p2);
    }

    // -------------------------------------------------------------------------
    // Lot placement along one ring
    // -------------------------------------------------------------------------

    private placeRingLots(block: Vector[], existingLots: Vector[][]): Vector[][] {
        const s = this.params.lotSize;
        const gap = this.params.lotGap;
        const placed: Vector[][] = [];

        for (let i = 0; i < block.length; i++) {
            const a = block[i];
            const b = block[(i + 1) % block.length];
            const diff = b.clone().sub(a);
            const edgeLen = diff.length();
            if (edgeLen < s) continue;

            const along = diff.clone().multiplyScalar(1 / edgeLen);
            const ln = new Vector(-along.y, along.x);
            const rn = new Vector(along.y, -along.x);

            // Determine inward normal once for the whole edge (test at midpoint)
            const inward = this.findInwardNormal(a, along, s, edgeLen, ln, rn, block);
            if (!inward) continue;

            const setback = Math.max(0.01, this.params.roadSetback);

            for (const t of this.computePositions(edgeLen, s, gap)) {
                const lot = this.makeLot(a, along, s, setback, t, inward);
                if (!this.allCornersInside(lot, block)) continue;
                if (this.tooCloseToRoads(lot)) continue;
                if (this.overlapsAny(lot, existingLots) || this.overlapsAny(lot, placed)) continue;
                placed.push(lot);
            }
        }

        return placed;
    }

    // Test at edge midpoint — more robust than t=0 near acute corners
    private findInwardNormal(
        edgeStart: Vector, along: Vector, s: number, edgeLen: number,
        ln: Vector, rn: Vector, block: Vector[]
    ): Vector | null {
        const testT = Math.max(0, edgeLen / 2 - s / 2);
        const setback = this.params.roadSetback;
        if (this.allCornersInside(this.makeLot(edgeStart, along, s, setback, testT, ln), block)) return ln;
        if (this.allCornersInside(this.makeLot(edgeStart, along, s, setback, testT, rn), block)) return rn;
        return null;
    }

    private computePositions(edgeLen: number, s: number, gap: number): number[] {
        if (gap < 0.01) {
            const N = Math.floor(edgeLen / s);
            return N < 1 ? [] : Array.from({length: N}, (_, j) => j * s);
        }
        let N = Math.floor((edgeLen + gap) / (s + gap));
        if (N < 1) return [];
        while (N > 1 && (edgeLen - N * s) / (N - 1) < gap) N--;
        if (N < 1) return [];
        const actualGap = N > 1 ? (edgeLen - N * s) / (N - 1) : 0;
        const start = (edgeLen - (N * s + (N - 1) * actualGap)) / 2;
        return Array.from({length: N}, (_, j) => start + j * (s + actualGap));
    }

    // -------------------------------------------------------------------------
    // Road clearance
    // -------------------------------------------------------------------------

    // Rejects any lot whose corners land inside a road's visual footprint.
    // Catches both the wide-road overlap and the curve-bulge overlap on irregular blocks
    // (where a curving road bulges past the straight block-edge chord).
    private tooCloseToRoads(lot: Vector[]): boolean {
        if (this.roadSegments.length === 0) return false;
        const c = PolygonUtil.averagePoint(lot);
        const reachSq = (LotGenerator.LOT_REACH + LotGenerator.WIDE_ROAD_CLEAR) ** 2;
        for (const seg of this.roadSegments) {
            // Coarse early-out: if the segment is far from the lot centre, skip the corner checks
            if (this.ptSegDistSq(c, seg.a, seg.b) > reachSq) continue;
            for (const corner of lot) {
                if (this.ptSegDistSq(corner, seg.a, seg.b) < seg.clearSq) return true;
            }
        }
        return false;
    }

    // -------------------------------------------------------------------------
    // Geometry helpers
    // -------------------------------------------------------------------------

    private makeLot(edgeStart: Vector, along: Vector, s: number, setback: number, t: number, normal: Vector): Vector[] {
        const origin = edgeStart.clone()
            .add(along.clone().multiplyScalar(t))
            .add(normal.clone().multiplyScalar(setback));
        return [
            origin.clone(),
            origin.clone().add(along.clone().multiplyScalar(s)),
            origin.clone().add(along.clone().multiplyScalar(s)).add(normal.clone().multiplyScalar(s)),
            origin.clone().add(normal.clone().multiplyScalar(s)),
        ];
    }

    private allCornersInside(lot: Vector[], block: Vector[]): boolean {
        for (const v of lot) {
            if (!PolygonUtil.insidePolygon(v, block)) return false;
        }
        return true;
    }

    private overlapsAny(lot: Vector[], others: Vector[][]): boolean {
        // Shrink toward centroid so lots that merely share an edge (gap=0 packing)
        // are not counted as overlapping — only genuine interior overlap is rejected.
        const shrunk = this.shrinkForTest(lot);
        return others.some(p => this.polysIntersect(shrunk, this.shrinkForTest(p)));
    }

    private static readonly OVERLAP_EPSILON = 0.2;

    private shrinkForTest(poly: Vector[]): Vector[] {
        const c = PolygonUtil.averagePoint(poly);
        const e = LotGenerator.OVERLAP_EPSILON;
        return poly.map(v => {
            const dir = c.clone().sub(v);
            const len = dir.length();
            if (len < 1e-6) return v.clone();
            return v.clone().add(dir.multiplyScalar(e / len));
        });
    }

    private polysIntersect(a: Vector[], b: Vector[]): boolean {
        for (let i = 0; i < a.length; i++) {
            const a1 = a[i], a2 = a[(i + 1) % a.length];
            for (let j = 0; j < b.length; j++) {
                const b1 = b[j], b2 = b[(j + 1) % b.length];
                if (this.segmentsIntersect(a1, a2, b1, b2)) return true;
            }
        }
        return false;
    }

    private segmentsIntersect(p1: Vector, p2: Vector, p3: Vector, p4: Vector): boolean {
        const d1 = this.orientation(p3, p4, p1);
        const d2 = this.orientation(p3, p4, p2);
        const d3 = this.orientation(p1, p2, p3);
        const d4 = this.orientation(p1, p2, p4);
        if (d1 !== d2 && d3 !== d4) return true;
        if (d1 === 0 && this.onSegment(p3, p1, p4)) return true;
        if (d2 === 0 && this.onSegment(p3, p2, p4)) return true;
        if (d3 === 0 && this.onSegment(p1, p3, p2)) return true;
        if (d4 === 0 && this.onSegment(p1, p4, p2)) return true;
        return false;
    }

    private orientation(a: Vector, b: Vector, c: Vector): number {
        const val = (b.y - a.y) * (c.x - b.x) - (b.x - a.x) * (c.y - b.y);
        if (Math.abs(val) < 1e-10) return 0;
        return val > 0 ? 1 : -1;
    }

    private onSegment(a: Vector, b: Vector, c: Vector): boolean {
        return Math.min(a.x, c.x) <= b.x && b.x <= Math.max(a.x, c.x) &&
               Math.min(a.y, c.y) <= b.y && b.y <= Math.max(a.y, c.y);
    }

    private ptSegDistSq(p: Vector, a: Vector, b: Vector): number {
        const ab = b.clone().sub(a);
        const ap = p.clone().sub(a);
        const lenSq = ab.dot(ab);
        if (lenSq === 0) return ap.dot(ap);
        const t = Math.max(0, Math.min(1, ap.dot(ab) / lenSq));
        const proj = a.clone().add(ab.clone().multiplyScalar(t));
        return p.distanceToSquared(proj);
    }
}
