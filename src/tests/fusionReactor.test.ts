import { Repository, Item, Recipe } from '../repository';
import { PageModel, RecipeModel } from '../page';
import { SolvePage } from '../solver';
import { BuildMachineFromCrafter } from '../machines';
import { DataMode, hasData, setupRepository } from './setup';
import {
    TIER_IV,
    TIER_LUV,
    TIER_ZPM,
    TIER_UV,
    TIER_UEV,
    getFusionTierByStartupCost,
} from '../utils';

const MK1_ID = 'i:gtceu:luv_fusion_reactor:0';
const MK2_ID = 'i:gtceu:zpm_fusion_reactor:0';
const MK3_ID = 'i:gtceu:uv_fusion_reactor:0';
const HELICAL_ID = 'i:gtceu:helical_fusion_reactor:0';

const ARGON_PLASMA_ID = 'r:gtceu:fusion_reactor/carbon_and_magnesium_to_argon_plasma';
const HELIUM_QUADIUM_ID = 'r:gtceu:fusion_reactor/helium_plasma_quadium';
const PLUTONIUM_239_ID = 'r:gtceu:fusion_reactor/xenon_and_zinc_to_plutonium_239_plasma';
const EXOTIC_PARTICLE_ID = 'r:gtceu:fusion_reactor/exotic_particle_activation';
const HYPERDEGENERATE_ID = 'r:gtceu:fusion_reactor/hyperdegenerate_activation';
const IRON_PLASMA_ID = 'r:gtceu:fusion_reactor/silicon_and_magnesium_to_iron_plasma';
const NEUTRONIUM_ID = 'r:gtceu:fusion_reactor/neutronium_buffed';

function solveFusion(
    recipeId: string,
    opts: { crafter?: string; voltageTier?: number; choices?: { [key: string]: number } } = {},
): RecipeModel {
    const page = new PageModel({
        name: 'Test',
        products: [],
        rootGroup: {
            type: 'recipe_group',
            links: {},
            elements: [{
                type: 'recipe',
                recipeId,
                voltageTier: opts.voltageTier ?? TIER_IV,
                fixedCrafterCount: 1,
                crafter: opts.crafter,
                choices: opts.choices ?? {},
            }],
        },
    });
    SolvePage(page);
    return page.rootGroup.elements[0] as RecipeModel;
}

function euPerTick(model: RecipeModel): number {
    const voltage = model.recipe!.gtRecipe.voltage;
    return voltage * model.overclockFactor * model.powerFactor;
}

function allRecipes(): Recipe[] {
    const repo: any = Repository.current;
    return Array.from(repo.recipes as Int32Array).map((ptr: number) => repo.GetObject(ptr, Recipe));
}

describe('getFusionTierByStartupCost', () => {
    it('uses inclusive Monifactory thresholds up to Helical (2.56G EU)', () => {
        expect(getFusionTierByStartupCost(160_000_000)).toBe(1);
        expect(getFusionTierByStartupCost(160_000_001)).toBe(2);
        expect(getFusionTierByStartupCost(320_000_000)).toBe(2);
        expect(getFusionTierByStartupCost(320_000_001)).toBe(3);
        expect(getFusionTierByStartupCost(640_000_000)).toBe(3);
        expect(getFusionTierByStartupCost(640_000_001)).toBe(4);
        expect(getFusionTierByStartupCost(2_560_000_000)).toBe(4);
        expect(() => getFusionTierByStartupCost(2_560_000_001)).toThrow(RangeError);
    });
});

const modes: DataMode[] = hasData('hard') ? ['normal', 'hard'] : ['normal'];
if (!hasData('hard'))
    describe.skip('Fusion Reactor (hard): data/data-hard.bin missing', () => { it('skipped', () => {}); });

describe.each(modes)('Fusion Reactor (%s)', (mode) => {
    beforeAll(async () => {
        await setupRepository(mode);
    });

    it('orders Fusion Reactor multiblocks by energy storage tier (MK I -> MK II -> MK III -> Helical)', () => {
        const argon = Repository.current.GetById<Recipe>(ARGON_PLASMA_ID)!;
        expect(argon.recipeType.multiblocks.map(m => m.id)).toEqual([
            MK1_ID,
            MK2_ID,
            MK3_ID,
            HELICAL_ID,
        ]);
    });

    it('matches every Fusion Reactor recipe with at least one valid reactor', () => {
        const fusionRecipes = allRecipes().filter(r => r.recipeType.name === 'Fusion Reactor');
        expect(fusionRecipes.length).toBeGreaterThan(50);
        for (const recipe of fusionRecipes) {
            const validCrafters = recipe.recipeType.multiblocks.filter(crafter => {
                const machine = BuildMachineFromCrafter(crafter, recipe.recipeType);
                return !(machine.excludesRecipe?.(recipe));
            });
            expect(validCrafters.length).toBeGreaterThan(0);
        }
    });

    it('enforces MK II minimum for Argon Plasma (180M EU, LuV) and supports Base 1x / Max Continuous 0.5x', () => {
        const argon = Repository.current.GetById<Recipe>(ARGON_PLASMA_ID)!;
        const excluded = (crafterId: string) => {
            const crafter = Repository.current.GetById<Item>(crafterId)!;
            return BuildMachineFromCrafter(crafter, argon.recipeType).excludesRecipe!(argon);
        };
        expect(excluded(MK1_ID)).toBe(true);
        expect(excluded(MK2_ID)).toBe(false);
        expect(excluded(MK3_ID)).toBe(false);
        expect(excluded(HELICAL_ID)).toBe(false);

        // Default selection picks MK II at fixed ZPM voltage with 1 Fusion OC (32t -> 16t)
        const baseModel = solveFusion(ARGON_PLASMA_ID);
        expect(baseModel.multiblockCrafter?.id).toBe(MK2_ID);
        expect(baseModel.voltageTier).toBe(TIER_ZPM);
        expect(baseModel.overclockTiers).toBe(1);
        expect(baseModel.overclockName).toBe('Fusion OC x1');
        expect(baseModel.choices.fusionEfficiency).toBe(0);
        expect(baseModel.recipesPerMinute).toBeCloseTo(75);
        expect(euPerTick(baseModel)).toBeCloseTo(49_152);

        // Saved / explicit invalid MK I crafter falls back to MK II
        const savedInvalidModel = solveFusion(ARGON_PLASMA_ID, { crafter: MK1_ID, voltageTier: TIER_LUV });
        expect(savedInvalidModel.multiblockCrafter?.id).toBe(MK2_ID);
        expect(savedInvalidModel.voltageTier).toBe(TIER_ZPM);

        // Continuous Run Max (0.5x) halves duration without changing EU/t
        const continuousModel = solveFusion(ARGON_PLASMA_ID, { choices: { fusionEfficiency: 1 } });
        expect(continuousModel.multiblockCrafter?.id).toBe(MK2_ID);
        expect(continuousModel.recipesPerMinute).toBeCloseTo(150);
        expect(euPerTick(continuousModel)).toBeCloseTo(49_152);
    });

    if (mode === 'hard') {
        it('allows exact 160M EU startup cost on MK I and clamps continuous-run 1-tick recipes correctly', () => {
            const quad = solveFusion(HELIUM_QUADIUM_ID);
            expect(quad.multiblockCrafter?.id).toBe(MK1_ID);
            expect(quad.voltageTier).toBe(TIER_LUV);
            expect(quad.overclockTiers).toBe(1);
            expect(quad.recipesPerMinute).toBeCloseTo(300);

            // On MK III, Fusion OC x3 already reduces 8t -> 1t; continuous 0.5x keeps 1t and all 3 OCs
            const quadMk3Base = solveFusion(HELIUM_QUADIUM_ID, { crafter: MK3_ID });
            const quadMk3Cont = solveFusion(HELIUM_QUADIUM_ID, { crafter: MK3_ID, choices: { fusionEfficiency: 1 } });
            expect(quadMk3Base.overclockTiers).toBe(3);
            expect(quadMk3Base.recipesPerMinute).toBeCloseTo(1200);
            expect(quadMk3Cont.overclockTiers).toBe(3);
            expect(quadMk3Cont.recipesPerMinute).toBeCloseTo(1200);
            expect(euPerTick(quadMk3Cont)).toBeCloseTo(32_768);
        });
    }

    it('enforces recipe voltage tier requirements even when eu_to_start fits a lower reactor', () => {
        // 120M EU <= 160M, but ZPM voltage -> requires MK II
        const pu239 = solveFusion(PLUTONIUM_239_ID);
        expect(pu239.multiblockCrafter?.id).toBe(MK2_ID);
        expect(pu239.voltageTier).toBe(TIER_ZPM);

        // 200M EU <= 320M, but UV voltage -> requires MK III
        const exotic = solveFusion(EXOTIC_PARTICLE_ID);
        expect(exotic.multiblockCrafter?.id).toBe(MK3_ID);
        expect(exotic.voltageTier).toBe(TIER_UV);

        // 640M EU <= 640M, but UHV voltage -> requires Helical
        const hyper = solveFusion(HYPERDEGENERATE_ID);
        expect(hyper.multiblockCrafter?.id).toBe(HELICAL_ID);
        expect(hyper.voltageTier).toBe(TIER_UEV);
    });

    it('defaults MK III recipes to MK III rather than Helical', () => {
        const iron = solveFusion(IRON_PLASMA_ID);
        expect(iron.multiblockCrafter?.id).toBe(MK3_ID);
        expect(iron.voltageTier).toBe(TIER_UV);

        const neutronium = solveFusion(NEUTRONIUM_ID);
        expect(neutronium.multiblockCrafter?.id).toBe(MK3_ID);
        expect(neutronium.voltageTier).toBe(TIER_UV);
    });

    it('models Helical Fusion Reactor without continuous efficiency and counts Fusion OC after parallel hatch', () => {
        const helical = Repository.current.GetById<Item>(HELICAL_ID)!;
        const argon = Repository.current.GetById<Recipe>(ARGON_PLASMA_ID)!;
        const helicalMachine = BuildMachineFromCrafter(helical, argon.recipeType);
        expect(helicalMachine.choices?.parallelHatch).toBeDefined();
        expect(helicalMachine.choices?.fusionEfficiency).toBeUndefined();

        // Argon Plasma (24,576 EU/t LuV, 32t) on Helical (UEV):
        // None (1 parallel) -> LuV to UEV = Fusion OC x4 (2t, 393,216 EU/t, 600/min)
        const argonNoParallel = solveFusion(ARGON_PLASMA_ID, { crafter: HELICAL_ID, choices: { parallelHatch: 0 } });
        expect(argonNoParallel.parallels).toBe(1);
        expect(argonNoParallel.overclockTiers).toBe(4);
        expect(argonNoParallel.recipesPerMinute).toBeCloseTo(600);
        expect(euPerTick(argonNoParallel)).toBeCloseTo(393_216);

        // Elite (4 parallels) -> 98,304 EU/t (ZPM) to UEV = Fusion OC x3 (4t, 786,432 EU/t, 1200/min)
        const argonElite = solveFusion(ARGON_PLASMA_ID, { crafter: HELICAL_ID, choices: { parallelHatch: 1 } });
        expect(argonElite.parallels).toBe(4);
        expect(argonElite.overclockTiers).toBe(3);
        expect(argonElite.recipesPerMinute).toBeCloseTo(1200);
        expect(euPerTick(argonElite)).toBeCloseTo(786_432);

        // Hyperdegenerate (1,966,080 EU/t UHV, 128t) on Helical (UEV):
        // None -> UHV to UEV = Fusion OC x1 (64t)
        const hyperNoParallel = solveFusion(HYPERDEGENERATE_ID, { crafter: HELICAL_ID, choices: { parallelHatch: 0 } });
        expect(hyperNoParallel.parallels).toBe(1);
        expect(hyperNoParallel.overclockTiers).toBe(1);
        expect(euPerTick(hyperNoParallel)).toBeCloseTo(3_932_160);

        // Elite (4 parallels) -> 7,864,320 EU/t (UEV) -> 0 OCs (128t)
        const hyperElite = solveFusion(HYPERDEGENERATE_ID, { crafter: HELICAL_ID, choices: { parallelHatch: 1 } });
        expect(hyperElite.parallels).toBe(4);
        expect(hyperElite.overclockTiers).toBe(0);
        expect(hyperElite.recipesPerMinute).toBeCloseTo(37.5);
        expect(euPerTick(hyperElite)).toBeCloseTo(7_864_320);
    });
});
