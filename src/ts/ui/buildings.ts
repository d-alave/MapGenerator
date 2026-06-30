import * as log from 'loglevel';
import DomainController from './domain_controller';
import TensorField from '../impl/tensor_field';
import Graph from '../impl/graph';
import Vector from '../vector';
import PolygonFinder from '../impl/polygon_finder';
import {PolygonParams} from '../impl/polygon_finder';
import LotGenerator from '../impl/lot_generator';
import {LotParams} from '../impl/lot_generator';
import Util from '../util';


export interface BuildingModel {
    height: number;
    lotWorld: Vector[]; // In world space
    lotScreen: Vector[]; // In screen space
    roof: Vector[]; // In screen space
    sides: Vector[][]; // In screen space
}

/**
 * Pseudo 3D buildings
 */
class BuildingModels {
    private domainController = DomainController.getInstance();
    private _buildingModels: BuildingModel[] = [];

    constructor(lots: Vector[][]) {  // Lots in world space
        for (const lot of lots) {
            this._buildingModels.push({
                height: Util.randomRange(20) + 20,
                lotWorld: lot,
                lotScreen: [],
                roof: [],
                sides: []
            });
        }
        this._buildingModels.sort((a, b) => a.height - b.height);
    }

    get buildingModels(): BuildingModel[] {
        return this._buildingModels;
    }

    /**
     * Recalculated when the camera moves
     */
    setBuildingProjections(): void {
        const d = 1000 / this.domainController.zoom;
        const cameraPos = this.domainController.getCameraPosition();
        for (const b of this._buildingModels) {
            b.lotScreen = b.lotWorld.map(v => this.domainController.worldToScreen(v.clone()));
            b.roof = b.lotScreen.map(v => this.heightVectorToScreen(v, b.height, d, cameraPos));
            b.sides = this.getBuildingSides(b);
        }
    }

    private heightVectorToScreen(v: Vector, h: number, d: number, camera: Vector): Vector {
        const scale = (d / (d - h)); // 0.1
        if (this.domainController.orthographic) {
            const diff = this.domainController.cameraDirection.multiplyScalar(-h * scale);
            return v.clone().add(diff);
        } else {
            return v.clone().sub(camera).multiplyScalar(scale).add(camera);
        }
    }

    /**
     * Get sides of buildings by joining corresponding edges between the roof and ground
     */
    private getBuildingSides(b: BuildingModel): Vector[][] {
        const polygons: Vector[][] = [];
        for (let i = 0; i < b.lotScreen.length; i++) {
            const next = (i + 1) % b.lotScreen.length;
            polygons.push([b.lotScreen[i], b.lotScreen[next], b.roof[next], b.roof[i]]);
        }
        return polygons;
    }
}

/**
 * Finds building lots and optionally pseudo3D buildings
 */
export default class Buildings {
    private polygonFinder: PolygonFinder;
    private lotGenerator: LotGenerator;
    private allStreamlines: Vector[][] = [];
    private mainRoadStreamlines: Vector[][] = [];
    private domainController = DomainController.getInstance();
    private preGenerateCallback: () => any = () => {};
    private postGenerateCallback: () => any = () => {};
    private _models: BuildingModels = new BuildingModels([]);
    private _blocks: Vector[][] = [];

    private buildingParams: PolygonParams = {
        maxLength: 120,  // large/curved blocks accumulate many perimeter vertices; outer map face is caught by LotGenerator's area guard
        minArea: 50,
        shrinkSpacing: 2,
        chanceNoDivide: 0,
    };

    private lotParams: LotParams = {
        lotSize: 6,
        roadSetback: 2,
        lotGap: 0,
        alleyWidth: 4,
        deepLots: false,
        maxLotDepth: 24,
    };

    constructor(private tensorField: TensorField,
                folder: dat.GUI,
                private redraw: () => void,
                private dstep: number,
                private _animate: boolean) {
        folder.add({'AddBuildings': () => this.generate(this._animate)}, 'AddBuildings');
        folder.add(this.buildingParams, 'minArea');
        folder.add(this.buildingParams, 'shrinkSpacing');

        const lotFolder = folder.addFolder('Lots');
        lotFolder.add(this.lotParams, 'lotSize', 2, 20).name('Lot Size');
        lotFolder.add(this.lotParams, 'roadSetback', 0, 8).name('Setback');
        lotFolder.add(this.lotParams, 'lotGap', 0, 4).name('Gap').step(0.5);
        lotFolder.add(this.lotParams, 'alleyWidth', 2, 10).name('Alley Width');
        lotFolder.add(this.lotParams, 'deepLots').name('Deep Lots');
        lotFolder.add(this.lotParams, 'maxLotDepth', 6, 60).name('Max Lot Depth');

        this.polygonFinder = new PolygonFinder([], this.buildingParams, this.tensorField);
        this.lotGenerator = new LotGenerator(this.lotParams);
    }

    set animate(v: boolean) {
        this._animate = v;
    }

    get lots(): Vector[][] {
        return this.lotGenerator.lots.map(p => p.map(v => this.domainController.worldToScreen(v.clone())));
    }

    /**
     * Only used when creating the 3D model to 'fake' the roads
     */
    getBlocks(): Promise<Vector[][]> {
        const g = new Graph(this.allStreamlines, this.dstep, true);
        const blockParams = Object.assign({}, this.buildingParams);
        blockParams.shrinkSpacing = blockParams.shrinkSpacing/2;
        const polygonFinder = new PolygonFinder(g.nodes, blockParams, this.tensorField);
        polygonFinder.findPolygons();
        return polygonFinder.shrink(false).then(() => polygonFinder.polygons.map(p => p.map(v => this.domainController.worldToScreen(v.clone()))));
    }

    get models(): BuildingModel[] {
        this._models.setBuildingProjections();
        return this._models.buildingModels;
    }

    setAllStreamlines(s: Vector[][]): void {
        this.allStreamlines = s;
    }

    setMainRoadStreamlines(s: Vector[][]): void {
        this.mainRoadStreamlines = s;
    }

    reset(): void {
        this.polygonFinder.reset();
        this.lotGenerator.reset();
        this._models = new BuildingModels([]);
    }

    update(): boolean {
        return this.polygonFinder.update();
    }

    /**
     * Finds blocks, shrinks them, then subdivides into frontage-strip lots
     */
    async generate(animate: boolean): Promise<void> {
        this.preGenerateCallback();
        this._models = new BuildingModels([]);
        this.lotGenerator.reset();
        // deleteDangling=false: the in-construction recursive deletion corrupts adjacency and
        // makes the polygon walk abandon large faces. PolygonFinder.pruneDeadEnds handles stubs cleanly.
        const g = new Graph(this.allStreamlines, this.dstep, false);

        this.polygonFinder = new PolygonFinder(g.nodes, this.buildingParams, this.tensorField);
        this.polygonFinder.findPolygons();
        await this.polygonFinder.shrink(animate);

        // Subdivide shrunk blocks into fixed-size square lots
        const shrunkBlocks = this.polygonFinder.polygons;
        this.lotGenerator.subdivide(shrunkBlocks, this.allStreamlines, this.mainRoadStreamlines, this.buildingParams.shrinkSpacing);

        this.redraw();
        this._models = new BuildingModels(this.lotGenerator.lots);

        this.postGenerateCallback();
    }

    setPreGenerateCallback(callback: () => any): void {
        this.preGenerateCallback = callback;
    }

    setPostGenerateCallback(callback: () => any): void {
        this.postGenerateCallback = callback;
    }
}