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
        it('derives the correct voltageTier and multi-amp amperage for Naquadah Reactor recipes', () => {
            const rod1 = Repository.current.GetById<Recipe>(NAQ_ROD_1_ID)!.gtRecipe;
            const rod3 = Repository.current.GetById<Recipe>(NAQ_ROD_3_ID)!.gtRecipe;
            const crude = Repository.current.GetById<Recipe>(LARGE_NAQ_CRUDE_ID)!.gtRecipe;
            const fuel = Repository.current.GetById<Recipe>(LARGE_NAQ_FUEL_ID)!.gtRecipe;
            const superfuel = Repository.current.GetById<Recipe>(LARGE_NAQ_SUPER_ID)!.gtRecipe;

            expect(rod1.voltageTier).toBe(TIER_ZPM);
            expect(rod3.voltageTier).toBe(TIER_ZPM);
            expect(crude.voltageTier).toBe(TIER_UV);
            expect(fuel.voltageTier).toBe(TIER_UHV);
            expect(superfuel.voltageTier).toBe(TIER_UHV);

            expect(rod1.amperage).toBe(mode === 'hard' ? 4 : 2);
            expect(rod3.amperage).toBe(mode === 'hard' ? 16 : 4);
            expect(crude.amperage).toBe(24);
            expect(fuel.amperage).toBe(32);
            expect(superfuel.amperage).toBe(64);
        });

        it('configures Naquadah Reactors as fixed-tier generators without parallelHatch', () => {
            for (const id of [NAQUADAH_REACTOR_ID, LARGE_NAQUADAH_REACTOR_ID]) {
                const crafter = Repository.current.GetById<Item>(id)!;
                const machine = BuildMachineFromCrafter(crafter, null as any);
                expect(machine.fixedVoltageTier).toBeDefined();
                expect(machine.choices?.parallelHatch).toBeUndefined();
            }
        });

        it('runs Naquadah Reactor at fixed ZPM tier with multi-amp output and no overclocking', () => {
            const expectedRod1Amps = mode === 'hard' ? 4 : 2;
            const expectedRod3Amps = mode === 'hard' ? 16 : 4;

            for (const requestedTier of [TIER_LV, TIER_ZPM, TIER_UV, TIER_UHV]) {
                const rod1 = solveRecipe(NAQ_ROD_1_ID, { crafter: NAQUADAH_REACTOR_ID, voltageTier: requestedTier });
                expect(rod1.voltageTier).toBe(TIER_ZPM);
                expect(rod1.parallels).toBe(1);
                expect(rod1.overclockFactor).toBe(1);
                expect(rod1.overclockTiers).toBe(0);
                expect(rod1.powerFactor).toBe(expectedRod1Amps);
                expect(euPerTick(rod1)).toBe(-131072 * expectedRod1Amps);
                expect(rod1.flow.energy[TIER_ZPM]).toBeCloseTo(-131072 * expectedRod1Amps, 3);
            }

            const rod3 = solveRecipe(NAQ_ROD_3_ID, { crafter: NAQUADAH_REACTOR_ID, voltageTier: TIER_UV });
            expect(rod3.voltageTier).toBe(TIER_ZPM);
            expect(rod3.parallels).toBe(1);
            expect(rod3.overclockFactor).toBe(1);
            expect(rod3.powerFactor).toBe(expectedRod3Amps);
            expect(euPerTick(rod3)).toBe(-131072 * expectedRod3Amps);
            expect(rod3.flow.energy[TIER_ZPM]).toBeCloseTo(-131072 * expectedRod3Amps, 3);
        });

        it('runs Large Naquadah Reactor at fixed tier with 24A/32A/64A output and no overclocking', () => {
            const crude = solveRecipe(LARGE_NAQ_CRUDE_ID, { crafter: LARGE_NAQUADAH_REACTOR_ID, voltageTier: TIER_UEV });
            expect(crude.voltageTier).toBe(TIER_UV);
            expect(crude.parallels).toBe(1);
            expect(crude.overclockFactor).toBe(1);
            expect(crude.overclockTiers).toBe(0);
            expect(crude.powerFactor).toBe(24);
            expect(euPerTick(crude)).toBe(-524288 * 24);
            expect(crude.flow.energy[TIER_UV]).toBeCloseTo(-12582912, 3);

            const fuel = solveRecipe(LARGE_NAQ_FUEL_ID, { crafter: LARGE_NAQUADAH_REACTOR_ID, voltageTier: TIER_UEV });
            expect(fuel.voltageTier).toBe(TIER_UHV);
            expect(fuel.parallels).toBe(1);
            expect(fuel.overclockFactor).toBe(1);
            expect(fuel.overclockTiers).toBe(0);
            expect(fuel.powerFactor).toBe(32);
            expect(euPerTick(fuel)).toBe(-2097152 * 32);
            expect(fuel.flow.energy[TIER_UHV]).toBeCloseTo(-67108864, 3);

            const superfuel = solveRecipe(LARGE_NAQ_SUPER_ID, { crafter: LARGE_NAQUADAH_REACTOR_ID, voltageTier: TIER_LV });
            expect(superfuel.voltageTier).toBe(TIER_UHV);
            expect(superfuel.parallels).toBe(1);
            expect(superfuel.overclockFactor).toBe(1);
            expect(superfuel.overclockTiers).toBe(0);
            expect(superfuel.powerFactor).toBe(64);
            expect(euPerTick(superfuel)).toBe(-2097152 * 64);
            expect(superfuel.flow.energy[TIER_UHV]).toBeCloseTo(-134217728, 3);
        });
    });
});
