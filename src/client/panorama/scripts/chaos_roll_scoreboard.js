"use strict";

globalThis.ChaosRollScoreboard = (function () {
    var bindings = [];
    var patches = new Map();
    var nextScan = 0;
    var roster = new Map();
    var lastNames = "";
    var lastHealth = "";

    function key(name) {
        return String(name || "").trim().toLowerCase();
    }

    function read(api) {
        var names = api.get("scoreNames", "");
        var health = api.get("scoreHealth", "");
        if (names === lastNames && health === lastHealth) return;
        if (names !== lastNames) nextScan = 0;
        lastNames = names;
        lastHealth = health;
        roster.clear();
        if (!names || !health) return;
        try {
            var players = JSON.parse(names);
            var numbers = JSON.parse(health);
            if (!Array.isArray(players) || !Array.isArray(numbers) || numbers.length !== players.length * 2) return;
            players.forEach(function (name, i) {
                var id = key(name);
                var current = numbers[i * 2];
                var maximum = numbers[i * 2 + 1];
                if (!id || !Number.isFinite(current) || !Number.isFinite(maximum) || maximum <= 0) return;
                // Never guess a player by team order, especially on spectator changes.
                roster.set(id, roster.has(id) ? null : { current: current, maximum: maximum });
            });
        } catch (error) { roster.clear(); }
    }

    function scan(hud) {
        bindings = [];
        hud.FindChildrenWithClassTraverse("HeroContents").forEach(function (contents) {
            var details = contents.GetParent();
            var player = details && details.GetParent();
            if (!player) return;
            var label = player.FindChildrenWithClassTraverse("PlayerName")[0];
            var stat = player.FindChildTraverse("Stat_Health");
            if (label) bindings.push({ label: label, top: true, owner: player,
                fill: contents.FindChildTraverse("HealthBar_Fill"),
                number: stat && stat.FindChildrenWithClassTraverse("statNumberLg")[0] });
        });
        hud.FindChildrenWithClassTraverse("UnitHealthbarContainer").forEach(function (bar) {
            if (bar.id !== "UnitHealthbar") return;
            var root = bar;
            while (root && root !== hud && !root.BHasClass("WindowRoot")) root = root.GetParent();
            if (!root || root === hud) return;
            var label = root.FindChildTraverse("name");
            if (label) bindings.push({ label: label, top: false, owner: root,
                fill: bar.FindChildTraverse("unit_healthbar_lagging"),
                delta: bar.FindChildTraverse("unit_healthbar_delta") });
        });
    }

    function restore(active) {
        patches.forEach(function (patch, stock) {
            if (active.has(stock)) return;
            if (stock.IsValid()) {
                if (patch.number) {
                    if (stock.SetLocString) stock.SetLocString("{s:stat_max_health}");
                    else stock.text = "{s:stat_max_health}";
                }
                else stock.style.opacity = patch.opacity;
            }
            if (patch.layer && patch.layer.IsValid()) {
                patch.layer.visible = false;
                patch.layer.DeleteAsync(0);
            }
            patches.delete(stock);
        });
    }

    function hide(active, stock) {
        active.add(stock);
        if (!patches.has(stock)) patches.set(stock, { opacity: stock.style.opacity || null });
        if (stock.style.opacity !== "0") stock.style.opacity = "0";
        return patches.get(stock);
    }

    function paint(active, binding, hp) {
        var number = binding.number;
        if (number && number.IsValid()) {
            active.add(number);
            if (!patches.has(number)) patches.set(number, { number: true });
            if (number.text !== String(hp.maximum)) number.text = String(hp.maximum);
        }
        var stock = binding.fill;
        if (!stock || !stock.IsValid()) return;
        var entry = hide(active, stock);
        if (binding.delta && binding.delta.IsValid()) hide(active, binding.delta);
        var layer = entry.layer;
        if (!layer || !layer.IsValid()) {
            var parent = stock.GetParent();
            layer = $.CreatePanel("Panel", parent, "ChaosRollScoreFill");
            layer.hittest = false;
            layer.style.width = "100%";
            layer.style.height = "100%";
            layer.style.transformOrigin = binding.top ? "50% 100%" : "0% 50%";
            if (!binding.top) layer.style.zIndex = "3";
            entry.layer = layer;
            entry.color = entry.transform = null;
        }
        var enemy = binding.owner.BHasClass("enemy");
        var color = enemy ? "#ff5656" : binding.top ? "#f5f0df" : "#91cf95";
        if (entry.color !== color) layer.style.backgroundColor = entry.color = color;
        var fraction = Math.max(0, Math.min(1, hp.current / hp.maximum)).toFixed(5);
        var transform = binding.top ? "scale3d(1, " + fraction + ", 1)" : "scale3d(" + fraction + ", 1, 1)";
        if (entry.transform !== transform) layer.style.transform = entry.transform = transform;
    }

    function clear() {
        restore(new Set());
        bindings = [];
        roster.clear();
        lastNames = lastHealth = "";
        nextScan = 0;
    }

    function update(api) {
        if (!api.connected()) return clear();
        read(api);
        if (!roster.size) return restore(new Set());
        var now = Date.now();
        if (now >= nextScan) {
            scan(api.host.GetParent());
            nextScan = now + 500;
        }
        var active = new Set();
        bindings.forEach(function (binding) {
            if (!binding.label.IsValid() || !binding.owner.IsValid()) return;
            var hp = roster.get(key(binding.label.text));
            if (hp) paint(active, binding, hp);
        });
        restore(active);
    }

    return { update: update, clear: clear };
})();
