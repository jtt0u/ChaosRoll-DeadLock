"use strict";

(function () {
    var healDuration = 0.12;
    var damageHold = 0.08;
    var damageFade = 0.28;
    var currentHealthLoc = "{i:r:current_health}";
    var totalHealthLoc = "/ {i:r:total_health}";
    var hudRoot = null;
    var hasSnapshot = false;
    var currentLabel = null;
    var totalLabel = null;
    var hidden = new Map();
    var fill = null;
    var damageFill = null;
    var healFill = null;
    var lastHealth = null;
    var damagePeak = 0;
    var damageUntil = 0;
    var damageTimer = null;
    var healTimer = null;
    var nextRescan = 0;
    var stopWatching = null;

    function cancelDamageFade() {
        if (damageTimer === null) return;
        $.CancelScheduled(damageTimer);
        damageTimer = null;
    }

    function clearDamage() {
        cancelDamageFade();
        damagePeak = 0;
        damageUntil = 0;
        if (!damageFill || !damageFill.IsValid()) return;
        damageFill.style.transitionDuration = "0s";
        damageFill.style.opacity = "0";
    }

    function clearHealing() {
        if (healTimer !== null) {
            $.CancelScheduled(healTimer);
            healTimer = null;
        }
        if (healFill && healFill.IsValid()) healFill.visible = false;
    }

    function restoreBar() {
        clearDamage();
        clearHealing();
        hidden.forEach(function (opacity, panel) {
            if (panel.IsValid()) panel.style.opacity = opacity;
        });
        hidden.clear();
        [fill, damageFill, healFill].forEach(function (panel) {
            if (!panel || !panel.IsValid()) return;
            panel.visible = false;
            panel.DeleteAsync(0);
        });
        fill = null;
        damageFill = null;
        healFill = null;
        lastHealth = null;
    }

    function bindLabel(previous, next, loc) {
        if (previous && previous !== next && previous.IsValid()) {
            if (previous.SetLocString) previous.SetLocString(loc);
            else previous.text = loc;
        }
        return next;
    }

    function restore() {
        restoreBar();
        currentLabel = bindLabel(currentLabel, null, currentHealthLoc);
        totalLabel = bindLabel(totalLabel, null, totalHealthLoc);
        hudRoot = null;
        hasSnapshot = false;
        nextRescan = 0;
        if (typeof ChaosRollMatchStats !== "undefined") ChaosRollMatchStats.clear();
    }

    function hide(panel) {
        if (panel && panel.IsValid() && panel.style.opacity !== "0") panel.style.opacity = "0";
    }

    function hideNativeBars(panels) {
        hidden.forEach(function (opacity, panel) {
            if (panels.indexOf(panel) !== -1) return;
            if (panel.IsValid()) panel.style.opacity = opacity;
            hidden.delete(panel);
        });
        panels.forEach(function (panel) {
            if (!panel) return;
            if (!hidden.has(panel)) hidden.set(panel, panel.style.opacity || null);
            hide(panel);
        });
    }

    function barLayer(parent, id) {
        var panel = $.CreatePanel("Panel", parent, id);
        panel.hittest = false;
        panel.style.width = "100%";
        panel.style.height = "100%";
        panel.style.verticalAlign = "bottom";
        panel.style.transformOrigin = "50% 100%";
        return panel;
    }

    function bindBar(healthHud) {
        var bars = healthHud && healthHud.FindChildTraverse("hud_health_bars");
        var bar = bars && bars.FindChildTraverse("health_bar");
        if (fill && (!bar || !fill.IsValid() || fill.GetParent() !== bar ||
            !damageFill.IsValid() || !healFill.IsValid())) restoreBar();
        if (!bar) return;

        var original = bar.FindChildrenWithClassTraverse("ProgressBarLeft").find(function (panel) {
            return panel.id !== "ChaosRollHealthFill";
        });
        if (!fill) {
            if (!original) return;
            // The overlays share the health bar's mask. The opaque fill covers their lower portion.
            damageFill = barLayer(bar, "ChaosRollDamageFill");
            damageFill.style.backgroundColor = "#cc340a";
            damageFill.style.opacity = "0";
            damageFill.style.transitionProperty = "opacity";
            damageFill.style.transitionTimingFunction = "ease-out";
            healFill = barLayer(bar, "ChaosRollHealFill");
            healFill.style.backgroundColor = "#7aa545";
            healFill.visible = false;
            fill = barLayer(bar, "ChaosRollHealthFill");
            fill.AddClass("ProgressBarLeft");
            fill.style.transitionProperty = "transform";
            fill.style.transitionTimingFunction = "linear";
        }
        hideNativeBars([original, bar.FindChildrenWithClassTraverse("ProgressBarMiddle")[0],
            bars.FindChildTraverse("pending_incoming_damage"), bars.FindChildTraverse("pending_incoming_heal")]);
    }

    function bindHud(root, snapshot) {
        hudRoot = root;
        hasSnapshot = snapshot;
        var health = root && root.FindChildTraverse("health_and_abilities_container");
        var current = snapshot && health && health.FindChildrenWithClassTraverse("currentHealthLabel")[0];
        var total = health && health.FindChildrenWithClassTraverse("totalHealthLabel")[0];
        currentLabel = bindLabel(currentLabel, current || null, currentHealthLoc);
        totalLabel = bindLabel(totalLabel, total || null, totalHealthLoc);
        if (snapshot) bindBar(health);
        else if (fill) restoreBar();
    }

    function setFill(panel, fraction) {
        // Transforms keep all three layers at a fixed layout size during animation.
        panel.style.transform = "scale3d(1, " + fraction.toFixed(5) + ", 1)";
    }

    function showDamage(previous, maximum) {
        var now = Date.now();
        damagePeak = now < damageUntil ? Math.max(previous, damagePeak) : previous;
        damageUntil = now + (damageHold + damageFade) * 1000;
        setFill(damageFill, damagePeak / maximum);
        damageFill.style.transitionDuration = "0s";
        damageFill.style.opacity = "1";
        cancelDamageFade();
        damageTimer = $.Schedule(damageHold, function () {
            damageTimer = null;
            if (!damageFill || !damageFill.IsValid()) return;
            damageFill.style.transitionDuration = damageFade + "s";
            damageFill.style.opacity = "0";
        });
    }

    function showHealing(value, maximum) {
        if (healTimer !== null) $.CancelScheduled(healTimer);
        setFill(healFill, value / maximum);
        healFill.visible = true;
        healTimer = $.Schedule(healDuration, function () {
            healTimer = null;
            clearHealing();
        });
    }

    function renderFill(current, maximum) {
        if (!fill || !fill.IsValid() || !damageFill.IsValid() || !healFill.IsValid()) return;
        var value = Math.max(0, Math.min(maximum, current));
        if (lastHealth && lastHealth.maximum === maximum && lastHealth.value === value) return;

        var sameScale = lastHealth && lastHealth.maximum === maximum;
        var healing = sameScale && value > lastHealth.value;
        if (!sameScale) clearDamage();
        else if (!healing) showDamage(lastHealth.value, maximum);

        if (healing) showHealing(value, maximum);
        else clearHealing();
        fill.style.transitionDuration = healing ? healDuration + "s" : "0s";
        setFill(fill, value / maximum);
        lastHealth = { maximum: maximum, value: value };
    }

    function setLabel(label, value) {
        if (label && label.IsValid() && label.text !== value) label.text = value;
    }

    function needsBinding(snapshot) {
        if (!totalLabel || !totalLabel.IsValid()) return true;
        return snapshot && (!currentLabel || !currentLabel.IsValid() || !fill || !fill.IsValid() ||
            !damageFill.IsValid() || !healFill.IsValid());
    }

    function updateHealth(api, rescan, watching) {
        var snapshot = /^(-?\d+)\/(\d+)$/.exec(api.get("health", ""));
        var maximum = snapshot ? Number(snapshot[2]) : api.int("maximum", 0);
        if (!api.connected() || maximum <= 0) {
            if (hudRoot) restore();
            return null;
        }

        var root = api.host.GetParent();
        if (rescan || root !== hudRoot || !!snapshot !== hasSnapshot || (watching && needsBinding(!!snapshot)))
            bindHud(root, !!snapshot);
        if (watching) hidden.forEach(function (_, panel) { hide(panel); });
        setLabel(totalLabel, "/ " + maximum);
        if (snapshot) {
            var current = Number(snapshot[1]);
            setLabel(currentLabel, String(current));
            renderFill(current, maximum);
        }
        return root;
    }

    function render(api, state, changed) {
        if (changed && changed.every(function (name) { return name === "scoreNames" || name === "scoreHealth"; })) return;
        var hud = updateHealth(api, false, false);
        if (!hud || typeof ChaosRollMatchStats === "undefined") return;
        if (changed && changed.length === 1 && changed[0] === "health") return;
        ChaosRollMatchStats.render(api, hud, changed);
        if (!changed) nextRescan = Date.now() + 1000;
    }

    DWAddon.register({
        init: function (api) {
            var watching = true;
            function watch() {
                if (!watching) return;
                if (!api.host.IsValid()) {
                    if (typeof ChaosRollScoreboard !== "undefined") ChaosRollScoreboard.clear();
                    restore();
                    return;
                }
                var now = Date.now();
                if (typeof ChaosRollDiagnostics !== "undefined") ChaosRollDiagnostics.watch(api, now);
                if (typeof ChaosRollScoreboard !== "undefined") ChaosRollScoreboard.update(api);
                var rescan = now >= nextRescan;
                var hud = updateHealth(api, rescan, true);
                if (hud && typeof ChaosRollMatchStats !== "undefined") {
                    if (rescan) {
                        ChaosRollMatchStats.render(api, hud);
                        nextRescan = now + 1000;
                    } else {
                        ChaosRollMatchStats.refresh(hud);
                    }
                }
                $.Schedule(0.25, watch);
            }
            $.Schedule(0.25, watch);
            stopWatching = function () { watching = false; };
        },
        render: render,
        onDestroy: function () {
            if (stopWatching) stopWatching();
            if (typeof ChaosRollScoreboard !== "undefined") ChaosRollScoreboard.clear();
            restore();
        }
    });

})();
