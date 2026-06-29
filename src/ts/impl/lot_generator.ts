import * as log from 'loglevel';
import Vector from '../vector';
import PolygonUtil from './polygon_util';
import Util from '../util';

export interface LotParams {
    lotSize: number;
    roadSetback: number;
    lotGap: number;
    alleyWidth: number;
}

export default class LotGenerator {
    private _lots: Vector[][] = [];

    constructor(public params: LotParams) {}

    get lots(): Vector[][] { return this._lots; }
    reset(): void { this._lots = []; }

    subdivide(blocks: Vector[][], _allStreamlines: Vector[][], _shrinkSpacing: number): void {
        this._lots = [];
        let skipped = 0;
        for (const block of blocks) {
            if (block.length < 3) { skipped++; continue; }
            try {
                this.fillBlock(block);
            } catch (e) {
                log.error('LotGenerator: fillBlock error', e);
            }
        }
        log.info('LotGenerator: blocks=' + blocks.length + ' skipped=' + skipped + ' lots=' + this._lots.length);
    }

    private fillBlock(block: Vector[]): void {
        const s = this.params.lotSize;
        const gap = this.params.lotGap;
        const setback = Math.max(0.01, this.params.roadSetback);

        const area = PolygonUtil.calcPolygonArea(block);
        if (area < s * s) return;

        const sa = this.signedArea(block);
        const blockCCW = sa > 0 ? block.slice() : block.slice().reverse();

        const startIdx = Math.floor(Util.randomRange(blockCCW.length));
        const n = blockCCW.length;
        const vertices = [...blockCCW.slice(startIdx % n), ...blockCCW.slice(0, startIdx % n)];

        const placed: Vector[][] = [];
        let tested = 0;
        let rejected = 0;
        let edgeCount = 0;

        for (let i = 0; i < vertices.length; i++) {
            const a = vertices[i];
            const b = vertices[(i + 1) % vertices.length];
            const diff = b.clone().sub(a);
            const edgeLen = diff.length();
            if (edgeLen < s) continue;
            edgeCount++;

            const along = diff.clone().multiplyScalar(1 / edgeLen);
            const inward = new Vector(-along.y, along.x);

            let t = 0;
            while (t + s <= edgeLen) {
                const edgePoint = a.clone().add(along.clone().multiplyScalar(t));
                const origin = edgePoint.clone().add(inward.clone().multiplyScalar(setback));

                const c0 = origin.clone();
                const c1 = origin.clone().add(along.clone().multiplyScalar(s));
                const c2 = c1.clone().add(inward.clone().multiplyScalar(s));
                const c3 = origin.clone().add(inward.clone().multiplyScalar(s));
                const lot = [c0, c1, c2, c3];

                tested++;
                if (lot.every(v => PolygonUtil.insidePolygon(v, blockCCW)) &&
                    !this.overlapsAny(lot, placed)) {
                    placed.push(lot);
                } else {
                    rejected++;
                }
                t += s + gap;
            }
        }

        if (tested > 0 && placed.length === 0) {
            log.info('Block: area=' + area.toFixed(1) + ' edges=' + edgeCount + ' tested=' + tested + ' rejected=' + rejected + ' placed=0');
        }
        this._lots.push(...placed);
    }

    private signedArea(polygon: Vector[]): number {
        let area = 0;
        for (let i = 0; i < polygon.length; i++) {
            const a = polygon[i];
            const b = polygon[(i + 1) % polygon.length];
            area += a.x * b.y - b.x * a.y;
        }
        return area;
    }

    private overlapsAny(lot: Vector[], placed: Vector[][]): boolean {
        const [lMinX, lMaxX, lMinY, lMaxY] = this.aabb(lot);
        const m = this.params.lotGap * 0.4;
        for (const p of placed) {
            const [pMinX, pMaxX, pMinY, pMaxY] = this.aabb(p);
            if (lMinX < pMaxX - m && lMaxX > pMinX + m &&
                lMinY < pMaxY - m && lMaxY > pMinY + m) return true;
        }
        return false;
    }

    private aabb(poly: Vector[]): [number, number, number, number] {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const v of poly) {
            if (v.x < minX) minX = v.x; if (v.x > maxX) maxX = v.x;
            if (v.y < minY) minY = v.y; if (v.y > maxY) maxY = v.y;
        }
        return [minX, maxX, minY, maxY];
    }
}
