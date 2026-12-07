import { Model, Solution } from "./types/javascript-lp-solver.js";
import { PageModel, RecipeGroupModel, RecipeModel, ProductModel, FlowInformation, LinkAlgorithm, OverclockResult } from './page.js';
import { Goods, Item, OreDict, Recipe, RecipeInOut, RecipeIoType, RecipeObject, Repository } from "./repository.js";
import { singleBlockMachine, notImplementedMachine, GetSingleBlockMachine, GetParameter, BuildMachineFromCrafter } from "./machines.js";
import { voltageTier } from "./utils.js";

// GregTech chanced outputs/inputs get a per-overclock boost: each overclock adds
// tierChanceBoost to the base chance. Both are stored out of 10000 (read here as
// 0..1). The effective chance is clamped to [0, 1].
function BoostedProbability(slot:RecipeInOut, overclockTiers:number):number {
    return Math.min(1, Math.max(0, slot.probability + slot.tierChanceBoost * overclockTiers));
}

class LinkCollection {
    output: {[key:string]:{[key:string]:number}} = {};
    input: {[key:string]:{[key:string]:number}} = {};
    inputOreDict: {[key:string]:{[key:string]:number}} = {};
    inputOreDictRecipe: {[key:string]:RecipeModel[]} = {};

    AddInput(goods:RecipeObject, amount:number, linkVar:string):void {
        if (amount === 0) return;
        let input = this.input[goods.id] ||= {};
        input[linkVar] = (input[linkVar] || 0) + amount;
    }

    AddOutput(goods:RecipeObject, amount:number, linkVar:string):void {
        let output = this.output[goods.id] ||= {};
        output[linkVar] = (output[linkVar] || 0) - amount;
    }

    AddInputOreDict(oreDict:RecipeObject, amount:number, linkVar:string, recipe:RecipeModel):void {
        if (amount === 0) return;
        let inputOreDict = this.inputOreDict[oreDict.id] ||= {};
        inputOreDict[linkVar] = (inputOreDict[linkVar] || 0) + amount;
        let inputOreDictRecipe = this.inputOreDictRecipe[oreDict.id] ||= [];
        inputOreDictRecipe.push(recipe);
    }
    
    Merge(other:LinkCollection):void {
        for (const key in other.output) {
            this.output[key] = {...this.output[key], ...other.output[key]};
        }
        for (const key in other.input) {
            this.input[key] = {...this.input[key], ...other.input[key]};
        }
        for (const key in other.inputOreDict) {
            this.inputOreDict[key] = {...this.inputOreDict[key], ...other.inputOreDict[key]};
        }
        for (const key in other.inputOreDictRecipe) {
            this.inputOreDictRecipe[key] = [...this.inputOreDictRecipe[key] || [], ...other.inputOreDictRecipe[key]];
        }
    }
}

function MatchVariablesToConstraints(model:Model, name:string, variableList: {[key:string]:number}):void
{
    for (const key in variableList) {
        if (key === "_amount") continue;
        model.variables[key][name] = (model.variables[key][name] || 0) + variableList[key];
    }
}

function CreateLinkByAlgorithm(model:Model, algorithm:LinkAlgorithm, group:RecipeGroupModel, goodsId:string, collectionKey:string,
    collection:{[key:string]:{[key:string]:number}}, matchedOutputs:{[key:string]:boolean}, outputAmount:{[key:string]:number})
{
    var linkName = `link_${group.iid}_${goodsId}`;
    MatchVariablesToConstraints(model, linkName, collection[collectionKey]);
    let amount = collection[collectionKey]["_amount"] || -outputAmount["_amount"] || 0;
    matchedOutputs[goodsId] = true;
    delete collection[collectionKey];
    group.actualLinks[goodsId] = algorithm;
    model.constraints[linkName] = {equal:amount};
    // Fixed crafter counts pin production rates, so producers and consumers of a
    // linked item rarely match exactly. Let the excess leave the link as an
    // output instead of making the whole model infeasible. The solver first
    // minimises the total surplus, so it is only used when unavoidable.
    if (hasFixedCrafters)
        model.variables[`surplus_${group.iid}_${goodsId}`] = {[linkName]: 1, [SURPLUS_OBJECTIVE]: 1};
}

let solvingPage:PageModel | undefined;
// Set while building the model when at least one recipe has a fixed crafter count.
let hasFixedCrafters = false;
const SURPLUS_OBJECTIVE = "surplus";

function PreProcessRecipe(recipeModel:RecipeModel, model:Model, collection:LinkCollection)
{
    let recipe = Repository.current.GetById<Recipe>(recipeModel.recipeId);
    if (!recipe)
        return;
    recipeModel.recipe = recipe;
    let varName = `recipe_${recipeModel.iid}`;
    model.variables[varName] = {"obj":1};

    recipeModel.overclockFactor = 1;

    let gtRecipe = recipe.gtRecipe;
    let machineInfo = null;
    if (gtRecipe && gtRecipe.durationTicks > 0) {
        const recipeTypeUsesEnergy = recipe.recipeType.usesEnergy;
        if (!recipeTypeUsesEnergy)
            recipeModel.voltageTier = gtRecipe.voltageTier;
        let crafter = recipeModel.crafter ? Repository.current.GetById<Item>(recipeModel.crafter) : null;
        if (crafter != null && !recipe.recipeType.multiblocks.includes(crafter))
            crafter = null;
        if (crafter != null) {
            const machine = BuildMachineFromCrafter(crafter, recipe.recipeType);
            if (machine?.excludesRecipe && machine.excludesRecipe(recipe))
                crafter = null;
        }
        if (crafter === null) {
            const defaultCrafterId = solvingPage?.settings?.defaultCrafters?.[recipe.recipeType.name];
            if (defaultCrafterId) {
                const defaultCrafter = Repository.current.GetById<Item>(defaultCrafterId);
                if (defaultCrafter && recipe.recipeType.multiblocks.includes(defaultCrafter)) {
                    const machine = BuildMachineFromCrafter(defaultCrafter, recipe.recipeType);
                    const excluded = machine?.excludesRecipe ? machine.excludesRecipe(recipe) : false;
                    if (!excluded)
                        crafter = defaultCrafter;
                }
            }
        }
        let canBeSingleblock = (() => {
            if (recipe.recipeType.singleblocks.length == 0)
                return false;
            const machine = GetSingleBlockMachine(recipe.recipeType);
            const excluded = machine?.excludesRecipe ? machine.excludesRecipe(recipe) : false;
            return !excluded;
        })();

        if (crafter === null && !canBeSingleblock) {
            for(let i = 0; i < recipe.recipeType.multiblocks.length; ++i) {
                const item = recipe.recipeType.multiblocks[i];
                const machine = BuildMachineFromCrafter(item, recipe.recipeType);
                const excluded = machine?.excludesRecipe ? machine.excludesRecipe(recipe) : false;
                if (!excluded) {
                    crafter = item;
                    break;
                }
            }
            if (crafter === null)
                crafter = recipe.recipeType.defaultCrafter;
        }
        let isSingleblock = !crafter;
        machineInfo = crafter ? BuildMachineFromCrafter(crafter, recipe.recipeType) : GetSingleBlockMachine(recipe.recipeType);
        recipeModel.multiblockCrafter = crafter;
        recipeModel.machineInfo = machineInfo;
        if (isSingleblock) {
            const availableTiers = recipe.recipeType.singleblocks
                .map((item, index) => item ? index : -1)
                .filter(index => index >= gtRecipe.voltageTier);
            if (availableTiers.length > 0 && !availableTiers.includes(recipeModel.voltageTier)) {
                const lowerTiers = availableTiers.filter(index => index <= recipeModel.voltageTier);
                recipeModel.voltageTier = lowerTiers.length > 0
                    ? lowerTiers[lowerTiers.length - 1]
                    : availableTiers[0];
            }
        }
        if (recipeTypeUsesEnergy && machineInfo.fixedVoltageTier === undefined && recipeModel.voltageTier < gtRecipe.voltageTier) {
            recipeModel.voltageTier = gtRecipe.voltageTier;
        }
        if (machineInfo.fixedVoltageTier !== undefined) {
            recipeModel.voltageTier = GetParameter(machineInfo.fixedVoltageTier, recipeModel)!;
        }
        recipeModel.ValidateChoices(machineInfo, recipeModel, solvingPage?.settings?.defaultChoices);
        let amperage = gtRecipe.amperage;
        let actualVoltage = voltageTier[recipeModel.voltageTier].voltage;
        let machineParallels = Math.max(1, GetParameter(machineInfo.parallels, recipeModel));
        let energyModifier = GetParameter(machineInfo.power, recipeModel);
        const parallelEnergyModifier = machineInfo.parallelLimitPower === undefined
            ? energyModifier
            : GetParameter(machineInfo.parallelLimitPower, recipeModel);
        const recipeVoltage = Math.abs(gtRecipe.voltage);
        let maxParallels = machineInfo.ignoreParallelLimit || recipeVoltage <= 0
            ? machineParallels
            : Math.max(1, Math.floor(actualVoltage / (recipeVoltage * parallelEnergyModifier * amperage)));
        let parallels = Math.min(maxParallels, machineParallels);
        let overclockBaseTier = gtRecipe.voltageTier;
        if (machineInfo.overclockBaseVoltage !== undefined) {
            const overclockBaseVoltage = GetParameter(machineInfo.overclockBaseVoltage, recipeModel);
            const matchingTier = voltageTier.findIndex(tier => overclockBaseVoltage <= tier.voltage);
            overclockBaseTier = matchingTier >= 0 ? matchingTier : voltageTier.length - 1;
        }
        let tierDifference = recipeTypeUsesEnergy
            ? Math.max(0, recipeModel.voltageTier - overclockBaseTier)
            : 0;
        const overclocker = GetParameter(machineInfo.overclocker, recipeModel);
        let speedModifier = GetParameter(machineInfo.speed, recipeModel);
        //console.log({machineParallels, maxParallels, parallels, overclockTiers, overclockSpeed, overclockPower, energyModifier, speedModifier});
        
        // Handle duration rounding. It always truncates decimals, i.e. favoring the player.
        // In case of subtick processing we assume no rounding is taking place, which is a good approximation for now.
        // Some machines round after parallels, for example Advanced Assembly Line
        const durationTicksForRounding = machineInfo.roundAfterParallels ? (gtRecipe.durationTicks / parallels) : gtRecipe.durationTicks;
        const durationModifiers = machineInfo.durationModifiers;
        const applyDurationModifiers = (durationTicks:number) => {
            if (durationModifiers) {
                // Each in-game modifier creates a recipe with an integer duration.
                // Overclocking runs before these machine duration modifiers.
                durationTicks = Math.floor(durationTicks);
                for (const durationModifier of durationModifiers)
                    durationTicks = Math.floor(durationTicks * GetParameter(durationModifier, recipeModel));
            }
            return durationTicks;
        };

        const estimateDurationTicks = (overclockSpeed:number) => applyDurationModifiers(durationTicksForRounding / (overclockSpeed * speedModifier));
        const voltageOverclockCap = isSingleblock ? Number.POSITIVE_INFINITY : (maxParallels / parallels);
        let overclockTiers = 0;
        let overclockResult = overclocker.calculate(recipeModel, overclockTiers);
        let estimatedDurationTicks = estimateDurationTicks(overclockResult.overclockSpeed);
        let subtickOverclocks = 0;
        let subtickParallelFactor = 1;
        let effectiveOverclockSpeed = overclockResult.overclockSpeed;
        while (overclockTiers < tierDifference) {
            const candidateTiers = overclockTiers + 1;
            const candidate = overclocker.calculate(recipeModel, candidateTiers);
            if (candidate.overclockSpeed == overclockResult.overclockSpeed && candidate.overclockPower == overclockResult.overclockPower)
                break;
            if (candidate.overclockSpeed * candidate.overclockPower > voltageOverclockCap)
                break;
            const candidateDurationTicks = estimateDurationTicks(candidate.overclockSpeed);
            if (candidateDurationTicks < 1) {
                if (!machineInfo.subtick)
                    break;
                ++subtickOverclocks;
                subtickParallelFactor *= candidate.overclockSpeed / overclockResult.overclockSpeed;
            } else {
                effectiveOverclockSpeed = candidate.overclockSpeed;
                estimatedDurationTicks = candidateDurationTicks;
            }
            overclockTiers = candidateTiers;
            overclockResult = candidate;
        }
        estimatedDurationTicks = Math.max(1, estimatedDurationTicks);
        if (machineInfo.postOverclockDurationModifiers) {
            let modifiedTicks = Math.max(1, Math.floor(estimatedDurationTicks));
            for (const durationModifier of machineInfo.postOverclockDurationModifiers) {
                if (modifiedTicks > 1)
                    modifiedTicks = Math.max(1, Math.floor(modifiedTicks * GetParameter(durationModifier, recipeModel)));
            }
            estimatedDurationTicks = modifiedTicks;
        }
        if (machineInfo.durationModifiers || machineInfo.postOverclockDurationModifiers) {
            speedModifier = durationTicksForRounding / estimatedDurationTicks / effectiveOverclockSpeed;
        }
        let speedCorrectionFactor = 1.0;
        if (estimatedDurationTicks > 1) {
            const roundedEstimatedDurationTicks = Math.floor(estimatedDurationTicks);
            speedCorrectionFactor = estimatedDurationTicks / roundedEstimatedDurationTicks;
        }

        recipeModel.overclockFactor = effectiveOverclockSpeed * speedModifier * speedCorrectionFactor * parallels * subtickParallelFactor;
        recipeModel.powerFactor = amperage * overclockResult.overclockPower * energyModifier / speedModifier / speedCorrectionFactor;
        recipeModel.parallels = parallels * subtickParallelFactor;
        if (machineInfo.truncateFinalEuPerTick) {
            const euPerTick = Math.abs(gtRecipe.voltage) * recipeModel.overclockFactor * recipeModel.powerFactor;
            const tolerance = Math.abs(euPerTick) * Number.EPSILON * 4;
            recipeModel.powerFactor *= Math.floor(euPerTick + tolerance) / euPerTick;
        }
        recipeModel.overclockTiers = overclockTiers;
        recipeModel.overclockName = overclockResult.overclockName;

        if (recipeModel.fixedCrafterCount) {
            let crafterName = `fixed_${recipeModel.iid}`;
            let fixedRecipesPerMinute = recipeModel.fixedCrafterCount * recipeModel.overclockFactor / recipe.gtRecipe.durationMinutes;
            model.variables[varName][crafterName] = 1;
            model.constraints[crafterName] = {equal:fixedRecipesPerMinute};
        }
    }

    let recipeItems = machineInfo?.recipe ? machineInfo.recipe(recipeModel, recipeModel.choices, recipe.items) : recipe.items;
    recipeModel.recipeItems = recipeItems;

    for (const slot of recipeItems) {
        const goods = slot.goods;
        let amount = slot.amount * BoostedProbability(slot, recipeModel.overclockTiers);
        let container = goods instanceof Item && goods.container;

        if (slot.type == RecipeIoType.OreDictInput || slot.type == RecipeIoType.FluidOreDictInput) {
            collection.AddInputOreDict(goods, amount, varName, recipeModel);
        } else if (container) {
            if (slot.type == RecipeIoType.ItemOutput) {
                collection.AddOutput(container.fluid, amount * container.amount, varName);
                collection.AddOutput(container.empty, amount, varName);
            } else if (slot.type == RecipeIoType.ItemInput) {
                collection.AddInput(container.fluid, amount * container.amount, varName);
                collection.AddInput(container.empty, amount, varName);
            }
        } else {
            if (slot.type == RecipeIoType.ItemOutput || slot.type == RecipeIoType.FluidOutput) {
                collection.AddOutput(goods, amount, varName);
            } else if (slot.type == RecipeIoType.ItemInput || slot.type == RecipeIoType.FluidInput) {
                collection.AddInput(goods, amount, varName);
            }
        }
    }
}

function CreateAndMatchLinks(group:RecipeGroupModel, model:Model, collection:LinkCollection)
{
    for (const child of group.elements) {
        if (child instanceof RecipeModel) {
            PreProcessRecipe(child, model, collection);
        } else if (child instanceof RecipeGroupModel) {
            let childCollection:LinkCollection = new LinkCollection();
            CreateAndMatchLinks(child, model, childCollection);
            collection.Merge(childCollection);
        }
    }

    console.log("Raw collection",collection);

    let matchedOutputs: {[key:string]:boolean} = {};
    group.actualLinks = {...group.links};

    for (const key of Object.keys(collection.inputOreDict)) {
        var oreDict = Repository.current.GetById<OreDict>(key)!;
        for (const item of oreDict.items) {
            let algorithm = group.links[item.id] || LinkAlgorithm.Match;
            if (collection.output[item.id] === undefined)
                continue;
            // Despite the fact that we are ignoring the link, we still need to select the ore dict item to have the same item in production and consumption
            for (const recipe of collection.inputOreDictRecipe[key])
                recipe.selectedOreDicts[key] = item;
            if (algorithm === LinkAlgorithm.Ignore)
                continue;

            CreateLinkByAlgorithm(model, algorithm, group, item.id, key, collection.inputOreDict, matchedOutputs, collection.output[item.id]);
            break
        }
    }

    for (const key of Object.keys(collection.input)) {
        var algorithm = group.links[key] || LinkAlgorithm.Match;
        if (algorithm === LinkAlgorithm.Ignore || collection.output[key] === undefined)
            continue;

        CreateLinkByAlgorithm(model, algorithm, group, key, key, collection.input, matchedOutputs, collection.output[key]);
    }

    for (const key in matchedOutputs) {
        var linkName = `link_${group.iid}_${key}`;
        MatchVariablesToConstraints(model, linkName, collection.output[key]);
        delete collection.output[key];
    }

    return collection;
}

function ApplySolutionRecipe(recipeModel:RecipeModel, solution:Solution):void
{
    let flow:FlowInformation = new FlowInformation();
    recipeModel.flow = flow;
    let name = `recipe_${recipeModel.iid}`;
    let recipe = recipeModel.recipe;
    let solutionValue = (solution[name] || 0) as number;
    recipeModel.recipesPerMinute = solutionValue;
    recipeModel.crafterCount = 0;
    for (const item of recipeModel.recipeItems) {
        var goods:RecipeObject = item.goods;
        if ((item.type == RecipeIoType.OreDictInput || item.type == RecipeIoType.FluidOreDictInput) && recipeModel.selectedOreDicts[item.goods.id])
            goods = recipeModel.selectedOreDicts[item.goods.id];

        var isProduction = item.type == RecipeIoType.FluidOutput || item.type == RecipeIoType.ItemOutput;
        let amount = item.amount * BoostedProbability(item, recipeModel.overclockTiers) * solutionValue;
        let container = goods instanceof Item && goods.container;
        if (container) {
            flow.Add(container.fluid, amount * container.amount, isProduction);
            flow.Add(container.empty, amount, isProduction);
        } else flow.Add(goods, amount, isProduction);
    }

    let gtRecipe = recipe?.gtRecipe;
    if (gtRecipe && gtRecipe.durationTicks > 0) {
        flow.energy[recipeModel.voltageTier] = gtRecipe.durationMinutes * gtRecipe.voltage * solutionValue * recipeModel.powerFactor;
        recipeModel.crafterCount = solutionValue * gtRecipe.durationMinutes / recipeModel.overclockFactor;
    }
}

function ApplySolutionGroup(group:RecipeGroupModel, solution:Solution, model:Model, feasible:boolean):void
{
    for (const child of group.elements) {
        if (child instanceof RecipeModel)
            ApplySolutionRecipe(child, solution);
        else if (child instanceof RecipeGroupModel)
            ApplySolutionGroup(child, solution, model, feasible);
    }

    let flow:FlowInformation = new FlowInformation();
    group.flow = flow;
    for (const child of group.elements) {
        flow.Merge(child.flow);
    }
    for (const link in group.actualLinks) {
        let delta = (flow.input[link] || 0) - (flow.output[link] || 0);
        if (delta > 0.01) {
            flow.input[link] = delta;
            delete flow.output[link];
        } else if (delta < -0.01) {
            flow.output[link] = -delta;
            delete flow.input[link];
        } else {
            delete flow.input[link];
            delete flow.output[link];
        }
    }
}

function HasFixedCrafters(group:RecipeGroupModel):boolean
{
    return group.elements.some(child => child instanceof RecipeGroupModel
        ? HasFixedCrafters(child)
        : (child as RecipeModel).fixedCrafterCount !== undefined && (child as RecipeModel).fixedCrafterCount !== 0);
}

export function SolvePage(page:PageModel):void
{
    try {
        solvingPage = page;
        let model:Model = {
            optimize: "obj",
            opType: "min",
            constraints: {},
            variables: {},
        }
        let timeUnit = page.settings.timeUnit;
        let timeScale = timeUnit === "hour" ? 1/60: timeUnit === "sec" ? 60 : timeUnit === "tick" ? 20 * 60: 1;
        page.timeScale = timeScale;
        let collection:LinkCollection = new LinkCollection();
        for (const product of page.products) {
            if (product.amount > 0) {
                collection.input[product.goodsId] = {"_amount": -product.amount};
            } else {
                collection.output[product.goodsId] = {"_amount": product.amount};
            }
        }
        hasFixedCrafters = HasFixedCrafters(page.rootGroup);
        CreateAndMatchLinks(page.rootGroup, model, collection);
        console.log("Solve model",model);

        let solution:Solution;
        if (hasFixedCrafters) {
            // Phase 1: the smallest surplus that makes the model feasible.
            const surplusSolution = window.solver.Solve({...model, optimize: SURPLUS_OBJECTIVE, opType: "min"});
            if (surplusSolution.feasible) {
                const minSurplus = Math.max(0, surplusSolution.result || 0);
                // Phase 2: the usual objective, keeping the surplus at that minimum.
                model.constraints[SURPLUS_OBJECTIVE] = {max: minSurplus * (1 + 1e-9) + 1e-9};
            }
            solution = window.solver.Solve(model);
        } else {
            solution = window.solver.Solve(model);
        }
        console.log("Solve solution",solution);
        page.status = solution.feasible ? solution.bounded ? "solved" : "unbounded" : "infeasible";
        ApplySolutionGroup(page.rootGroup, solution, model, solution.feasible);
    } catch (error) {
        console.error("Error solving page",error);
    }
}
