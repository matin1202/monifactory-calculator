import { Repository, Item, Recipe } from '../repository';
import { PageModel, RecipeModel } from '../page';
import { SolvePage } from '../solver';
import { BuildMachineFromCrafter } from '../machines';
import { DataMode, hasData, setupRepository } from './setup';
import {
    CoilTiers,
    ParallelHatchTiers,
    TIER_LV,
    TIER_MV,
    TIER_HV,
    TIER_IV,
    TIER_LUV,
    TIER_ZPM,
    TIER_UV,
    TIER_UHV,
    TIER_UEV,
} from '../utils';

const EBF_ID = 'i:gtceu:electric_blast_furnace:0';
const ROTARY_HEARTH_ID = 'i:gtceu:mega_blast_furnace:0';
const ABS_ID = 'i:gtceu:alloy_blast_smelter:0';
const MEGA_ABS_ID = 'i:gtceu:mega_alloy_blast_smelter:0';
const NAQUADAH_REACTOR_ID = 'i:gtceu:naquadah_reactor:0';
const LARGE_NAQUADAH_REACTOR_ID = 'i:gtceu:large_naquadah_reactor:0';

const BLACK_BRONZE_EBF_ID = 'r:gtceu:electric_blast_furnace/blast_black_bronze_gas';
const MBCC_ABS_ID = 'r:gtceu:alloy_blast_smelter/mercury_barium_calcium_cuprate_gas';

const NAQ_ROD_1_ID = 'r:kubejs:naquadah_reactor/process_naquadah_1';
const NAQ_ROD_3_ID = 'r:kubejs:naquadah_reactor/process_naquadah_3';
const LARGE_NAQ_CRUDE_ID = 'r:kubejs:large_naquadah_reactor/process_crude_fuel';
const LARGE_NAQ_FUEL_ID = 'r:kubejs:large_naquadah_reactor/process_fuel';
const LARGE_NAQ_SUPER_ID = 'r:kubejs:large_naquadah_reactor/process_superfuel';

function solveRecipe(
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

const modes: DataMode[] = hasData('hard') ? ['normal', 'hard'] : ['normal'];
if (!hasData('hard'))
    describe.skip('Rotary Hearth & Naquadah Reactor (hard): data/data-hard.bin missing', () => { it('skipped', () => {}); });

describe.each(modes)('Rotary Hearth Furnace & Naquadah Reactor (%s)', (mode) => {
    beforeAll(async () => {
        await setupRepository(mode);
    });

    describe('Rotary Hearth Furnace & Alloy Blast Smelters', () => {
        it('exposes coilTier with minIndex, parallelHatch, and subtick on RHF/ABS/MABS', () => {
            for (const id of [ROTARY_HEARTH_ID, ABS_ID, MEGA_ABS_ID]) {
                const crafter = Repository.current.GetById<Item>(id)!;
                const recipe = Repository.current.GetById<Recipe>(
                    id === ROTARY_HEARTH_ID ? BLACK_BRONZE_EBF_ID : MBCC_ABS_ID,
                )!;
                const machine = BuildMachineFromCrafter(crafter, recipe.recipeType);
                expect(machine.choices?.coilTier).toBeDefined();
                expect(machine.choices?.coilTier?.minIndex).toBeDefined();
                expect(machine.choices?.parallelHatch).toBeDefined();
                expect(machine.subtick).toBe(true);
            }
        });

        it('clamps Rotary Hearth Furnace coilTier to the minimum coil needed for the recipe heat', () => {
            const atMv = solveRecipe(BLACK_BRONZE_EBF_ID, {
                crafter: ROTARY_HEARTH_ID,
                voltageTier: TIER_MV,
                choices: { coilTier: 0, parallelHatch: 0 },
            });
            // 2000K at MV (+0K) requires at least Kanthal (2700K, index 1).
            expect(atMv.choices.coilTier).toBe(1);
        });

        it('matches Electric Blast Furnace OC and discount when Rotary Hearth has no parallel hatch', () => {
            const hssgIndex = CoilTiers.findIndex(c => c.name === 'HSS-G');
            expect(hssgIndex).toBeGreaterThan(0);

            const ebf = solveRecipe(BLACK_BRONZE_EBF_ID, {
                crafter: EBF_ID,
                voltageTier: TIER_IV,
                choices: { coilTier: hssgIndex },
            });
            const rhf = solveRecipe(BLACK_BRONZE_EBF_ID, {
                crafter: ROTARY_HEARTH_ID,
                voltageTier: TIER_IV,
                choices: { coilTier: hssgIndex, parallelHatch: 0 },
            });

            expect(rhf.overclockTiers).toBe(3);
            expect(rhf.overclockName).toContain('Perfect OC x2');
            expect(rhf.overclockFactor).toBeCloseTo(ebf.overclockFactor, 9);
            expect(rhf.powerFactor).toBeCloseTo(ebf.powerFactor, 9);
            expect(euPerTick(rhf)).toBeCloseTo(euPerTick(ebf), 6);
        });

        it('applies parallels before EBF overclock and caps parallels by pre-discount EU/t', () => {
            const hssgIndex = CoilTiers.findIndex(c => c.name === 'HSS-G');
            const p16ChoiceIndex = ParallelHatchTiers.findIndex(t => t.parallels === 16) + 1;
            const p256ChoiceIndex = ParallelHatchTiers.findIndex(t => t.parallels >= 256) + 1;
            expect(p16ChoiceIndex).toBeGreaterThan(0);
            expect(p256ChoiceIndex).toBeGreaterThan(0);

            // At IV (8192 EU/t) with 120 EU/t base recipe: 16 parallels leave 1 Perfect OC (64x <= 8192/120 = 68).
            const rhf16 = solveRecipe(BLACK_BRONZE_EBF_ID, {
                crafter: ROTARY_HEARTH_ID,
                voltageTier: TIER_IV,
                choices: { coilTier: hssgIndex, parallelHatch: p16ChoiceIndex },
            });
            expect(rhf16.parallels).toBe(16);
            expect(rhf16.overclockTiers).toBe(1);
            expect(rhf16.overclockName).toBe('Perfect OC x1');
            expect(euPerTick(rhf16)).toBeCloseTo(97 * 16 * 4, 6);

            // High parallel hatch is capped by pre-discount EU/t: floor(8192 / 120) = 68 (not floor(8192 / 97) = 84).
            const rhfMax = solveRecipe(BLACK_BRONZE_EBF_ID, {
                crafter: ROTARY_HEARTH_ID,
                voltageTier: TIER_IV,
                choices: { coilTier: hssgIndex, parallelHatch: p256ChoiceIndex },
            });
            expect(rhfMax.parallels).toBe(68);
            expect(rhfMax.overclockTiers).toBe(0);
            expect(euPerTick(rhfMax)).toBeCloseTo(97 * 68, 6);
        });

        it('enforces coil minIndex and EBF overclock on Alloy Blast Smelter and Mega Alloy Blast Smelter', () => {
            const triniumIndex = CoilTiers.findIndex(c => c.name === 'Trinium');
            expect(triniumIndex).toBeGreaterThan(2);

            for (const crafterId of [ABS_ID, MEGA_ABS_ID]) {
                const atHv = solveRecipe(MBCC_ABS_ID, {
                    crafter: crafterId,
                    voltageTier: TIER_HV,
                    choices: { coilTier: 0, parallelHatch: 0 },
                });
                // 3300K at HV (+100K) requires at least Nichrome (3600K, index 2).
                expect(atHv.choices.coilTier).toBe(2);

                const atLuv = solveRecipe(MBCC_ABS_ID, {
                    crafter: crafterId,
                    voltageTier: TIER_LUV,
                    choices: { coilTier: triniumIndex, parallelHatch: 0 },
                });
                // Trinium (9001K) + 400K (LuV) - 3300K = 6101K excess -> 3 Perfect OCs (HV -> LuV) and 6x 0.95 discounts.
                // 12060 / 64 = 188.4375 ticks -> truncated to 188 ticks -> 12060 / 188x speed, EU/t = floor(480 * 0.95^6) * 64.
                expect(atLuv.overclockTiers).toBe(3);
                expect(atLuv.overclockName).toContain('Perfect OC x3');
                expect(atLuv.overclockFactor).toBeCloseTo(12060 / Math.floor(12060 / 64), 9);
                expect(euPerTick(atLuv)).toBeCloseTo(Math.floor(480 * Math.pow(0.95, 6)) * 64, 6);
            }
        });
    });

    describe('Naquadah Reactor & Large Naquadah Reactor', () => {
        it('derives the correct positive voltageTier for negative-voltage generator recipes', () => {
            expect(Repository.current.GetById<Recipe>(NAQ_ROD_1_ID)!.gtRecipe.voltageTier).toBe(TIER_ZPM);
            expect(Repository.current.GetById<Recipe>(NAQ_ROD_3_ID)!.gtRecipe.voltageTier).toBe(TIER_ZPM);
            expect(Repository.current.GetById<Recipe>(LARGE_NAQ_CRUDE_ID)!.gtRecipe.voltageTier).toBe(TIER_UV);
            expect(Repository.current.GetById<Recipe>(LARGE_NAQ_FUEL_ID)!.gtRecipe.voltageTier).toBe(TIER_UHV);
            expect(Repository.current.GetById<Recipe>(LARGE_NAQ_SUPER_ID)!.gtRecipe.voltageTier).toBe(TIER_UHV);
        });

        it('hides parallelHatch choice on Naquadah Reactor and Large Naquadah Reactor', () => {
            for (const id of [NAQUADAH_REACTOR_ID, LARGE_NAQUADAH_REACTOR_ID]) {
                const crafter = Repository.current.GetById<Item>(id)!;
                const machine = BuildMachineFromCrafter(crafter, null as any);
                expect(machine.choices?.parallelHatch).toBeUndefined();
            }
        });

        it('scales Naquadah Reactor parallels and output by 4x per tier above ZPM while preserving EU per fuel', () => {
            const zpm = solveRecipe(NAQ_ROD_1_ID, { crafter: NAQUADAH_REACTOR_ID, voltageTier: TIER_ZPM });
            const uv = solveRecipe(NAQ_ROD_1_ID, { crafter: NAQUADAH_REACTOR_ID, voltageTier: TIER_UV });
            const uhv = solveRecipe(NAQ_ROD_1_ID, { crafter: NAQUADAH_REACTOR_ID, voltageTier: TIER_UHV });

            expect(zpm.parallels).toBe(1);
            expect(zpm.overclockFactor).toBe(1);
            expect(zpm.powerFactor).toBe(1);
            expect(euPerTick(zpm)).toBe(-131072);
            expect(zpm.flow.energy[TIER_ZPM]).toBeCloseTo(-131072, 3);

            expect(uv.parallels).toBe(4);
            expect(uv.overclockFactor).toBe(4);
            expect(uv.powerFactor).toBe(1);
            expect(euPerTick(uv)).toBe(-524288);
            expect(uv.flow.energy[TIER_UV]).toBeCloseTo(-524288, 3);
            expect(uv.recipesPerMinute).toBeCloseTo(zpm.recipesPerMinute * 4, 6);

            expect(uhv.parallels).toBe(16);
            expect(uhv.overclockFactor).toBe(16);
            expect(uhv.powerFactor).toBe(1);
            expect(euPerTick(uhv)).toBe(-2097152);
            expect(uhv.flow.energy[TIER_UHV]).toBeCloseTo(-2097152, 3);
            expect(uhv.recipesPerMinute).toBeCloseTo(zpm.recipesPerMinute * 16, 6);
        });

        it('clamps stale lower voltageTier (e.g. LV) up to the recipe minimum tier', () => {
            const clamped = solveRecipe(NAQ_ROD_1_ID, { crafter: NAQUADAH_REACTOR_ID, voltageTier: TIER_LV });
            expect(clamped.voltageTier).toBe(TIER_ZPM);
            expect(clamped.parallels).toBe(1);
            expect(euPerTick(clamped)).toBe(-131072);
        });

        it('scales Large Naquadah Reactor output and fuel consumption by 4x per higher voltage tier', () => {
            const crudeUv = solveRecipe(LARGE_NAQ_CRUDE_ID, { crafter: LARGE_NAQUADAH_REACTOR_ID, voltageTier: TIER_UV });
            const crudeUhv = solveRecipe(LARGE_NAQ_CRUDE_ID, { crafter: LARGE_NAQUADAH_REACTOR_ID, voltageTier: TIER_UHV });
            const crudeUev = solveRecipe(LARGE_NAQ_CRUDE_ID, { crafter: LARGE_NAQUADAH_REACTOR_ID, voltageTier: TIER_UEV });

            expect(crudeUv.parallels).toBe(1);
            expect(crudeUv.powerFactor).toBe(1);
            expect(euPerTick(crudeUv)).toBe(-524288);

            expect(crudeUhv.parallels).toBe(4);
            expect(crudeUhv.powerFactor).toBe(1);
            expect(euPerTick(crudeUhv)).toBe(-2097152);
            expect(crudeUhv.recipesPerMinute).toBeCloseTo(crudeUv.recipesPerMinute * 4, 6);

            expect(crudeUev.parallels).toBe(16);
            expect(crudeUev.powerFactor).toBe(1);
            expect(euPerTick(crudeUev)).toBe(-8388608);
            expect(crudeUev.recipesPerMinute).toBeCloseTo(crudeUv.recipesPerMinute * 16, 6);

            const fuelUhv = solveRecipe(LARGE_NAQ_FUEL_ID, { crafter: LARGE_NAQUADAH_REACTOR_ID, voltageTier: TIER_UHV });
            const fuelUev = solveRecipe(LARGE_NAQ_FUEL_ID, { crafter: LARGE_NAQUADAH_REACTOR_ID, voltageTier: TIER_UEV });
            expect(fuelUhv.parallels).toBe(1);
            expect(euPerTick(fuelUhv)).toBe(-2097152);
            expect(fuelUev.parallels).toBe(4);
            expect(fuelUev.powerFactor).toBe(1);
            expect(euPerTick(fuelUev)).toBe(-8388608);
        });
    });
});
