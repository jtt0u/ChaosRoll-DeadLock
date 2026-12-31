"use strict";

globalThis.ChaosRollMatchStats = (function () {
    var heroLabels = new Map();
    var ammoWidths = new Map();
    var replacedLabels = new Map();
    var rollBadges = new Map();
    var tooltipLabels = new Map();
    var cardLabels = new Map();
    var cardStats = null;
    var heroTooltip = null;
    var abilities = [null, null, null, null];
    var localized = new Map();

    function parse(raw) {
        try { return JSON.parse(raw); }
        catch (error) { return null; }
    }

    function patchLabel(patches, label, value, binding) {
        patches.set(label, { value: value, binding: binding });
        if (label.text !== value) label.text = value;
    }

    function restoreUnused(previous, current) {
        previous.forEach(function (patch, label) {
            if (current.has(label) || !label.IsValid()) return;
            if (patch.original !== undefined && label.text !== patch.value) return;
            if (label.SetLocString) label.SetLocString(patch.binding);
            else label.text = patch.binding;
        });
    }

    function localize(key, panel, fallback) {
        var token = "#" + key.replace(/^#/, "");
        if (!localized.has(token)) {
            var text = $.Localize(token, panel);
            localized.set(token, text && text !== token && text !== token.substring(1) ? text : null);
        }
        return localized.get(token) || fallback;
    }

    function replaceLabel(active, stock, id, value, className) {
        var entry = replacedLabels.get(stock);
        if (!entry || !entry.label.IsValid()) {
            var parent = stock.GetParent();
            var label = $.CreatePanel("Label", parent, id);
            if (className) label.AddClass(className);
            label.hittest = false;
            parent.MoveChildBefore(label, stock);
            entry = { label: label, visibility: entry ? entry.visibility : stock.style.visibility || null };
            replacedLabels.set(stock, entry);
        }
        active.add(stock);
        if (stock.style.visibility !== "collapse") stock.style.visibility = "collapse";
        if (entry.label.text !== value) entry.label.text = value;
    }

    function restoreReplacedLabels(active) {
        replacedLabels.forEach(function (entry, stock) {
            if (active.has(stock)) return;
            if (stock.IsValid()) stock.style.visibility = entry.visibility;
            if (entry.label.IsValid()) {
                entry.label.visible = false;
                entry.label.DeleteAsync(0);
            }
            replacedLabels.delete(stock);
        });
    }

    function renderRollBadge(active, parent, delta, inHealthTile) {
        if (!parent || !Number.isFinite(delta) || delta === 0) return;
        var badge = rollBadges.get(parent);
        if (!badge || !badge.IsValid()) {
            badge = $.CreatePanel("Label", parent, "ChaosRollStatDelta");
            badge.hittest = false;
            badge.style.fontSize = "12px";
            badge.style.fontWeight = "bold";
            badge.style.padding = "0px";
            badge.style.verticalAlign = inHealthTile ? "bottom" : "middle";
            badge.style.marginLeft = inHealthTile ? "0px" : "4px";
            if (inHealthTile) {
                badge.style.horizontalAlign = "center";
                badge.style.marginTop = "0px";
                badge.style.marginBottom = "6px";
            }
            rollBadges.set(parent, badge);
        }
        active.add(parent);
        var text = (delta > 0 ? "+" : "\u2212") + Math.abs(delta);
        var color = delta > 0 ? "#a4c991" : "#edaa88";
        if (badge.text !== text) badge.text = text;
        if (badge.style.color !== color) badge.style.color = color;
    }

    function restoreRollBadges(active) {
        rollBadges.forEach(function (badge, parent) {
            if (active.has(parent)) return;
            if (badge.IsValid()) {
                badge.visible = false;
                badge.DeleteAsync(0);
            }
            rollBadges.delete(parent);
        });
    }

    // A native total can already include the roll, items and temporary effects.
    // Only correct a stock base. Never use our previous patch as the next input.
    function patchStat(labels, previous, label, name, suffix, binding) {
        var stats = cardStats;
        if (Number.isFinite(stats[name])) {
            var value = name === "ReloadTime" ? Number(stats[name].toFixed(2)) : stats[name];
            patchLabel(labels, label, value + suffix, binding);
            return;
        }
        var rolled = stats.RollBases && stats.RollBases[name];
        var delta = stats.RollDeltas && stats.RollDeltas[name];
        if (!Number.isFinite(rolled) || !Number.isFinite(delta)) return;
        var old = previous.get(label);
        var original = old && old.original !== undefined && label.text === old.value ? old.original : label.text;
        var match = /^([+\-]?\d+(?:\.\d+)?)\s*[^\d]*$/.exec(textOnly(original).replace(",", ".").replace("\u2212", "-"));
        if (!match) return;
        var shown = Number(match[1]);
        var stock = rolled - delta;
        // Some layouts show the full multiplier (100%), others the bonus (0%).
        if ((name === "AbilityRange" || name === "AbilityDuration" || name === "LifestealEffectiveness")
            && (shown === 0 || shown === 100) && Math.abs(Math.abs(stock - shown) - 100) < 0.01) {
            rolled = shown + delta;
            stock = shown;
        }
        if (Math.abs(shown - stock) > 0.011 && shown !== Number(stock.toFixed(1)) && shown !== Math.round(stock)) return;
        var corrected = Number(rolled.toFixed(2)) + suffix;
        labels.set(label, { value: corrected, binding: binding, original: original });
        if (label.text !== corrected) label.text = corrected;
    }

    function renderActiveRollDeltas(container, deltas, labels, badges) {
        // The active panel uses separate visible rows above its legacy stat block.
        [["Health", "maxHealthContainer"], ["Ammo", "clipSizeContainer"],
            ["Regen", "regenPerSecondContainer"], ["MoveSpeed", "speedDisplayContainer"],
            ["BaseBulletDamage", "bulletDamageContainer"], ["Spirit", "spiritContainer"],
            ["AbilityDuration", "abilityDurationContainer"], ["AbilityRange", "abilityRangeContainer"],
            ["Stamina", "staminaContainer"], ["SprintSpeed", "sprintSpeedContainer"],
            ["SpiritResist", "techResistContainer"], ["MeleeResist", "meleeResistContainer"],
            ["DebuffResist", "debuffResistContainer"]]
            .forEach(function (entry) {
                var name = entry[0];
                var delta = deltas[name];
                if (name !== "Health" && name !== "Ammo" && name !== "Stamina" && !delta) return;
                var row = container.FindChildTraverse(entry[1]);
                var number = row && row.FindChildrenWithClassTraverse("statNumber")[0];
                if (!number) return;
                if (name !== "BaseBulletDamage")
                    patchStat(labels, heroLabels, number, name, "", "{s:value}");
                // The native bullet row shows effective damage. Its badge describes the base roll.
                if (delta) renderRollBadge(badges, number.GetParent(), delta, false);
            });
    }

    function sizeAmmoLabels(current, capacities, maximum) {
        var active = new Map();
        if (maximum > 0) {
            // Reserve room for the full magazine, including bonus rounds. The native
            // current_clip_ammo binding still updates on every shot.
            var digits = String(maximum).length;
            current.forEach(function (label) {
                digits = Math.max(digits, label.text.replace(/\D/g, "").length);
            });
            if (digits > 3) {
                // Grow both sides of the centered row equally so the slash stays put.
                var extra = (digits - 3) * 16;
                function widen(label, base) {
                    var width = (base + extra) + "px";
                    var original = ammoWidths.has(label) ? ammoWidths.get(label) : label.style.width || null;
                    active.set(label, original);
                    if (label.style.width !== width) label.style.width = width;
                }
                current.forEach(function (label) { widen(label, 32); });
                capacities.forEach(function (label) {
                    if (label.id !== "ChaosRollAmmoMaximum") widen(label, 50);
                });
            }
        }
        ammoWidths.forEach(function (width, label) {
            if (!active.has(label) && label.IsValid()) label.style.width = width;
        });
        ammoWidths = active;
    }

    function renderHeroStats(hud, stats, ammo) {
        var labels = new Map();
        var replacements = new Set();
        var badges = new Set();
        var maximum = ammo ? Number(ammo[2]) : stats && stats.Ammo;
        cardStats = stats;
        if (stats && maximum > 0) stats.Ammo = maximum;
        if (stats) {
            var deltas = stats.RollDeltas || {};
            var health = hud.FindChildTraverse("health_and_abilities_container");
            if (health && Number.isFinite(stats.Regen)) {
                health.FindChildrenWithClassTraverse("regen_value").forEach(function (label) {
                    patchLabel(labels, label, String(stats.Regen), "{s:HealthRegen}");
                });
                health.FindChildrenWithClassTraverse("healthRegenLabel").forEach(function (label) {
                    patchLabel(labels, label, stats.Regen + "/s", "{f:health_regen}/s");
                });
            }
            ["hudPlayerStats", "hudActivePlayerStats"].forEach(function (panelId) {
                var container = hud.FindChildTraverse(panelId);
                if (!container) return;
                var active = panelId === "hudActivePlayerStats";
                if (active && Number.isFinite(stats.ReloadTime)) {
                    var reloadRow = container.FindChildTraverse("reloadTimeContainer");
                    var reload = reloadRow && reloadRow.FindChildrenWithClassTraverse("statNumber")[0];
                    if (reload) patchLabel(labels, reload, reloadText(stats.ReloadTime, reload), "{s:value}");
                }
                ["Health", "Ammo", "Regen", "MoveSpeed", "Spirit", "AbilityDuration", "AbilityRange", "SpiritResist"].forEach(function (id) {
                    if (!Number.isFinite(stats[id]) && !(stats.RollBases && Number.isFinite(stats.RollBases[id]))) return;
                    var row = container.FindChildTraverse(active && id === "Health" ? "Vitality" : id);
                    var label = row && row.FindChildTraverse("stat_label");
                    if (!label) return;
                    var suffix = id === "Health" ? " " + localize("ActivePlayerStats_Health", row, "HP")
                        : id === "AbilityDuration" || id === "AbilityRange" || id === "SpiritResist" ? "%" : "";
                    patchStat(labels, heroLabels, label, id, suffix, active ? "{s:stat_value}" : "{s:value}");
                    if (!active) renderRollBadge(badges, row, deltas[id], id === "Health");
                });
                var bullet = container.FindChildTraverse("BulletDamage");
                var damage = bullet && bullet.FindChildTraverse("stat_label");
                if (damage && Number.isFinite(stats.BaseBulletDamage))
                    replaceLabel(replacements, damage, "ChaosRollBaseBulletDamage", stats.BaseBulletDamage + " (base)");
                if (active) renderActiveRollDeltas(container, deltas, labels, badges);
                else if (damage) renderRollBadge(badges, bullet, deltas.BaseBulletDamage, false);
            });
        }
        var crosshair = maximum > 0 ? hud.FindChildTraverse("crosshair") || hud : null;
        var capacities = crosshair ? crosshair.FindChildrenWithClassTraverse("weapon_ammo_max") : [];
        sizeAmmoLabels(crosshair ? crosshair.FindChildrenWithClassTraverse("weapon_ammo") : [], capacities, maximum);
        capacities.forEach(function (stock) {
            // The crosshair outlives the addon on UI resync. Reuse its native label.
            if (stock.id === "ChaosRollAmmoMaximum") {
                stock.visible = false;
                stock.DeleteAsync(0);
                return;
            }
            patchLabel(labels, stock, " / " + maximum, " / {i:max_clip_ammp}");
        });
        restoreReplacedLabels(replacements);
        restoreRollBadges(badges);
        restoreUnused(heroLabels, labels);
        heroLabels = labels;
    }

    function textOnly(text) {
        return text.replace(/<[^>]*>/g, "").trim();
    }

    function comparableText(text) {
        return textOnly(text).replace(/\s+/g, " ").toLocaleLowerCase();
    }

    function propertyNames(ability, field, panel) {
        return [localize(ability.name + "_" + field.name + "_label", panel, ""),
            localize(field.label + "_label", panel, ""), localize(field.name + "_label", panel, "")]
            .filter(Boolean).map(textOnly);
    }

    function formatValue(field, value, panel) {
        return String(value) + localize(field.label + "_postfix", panel,
            localize(field.name + "_postfix", panel, ""));
    }

    function patchProperty(patches, panel, field, current) {
        panel.FindChildrenWithClassTraverse("CurrentValue").forEach(function (label) {
            patchLabel(patches, label, formatValue(field, current, label), "{s:current_value}");
        });
        panel.FindChildrenWithClassTraverse("BaseValue").forEach(function (label) {
            patchLabel(patches, label, formatValue(field, field.base, label), "{s:base_value}");
        });
    }

    function applyAbilityProperties(details, ability) {
        var labels = new Map();
        var names = details.FindChildrenWithClassTraverse("AbilityPropertyName")
            .concat(details.FindChildrenWithClassTraverse("StatusEffectPropertyName"));
        ability.fields.forEach(function (field) {
            if (!Number.isFinite(field.current)) return;
            var common = details.FindChildTraverse(field.name);
            if (common) patchProperty(labels, common, field, field.current);
            var aliases = propertyNames(ability, field, details).map(comparableText);
            names.forEach(function (name) {
                if (aliases.indexOf(comparableText(name.text)) !== -1) patchProperty(labels, name.GetParent(), field, field.current);
            });
        });
        restoreUnused(tooltipLabels, labels);
        tooltipLabels = labels;
    }

    function clearTooltipLabels() {
        restoreUnused(tooltipLabels, new Map());
        tooltipLabels.clear();
    }

    function visible(panel) {
        for (var parent = panel; parent; parent = parent.GetParent()) {
            if (!parent.visible) return false;
        }
        return true;
    }

    function reloadText(seconds, panel) {
        return String(Number(seconds.toFixed(2))) + localize("StatDesc_ReloadTime_postfix", panel, "s");
    }

    // CitadelHeroStats builds separate tables on hover. Only look up the
    // localized names in the relevant table, never in the secondary weapon.
    var tables = {
        InitialWeaponStatsContainer: [
            ["ReloadTime", "ReloadTime", "Reload Time", "s"], ["Ammo", "ClipSizeBonus", "Ammo"]
        ],
        InitialSpiritStatsContainer: [
            ["AbilityRange", "TechRange", "Ability Range", "%"],
            ["AbilityDuration", "TechDuration", "Ability Duration", "%"],
            ["Spirit", "TechPower", "Spirit Power"]
        ],
        InitialArmorStatsContainer: [
            ["Health", "MaxHealth", "Max Health"], ["Regen", "BaseHealthRegen", "Health Regen"],
            ["Regen", "HealthRegen", "Health Regen"],
            ["SpiritResist", "TechArmorDamageReduction", "Spirit Resist", "%"],
            ["MeleeResist", "MeleeResist", "Melee Resist", "%"],
            ["DebuffResist", "DebuffResist", "Debuff Resist", "%"],
            ["LifestealEffectiveness", "SpiritLifestealEffectiveness", "Lifesteal Effectiveness", "%"]
        ],
        OtherArmorStatsContainer: [
            ["MoveSpeed", "RunSpeed", "Move Speed", "m"], ["SprintSpeed", "SprintSpeed", "Sprint Speed", "m"],
            ["Stamina", "Stamina", "Stamina"], ["StaminaCooldown", "StaminaCooldown", "Stamina Cooldown", "s"],
            ["DashSpeed", "DashSpeedInMeters", "Dash Speed", "m/s"]
        ]
    };
    var tableRows = new Map();

    function renderTable(labels, id, container) {
        var rows = tableRows.get(id);
        if (!rows) {
            rows = new Map();
            tables[id].forEach(function (entry) {
                var token = "StatDesc_" + entry[1];
                var suffix = entry[3] ? localize(token + "_postfix", container, entry[3]) : "";
                var field = { name: entry[0], suffix: suffix };
                rows.set(comparableText(localize(token, container, entry[2])), field);
                rows.set(comparableText(localize(token + "_postvalue_label", container, entry[2])), field);
            });
            tableRows.set(id, rows);
        }
        container.FindChildrenWithClassTraverse("AttributeContents").forEach(function (row) {
            var description = row.FindChildTraverse("AdditionalText");
            var field = description && rows.get(comparableText(description.text));
            if (!field) return;
            var base = row.FindChildTraverse("BaseLabel");
            var modified = row.FindChildTraverse("ModifiedLabel");
            if (base) patchStat(labels, cardLabels, base, field.name, field.suffix, "{s:attribute_base_value}");
            if (modified) patchStat(labels, cardLabels, modified, field.name, field.suffix, "{s:attribute_modified_value}");
        });
    }

    function renderHeroTooltip(hud) {
        var labels = new Map();
        if (hud && cardStats) {
            if (!heroTooltip || !heroTooltip.IsValid()) {
                var top = hud;
                while (top.GetParent && top.GetParent()) top = top.GetParent();
                heroTooltip = top.FindChildTraverse && top.FindChildTraverse("HeroStatsTooltip");
            }
            if (heroTooltip && visible(heroTooltip)) {
                Object.keys(tables).forEach(function (id) {
                    var container = heroTooltip.FindChildTraverse(id);
                    if (container) renderTable(labels, id, container);
                });
            }
        }
        restoreUnused(cardLabels, labels);
        cardLabels = labels;
    }

    function renderTooltip(hud) {
        if (globalThis.ChaosRollNativeAbilities) return;
        var signature = hud.FindChildTraverse("hud_signature");
        var icons = signature ? signature.FindChildrenWithClassTraverse("ability_container") : [];
        var hovered = icons.find(function (icon) {
            return icon.BHasHoverStyle && icon.BHasHoverStyle();
        });
        var iconName = hovered && hovered.FindChildrenWithClassTraverse("ability_name")[0];
        if (!iconName) return clearTooltipLabels();
        var name = comparableText(iconName.text);
        var matches = abilities.map(function (entry) { return entry && entry.data; }).filter(function (entry) {
            return entry && comparableText(localize(entry.name, iconName, entry.name)) === name;
        });
        if (matches.length !== 1) return clearTooltipLabels();

        var top = hud;
        while (top.GetParent()) top = top.GetParent();
        var tooltip = top.FindChildrenWithClassTraverse("abilityDetailsTooltip").find(visible);
        var details = tooltip && tooltip.FindChildTraverse("AbilityDetailsPanel");
        var title = details && details.FindChildrenWithClassTraverse("AbilityName")[0];
        if (!title || comparableText(title.text) !== name) return clearTooltipLabels();
        applyAbilityProperties(details, matches[0]);
    }

    function render(api, hud, changed) {
        if (!hud) return clear();
        if (!changed || changed.indexOf("heroStats") !== -1 || changed.indexOf("ammo") !== -1) {
            var ammo = /^(\d+)\/([1-9]\d*)$/.exec(api.get("ammo", ""));
            renderHeroStats(hud, parse(api.get("heroStats", "")), ammo);
            renderHeroTooltip(hud);
        }
        // The synchronized client's native tooltip already uses the rolled
        // values, including upgrades. Avoid scanning and rewriting it on hover.
        if (globalThis.ChaosRollNativeAbilities) return;
        abilities.forEach(function (old, index) {
            var key = "ability" + (index + 1);
            if (changed && changed.indexOf(key) === -1) return;
            var raw = api.get(key, "");
            if (!old || old.raw !== raw) abilities[index] = { raw: raw, data: parse(raw) };
        });
        renderTooltip(hud);
    }

    function refresh(hud) {
        if (!hud) return clear();
        heroLabels.forEach(function (patch, label) {
            if (patch.original === undefined && label.IsValid() && label.text !== patch.value) label.text = patch.value;
        });
        replacedLabels.forEach(function (entry, stock) {
            if (stock.IsValid() && entry.label.IsValid() && stock.style.visibility !== "collapse")
                stock.style.visibility = "collapse";
        });
        renderHeroTooltip(hud);
        renderTooltip(hud);
    }

    function clear() {
        cardStats = heroTooltip = null;
        sizeAmmoLabels([], [], 0);
        renderHeroTooltip(null);
        restoreReplacedLabels(new Set());
        restoreRollBadges(new Set());
        clearTooltipLabels();
        restoreUnused(heroLabels, new Map());
        heroLabels.clear();
    }

    return { render: render, refresh: refresh, clear: clear };
})();
