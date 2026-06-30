import * as log from 'loglevel';
import Vector from '../vector';
import PolygonUtil from './polygon_util';

export interface LotParams {
    lotSize: number;
    roadSetback: number;
    lotGap: number;
    alleyWidth: number;
    deepLots: boolean;
    maxLotDepth: number;
}

interface RoadSegment {
    a: Vector;
    b: Vector;
    clearSq: number;
}

export default class LotGenerator {
    private _lots: Vector[][] = [];
    private roadSegments: RoadSegment[] = [];

    // Wide roads (main + coastline, drawn at mainWidth=5 => visual half-width incl. outline ≈ 2.75).
    // Clearance only needs to exceed that by a small margin; larger values reject legitimate
    // frontage lots (which sit ~4 units from their own road centreline) and leave empty strips.
    private static readonly WIDE_ROAD_CLEAR = 3.5;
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

        for (const block of blocks) {
            if (block.length < 3) continue;
            try {
                this.fillBlock(block);
            } catch (e) {
                log.error('LotGenerator: fillBlock error', e);
            }
        }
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

    // Real blocks (bounded by minor roads, dsep≈20) are well under this. The planar graph's
    // outer face is the whole map and would otherwise get a ring of lots around the map edge.
    private static readonly MAX_BLOCK_AREA = 100000;

    private fillBlock(block: Vector[]): boolean {
        const s = this.params.lotSize;
        const area = PolygonUtil.calcPolygonArea(block);
        if (area < s * s) return false;
        if (area > LotGenerator.MAX_BLOCK_AREA) {
            // Only the planar graph's outer (whole-map) face should ever be this large.
            return false;
        }

        // Perimeter ring only: every lot faces a real road. Block interiors are left as
        // backyard (real blocks don't pack the centre with road-less lots).
        const placed = this.placeRingLots(block, []);

        // Fallback: irregular/slanted blocks can reject every edge's axis-aligned lot even
        // when a square fits. Drop in a single centre lot so the block isn't left bare.
        if (placed.length === 0) {
            const centre = this.placeCentreLot(block);
            if (centre) placed.push(centre);
        }

        this._lots.push(...placed);
        return placed.length > 0;
    }

    // Try a square centred on the block, tested against each edge's orientation.
    private placeCentreLot(block: Vector[]): Vector[] | null {
        const s = this.params.lotSize;
        const half = s / 2;
        const c = PolygonUtil.averagePoint(block);

        for (let i = 0; i < block.length; i++) {
            const diff = block[(i + 1) % block.length].clone().sub(block[i]);
            const len = diff.length();
            if (len < 1e-6) continue;
            const along = diff.multiplyScalar(1 / len);
            const normal = new Vector(-along.y, along.x);
            const lot = [
                c.clone().sub(along.clone().multiplyScalar(half)).sub(normal.clone().multiplyScalar(half)),
                c.clone().add(along.clone().multiplyScalar(half)).sub(normal.clone().multiplyScalar(half)),
                c.clone().add(along.clone().multiplyScalar(half)).add(normal.clone().multiplyScalar(half)),
                c.clone().sub(along.clone().multiplyScalar(half)).add(normal.clone().multiplyScalar(half)),
            ];
            // Only guard wide roads here: being inside the (already road-shrunk) block
            // guarantees narrow-road clearance, so the full check would needlessly reject
            // valid lots in small blocks.
            if (this.allCornersInside(lot, block) && !this.tooCloseToWideRoads(lot)) {
                return lot;
            }
        }
        return null;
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

            // Which perpendicular points into the block (probe a point just inside the edge)
            const inward = this.findInwardNormal(a, b, ln, rn, block);
            if (!inward) continue;

            const positions = this.computePositions(edgeLen, s, gap);

            // Adaptive setback: use the configured setback first (normal blocks + coast
            // frontage unchanged), and only fall back to shallower front yards if nothing fits.
            // Small/irregular blocks then get lots instead of being left empty.
            for (const sb of this.setbackCandidates()) {
                const edgeLots: Vector[][] = [];
                for (const t of positions) {
                    const blockers = existingLots.concat(placed, edgeLots);
                    const lot = this.params.deepLots
                        ? this.makeDeepLot(a, along, s, sb, t, inward, block, blockers)
                        : this.makeLot(a, along, s, sb, t, inward);
                    if (!lot) continue;
                    if (!this.allCornersInside(lot, block)) continue;
                    if (this.tooCloseToRoads(lot)) continue;
                    if (this.overlapsAny(lot, existingLots) || this.overlapsAny(lot, placed) || this.overlapsAny(lot, edgeLots)) continue;
                    edgeLots.push(lot);
                }
                if (edgeLots.length > 0) {
                    placed.push(...edgeLots);
                    break;
                }
            }
        }

        return placed;
    }

    // Front-yard depths to try, deepest first. Floor of 0.5 keeps the lot front clear of
    // a shrunk block edge's own road; deeper values are preferred when the block can fit them.
    private setbackCandidates(): number[] {
        const base = Math.max(0.5, this.params.roadSetback);
        const out = [base];
        if (base > 1) out.push(1);
        if (base > 0.5) out.push(0.5);
        return out;
    }

    // Probe a point 1 unit inward from the edge midpoint; whichever normal lands inside wins.
    // More robust on small blocks than building a full test-lot.
    private findInwardNormal(a: Vector, b: Vector, ln: Vector, rn: Vector, block: Vector[]): Vector | null {
        const mid = a.clone().add(b).multiplyScalar(0.5);
        if (PolygonUtil.insidePolygon(mid.clone().add(ln), block)) return ln;
        if (PolygonUtil.insidePolygon(mid.clone().add(rn), block)) return rn;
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

    // Like tooCloseToRoads but ignores narrow roads — used by the centre-lot fallback,
    // where being inside the road-shrunk block already guarantees narrow-road clearance.
    private tooCloseToWideRoads(lot: Vector[]): boolean {
        if (this.roadSegments.length === 0) return false;
        const wideSq = LotGenerator.WIDE_ROAD_CLEAR ** 2;
        const c = PolygonUtil.averagePoint(lot);
        const reachSq = (LotGenerator.LOT_REACH + LotGenerator.WIDE_ROAD_CLEAR) ** 2;
        for (const seg of this.roadSegments) {
            if (seg.clearSq < wideSq) continue; // narrow road — skip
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
        return this.makeRect(edgeStart, along, s, setback, t, normal, s);
    }

    // Rectangle of given frontage width and inward depth.
    private makeRect(edgeStart: Vector, along: Vector, width: number, setback: number, t: number, normal: Vector, depth: number): Vector[] {
        const origin = edgeStart.clone()
            .add(along.clone().multiplyScalar(t))
            .add(normal.clone().multiplyScalar(setback));
        return [
            origin.clone(),
            origin.clone().add(along.clone().multiplyScalar(width)),
            origin.clone().add(along.clone().multiplyScalar(width)).add(normal.clone().multiplyScalar(depth)),
            origin.clone().add(normal.clone().multiplyScalar(depth)),
        ];
    }

    // Deep lot: frontage width = lotSize, depth extends inward toward the block centre
    // (capped at half the distance to the opposite boundary so opposing rows meet in the
    // middle, and at maxLotDepth). Shrinks depth until it fits inside the block and clears
    // already-placed lots. Returns null if not even a minimal-depth lot fits.
    private makeDeepLot(
        edgeStart: Vector, along: Vector, s: number, setback: number, t: number,
        inward: Vector, block: Vector[], blockers: Vector[][]
    ): Vector[] | null {
        const frontCentre = edgeStart.clone()
            .add(along.clone().multiplyScalar(t + s / 2))
            .add(inward.clone().multiplyScalar(setback));
        const toOpposite = this.rayDepth(frontCentre, inward, block);
        const cap = Math.min(this.params.maxLotDepth, toOpposite * 0.5);

        for (let depth = cap; depth >= s; depth -= 1) {
            const lot = this.makeRect(edgeStart, along, s, setback, t, inward, depth);
            if (!this.allCornersInside(lot, block)) continue;
            if (this.overlapsAny(lot, blockers)) continue;
            return lot;
        }
        return null;
    }

    // Distance from a point inward along the normal until it leaves the block.
    private rayDepth(from: Vector, normal: Vector, block: Vector[]): number {
        const step = 1;
        const maxMarch = 300;
        let d = 0;
        while (d < maxMarch) {
            if (!PolygonUtil.insidePolygon(from.clone().add(normal.clone().multiplyScalar(d + step)), block)) break;
            d += step;
        }
        return d;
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
