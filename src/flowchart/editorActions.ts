import { BuildMachineFromCrafter, GetSingleBlockMachine } from "../machines.js";
import {
    GetByIid,
    LinkAlgorithm,
    PageModel,
    ProductModel,
    RecipeGroupEntry,
    RecipeGroupModel,
    RecipeModel,
    UpdateProject,
} from "../page.js";
import { Fluid, Goods, Item, Recipe, Repository } from "../repository.js";

export interface GroupListItem {
    group: RecipeGroupModel;
    depth: number;
    label: string;
}

export interface AvailableCrafterOption {
    item: Item;
    displayName: string;
    isSingleblock: boolean;
    isMultiblock: boolean;
    isSelected: boolean;
    isDefault: boolean;
}

export function addProductToPage(
    targetPage: PageModel,
    goods: Goods,
    amountInCurrentUnit?: number
): ProductModel {
    const defaultAmt = goods instanceof Fluid ? 1000 : 1;
    const rawAmount = amountInCurrentUnit ?? defaultAmt;
    const product = new ProductModel({
        goodsId: goods.id,
        amount: rawAmount * (targetPage.timeScale || 1),
    });
    targetPage.products.push(product);
    UpdateProject();
    return product;
}

export function updateProductAmount(
    targetPage: PageModel,
    productIid: number,
    amountInCurrentUnit: number
): boolean {
    if (!Number.isFinite(amountInCurrentUnit)) return false;
    const product = targetPage.products.find(p => p.iid === productIid);
    if (!product) return false;
    product.amount = amountInCurrentUnit * (targetPage.timeScale || 1);
    UpdateProject();
    return true;
}

export function removeProductFromPage(targetPage: PageModel, productIid: number): boolean {
    const idx = targetPage.products.findIndex(p => p.iid === productIid);
    if (idx === -1) return false;
    targetPage.products.splice(idx, 1);
    UpdateProject();
    return true;
}

export function upsertProductGoal(
    targetPage: PageModel,
    goodsId: string,
    amountInCurrentUnit: number
): ProductModel | null {
    if (!Number.isFinite(amountInCurrentUnit) || amountInCurrentUnit === 0) return null;
    const existing = targetPage.products.find(p => p.goodsId === goodsId);
    const scaled = amountInCurrentUnit * (targetPage.timeScale || 1);
    if (existing) {
        existing.amount = scaled;
        UpdateProject();
        return existing;
    }
    const product = new ProductModel({ goodsId, amount: scaled });
    targetPage.products.push(product);
    UpdateProject();
    return product;
}

export function addRecipeToGroup(
    targetPage: PageModel,
    recipe: Recipe,
    group: RecipeGroupModel
): RecipeModel {
    const minVoltage = targetPage.settings.minVoltage ?? 0;
    const recipeVoltage = recipe.gtRecipe?.voltageTier ?? 0;
    const voltageTier = Math.max(recipeVoltage, minVoltage);
    const model = new RecipeModel({ recipeId: recipe.id, voltageTier });
    group.elements.push(model);
    UpdateProject();
    return model;
}

export function replaceRecipe(recipeModel: RecipeModel, newRecipe: Recipe): void {
    const wasSameMultiblockValid =
        recipeModel.multiblockCrafter !== null &&
        newRecipe.recipeType.multiblocks.includes(recipeModel.multiblockCrafter);
    recipeModel.recipeId = newRecipe.id;
    recipeModel.voltageTier = Math.max(newRecipe.gtRecipe?.voltageTier ?? 0, recipeModel.voltageTier);
    if (wasSameMultiblockValid) {
        recipeModel.crafter = undefined;
        recipeModel.userChoices = {};
        recipeModel.choices = {};
    }
    UpdateProject();
}

export function deleteRecipeFromGroup(recipeIid: number): boolean {
    const res = GetByIid(recipeIid);
    if (!res || !(res.current instanceof RecipeModel) || !(res.parent instanceof RecipeGroupModel)) {
        return false;
    }
    const idx = res.parent.elements.findIndex(el => el.iid === recipeIid);
    if (idx === -1) return false;
    res.parent.elements.splice(idx, 1);
    UpdateProject();
    return true;
}

export function setRecipeCrafter(recipeModel: RecipeModel, crafterGoodsId: string | null): void {
    const recipe = recipeModel.recipe ?? Repository.current?.GetById<Recipe>(recipeModel.recipeId);
    if (crafterGoodsId) {
        const crafter = Repository.current?.GetById<Item>(crafterGoodsId) ?? null;
        if (crafter && recipe?.recipeType.multiblocks.includes(crafter)) {
            recipeModel.crafter = crafter.id;
        } else {
            recipeModel.crafter = undefined;
        }
    } else {
        recipeModel.crafter = undefined;
    }
    UpdateProject();
}

export function toggleDefaultCrafter(
    targetPage: PageModel,
    recipeTypeName: string,
    crafterGoodsId: string
): void {
    if (targetPage.settings.defaultCrafters[recipeTypeName] === crafterGoodsId) {
        delete targetPage.settings.defaultCrafters[recipeTypeName];
    } else {
        targetPage.settings.defaultCrafters[recipeTypeName] = crafterGoodsId;
    }
    UpdateProject();
}

export function setRecipeVoltageTier(recipeModel: RecipeModel, tier: number): void {
    if (!Number.isFinite(tier)) return;
    recipeModel.voltageTier = Math.max(0, Math.floor(tier));
    UpdateProject();
}

export function setRecipeMachineChoice(
    recipeModel: RecipeModel,
    choiceKey: string,
    value: number
): void {
    if (!Number.isFinite(value)) return;
    recipeModel.userChoices[choiceKey] = value;
    UpdateProject();
}

export function setRecipeFixedCrafterCount(
    recipeModel: RecipeModel,
    count: number | undefined
): void {
    if (count !== undefined && !Number.isFinite(count)) return;
    recipeModel.fixedCrafterCount = count !== undefined ? Math.max(0, count) : undefined;
    UpdateProject();
}

/** Drops every user-dragged node position so the auto layout takes over again. */
export function resetFlowchartPositions(group: RecipeGroupModel): void {
    const walk = (g: RecipeGroupModel) => {
        for (const el of g.elements) {
            if (el instanceof RecipeModel) el.flowchartPos = undefined;
            else if (el instanceof RecipeGroupModel) walk(el);
        }
    };
    walk(group);
    UpdateProject(true);
}

export function toggleGroupLinkIgnore(group: RecipeGroupModel, goodsId: string): boolean {
    if (group.links[goodsId] === LinkAlgorithm.Ignore) {
        delete group.links[goodsId];
        UpdateProject();
        return false;
    }
    group.links[goodsId] = LinkAlgorithm.Ignore;
    UpdateProject();
    return true;
}

export function addSubgroup(parentGroup: RecipeGroupModel, name: string = "Group"): RecipeGroupModel {
    const sub = new RecipeGroupModel({ name: name.trim() || "Group" });
    parentGroup.elements.push(sub);
    UpdateProject();
    return sub;
}

export function renameGroup(group: RecipeGroupModel, name: string): void {
    group.name = name.trim() || "Group";
    UpdateProject(true);
}

export function deleteGroup(groupIid: number): boolean {
    const res = GetByIid(groupIid);
    if (!res || !(res.current instanceof RecipeGroupModel) || !(res.parent instanceof RecipeGroupModel)) {
        return false;
    }
    const idx = res.parent.elements.findIndex(el => el.iid === groupIid);
    if (idx === -1) return false;
    res.parent.elements.splice(idx, 1);
    UpdateProject();
    return true;
}

function isGroupDescendant(candidateGroup: RecipeGroupModel, targetGroup: RecipeGroupModel): boolean {
    if (candidateGroup.iid === targetGroup.iid) return true;
    for (const child of candidateGroup.elements) {
        if (child instanceof RecipeGroupModel && isGroupDescendant(child, targetGroup)) {
            return true;
        }
    }
    return false;
}

export function moveEntryToGroup(entryIid: number, targetGroupIid: number): boolean {
    const entryRes = GetByIid(entryIid);
    const targetRes = GetByIid(targetGroupIid);
    if (
        !entryRes ||
        !targetRes ||
        !(entryRes.current instanceof RecipeGroupEntry) ||
        !(entryRes.parent instanceof RecipeGroupModel) ||
        !(targetRes.current instanceof RecipeGroupModel)
    ) {
        return false;
    }
    const entry = entryRes.current;
    const oldParent = entryRes.parent;
    const targetGroup = targetRes.current;
    if (oldParent.iid === targetGroup.iid) return false;
    if (entry instanceof RecipeGroupModel && isGroupDescendant(entry, targetGroup)) {
        return false;
    }
    const idx = oldParent.elements.findIndex(el => el.iid === entryIid);
    if (idx === -1) return false;
    oldParent.elements.splice(idx, 1);
    targetGroup.elements.push(entry);
    UpdateProject();
    return true;
}

export function listAllGroups(rootGroup: RecipeGroupModel): GroupListItem[] {
    const items: GroupListItem[] = [];
    const walk = (group: RecipeGroupModel, depth: number) => {
        const prefix = depth === 0 ? "" : `${"  ".repeat(depth)}└ `;
        const baseName = depth === 0 ? "Root (Top Level)" : group.name?.trim() || "Group";
        items.push({
            group,
            depth,
            label: `${prefix}${baseName}`,
        });
        for (const el of group.elements) {
            if (el instanceof RecipeGroupModel) {
                walk(el, depth + 1);
            }
        }
    };
    walk(rootGroup, 0);
    return items;
}

export function getAvailableCrafters(
    recipeModel: RecipeModel,
    targetPage: PageModel
): AvailableCrafterOption[] {
    const recipe = recipeModel.recipe ?? Repository.current?.GetById<Recipe>(recipeModel.recipeId);
    if (!recipe) return [];
    const recipeType = recipe.recipeType;
    const rawItems: Item[] = [];

    const tryAdd = (item: Item | null | undefined) => {
        if (!item) return;
        const machine = BuildMachineFromCrafter(item, recipeType);
        const excluded = machine?.excludesRecipe ? machine.excludesRecipe(recipe) : false;
        if (!excluded && !rawItems.includes(item)) {
            rawItems.push(item);
        }
    };

    if (recipeType.singleblocks.length > 0) {
        const singleblock = recipeType.singleblocks[recipeModel.voltageTier];
        if (singleblock) {
            const machine = GetSingleBlockMachine(recipeType);
            const excluded = machine?.excludesRecipe ? machine.excludesRecipe(recipe) : false;
            if (!excluded) rawItems.push(singleblock);
        } else {
            tryAdd(recipeType.defaultCrafter);
        }
    }

    for (const multiblock of recipeType.multiblocks) {
        tryAdd(multiblock);
    }

    return rawItems.map(item => {
        const isSingleblock = recipeType.singleblocks.includes(item);
        const isMultiblock = recipeType.multiblocks.includes(item);
        const displayName = isSingleblock ? `Singleblock ${recipeType.name}` : item.name;
        const isSelected = isMultiblock
            ? recipeModel.multiblockCrafter?.id === item.id
            : recipeModel.multiblockCrafter === null;
        const isDefault =
            isMultiblock && targetPage.settings.defaultCrafters?.[recipeType.name] === item.id;
        return {
            item,
            displayName,
            isSingleblock,
            isMultiblock,
            isSelected,
            isDefault,
        };
    });
}
