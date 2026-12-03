import { Repository, Item, Recipe } from '../repository';
import { PageModel, RecipeModel } from '../page';
import { SolvePage } from '../solver';
import { BuildMachineFromCrafter, GetParameter } from '../machines';
import { DataMode, hasData, setupRepository } from './setup';
import {
    TIER_IV,
    TIER_LUV,
    TIER_ZPM,
    TIER_UV,
    TIER_UHV,
    TIER_UEV,
    TIER_UIV,
} from '../utils';

const BASIC_ID = 'i:monilabs:basic_microverse_projector:0';
const ADVANCED_ID = 'i:monilabs:advanced_microverse_projector:0';
const ELITE_ID = 'i:monilabs:elite_microverse_projector:0';
const HYPERBOLIC_ID = 'i:monilabs:hyperbolic_microverse_projector:0';

const T1_MISSION_ID = 'r:kubejs:microverse/mission_t2half_5_stabilized';
const T2_MISSION_ID = 'r:kubejs:microverse/mission_t5_3';
const T3_MISSION_ID = 'r:kubejs:microverse/mission_t9_1';
const T4_MISSION_ID = 'r:kubejs:microverse/mission_t11_1';
const T3_NO_PARALLEL_ID = 'r:kubejs:microverse/mission_t10_2';

function solveMicroverse(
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

const modes: DataMode[] = hasData('hard') ? ['normal', 'hard'] : ['normal'];
if (!hasData('hard'))
    describe.skip('Microverse Projector (hard): data/data-hard.bin missing', () => { it('skipped', () => {}); });

describe.each(modes)('Microverse Projector (%s)', (mode) => {
    beforeAll(async () => {
        await setupRepository(mode);
    });

    it('orders Microverse Projector multiblocks by tier (Basic -> Advanced -> Elite -> Hyperbolic) and defaults to Basic', () => {
        const mission = Repository.current.GetById<Recipe>(T1_MISSION_ID)!;
        expect(mission.recipeType.multiblocks.map(m => m.id)).toEqual([
            BASIC_ID,
            ADVANCED_ID,
            ELITE_ID,
            HYPERBOLIC_ID,
        ]);
        expect(mission.recipeType.defaultCrafter?.id).toBe(BASIC_ID);
    });

    it('enforces projector_tier exclusions across every Microverse Mission and implements all 4 projectors', () => {
        const mvRecipes = allRecipes().filter(r => r.recipeType.name === 'Microverse Mission');
        expect(mvRecipes.length).toBeGreaterThanOrEqual(94);

        const projectorIds = [BASIC_ID, ADVANCED_ID, ELITE_ID, HYPERBOLIC_ID];
        const sampleRecipe = mvRecipes[0];

        for (const projectorId of projectorIds) {
            const projector = Repository.current.GetById<Item>(projectorId)!;
            const machine = BuildMachineFromCrafter(projector, sampleRecipe.recipeType);
            const infoText = machine.info ? GetParameter(machine.info, solveMicroverse(T1_MISSION_ID, { crafter: projectorId })) : '';
            expect(infoText).not.toContain('Machine not implemented');
        }

        for (const recipe of mvRecipes) {
            const recipeTier = Math.max(1, recipe.gtRecipe.MetadataByKey('projector_tier', 1));
            expect(recipeTier).toBeGreaterThanOrEqual(1);
            expect(recipeTier).toBeLessThanOrEqual(4);

            let validCount = 0;
            projectorIds.forEach((projectorId, index) => {
                const projectorTier = index + 1;
                const projector = Repository.current.GetById<Item>(projectorId)!;
                const machine = BuildMachineFromCrafter(projector, recipe.recipeType);
                const excluded = machine.excludesRecipe?.(recipe) ?? false;
                expect(excluded).toBe(projectorTier < recipeTier);
                if (!excluded)
                    validCount++;
            });
            expect(validCount).toBeGreaterThanOrEqual(1);
        }
    });

    it('selects the minimum valid projector by default and falls back when a saved crafter is too low-tier', () => {
        expect(solveMicroverse(T1_MISSION_ID).multiblockCrafter?.id).toBe(BASIC_ID);
        expect(solveMicroverse(T2_MISSION_ID).multiblockCrafter?.id).toBe(ADVANCED_ID);
        expect(solveMicroverse(T3_MISSION_ID).multiblockCrafter?.id).toBe(ELITE_ID);
        expect(solveMicroverse(T4_MISSION_ID, { voltageTier: TIER_UEV }).multiblockCrafter?.id).toBe(HYPERBOLIC_ID);

        // Invalid saved / explicit lower-tier crafters fall back to the minimum valid projector.
        expect(solveMicroverse(T2_MISSION_ID, { crafter: BASIC_ID }).multiblockCrafter?.id).toBe(ADVANCED_ID);
        expect(solveMicroverse(T3_MISSION_ID, { crafter: BASIC_ID, voltageTier: TIER_UV }).multiblockCrafter?.id).toBe(ELITE_ID);
        expect(solveMicroverse(T3_MISSION_ID, { crafter: ADVANCED_ID, voltageTier: TIER_UV }).multiblockCrafter?.id).toBe(ELITE_ID);
        expect(solveMicroverse(T4_MISSION_ID, { crafter: ELITE_ID, voltageTier: TIER_UEV }).multiblockCrafter?.id).toBe(HYPERBOLIC_ID);
    });

    it('applies Perfect OC when running lower-tier missions in higher-tier projectors', () => {
        // Tier 1 mission (EV 1920 EU/t, 1000t)
        const basicIv = solveMicroverse(T1_MISSION_ID, { crafter: BASIC_ID, voltageTier: TIER_IV });
        expect(basicIv.overclockName).toBe('OC x1');
        expect(basicIv.recipesPerMinute).toBeCloseTo(1200 / 500);
        expect(euPerTick(basicIv)).toBeCloseTo(7_680);

        const advIv = solveMicroverse(T1_MISSION_ID, { crafter: ADVANCED_ID, voltageTier: TIER_IV });
        expect(advIv.overclockName).toBe('Perfect OC x1 (capped)');
        expect(advIv.recipesPerMinute).toBeCloseTo(1200 / 250);
        expect(euPerTick(advIv)).toBeCloseTo(7_680);

        const advLuv = solveMicroverse(T1_MISSION_ID, { crafter: ADVANCED_ID, voltageTier: TIER_LUV });
        expect(advLuv.overclockName).toBe('Perfect OC x1, OC x1');
        expect(advLuv.recipesPerMinute).toBeCloseTo(1200 / 125);
        expect(euPerTick(advLuv)).toBeCloseTo(30_720);

        const eliteLuv = solveMicroverse(T1_MISSION_ID, { crafter: ELITE_ID, voltageTier: TIER_LUV });
        expect(eliteLuv.overclockName).toBe('Perfect OC x2 (capped)');
        expect(eliteLuv.recipesPerMinute).toBeCloseTo(1200 / 62);
        expect(euPerTick(eliteLuv)).toBeCloseTo(30_720);

        const eliteZpm = solveMicroverse(T1_MISSION_ID, { crafter: ELITE_ID, voltageTier: TIER_ZPM });
        expect(eliteZpm.overclockName).toBe('Perfect OC x2, OC x1');
        expect(eliteZpm.recipesPerMinute).toBeCloseTo(1200 / 31);
        expect(euPerTick(eliteZpm)).toBeCloseTo(122_880);

        const hyperZpm = solveMicroverse(T1_MISSION_ID, { crafter: HYPERBOLIC_ID, voltageTier: TIER_ZPM, choices: { parallelHatch: 0 } });
        expect(hyperZpm.overclockName).toBe('Perfect OC x3 (capped)');
        expect(hyperZpm.recipesPerMinute).toBeCloseTo(1200 / 15);
        expect(euPerTick(hyperZpm)).toBeCloseTo(122_880);

        // Tier 2 mission (IV 7680 EU/t, 4000t)
        const t2AdvLuv = solveMicroverse(T2_MISSION_ID, { crafter: ADVANCED_ID, voltageTier: TIER_LUV });
        expect(t2AdvLuv.overclockName).toBe('OC x1');
        expect(t2AdvLuv.recipesPerMinute).toBeCloseTo(1200 / 2000);
        expect(euPerTick(t2AdvLuv)).toBeCloseTo(30_720);

        const t2EliteLuv = solveMicroverse(T2_MISSION_ID, { crafter: ELITE_ID, voltageTier: TIER_LUV });
        expect(t2EliteLuv.overclockName).toBe('Perfect OC x1 (capped)');
        expect(t2EliteLuv.recipesPerMinute).toBeCloseTo(1200 / 1000);
        expect(euPerTick(t2EliteLuv)).toBeCloseTo(30_720);

        // Tier 3 mission (UV 491520 EU/t, 5600t)
        const t3EliteUhv = solveMicroverse(T3_MISSION_ID, { crafter: ELITE_ID, voltageTier: TIER_UHV });
        expect(t3EliteUhv.overclockName).toBe('OC x1');
        expect(t3EliteUhv.recipesPerMinute).toBeCloseTo(1200 / 2800);
        expect(euPerTick(t3EliteUhv)).toBeCloseTo(1_966_080);

        const t3HyperUhv = solveMicroverse(T3_MISSION_ID, { crafter: HYPERBOLIC_ID, voltageTier: TIER_UHV, choices: { parallelHatch: 0 } });
        expect(t3HyperUhv.overclockName).toBe('Perfect OC x1 (capped)');
        expect(t3HyperUhv.recipesPerMinute).toBeCloseTo(1200 / 1400);
        expect(euPerTick(t3HyperUhv)).toBeCloseTo(1_966_080);

        // Tier 4 mission (UEV 7864320 EU/t, 6000t) gets 0 Perfect OCs on Hyperbolic
        const t4HyperUiv = solveMicroverse(T4_MISSION_ID, { crafter: HYPERBOLIC_ID, voltageTier: TIER_UIV, choices: { parallelHatch: 0 } });
        expect(t4HyperUiv.overclockName).toBe('OC x1');
        expect(t4HyperUiv.recipesPerMinute).toBeCloseTo(1200 / 3000);
        expect(euPerTick(t4HyperUiv)).toBeCloseTo(31_457_280);
    });

    it('supports Parallel Hatch on Hyperbolic and enforces blacklistParallel', () => {
        const hyperParallel = solveMicroverse(T1_MISSION_ID, {
            crafter: HYPERBOLIC_ID,
            voltageTier: TIER_ZPM,
            choices: { parallelHatch: 1 }, // IV: 4 parallels -> 7680 EU/t (IV) -> 2 OCs to ZPM (both Perfect)
        });
        expect(hyperParallel.parallels).toBe(4);
        expect(hyperParallel.overclockName).toBe('Perfect OC x2');
        expect(hyperParallel.recipesPerMinute).toBeCloseTo(4 * 1200 / 62);
        expect(euPerTick(hyperParallel)).toBeCloseTo(122_880);

        const blacklisted = solveMicroverse(T3_NO_PARALLEL_ID, {
            crafter: HYPERBOLIC_ID,
            voltageTier: TIER_UEV,
            choices: { parallelHatch: 3 }, // Request 64x, must clamp to None (0 -> 1 parallel)
        });
        expect(blacklisted.choices.parallelHatch).toBe(0);
        expect(blacklisted.parallels).toBe(1);
        expect(blacklisted.overclockName).toBe('Perfect OC x1 (capped)');
        expect(blacklisted.recipesPerMinute).toBeCloseTo(1200 / 750);
        expect(euPerTick(blacklisted)).toBeCloseTo(7_864_320);
        expect(GetParameter(blacklisted.machineInfo!.info!, blacklisted)).toContain('Cannot be paralleled');
    });
});
